import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { shellQuote } from "../shared/output.ts";
import { containerNext } from "./containers.ts";
import {
  defaultJournalDir,
  ensureRepoJournalDirectory,
  hashPathBytes,
  utf8PathBytes,
  withExcludedDirs,
  type CheckoutPins,
} from "./journal.ts";
import { closeOnExec, currentUid, type DirectoryCheckOptions } from "./lock-dir.ts";
import { nestedMountNext, resolveMountForPath } from "./mounts.ts";
import { uncertainTag } from "./observation.ts";
import type { AdmissionHold, AdmissionLockProvider } from "./platform.ts";
import type { LinuxProcessMountProvider } from "./process-mount.ts";
import { defaultReleaseBudgetMs } from "./release.ts";

const sha256Pattern = /^[0-9a-f]{64}$/u;

export interface ManualDiscardOptions {
  readonly common: string;
  readonly target: string;
  readonly admin: string;
  readonly pins: CheckoutPins;
  readonly relPath: string;
  readonly expectedSha256: string;
  readonly mode: "explicit" | "auto";
  readonly apply?: boolean;
  readonly branch?: string;
  readonly admission: AdmissionLockProvider;
  readonly hold: AdmissionHold;
  readonly processMount: LinuxProcessMountProvider;
  readonly processAllowlist?: string[];
  readonly quarantineDir: string;
  readonly journalDir?: string;
  readonly journalDirCheck?: DirectoryCheckOptions;
  readonly budgetMs?: number;
  readonly monotonic?: () => number;
  readonly now?: () => number;
  readonly exportCommand: string;
  readonly recoveryCommand: string;
  readonly retryCommand: string;
  // Test seam invoked after quarantine unlink and before restore on mismatch.
  readonly beforeRestore?: () => void;
}

export type ManualDiscardResult =
  | {
      readonly ok: true;
      readonly mutated: true;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "discard-rejected"
        | "discard-recovery-required"
        | "record-failed"
        | "admission-lost"
        | "nested-mount"
        | "container-mount"
        | "checkout-process"
        | "unknown-checkout-process";
      readonly next: string;
      readonly mutated: boolean;
      readonly detail: string;
      readonly quarantinePath?: string;
      readonly journalPath?: string;
    };

function parseRelativePath(relPath: string): string[] | undefined {
  if (
    relPath === "" ||
    relPath.startsWith("/") ||
    relPath.includes("\0") ||
    /[\p{Cc}]/u.test(relPath)
  )
    return undefined;
  const segments = relPath.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return undefined;
  if (segments[0] === ".git") return undefined;
  return segments;
}

function insideTree(path: string, root: string): boolean {
  return path === root || path.startsWith(root + "/");
}

function writeDiscardJournalAtomic(
  repoJournalDir: string,
  journalPath: string,
  record: Record<string, unknown>,
): boolean {
  const tempPath = join(
    repoJournalDir,
    ".tmp-discard-" + process.pid + "-" + randomUUID() + ".json",
  );
  let fd: number | undefined;
  try {
    fd = openSync(
      tempPath,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW |
        closeOnExec,
      0o600,
    );
    writeFileSync(fd, JSON.stringify(record) + "\n", "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, journalPath);
    const dirFd = openSync(
      repoJournalDir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec,
    );
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
    return true;
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore cleanup close error.
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup unlink error.
    }
    return false;
  }
}

