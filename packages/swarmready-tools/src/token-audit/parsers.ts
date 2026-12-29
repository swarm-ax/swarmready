import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ProviderName, SessionCalls, UsageCall } from "./types.ts";

const readChunkBytes = 64 * 1024;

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

function inWindow(ts: unknown, cutoffMs: number): boolean {
  const parsed = typeof ts === "string" && ts !== "" ? Date.parse(ts) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= cutoffMs;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isRegularDir(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function walkJsonl(dir: string, out: string[]): void {
  if (!isRegularDir(dir)) return;
  for (const name of safeReaddir(dir)) {
    const entry = join(dir, name);
    try {
      const stat = lstatSync(entry);
      if (stat.isDirectory()) walkJsonl(entry, out);
      else if (stat.isFile() && name.endsWith(".jsonl")) out.push(entry);
    } catch {
      // Skip unreadable or racing entries.
    }
  }
}

export function discoverProviderFiles(
  provider: ProviderName,
  customRoots: readonly string[] | undefined,
  home = homedir(),
): string[] {
  const files: string[] = [];
  if (customRoots !== undefined && customRoots.length > 0) {
    for (const root of customRoots) walkJsonl(root, files);
    return files.sort();
  }
  if (provider === "antigravity") {
    const base = join(home, ".t3", "userdata", "providers", "antigravity");
    if (!isRegularDir(base)) return files;
    for (const profile of safeReaddir(base)) {
      const brain = join(base, profile, "antigravity-acp", "brain");
      if (!isRegularDir(brain)) continue;
      for (const session of safeReaddir(brain)) {
        const file = join(brain, session, ".system_generated", "logs", "transcript.jsonl");
        try {
          if (lstatSync(file).isFile()) files.push(file);
        } catch {
          // Skip missing or non-regular entries.
        }
      }
    }
    return files.sort();
  }
  const [prefix, subdir] = provider === "claude" ? [".claude", "projects"] : [".codex", "sessions"];
  for (const name of safeReaddir(home)) {
    if (name.startsWith(prefix)) walkJsonl(join(home, name, subdir), files);
  }
  return files.sort();
}

// Stream lines in bounded 64 KiB chunks. Filters by mtime via lstat before opening,
// never follows symlinks, never blocks on non-regular files, and never buffers whole files.
export function streamRecentRegularLines(
  filePath: string,
  cutoffMs: number,
  onLine: (line: string, lineIndex: number) => void,
): boolean {
  let fd: number;
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.mtimeMs < cutoffMs) return false;
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.mtimeMs < cutoffMs) return false;
    const buf = Buffer.allocUnsafe(readChunkBytes);
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let carry = "";
    let lineIndex = 0;
    for (;;) {
      let read: number;
      try {
        read = readSync(fd, buf, 0, buf.length, null);
      } catch {
        return false;
      }
      if (read === 0) break;
      const chunk = carry + decoder.decode(buf.subarray(0, read), { stream: true });
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf("\n", start);
        if (nl < 0) break;
        const raw =
          nl > start && chunk.charCodeAt(nl - 1) === 13
            ? chunk.slice(start, nl - 1)
            : chunk.slice(start, nl);
        if (raw.length > 0) onLine(raw, lineIndex);
        lineIndex += 1;
        start = nl + 1;
      }
      carry = chunk.slice(start);
    }
    const tail = carry + decoder.decode();
    if (tail.length > 0) onLine(tail.endsWith("\r") ? tail.slice(0, -1) : tail, lineIndex);
    return true;
  } finally {
    closeSync(fd);
  }
}

interface LineParser {
  push(line: string, lineIndex: number): void;
  finish(): UsageCall[];
}

function createClaudeParser(cutoffMs: number): LineParser {
  const seen = new Map<string, UsageCall>();
  return {
    push(line, lineIndex) {
      if (!line.includes('"usage"')) return;
      const record = parseJsonLine(line);
      if (record === undefined || !inWindow(record.timestamp, cutoffMs)) return;
      const message = asRecord(record.message);
      const usage = asRecord(message?.usage);
      if (message === undefined || usage === undefined) return;
      const call: UsageCall = {
        input: nonNeg(usage.input_tokens),
        cacheWrite: nonNeg(usage.cache_creation_input_tokens),
        cacheRead: nonNeg(usage.cache_read_input_tokens),
        output: nonNeg(usage.output_tokens),
      };
      if (call.input + call.cacheWrite + call.cacheRead + call.output === 0) return;
      seen.set(
        typeof message.id === "string" && message.id !== "" ? message.id : `#${lineIndex}`,
        call,
      );
    },
    finish: () => Array.from(seen.values()),
  };
}

function createAntigravityParser(cutoffMs: number): LineParser {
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

function createCodexParser(cutoffMs: number): LineParser {
  const byResponse = new Map<string, UsageCall>();
  const fallback: UsageCall[] = [];
  let lastTotalKey = "";
  return {
    push(line, lineIndex) {
      if (!line.includes("token_usage_record") && !line.includes("token_count")) return;
      const record = parseJsonLine(line);
      const payload = record !== undefined ? asRecord(record.payload) : undefined;
      if (record === undefined || payload === undefined || !inWindow(record.timestamp, cutoffMs))
        return;
      if (record.type === "token_usage_record") {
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
        if (key !== "" && key === lastTotalKey) return;
        if (key !== "") lastTotalKey = key;
        const call = codexCall(last);
        if (call !== undefined) fallback.push(call);
      }
    },
    finish: () => (byResponse.size > 0 ? Array.from(byResponse.values()) : fallback),
  };
}

export function scanProviderSessions(
  provider: ProviderName,
  options: {
    customRoots?: readonly string[] | undefined;
    cutoffMs: number;
    pathMatch?: string | undefined;
    home?: string | undefined;
  },
): SessionCalls[] {
  const sessions: SessionCalls[] = [];
  for (const filePath of discoverProviderFiles(provider, options.customRoots, options.home)) {
    if (options.pathMatch !== undefined && !filePath.includes(options.pathMatch)) continue;
    const parser =
      provider === "claude"
        ? createClaudeParser(options.cutoffMs)
        : provider === "antigravity"
          ? createAntigravityParser(options.cutoffMs)
          : createCodexParser(options.cutoffMs);
    if (!streamRecentRegularLines(filePath, options.cutoffMs, (line, i) => parser.push(line, i))) {
      continue;
    }
    const calls = parser.finish();
    if (calls.length > 0) sessions.push({ sessionId: opaqueSessionId(filePath), calls });
  }
  return sessions;
}
