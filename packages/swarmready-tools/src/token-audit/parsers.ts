import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { ProviderName, ScanDiagnostics, SessionCalls, UsageCall } from "./types.ts";

const readChunkBytes = 64 * 1024;
export const defaultMaxLineBytes = 32 * 1024 * 1024;

export interface DiscoveredFile {
  canonical: string;
  traversedPaths: string[];
}

export const opaqueSessionId = (filePath: string): string =>
  createHash("sha256").update(filePath).digest("hex").slice(0, 8);

const nonNeg = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
}

function parseTsMs(ts: unknown): number {
  return typeof ts === "string" && ts !== "" ? Date.parse(ts) : Number.NaN;
}

function inWindow(ts: unknown, cutoffMs: number): boolean {
  const parsed = parseTsMs(ts);
  return Number.isFinite(parsed) && parsed >= cutoffMs;
}

function canonicalPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

function recordDiscovered(byCanonical: Map<string, DiscoveredFile>, traversed: string): void {
  const canonical = canonicalPath(traversed);
  const existing = byCanonical.get(canonical);
  if (existing === undefined) {
    byCanonical.set(canonical, { canonical, traversedPaths: [traversed] });
  } else if (!existing.traversedPaths.includes(traversed)) {
    existing.traversedPaths.push(traversed);
  }
}

function safeReaddir(dir: string, diag?: ScanDiagnostics): string[] {
  try {
    return readdirSync(dir);
  } catch {
    if (diag !== undefined) diag.unreadableDirs += 1;
    return [];
  }
}

export function trimTrailingSlashes(dir: string): string {
  if (dir === "") return "";
  const trimmed = dir.replace(/\/+$/u, "");
  return trimmed === "" ? "/" : trimmed;
}

function isRegularDir(dir: string): boolean {
  try {
    return lstatSync(trimTrailingSlashes(dir)).isDirectory();
  } catch {
    return false;
  }
}

function walkJsonl(
  dir: string,
  byCanonical: Map<string, DiscoveredFile>,
  diag: ScanDiagnostics,
): void {
  const cleanDir = trimTrailingSlashes(dir);
  if (!isRegularDir(cleanDir)) return;
  for (const name of safeReaddir(cleanDir, diag)) {
    const entry = join(cleanDir, name);
    let stat;
    try {
      stat = lstatSync(entry);
    } catch {
      diag.unreadableDirs += 1;
      continue;
    }
    if (stat.isDirectory()) walkJsonl(entry, byCanonical, diag);
    else if (stat.isFile() && name.endsWith(".jsonl")) recordDiscovered(byCanonical, entry);
  }
}

export function discoverProviderFiles(
  provider: ProviderName,
  customRoots: readonly string[] | undefined,
  home = homedir(),
  diag: ScanDiagnostics = { unreadableDirs: 0, unreadableFiles: 0, oversizedLines: 0 },
): DiscoveredFile[] {
  const byCanonical = new Map<string, DiscoveredFile>();
  if (customRoots !== undefined && customRoots.length > 0) {
    for (const root of customRoots) walkJsonl(root, byCanonical, diag);
  } else if (provider === "antigravity") {
    const base = join(home, ".t3", "userdata", "providers", "antigravity");
    if (isRegularDir(base)) {
      for (const profile of safeReaddir(base, diag)) {
        const brain = join(base, profile, "antigravity-acp", "brain");
        if (!isRegularDir(brain)) continue;
        for (const session of safeReaddir(brain, diag)) {
          const file = join(brain, session, ".system_generated", "logs", "transcript.jsonl");
          try {
            if (lstatSync(file).isFile()) recordDiscovered(byCanonical, file);
          } catch {
            // Skip absent or non-regular entries.
          }
        }
      }
    }
  } else {
    const [prefix, subdir] =
      provider === "claude" ? [".claude", "projects"] : [".codex", "sessions"];
    for (const name of safeReaddir(home)) {
      if (name.startsWith(prefix)) walkJsonl(join(home, name, subdir), byCanonical, diag);
    }
  }
  return Array.from(byCanonical.values()).sort((a, b) =>
    a.canonical < b.canonical ? -1 : a.canonical > b.canonical ? 1 : 0,
  );
}