function hashFileAnchored(
  anchoredPath: string,
  monotonic: () => number,
  deadlineMs: number,
): string | undefined {
  let fd: number;
  try {
    fd = openSync(
      anchoredPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec,
    );
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(65536);
    for (;;) {
      if (monotonic() >= deadlineMs) return undefined;
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      hash.update(buffer.subarray(0, n));
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

// Sidebar: Manual evidence discard (WL-evidence-discard) using pure-Node
// /proc/self/fd/<dirfd>/<name> anchoring, linkSync + unlinkSync (never renameSync),
// O7 checkout-process precheck, and discard-recovery-required on restore conflict.
export async function executeManualEvidenceDiscard(
  options: ManualDiscardOptions,
): Promise<ManualDiscardResult> {
  const monotonic = options.monotonic ?? (() => performance.now());
  const now = options.now ?? Date.now;
  const deadlineMs = monotonic() + (options.budgetMs ?? defaultReleaseBudgetMs);
  const reject = (detail: string, mutated = false): ManualDiscardResult => ({
    ok: false,
    reason: "discard-rejected",
    next: options.exportCommand,
    mutated,
    detail,
  });

  // Strict explicit single-checkout manual request only.
  if (options.mode !== "explicit" || options.apply !== true || options.branch !== undefined) {
    return reject("manual evidence discard requires --apply on one explicit --path");
  }
  if (!sha256Pattern.test(options.expectedSha256)) {
    return reject("expected SHA-256 digest must be 64 lowercase hex characters");
  }
  const segments = parseRelativePath(options.relPath);
  if (segments === undefined) {
    return reject("invalid relative evidence path");
  }
  if (
    insideTree(options.quarantineDir, options.target) ||
    insideTree(options.quarantineDir, options.admin)
  ) {
    return reject("quarantine directory must be outside target and admin");
  }

  // Verify admission is still held on disk.
  if (!(await options.admission.verifyHeld(options.hold))) {
    return {
      ok: false,
      reason: "admission-lost",
      next: options.retryCommand,
      mutated: false,
      detail: "admission lock lost before discard",
    };
  }

  // Pre-discard check 1 (O7): run checkout-process first so no active process
  // holds the checkout or an open file descriptor.
  const scan = await options.processMount.scanBatchWithSnapshot(
    [{ target: options.target, admin: options.admin }],
    options.processAllowlist,
  );
  const procNext = "lsof -nP +D " + shellQuote(options.target);
  if (scan.mountTable === undefined || scan.view.failure !== undefined) {
    return {
      ok: false,
      reason: "unknown-checkout-process",
      next: procNext + (scan.view.failure === undefined ? "" : " # " + scan.view.failure),
      mutated: false,
      detail: "process or mountinfo scan failed before discard",
    };
  }
  if (scan.view.match !== undefined) {
    const match = scan.view.match(options.target, options.processAllowlist, options.admin);
    if (match.nested !== undefined) {
      return {
        ok: false,
        reason: "nested-mount",
        next: nestedMountNext(match.nested),
        mutated: false,
        detail: "nested mount present before discard",
      };
    }
    if (match.container === true) {
      return {
        ok: false,
        reason: "container-mount",
        next: containerNext(match.containerMounts),
        mutated: false,
        detail: "container mount present before discard",
      };
    }
    if (match.active) {
      return {
        ok: false,
        reason: "checkout-process",
        next: procNext,
        mutated: false,
        detail: "active process holds checkout before discard",
      };
    }
    if (match.uncertain !== undefined || scan.view.partial !== false) {
      const suffix =
        match.uncertain !== undefined
          ? " # " + uncertainTag(match)
          : scan.view.partialReason === undefined
            ? ""
            : " # " + scan.view.partialReason;
      return {
        ok: false,
        reason: "unknown-checkout-process",
        next: procNext + suffix,
        mutated: false,
        detail: "incomplete process scan before discard",
      };
    }
  } else if (!scan.view.complete) {
    return {
      ok: false,
      reason: "unknown-checkout-process",
      next:
        procNext + (scan.view.partialReason === undefined ? "" : " # " + scan.view.partialReason),
      mutated: false,
      detail: "incomplete process scan before discard",
    };
  }

  // Pre-discard check 2: verify /proc/self/fd is backed by procfs via mountinfo.
  const procMount = resolveMountForPath(scan.mountTable, "/proc/self/fd");
  if (procMount === undefined || procMount.type !== "proc") {
    return reject("/proc/self/fd is not on procfs");
  }

  // Pre-discard check 3: verify quarantine directory (0700, owner, O_NOFOLLOW,
  // fstat === lstat) and open target dirfd to verify same filesystem (dev).
  const rawUid = currentUid();
  if (rawUid === undefined) return reject("cannot determine effective uid");
  const uid = BigInt(rawUid);
  let qFd: number | undefined;
  let targetFd: number | undefined;
  let leafDirFd: number | undefined;
  const openFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec;

  try {
    let qListed: ReturnType<typeof lstatSync>;
    try {
      qListed = lstatSync(options.quarantineDir, { bigint: true });
    } catch {
      return reject("quarantine directory unreadable");
    }
    if (
      !qListed.isDirectory() ||
      qListed.isSymbolicLink() ||
      qListed.uid !== uid ||
      (qListed.mode & 0o777n) !== 0o700n
    ) {
      return reject("quarantine directory must be owner-only 0700 directory");
    }
    try {
      qFd = openSync(options.quarantineDir, openFlags);
    } catch {
      return reject("cannot open quarantine directory without following symlinks");
    }
    const qOpened = fstatSync(qFd, { bigint: true });
    if (
      !qOpened.isDirectory() ||
      qOpened.dev !== qListed.dev ||
      qOpened.ino !== qListed.ino ||
      qOpened.uid !== uid ||
      (qOpened.mode & 0o777n) !== 0o700n
    ) {
      return reject("quarantine directory identity check failed");
    }
    let canonicalQuarantine: string;
    try {
      canonicalQuarantine = readlinkSync("/proc/self/fd/" + String(qFd));
    } catch {
      return reject("cannot resolve canonical quarantine directory via /proc/self/fd");
    }
    if (
      canonicalQuarantine.endsWith(" (deleted)") ||
      insideTree(canonicalQuarantine, options.target) ||
      insideTree(canonicalQuarantine, options.admin)
    ) {
      return reject("quarantine directory resolves inside target or admin");
    }

    // Open target root and verify pinned (dev, ino).
    try {
      targetFd = openSync(options.target, openFlags);
    } catch {
      return reject("cannot open target checkout directory");
    }
    const targetOpened = fstatSync(targetFd, { bigint: true });
    if (
      !targetOpened.isDirectory() ||
      String(targetOpened.dev) !== options.pins.target.dev ||
      String(targetOpened.ino) !== options.pins.target.ino
    ) {
      return reject("target checkout identity does not match pinned inode");
    }
    let canonicalTarget: string;
    try {
      canonicalTarget = readlinkSync("/proc/self/fd/" + String(targetFd));
    } catch {
      return reject("cannot resolve canonical target directory via /proc/self/fd");
    }
    if (insideTree(canonicalQuarantine, canonicalTarget)) {
      return reject("quarantine directory resolves inside target checkout");
    }
    // Same-filesystem requirement for hard-link quarantine (EXDEV guard).
    if (qOpened.dev !== targetOpened.dev) {
      return reject("quarantine directory is on a different filesystem (EXDEV)");
    }

    // Walk intermediate components via pure-Node /proc/self/fd/<parentFd>/<seg> with O_NOFOLLOW.
    // Track leafDirFd on every step so the finally block closes intermediate FDs on failure.
    const dirSegments = segments.slice(0, -1);
    const fileName = segments[segments.length - 1];
    if (fileName === undefined) return reject("invalid relative evidence path");
    leafDirFd = targetFd;
    for (const seg of dirSegments) {
      if (monotonic() >= deadlineMs) return reject("discard path walk timed out");
      let nextFd: number;
      try {
        nextFd = openSync("/proc/self/fd/" + String(leafDirFd) + "/" + seg, openFlags);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "error";
        return reject("anchored directory walk rejected segment " + seg + " (" + code + ")");
      }
      if (leafDirFd !== targetFd) closeSync(leafDirFd);
      leafDirFd = nextFd;
    }

    // Verify final entry via anchored lstatSync is a regular file.
    const anchoredSource = "/proc/self/fd/" + String(leafDirFd) + "/" + fileName;
    let fileStat: ReturnType<typeof lstatSync>;
    try {
      fileStat = lstatSync(anchoredSource, { bigint: true });
    } catch (error) {
      return reject(
        "cannot lstat evidence file (" + ((error as NodeJS.ErrnoException).code ?? "error") + ")",
      );
    }
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      return reject("evidence path must be a regular file");
    }

    // Journal quarantine move before touching the file.
    const journalBase = options.journalDir ?? defaultJournalDir();
    if (journalBase === undefined) {
      return {
        ok: false,
        reason: "record-failed",
        next: options.recoveryCommand,
        mutated: false,
        detail: "journal directory unavailable for discard",
      };
    }
    const commonBytes = utf8PathBytes(options.common);
    const repoJournalDir = ensureRepoJournalDirectory(
      journalBase,
      commonBytes,
      withExcludedDirs(options.journalDirCheck, [options.target, options.admin]),
    );
    if (!repoJournalDir.ok) {
      return {
        ok: false,
        reason: "record-failed",
        next: options.recoveryCommand,
        mutated: false,
        detail: repoJournalDir.detail,
      };
    }

    const qName =
      "discard-" + hashPathBytes(utf8PathBytes(options.target)).slice(0, 16) + "-" + randomUUID();
    const anchoredQuarantine = "/proc/self/fd/" + String(qFd) + "/" + qName;
    const quarantinePath = join(options.quarantineDir, qName);
    const journalPath = join(repoJournalDir.canonical, qName + ".json");

    if (
      !writeDiscardJournalAtomic(repoJournalDir.canonical, journalPath, {
        schema: 1,
        kind: "evidence-discard-quarantine",
        target: options.target,
        relPath: options.relPath,
        expectedSha256: options.expectedSha256,
        quarantinePath,
        at: new Date(now()).toISOString(),
      })
    ) {
      return {
        ok: false,
        reason: "record-failed",
        next: options.recoveryCommand,
        mutated: false,
        detail: "failed to persist discard quarantine journal",
      };
    }

    // Move to quarantine WITHOUT replacement: anchored linkSync + unlinkSync (never renameSync).
    try {
      linkSync(anchoredSource, anchoredQuarantine);
    } catch (error) {
      try {
        unlinkSync(journalPath);
      } catch {
        // Ignore cleanup error.
      }
      return reject(
        "failed to link evidence into quarantine (" +
          ((error as NodeJS.ErrnoException).code ?? "error") +
          ")",
      );
    }
    try {
      unlinkSync(anchoredSource);
    } catch (error) {
      // Source could not be unlinked; clean up quarantine link and journal.
      try {
        unlinkSync(anchoredQuarantine);
      } catch {
        // Leave recovery evidence if quarantine unlink also fails.
      }
      try {
        unlinkSync(journalPath);
      } catch {
        // Ignore cleanup error.
      }
      return reject(
        "failed to unlink source after quarantine link (" +
          ((error as NodeJS.ErrnoException).code ?? "error") +
          ")",
      );
    }

    // File is now quarantined (checkout mutated). Hash strictly via anchored quarantine path.
    const actualSha = hashFileAnchored(anchoredQuarantine, monotonic, deadlineMs);
    if (actualSha === options.expectedSha256) {
      try {
        unlinkSync(anchoredQuarantine);
      } catch (error) {
        return {
          ok: false,
          reason: "discard-recovery-required",
          next: options.recoveryCommand,
          mutated: true,
          detail:
            "failed to unlink verified quarantine file (" +
            ((error as NodeJS.ErrnoException).code ?? "error") +
            ")",
          quarantinePath,
          journalPath,
        };
      }
      try {
        unlinkSync(journalPath);
      } catch {
        // Non-fatal cleanup.
      }
      return { ok: true, mutated: true };
    }

    // Digest mismatch (or hash failure/timeout): restore ONLY via anchored
    // linkSync + unlinkSync (NEVER renameSync!). Occupied original (EEXIST) or
    // restore failure retains quarantine & journal -> discard-recovery-required -> H.
    options.beforeRestore?.();
    try {
      linkSync(anchoredQuarantine, anchoredSource);
    } catch (error) {
      return {
        ok: false,
        reason: "discard-recovery-required",
        next: options.recoveryCommand,
        mutated: true,
        detail:
          "digest mismatch restore failed (" +
          ((error as NodeJS.ErrnoException).code ?? "error") +
          "); quarantined copy preserved at " +
          quarantinePath,
        quarantinePath,
        journalPath,
      };
    }
    try {
      unlinkSync(anchoredQuarantine);
    } catch (error) {
      return {
        ok: false,
        reason: "discard-recovery-required",
        next: options.recoveryCommand,
        mutated: true,
        detail:
          "failed to remove quarantine link after restore (" +
          ((error as NodeJS.ErrnoException).code ?? "error") +
          ")",
        quarantinePath,
        journalPath,
      };
    }
    try {
      unlinkSync(journalPath);
    } catch {
      // Non-fatal cleanup.
    }
    return reject("evidence digest did not match confirmation; original file restored", true);
  } finally {
    if (leafDirFd !== undefined && leafDirFd !== targetFd) {
      try {
        closeSync(leafDirFd);
      } catch {
        // Ignore close error.
      }
    }
    if (targetFd !== undefined) {
      try {
        closeSync(targetFd);
      } catch {
        // Ignore close error.
      }
    }
    if (qFd !== undefined) {
      try {
        closeSync(qFd);
      } catch {
        // Ignore close error.
      }
    }
  }
}
