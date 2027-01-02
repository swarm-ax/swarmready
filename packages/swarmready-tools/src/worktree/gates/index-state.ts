import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { readOptional } from "../../shared/files.ts";
import type { Failure } from "../gate.ts";
import { parseGitIndex } from "../git-index.ts";
import { requireProgram } from "../git-program.ts";
import { checkoutCeiling, inspectGitInput } from "../git.ts";
import { treeGate } from "../tree.ts";

const maxIndexBytes = 64 * 1024 * 1024;
const knownOptionalExtensions = new Set(["TREE", "REUC", "UNTR", "FSMN", "EOIE", "IEOT"]);
// Git's CE_EXTENDED_FLAGS on disk: CE_INTENT_TO_ADD (0x2000) | CE_SKIP_WORKTREE (0x4000).
const knownExtendedFlagsMask = 0x6000;

interface FastIndexCheck {
  readonly handled: boolean;
  readonly failure: Failure | undefined;
}

// Verify every entry uses only known v3/v4 extended flag bits and every trailing
// index extension is in the known optional set. Any unknown extended flag or
// unknown/mandatory extension fails closed to git ls-files.
function hasSupportedIndexLayout(data: Buffer, oidByteLength: 20 | 32): boolean {
  const version = data.readUInt32BE(4);
  if (version !== 2 && version !== 3 && version !== 4) return false;
  const entryCount = data.readUInt32BE(8);
  const bodyEnd = data.length - oidByteLength;
  const fixedSize = 40 + oidByteLength + 2;
  let offset = 12;
  for (let i = 0; i < entryCount; i++) {
    const entryStart = offset;
    if (offset + fixedSize > bodyEnd) return false;
    const flags = data.readUInt16BE(offset + 40 + oidByteLength);
    offset += fixedSize;
    if ((flags & 0x4000) !== 0) {
      if (version < 3 || offset + 2 > bodyEnd) return false;
      const extFlags = data.readUInt16BE(offset);
      if ((extFlags & ~knownExtendedFlagsMask) !== 0) return false;
      offset += 2;
    }
    if (version === 4) {
      if (offset >= bodyEnd) return false;
      let byte = data[offset++] ?? 0;
      let varintBytes = 1;
      while ((byte & 0x80) !== 0) {
        if (varintBytes >= 10 || offset >= bodyEnd) return false;
        byte = data[offset++] ?? 0;
        varintBytes += 1;
      }
      const nul = data.indexOf(0, offset);
      if (nul < 0 || nul >= bodyEnd) return false;
      offset = nul + 1;
    } else {
      const nul = data.indexOf(0, offset);
      if (nul < 0 || nul >= bodyEnd) return false;
      offset = nul + 1;
      const pad = (8 - ((offset - entryStart) % 8)) % 8;
      if (offset + pad > bodyEnd) return false;
      offset += pad;
    }
  }
  while (offset < bodyEnd) {
    if (offset + 8 > bodyEnd) return false;
    const sig = data.subarray(offset, offset + 4).toString("latin1");
    const extLen = data.readUInt32BE(offset + 4);
    offset += 8;
    if (!knownOptionalExtensions.has(sig)) return false;
    if (offset + extLen > bodyEnd) return false;
    offset += extLen;
  }
  return offset === bodyEnd;
}

// Parse <admin>/index in memory when supported and free of fallback-only entries.
// Any unsupported format, unknown extension/flag, parse error, symlink, skip-worktree,
// or assume-unchanged entry falls back to git ls-files.
function checkIndexInMemory(
  admin: string,
  head: string,
  command: string,
  hidden: Failure,
): FastIndexCheck {
  if (head.length !== 40 && head.length !== 64) return { handled: false, failure: undefined };
  const indexPath = join(admin, "index");
  let raw: Buffer;
  try {
    const stat = lstatSync(indexPath);
    if (!stat.isFile() || stat.size > maxIndexBytes) return { handled: false, failure: undefined };
    raw = readFileSync(indexPath);
    if (raw.length > maxIndexBytes) return { handled: false, failure: undefined };
  } catch {
    return { handled: false, failure: undefined };
  }
  const oidByteLength: 20 | 32 = head.length === 64 ? 32 : 20;
  const parsed = parseGitIndex(raw, oidByteLength);
  if (!parsed.ok || !hasSupportedIndexLayout(raw, oidByteLength))
    return { handled: false, failure: undefined };
  let failure: Failure | undefined;
  for (const idxEntry of parsed.entries) {
    if (
      idxEntry.skipWorktree ||
      idxEntry.assumeValid ||
      (idxEntry.mode !== 0o100644 && idxEntry.mode !== 0o100755 && idxEntry.mode !== 0o160000)
    ) {
      return { handled: false, failure: undefined };
    }
    if (failure === undefined) {
      if (idxEntry.mode === 0o160000) {
        failure = { reason: "nested-repository", next: command + " ls-files --stage" };
      } else if (idxEntry.stage !== 0) {
        failure = hidden;
      }
    }
  }
  return { handled: true, failure };
}

export const gate = treeGate(61, ["hidden-index-edits", "nested-repository"], async (context) => {
  const { git, program, admin, target, command, treeConfig, entry } = context;
  const hidden: Failure = {
    reason: "hidden-index-edits",
    next: command + " -c core.sparseCheckout=false ls-files -v --stage",
  };
  const fast = checkIndexInMemory(admin, entry.head, command, hidden);
  if (fast.handled) {
    if (fast.failure !== undefined) return fast.failure;
    context.sparseSkipWorktree = [];
    return undefined;
  }
  // Read stored bits before sparse checkout clears skip-worktree for present files.
  const entries = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(
      await git(target, ["-c", "core.sparseCheckout=false", "ls-files", "-v", "--stage", "-z"]),
    )
    .split("\0");
  const included: string[] = [],
    skipped: string[] = [];
  for (const record of entries) {
    if (!record) continue;
    if (record.startsWith("160000 ", 2))
      return { reason: "nested-repository", next: command + " ls-files --stage" };
    const name = record.slice(record.indexOf("\t") + 1);
    if (record.startsWith("S ")) skipped.push(name);
    else if (record.startsWith("H ")) included.push(name);
    else return hidden;
  }
  if (!skipped.length) {
    context.sparseSkipWorktree = [];
    return undefined;
  }
  if (!treeConfig.sparse || (readOptional(join(admin, "info", "sparse-checkout")) ?? "") === "")
    return hidden;
  for (const name of skipped) {
    if (lstatSync(join(target, name), { throwIfNoEntry: false })) return hidden;
  }
  // Git evaluates the effective cone or non-cone rules. Require an exact partition.
  const input = [...included, ...skipped, ""].join("\0");
  const expected = Buffer.from(included.map((name) => name + "\0").join(""));
  if (
    !(
      await inspectGitInput(
        requireProgram(program),
        target,
        [...treeConfig.overrides, "sparse-checkout", "check-rules", "-z"],
        input,
        checkoutCeiling(target),
      )
    ).equals(expected)
  )
    return hidden;
  context.sparseSkipWorktree = skipped;
  return undefined;
});