// Stream lines in bounded 64 KiB chunks with O(n) scanning and bounded max line length.
// Filters by mtime via lstat before opening, never follows symlinks, never blocks on special
// files, and preserves already-parsed lines if a mid-file read fails.
export function streamRecentRegularLines(
  filePath: string,
  cutoffMs: number,
  onLine: (line: string, lineIndex: number) => void,
  diag: ScanDiagnostics = { unreadableDirs: 0, unreadableFiles: 0, oversizedLines: 0 },
  maxLineBytes = defaultMaxLineBytes,
): boolean {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch {
    diag.unreadableFiles += 1;
    return false;
  }
  if (!stat.isFile() || stat.mtimeMs < cutoffMs) return false;
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    diag.unreadableFiles += 1;
    return false;
  }
  try {
    const fstat = fstatSync(fd);
    if (!fstat.isFile() || fstat.mtimeMs < cutoffMs) return false;
    const buf = Buffer.allocUnsafe(readChunkBytes);
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const chunks: Buffer[] = [];
    let lineBytes = 0;
    let skipping = false;
    let lineIndex = 0;
    let readError = false;
    for (;;) {
      let read: number;
      try {
        read = readSync(fd, buf, 0, buf.length, null);
      } catch {
        diag.unreadableFiles += 1;
        readError = true;
        break;
      }
      if (read === 0) break;
      const slice = buf.subarray(0, read);
      let start = 0;
      for (;;) {
        const nl = slice.indexOf(0x0a, start);
        if (nl < 0) break;
        if (skipping) {
          skipping = false;
          chunks.length = 0;
          lineBytes = 0;
        } else {
          const segLen = nl - start;
          if (lineBytes + segLen > maxLineBytes) {
            diag.oversizedLines += 1;
            chunks.length = 0;
            lineBytes = 0;
          } else if (chunks.length === 0) {
            const end = segLen > 0 && slice[nl - 1] === 0x0d ? nl - 1 : nl;
            if (end > start) onLine(decoder.decode(slice.subarray(start, end)), lineIndex);
          } else {
            if (segLen > 0) chunks.push(Buffer.from(slice.subarray(start, nl)));
            const full = Buffer.concat(chunks, lineBytes + segLen);
            chunks.length = 0;
            lineBytes = 0;
            const end =
              full.length > 0 && full[full.length - 1] === 0x0d ? full.length - 1 : full.length;
            if (end > 0) onLine(decoder.decode(full.subarray(0, end)), lineIndex);
          }
        }
        lineIndex += 1;
        start = nl + 1;
      }
      if (start < read && !skipping) {
        const remLen = read - start;
        if (lineBytes + remLen > maxLineBytes) {
          diag.oversizedLines += 1;
          chunks.length = 0;
          lineBytes = 0;
          skipping = true;
        } else {
          chunks.push(Buffer.from(slice.subarray(start, read)));
          lineBytes += remLen;
        }
      }
    }
    if (!readError && !skipping && lineBytes > 0) {
      const full =
        chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks, lineBytes);
      const end = full.length > 0 && full[full.length - 1] === 0x0d ? full.length - 1 : full.length;
      if (end > 0) onLine(decoder.decode(full.subarray(0, end)), lineIndex);
    }
    return true;
  } finally {
    closeSync(fd);
  }
}

interface ClaudeSeenEntry {
  sessionId: string;
  call: UsageCall;
  ts: number;
  totalTokens: number;
}

function pushClaudeLine(
  line: string,
  lineIndex: number,
  sessionId: string,
  cutoffMs: number,
  seen: Map<string, ClaudeSeenEntry>,
): void {
  if (!line.includes('"usage"')) return;
  const record = parseJsonLine(line);
  if (record === undefined) return;
  const ts = parseTsMs(record.timestamp);
  if (!Number.isFinite(ts) || ts < cutoffMs) return;
  const message = asRecord(record.message);
  const usage = asRecord(message?.usage);
  if (message === undefined || usage === undefined) return;
  const call: UsageCall = {
    input: nonNeg(usage.input_tokens),
    cacheWrite: nonNeg(usage.cache_creation_input_tokens),
    cacheRead: nonNeg(usage.cache_read_input_tokens),
    output: nonNeg(usage.output_tokens),
  };
  const totalTokens = call.input + call.cacheWrite + call.cacheRead + call.output;
  if (totalTokens === 0) return;
  const id =
    typeof message.id === "string" && message.id !== "" ? message.id : `${sessionId}#${lineIndex}`;
  const prev = seen.get(id);
  if (prev === undefined) {
    seen.set(id, { sessionId, call, ts, totalTokens });
  } else if (
    totalTokens > prev.totalTokens ||
    (totalTokens === prev.totalTokens && ts >= prev.ts)
  ) {
    // Keep the canonical owner sessionId from the first sorted file while taking the latest/highest usage.
    prev.call = call;
    prev.ts = ts;
    prev.totalTokens = totalTokens;
  }
}

function createAntigravityParser(cutoffMs: number): {
  push(line: string): void;
  finish(): UsageCall[];
} {
  const calls: UsageCall[] = [];
  return {
    push(line) {
      if (!line.includes("input_tokens") && !line.includes("output_tokens")) return;
      const record = parseJsonLine(line);
      if (record === undefined || !inWindow(record.created_at ?? record.timestamp, cutoffMs))
        return;
      const call: UsageCall = {
        input: nonNeg(record.input_tokens),
        cacheWrite: nonNeg(record.cache_write_tokens),
        cacheRead: nonNeg(record.cache_read_tokens),
        output: nonNeg(record.output_tokens),
      };
      if (call.input + call.cacheWrite + call.cacheRead + call.output > 0) calls.push(call);
    },
    finish: () => calls,
  };
}

