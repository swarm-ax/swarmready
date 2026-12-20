import { createHash } from "node:crypto";
export const EVIDENCE_SET_DIGEST_VERSION = 1 as const;
export const EVIDENCE_SET_DOMAIN = "swarmready-evidence-set-v1\n";
export const EVIDENCE_SET_MAX_PATH_BYTES = 4096;

export interface EvidenceSetMember {
  /** Normalized POSIX relative path (worktree-relative for checkout sets; manifest path for run sets). */
  readonly path: string;
  /** Exact non-negative safe integer byte length of the regular file payload. */
  readonly bytes: number;
  /** Lowercase 64-character hexadecimal SHA-256 digest of the raw file bytes. */
  readonly sha256: string;
}
// Check raw input before path normalization and before formatting diagnostics.
// A password in any URL, and any HTTP(S) or FTP(S) userinfo (a token can be the
// user name), can carry a secret. An SSH user name cannot.
export function hasUserinfo(value: string): boolean {
  let idx = value.indexOf("://");
  while (idx >= 0) {
    const start = idx + 3;
    let end = value.length;
    let colon = -1;
    let at = -1;
    for (let i = start; i < end; i++) {
      const ch = value[i];
      if (ch === "/" || ch === "?" || ch === "#") {
        end = i;
        break;
      }
      if (ch === ":" && colon < 0) colon = i;
      else if (ch === "@") at = i;
    }
    if (at >= 0) {
      if (colon >= 0 && colon < at) return true;
      const prefix = value.slice(Math.max(0, idx - 6), idx);
      if (/(?:^|[^a-z0-9+.-])(?:https?|ftps?)$/iu.test(prefix)) return true;
    }
    idx = value.indexOf("://", Math.max(start, end - 1));
  }
  return false;
}
export function safeText(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !/[\p{Cc}\p{Cs}\uFFFD]/u.test(value) &&
    !hasUserinfo(value)
  );
}
export function isSafeSetPath(path: string): boolean {
  return (
    safeText(path) &&
    Buffer.byteLength(path) <= EVIDENCE_SET_MAX_PATH_BYTES &&
    path.split("/").every((s) => s !== "" && s !== "." && s !== ".." && s !== ".git")
  );
}
export function compareUtf8(a: string, b: string): number {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const delta = (x[i] ?? 0) - (y[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return x.length - y.length;
}
export function computeSetDigest(members: readonly EvidenceSetMember[]): string | undefined {
  if (!members.length) return undefined;
  const seen = new Set<string>();
  for (const m of members) {
    if (
      Object.is(m, null) ||
      Object.is(m, undefined) ||
      !isSafeSetPath(m.path) ||
      seen.has(m.path) ||
      !Number.isSafeInteger(m.bytes) ||
      m.bytes < 0 ||
      typeof m.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(m.sha256)
    )
      return undefined;
    seen.add(m.path);
  }
  const hash = createHash("sha256").update(EVIDENCE_SET_DOMAIN);
  for (const { sha256, bytes, path } of [...members].sort((a, b) => compareUtf8(a.path, b.path)))
    hash.update(sha256 + " " + bytes + " " + Buffer.byteLength(path) + ":" + path + "\n");
  return hash.digest("hex");
}