function codexCall(usage: Record<string, unknown>): UsageCall | undefined {
  // OpenAI input_tokens includes cached_input_tokens; subtract cached and cache-write counts.
  const cacheRead = nonNeg(usage.cached_input_tokens);
  const cacheWrite = nonNeg(usage.cache_write_input_tokens);
  const input = Math.max(0, nonNeg(usage.input_tokens) - cacheRead - cacheWrite);
  const output = nonNeg(usage.output_tokens);
  return input + cacheWrite + cacheRead + output > 0
    ? { input, cacheWrite, cacheRead, output }
    : undefined;
}

function createCodexParser(cutoffMs: number): {
  push(line: string, lineIndex: number): void;
  finish(): UsageCall[];
} {
  const byResponse = new Map<string, UsageCall>();
  const fallback: UsageCall[] = [];
  let lastTotalKey = "";
  return {
    push(line, lineIndex) {
      if (!line.includes("token_usage_record") && !line.includes("token_count")) return;
      const record = parseJsonLine(line);
      const payload = record !== undefined ? asRecord(record.payload) : undefined;
      if (record === undefined || payload === undefined) return;
      if (record.type === "token_usage_record") {
        if (!inWindow(record.timestamp, cutoffMs)) return;
        const usage = asRecord(payload.usage);
        const call = usage !== undefined ? codexCall(usage) : undefined;
        if (call === undefined) return;
        const id =
          typeof payload.response_id === "string" && payload.response_id !== ""
            ? payload.response_id
            : `#${lineIndex}`;
        byResponse.set(id, call);
      } else if (record.type === "event_msg" && payload.type === "token_count") {
        const info = asRecord(payload.info);
        const last = asRecord(info?.last_token_usage);
        if (last === undefined) return;
        const tot = asRecord(info?.total_token_usage);
        const key =
          tot === undefined
            ? ""
            : `${nonNeg(tot.input_tokens)}:${nonNeg(tot.cached_input_tokens)}:${nonNeg(tot.output_tokens)}:${nonNeg(tot.total_tokens)}`;
        // Update cumulative dedup state before cutoffMs so an older call echoed inside the window is skipped.
        if (key !== "" && key === lastTotalKey) return;
        if (key !== "") lastTotalKey = key;
        if (!inWindow(record.timestamp, cutoffMs)) return;
        const call = codexCall(last);
        if (call !== undefined) fallback.push(call);
      }
    },
    finish: () => (byResponse.size > 0 ? Array.from(byResponse.values()) : fallback),
  };
}

function matchesPathFilter(file: DiscoveredFile, pathMatch: string | undefined): boolean {
  if (pathMatch === undefined) return true;
  return file.traversedPaths.some((p) => p.includes(pathMatch));
}

export function scanProviderSessions(
  provider: ProviderName,
  options: {
    customRoots?: readonly string[] | undefined;
    cutoffMs: number;
    pathMatch?: string | undefined;
    home?: string | undefined;
    maxLineBytes?: number | undefined;
  },
): { sessions: SessionCalls[]; diagnostics: ScanDiagnostics } {
  const diag: ScanDiagnostics = { unreadableDirs: 0, unreadableFiles: 0, oversizedLines: 0 };
  const files = discoverProviderFiles(provider, options.customRoots, options.home, diag);
  const maxLine = options.maxLineBytes ?? defaultMaxLineBytes;

  if (provider === "claude") {
    const seen = new Map<string, ClaudeSeenEntry>();
    for (const file of files) {
      if (!matchesPathFilter(file, options.pathMatch)) continue;
      const sessionId = opaqueSessionId(file.canonical);
      streamRecentRegularLines(
        file.canonical,
        options.cutoffMs,
        (line, i) => pushClaudeLine(line, i, sessionId, options.cutoffMs, seen),
        diag,
        maxLine,
      );
    }
    const bySession = new Map<string, UsageCall[]>();
    for (const entry of seen.values()) {
      const list = bySession.get(entry.sessionId) ?? [];
      list.push(entry.call);
      bySession.set(entry.sessionId, list);
    }
    const sessions: SessionCalls[] = [];
    for (const sessionId of bySession.keys()) {
      const calls = bySession.get(sessionId);
      if (calls !== undefined && calls.length > 0) sessions.push({ sessionId, calls });
    }
    return { sessions, diagnostics: diag };
  }

  const sessions: SessionCalls[] = [];
  for (const file of files) {
    if (!matchesPathFilter(file, options.pathMatch)) continue;
    const parser =
      provider === "antigravity"
        ? createAntigravityParser(options.cutoffMs)
        : createCodexParser(options.cutoffMs);
    if (
      !streamRecentRegularLines(
        file.canonical,
        options.cutoffMs,
        (line, i) => parser.push(line, i),
        diag,
        maxLine,
      )
    ) {
      continue;
    }
    const calls = parser.finish();
    if (calls.length > 0) sessions.push({ sessionId: opaqueSessionId(file.canonical), calls });
  }
  return { sessions, diagnostics: diag };
}
