import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

import {
  adminAdmissionKey,
  admissionLockFilename,
  compareAdmissionKeys,
  holdId,
  pathAdmissionKey,
} from "./admission.ts";
import { exported, exportedHashedSet, hashLeaf, statPin, withNeededUntil } from "./export-proof.ts";
import {
  createOptions,
  defaultMinIdleHours,
  type Context,
  type Pass,
  type Options,
} from "./gate.ts";
import { gate as processes } from "./gates/checkout-process.ts";
import { gate as branch, validPolicy } from "./gates/protected-branch.ts";
import { gate as checkout } from "./gates/protected-checkout.ts";
import { gate as publication } from "./gates/publication.ts";
import { gate as trusted } from "./gates/trusted-remote.ts";
import { gitBlobHash } from "./git-index.ts";
import { gitProgram, requireProgram } from "./git-program.ts";
import { inspectGit, inspectionTimeout, outside, outsideBatch } from "./git.ts";
import { emptyIgnoredPolicy, validDisposable } from "./ignored-policy.ts";
import type { InodePin } from "./journal.ts";
import { closeOnExec } from "./lock-dir.ts";
import { mountReadOnly, resolveMountForPath, type Table } from "./mounts.ts";
import { ownershipPass } from "./ownership.ts";
import { matches } from "./pattern.ts";
import {
  ignoredPolicyDigest,
  isWellFormedUtf16,
  readRecoveryRecord,
  type CompactRecoveryRecord,
  type IgnoredEntryMeta,
} from "./recovery-record.ts";
import { pinsEqual } from "./recovery.ts";
import { registrations, type Registration } from "./registrations.ts";
import { hasUserinfo } from "./remote-url.ts";
import { defaultCommitBudgetMs, defaultSealBudgetMs } from "./revalidation.ts";
import {
  parseLsTreeZ,
  readRegularBounded,
  type SealCandidateOptions,
  type SealCandidateResult,
} from "./seal.ts";
import { sanitizeDiagnostic } from "./setup-config.ts";
import { readUserRetireConfig } from "./user-config.ts";

export interface MissingAdminInput extends Pick<
  SealCandidateOptions,
  "candidate" | "admission" | "hold" | "processMount" | "userConfigPath" | "monotonic"
> {
  readonly sealed: Extract<SealCandidateResult, { ok: true }>;
  readonly repairCommand: string;
  readonly verifyBudgetMs?: number;
  readonly commitBudgetMs?: number;
}
export type MissingAdminResult =
  | { ok: true }
  | { ok: false; reason: "recovery-required" | "remove-failed"; next: string };

type Proof = Required<
  Pick<
    CompactRecoveryRecord,
    | "admissionHoldId"
    | "checksAttested"
    | "ignoredEntryMeta"
    | "normalizedBlobs"
    | "headOid"
    | "pins"
    | "pointers"
    | "branch"
    | "sparseConfig"
  >
>;

function requireProof(condition: boolean): asserts condition {
  if (!condition) throw new Error("Incomplete missing-admin proof");
}

function readProof({ sealed, candidate }: MissingAdminInput): Proof {
  const { payload, dispatchRecord } = sealed;
  const { cwd: common, canonicalTarget: target, canonicalAdmin: admin } = payload;
  requireProof(
    sealed.recoveryRecordDigest.length === 64 &&
      candidate.decision.verdict === "pass" &&
      candidate.target === target &&
      candidate.admin === admin &&
      candidate.context.common === common,
  );
  const result = readRecoveryRecord({
    path: sealed.recoveryRecordPath,
    expectedDigest: sealed.recoveryRecordDigest,
    expectedAttemptId: payload.attemptId,
    expectedTargetBytes: Buffer.from(target),
    expectedCommonBytes: Buffer.from(common),
  });
  requireProof(result.ok);
  const r = result.record;
  requireProof(
    r.prunedDisposable.length === 0 &&
      r.admissionHoldId !== undefined &&
      r.checksAttested !== undefined &&
      r.ignoredEntryMeta !== undefined &&
      r.normalizedBlobs !== undefined &&
      r.ignoredPolicyDigest === ignoredPolicyDigest(candidate.context.options.ignored),
  );
  requireProof(
    r.attemptId === dispatchRecord.attemptId &&
      r.headOid === payload.headOid &&
      r.headOid === candidate.entry.head &&
      r.branch === payload.branch &&
      r.branch === candidate.entry.branch &&
      r.canonicalAdminHex === Buffer.from(admin).toString("hex") &&
      r.rawTargetHex === Buffer.from(candidate.entry.raw, "latin1").toString("hex") &&
      pinsEqual(r.pins, dispatchRecord.pins),
  );
  return {
    admissionHoldId: r.admissionHoldId,
    checksAttested: r.checksAttested,
    ignoredEntryMeta: r.ignoredEntryMeta,
    normalizedBlobs: r.normalizedBlobs,
    headOid: r.headOid,
    pins: r.pins,
    pointers: r.pointers,
    branch: r.branch,
    sparseConfig: r.sparseConfig,
  };
}

function safeRepairCommand(command: string): string {
  if (!isWellFormedUtf16(command) || hasUserinfo(command)) return "swarmready help worktree";
  if (hasUserinfo(stripVTControlCharacters(command))) return "swarmready help worktree";
  const cleaned = sanitizeDiagnostic(command);
  return cleaned !== "" && !hasUserinfo(cleaned) ? cleaned : "swarmready help worktree";
}

export function parentRemovable(parent: BigIntStats, euid: bigint): boolean {
  if (!parent.isDirectory()) return false;
  if (parent.uid === euid) return (parent.mode & 0o700n) === 0o700n;
  return parent.uid === 0n && (parent.mode & 0o1003n) === 0o1003n;
}

export async function sameAdmission(
  { admission, hold }: Pick<MissingAdminInput, "admission" | "hold">,
  common: string,
  target: string,
  admin: string,
  id: string,
): Promise<boolean> {
  if (holdId(hold) !== id || !(await admission.verifyHeld(hold)) || holdId(hold) !== id)
    return false;
  const expected = [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)];
  const paths = admission.lockPaths(hold),
    fds = admission.mutatorFds(hold);
  // verifyHeld checks inode continuity. Only a live kernel WRITE flock proves exclusivity.
  return (
    hold.keys.length === 2 &&
    paths.length === 2 &&
    fds.length === 2 &&
    expected.every((key, i) => {
      const actual = hold.keys[i],
        path = paths[i],
        fd = fds[i];
      if (
        actual === undefined ||
        compareAdmissionKeys(actual, key) !== 0 ||
        path === undefined ||
        basename(path) !== admissionLockFilename(key) ||
        fd === undefined ||
        !Number.isInteger(fd) ||
        fd < 0
      ) {
        return false;
      }
      try {
        return /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+/mu.test(
          readFileSync("/proc/self/fdinfo/" + fd, "latin1"),
        );
      } catch {
        return false;
      }
    })
  );
}

function checkMounts(input: MissingAdminInput, table: Table) {
  const { canonicalTarget: target, canonicalAdmin: admin } = input.sealed.payload;
  const provider = input.processMount;
  requireProof(
    provider.diffDetailed(input.sealed.finalMountTable, table, { target, admin }).status ===
      "unchanged" &&
      provider.checkNestedMounts(table, target, admin) === undefined &&
      !mountReadOnly(table, target),
  );
  for (const base of ["/proc/self/", "/proc/" + process.pid + "/"]) {
    for (const dir of ["fd", "fdinfo"]) {
      const path = base + dir;
      requireProof(
        resolveMountForPath(table, path)?.type === "proc" &&
          !table.some((m) => m.point.startsWith(path + "/")),
      );
    }
  }
  requireProof(
    resolveMountForPath(table, target)?.id === resolveMountForPath(table, dirname(target))?.id,
  );
}

function absent(path: string) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

async function unregistered(ctx: Context, target: string, admin: string) {
  requireProof(absent(admin));
  const entries = registrations(
    await ctx.git(ctx.common, ["worktree", "list", "--porcelain", "-z"]),
  );
  for (const entry of entries) {
    requireProof(
      entry.valid &&
        entry.raw !== ctx.entry.raw &&
        entry.path !== target &&
        !entry.path.startsWith(target + "/"),
    );
  }
  const paths = await outsideBatch(
    "paths",
    entries.map((e) => e.path),
  );
  for (const canonical of paths) {
    requireProof(canonical !== null && canonical !== target && !canonical.startsWith(target + "/"));
  }
}

class BlockingContainer extends Error {}

async function liveContext(
  input: MissingAdminInput,
  proof: Proof,
  clock: () => number,
  deadline: number,
) {
  requireProof(clock() < deadline);
  const { cwd: common, canonicalTarget: target, canonicalAdmin: admin } = input.sealed.payload;
  const program = requireProgram(gitProgram());
  const options = input.candidate.context.options;
  const base = input.candidate.context;
  const pref = await readUserRetireConfig({
    ...(input.userConfigPath === undefined ? {} : { configPath: input.userConfigPath }),
    excludedRoots: [target, admin, common],
  });
  requireProof(
    clock() < deadline &&
      pref.status === "ok" &&
      (options.automatic !== true || pref.autoRetireEnabled === true),
  );
  const liveOptions = createOptions(options);
  liveOptions.optOutLabels = [...new Set([...(options.optOutLabels ?? []), ...pref.optOutLabels])];
  const containersConfig: "default" | "none" =
    pref.containers === "none" && options.containersConfig === "none" ? "none" : "default";
  liveOptions.containersConfig = containersConfig;

  function context(entry: Registration, adminDir: string, policy: Options): Context {
    return {
      admin: adminDir,
      treeConfig: undefined,
      ownership: base.ownership,
      processes: base.processes,
      entry,
      options: policy,
      common,
      git: (_cwd, args) => {
        const remaining = Math.floor(deadline - clock());
        requireProof(remaining > 0);
        return inspectGit(
          program,
          common,
          ["--git-dir=" + common, ...args],
          undefined,
          Math.min(inspectionTimeout, remaining),
        );
      },
      program,
      target,
      sharedTarget: base.sharedTarget,
      candidate: base.candidate,
      identityNext: base.identityNext,
      registeredPaths: base.registeredPaths,
      gitRepo: base.gitRepo,
      retry: base.retry,
      processScanAllowsSecondary: undefined,
      forgeObservation: undefined,
      processScanObservedAt: undefined,
      mountTable: undefined,
      containerInspection: undefined,
      evidenceFiles: undefined,
      ignoredEntries: undefined,
      prunedDisposable: undefined,
      sparseSkipWorktree: undefined,
    };
  }
  const ctx = context(input.candidate.entry, admin, liveOptions);
  await unregistered(ctx, target, admin);
  requireProof(clock() < deadline);
  const pass: Pass = { candidates: [ctx] };
  requireProof(
    !ctx.sharedTarget &&
      (await validPolicy(liveOptions, ctx.git)) &&
      !(await branch.check(ctx, pass)) &&
      !(await checkout.check(ctx, pass)) &&
      clock() < deadline,
  );
  if (proof.branch !== null) {
    const current = await ctx.git(common, [
      "show-ref",
      "--verify",
      "--hash",
      "refs/heads/" + proof.branch,
    ]);
    requireProof(current.toString().trim() === proof.headOid && clock() < deadline);
  }
  requireProof(!(await publication.check(ctx, pass)) && clock() < deadline);
  // Reuse the configured remote reachability check. Treat each sealed
  // per-worktree OID as a detached tip, with only the common Git directory live.
  const tips = new Set(proof.checksAttested.worktreeRefOids);
  if (proof.branch === null) tips.add(proof.headOid);
  const remoteOptions = createOptions(liveOptions);
  remoteOptions.repo = common;
  const remainingRemote = Math.floor(deadline - clock());
  requireProof(remainingRemote > 0);
  remoteOptions.lookupTimeoutMs = Math.min(liveOptions.lookupTimeoutMs ?? 15000, remainingRemote);
  const candidates = [...tips].map((head) =>
    context(
      {
        raw: ctx.entry.raw,
        path: common,
        branch: null,
        head,
        primary: false,
        pathValid: true,
        valid: true,
        locked: false,
        prunable: false,
        id: ctx.entry.id,
      },
      common,
      remoteOptions,
    ),
  );
  const remotePass: Pass = { candidates };
  for (const tip of candidates) {
    requireProof(clock() < deadline && !(await trusted.check(tip, remotePass)));
  }
  requireProof(clock() < deadline);
  ctx.ownership = await ownershipPass(liveOptions, proof.headOid.length, liveOptions.stallWitness);
  requireProof(clock() < deadline);
  await checkProcesses(input, ctx, clock, deadline);
  return ctx;
}

async function checkProcesses(
  input: MissingAdminInput,
  ctx: Context,
  clock: () => number,
  deadline: number,
) {
  const { canonicalTarget: target, canonicalAdmin: admin } = input.sealed.payload;
  const liveOptions = ctx.options;
  requireProof(clock() < deadline);
  const scan = await input.processMount.scanBatchWithSnapshot(
    [{ target, admin }],
    liveOptions.processAllowlist,
    { containersConfig: liveOptions.containersConfig ?? "default" },
  );
  requireProof(clock() < deadline && scan.mountTable !== undefined);
  checkMounts(input, scan.mountTable);
  ctx.processes = () => Promise.resolve(scan.view);
  const decision = await processes.check(ctx, { candidates: [ctx] });
  if (decision?.reason === "container-mount") {
    // Preserve the recovery command and append only the mount evidence.
    const comment = decision.next.indexOf(" # ");
    if (comment >= 0) throw new BlockingContainer(decision.next.slice(comment));
  }
  if (input.processMount.hasMountExceptions === true)
    requireProof(scan.view.match !== undefined && scan.view.partial === false);
  requireProof(!decision && clock() < deadline);
}

function checkIgnored(ctx: Context, proof: Proof) {
  const policy = ctx.options.ignored ?? emptyIgnoredPolicy();
  requireProof(policy.disposable?.every(validDisposable) !== false);
  const ignored = new Map<string, IgnoredEntryMeta>();
  let unknown = 0;
  for (const item of proof.ignoredEntryMeta) {
    const { relPath, classification } = item;
    requireProof(!ignored.has(relPath));
    const match = (pattern: string) => matches(pattern, relPath);
    const disposable = policy.disposable?.some(match) === true,
      copied = policy.copiedConfig?.some(match) === true,
      evidence = policy.evidence?.some(match) === true;
    requireProof(!(disposable && copied) && !(evidence && (disposable || copied)));
    requireProof(
      classification ===
        (evidence ? "evidence" : disposable ? "disposable" : copied ? "copied-config" : "unknown"),
    );
    if (classification === "unknown") {
      unknown += item.size;
      requireProof(
        policy.unknownBytes !== undefined &&
          Number.isSafeInteger(policy.unknownBytes) &&
          unknown <= policy.unknownBytes,
      );
    }
    ignored.set(relPath, item);
  }
  return ignored;
}

function pinned(st: BigIntStats, pin: InodePin) {
  return (
    String(st.dev) === pin.dev &&
    String(st.ino) === pin.ino &&
    String(st.birthtimeNs) === pin.birthtimeNs
  );
}
export const dirFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec;
export function fdPath(fd: number): string {
  return "/proc/self/fd/" + fd;
}
export function snapshot(st: BigIntStats): string {
  return [
    String(st.dev),
    String(st.ino),
    String(st.mode),
    String(st.uid),
    String(st.nlink),
    String(st.size),
    String(st.ctimeNs),
    String(st.mtimeNs),
  ].join("/");
}
export function unchanged(a: BigIntStats, b: BigIntStats): boolean {
  return snapshot(a) === snapshot(b);
}

function verifyMeta(st: BigIntStats, item: IgnoredEntryMeta) {
  requireProof(
    (item.kind === "file" ? st.isFile() && st.nlink === 1n : st.isSymbolicLink()) &&
      st.size === BigInt(item.size) &&
      Number(st.mode & 0o7777n) === item.mode &&
      String(st.dev) === item.dev &&
      String(st.ino) === item.ino &&
      String(st.mtimeNs) === item.mtimeNs &&
      String(st.ctimeNs) === item.ctimeNs,
  );
}

export interface VerifiedTree {
  readonly targetFd: number;
  readonly parentFd: number;
  readonly root: BigIntStats;
  readonly entries: Map<string, string>;
  readonly clock: () => number;
  readonly verifyDeadline: number;
  readonly commitDeadline: number;
  readonly euid: bigint;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function verifyTree(
  input: MissingAdminInput,
  ctx: Context,
  proof: Proof,
  targetFd: number,
  root: BigIntStats,
  clock: () => number,
  verifyDeadline: number,
  euid: bigint,
) {
  const { canonicalTarget: target, canonicalAdmin: admin } = input.sealed.payload;
  const manifest = parseLsTreeZ(await ctx.git(ctx.common, ["ls-tree", "-r", "-z", proof.headOid]));
  requireProof(manifest.ok);
  const tracked = manifest.entries;
  const ignored = checkIgnored(ctx, proof);
  for (const path of ignored.keys()) requireProof(!tracked.has(path));
  for (const path of proof.sparseConfig.skipWorktree)
    requireProof(proof.sparseConfig.enabled && tracked.delete(path));
  for (const path of Object.keys(proof.normalizedBlobs)) requireProof(tracked.has(path));
  const dirs = new Set<string>();
  for (const path of [...tracked.keys(), ...ignored.keys()]) {
    const parts = path.split("/");
    requireProof(parts.every((p) => p !== "" && p !== "." && p !== ".." && p !== ".git"));
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  const entries = new Map<string, string>();
  const deadline = Math.min(verifyDeadline, clock() + (ctx.options.walkBudgetMs ?? 1000));
  const now = ctx.options.now ?? Date.now;
  const cutoff = now() - (ctx.options.minIdleHours ?? defaultMinIdleHours) * 3600000;

  const members: { path: string; bytes: number; sha256: string }[] = [];
  const expected = new Set<string>();
  let total = 0;
  async function walk(fd: number, prefix: string, dir: BigIntStats) {
    requireProof(
      Number(dir.mtimeNs) / 1e6 <= cutoff && dir.uid === euid && (dir.mode & 0o700n) === 0o700n,
    );
    const sticky = (dir.mode & 0o1000n) !== 0n;
    const names = readdirSync(fdPath(fd), { encoding: "buffer" }).map((b) => utf8.decode(b));
    requireProof(
      !(
        names.includes("HEAD") &&
        names.includes("objects") &&
        (names.includes("config") || names.includes("refs"))
      ),
    );
    for (const name of names) {
      requireProof(clock() < deadline);
      const rel = prefix + name,
        path = fdPath(fd) + "/" + name;
      const st = lstatSync(path, { bigint: true });
      requireProof(
        st.dev === root.dev &&
          Number(st.mtimeNs) / 1e6 <= cutoff &&
          (!sticky || st.uid === euid) &&
          (!st.isFile() || st.nlink === 1n) &&
          (name !== ".git" || prefix === ""),
      );
      entries.set(rel, snapshot(st));
      if (st.isDirectory()) {
        requireProof(dirs.delete(rel));
        const child = openSync(path, dirFlags);
        try {
          requireProof(unchanged(st, fstatSync(child, { bigint: true })));
          await walk(child, rel + "/", st);
        } finally {
          closeSync(child);
        }
      } else if (rel === ".git") {
        requireProof(st.isFile() && st.nlink === 1n);
        const data = readRegularBounded(path, 8192, clock, deadline);
        requireProof(data.ok && unchanged(st, data.stat) && pinned(data.stat, proof.pins.gitFile));
        const text = utf8.decode(data.data).trim();
        requireProof(
          text === proof.pointers.gitFile &&
            text.startsWith("gitdir: ") &&
            resolve(target, text.slice(8)) === admin,
        );
      } else {
        const item = ignored.get(rel);
        if (item) {
          verifyMeta(st, item);
          ignored.delete(rel);
          if (item.classification === "evidence") {
            const policy = ctx.options.proof;
            requireProof(policy !== undefined && st.isFile());
            if (policy.mode === "set") {
              total += item.size;
              requireProof(
                st.nlink === 1n &&
                  total <= (policy.set?.maxBytes ?? 256 * 1024 * 1024) &&
                  members.length < (policy.set?.maxEntries ?? 10000),
              );
              const sha256 = hashLeaf(path, item.size, statPin(st), () => clock() >= deadline);
              requireProof(sha256 !== undefined);
              members.push({ path: rel, bytes: item.size, sha256 });
              if (item.proofRef?.startsWith("set:") === true) {
                const digest = /^set:v1:([a-f0-9]{64}):[a-zA-Z0-9._-]+$/u.exec(item.proofRef)?.[1];
                requireProof(digest !== undefined);
                expected.add(digest);
              }
            } else {
              requireProof(item.proofRef?.startsWith("set:") !== true);
              // Digest only the fd-relative leaf. Preserve the canonical identity for
              // evidence lookup and exclude both original roots from the store.
              const storeRoot = await outside("real", policy.root);
              requireProof(storeRoot !== target && !storeRoot.startsWith(target + "/"));
              requireProof(
                await exported(
                  {
                    ...withNeededUntil(policy, now() + defaultCommitBudgetMs),
                    root: storeRoot,
                    store: {
                      findRefs: (filter, timeoutMs) =>
                        policy.store.findRefs(
                          {
                            worktree: target,
                            path: rel,
                            ...(filter.sha256 === undefined ? {} : { sha256: filter.sha256 }),
                          },
                          timeoutMs,
                        ),
                      verifyRef: (ref, timeoutMs) => policy.store.verifyRef(ref, timeoutMs),
                    },
                  },
                  fdPath(fd),
                  name,
                  item.size,
                  admin,
                  () => clock() >= deadline,
                  () => deadline - clock(),
                ),
              );
            }
          }
        } else {
          const blob = tracked.get(rel);
          requireProof(blob !== undefined && tracked.delete(rel));
          let bytes: Buffer;
          if (blob.mode === 0o120000) {
            requireProof(st.isSymbolicLink());
            bytes = readlinkSync(path, { encoding: "buffer" });
          } else {
            requireProof(
              st.isFile() &&
                st.nlink === 1n &&
                (blob.mode === 0o100755 ? (st.mode & 0o100n) !== 0n : (st.mode & 0o111n) === 0n),
            );
            const read = readRegularBounded(path, 16 * 1024 * 1024, clock, deadline);
            requireProof(read.ok && unchanged(st, read.stat));
            bytes = read.data;
          }
          requireProof(
            gitBlobHash(bytes, proof.headOid.length === 40 ? "sha1" : "sha256") === blob.oid ||
              (Object.hasOwn(proof.normalizedBlobs, rel) &&
                createHash("sha256").update(bytes).digest("hex") === proof.normalizedBlobs[rel]),
          );
        }
      }
      requireProof(unchanged(st, lstatSync(path, { bigint: true })));
    }
    requireProof(unchanged(dir, fstatSync(fd, { bigint: true })) && clock() < deadline);
  }
  await walk(targetFd, "", root);
  requireProof(entries.has(".git") && tracked.size === 0 && ignored.size === 0 && dirs.size === 0);
  if (members.length) {
    const policy = ctx.options.proof;
    requireProof(policy?.mode === "set");
    const result = await exportedHashedSet(
      withNeededUntil(policy, now() + defaultCommitBudgetMs),
      target,
      members,
      admin,
      () => clock() >= deadline,
      () => deadline - clock(),
    );
    requireProof(
      result.ok && clock() < deadline && [...expected].every((d) => d === result.setDigest),
    );
  }
  return entries;
}

// Keep both descriptors scoped to one invocation, including the synchronous
// removal callback. A successful dry verification cannot be replayed.
export async function verifyMissingAdmin(
  input: MissingAdminInput,
  prepare?: (tree: VerifiedTree) => () => void,
): Promise<MissingAdminResult> {
  const { sealed, repairCommand } = input;
  const { cwd: common, canonicalTarget: target, canonicalAdmin: admin } = sealed.payload;
  let removing = false;
  try {
    const clock =
      input.monotonic ?? input.candidate.context.options.monotonic ?? (() => performance.now());
    const verifyBudgetMs = input.verifyBudgetMs ?? defaultSealBudgetMs;
    const commitBudgetMs = input.commitBudgetMs ?? defaultCommitBudgetMs;
    requireProof(
      Number.isFinite(verifyBudgetMs) &&
        verifyBudgetMs > 0 &&
        Number.isFinite(commitBudgetMs) &&
        commitBudgetMs > 0,
    );
    const start = clock();
    const verifyDeadline = start + verifyBudgetMs;
    const commitDeadline = start + commitBudgetMs;
    const rawEuid = process.geteuid?.();
    requireProof(rawEuid !== undefined);
    const euid = BigInt(rawEuid);

    const proof = readProof(input);
    const mounts = () => checkMounts(input, input.processMount.readMountSnapshot());
    const held = () =>
      sameAdmission(
        { admission: input.admission, hold: input.hold },
        common,
        target,
        admin,
        proof.admissionHoldId,
      );
    mounts();
    requireProof(await held());
    const ctx = await liveContext(input, proof, clock, verifyDeadline);
    requireProof(clock() < verifyDeadline && (await held()));
    mounts();
    const parentFd = openSync(dirname(target), dirFlags);
    try {
      const parentStat = fstatSync(parentFd, { bigint: true });
      requireProof(
        parentRemovable(parentStat, euid) && readlinkSync(fdPath(parentFd)) === dirname(target),
      );
      const targetFd = openSync(fdPath(parentFd) + "/" + basename(target), dirFlags);
      try {
        const root = fstatSync(targetFd, { bigint: true });
        const mountId = /^mnt_id:\s+(\d+)$/mu.exec(
          readFileSync("/proc/self/fdinfo/" + targetFd, "latin1"),
        )?.[1];
        requireProof(
          mountId !== undefined &&
            mountId === resolveMountForPath(sealed.finalMountTable, target)?.id,
        );
        requireProof(pinned(root, proof.pins.target) && readlinkSync(fdPath(targetFd)) === target);
        const entries = await verifyTree(
          input,
          ctx,
          proof,
          targetFd,
          root,
          clock,
          verifyDeadline,
          euid,
        );
        requireProof(clock() < verifyDeadline);
        await unregistered(ctx, target, admin);
        mounts();
        // Complete the read-only removal preflight before the final lock/mount bracket.
        const remove = prepare?.({
          targetFd,
          parentFd,
          root,
          entries,
          clock,
          verifyDeadline,
          commitDeadline,
          euid,
        });
        if (remove !== undefined && input.processMount.hasMountExceptions === true)
          await checkProcesses(input, ctx, clock, Math.min(verifyDeadline, commitDeadline));
        readProof(input);
        requireProof(
          absent(admin) &&
            parentRemovable(fstatSync(parentFd, { bigint: true }), euid) &&
            readlinkSync(fdPath(parentFd)) === dirname(target) &&
            unchanged(root, lstatSync(target, { bigint: true })) &&
            readlinkSync(fdPath(targetFd)) === target,
        );
        requireProof(
          ctx.ownership.check({
            entry: ctx.entry,
            target,
            admin,
            targetPin: proof.pins.target,
            gitFilePin: proof.pins.gitFile,
          }) === "clear",
        );
        const obs = ctx.forgeObservation;
        if (proof.branch !== null) {
          const now = ctx.options.forge?.now();
          requireProof(
            obs !== undefined &&
              now !== undefined &&
              now >= obs.observedAt &&
              now < obs.expiresAt &&
              now - obs.observedAt <= obs.maxAgeMs,
          );
        }
        requireProof(await held());
        mounts();
        requireProof(absent(admin) && clock() < verifyDeadline && clock() < commitDeadline);
        if (remove) {
          removing = true;
          remove();
        }
        return { ok: true };
      } finally {
        closeSync(targetFd);
      }
    } finally {
      closeSync(parentFd);
    }
  } catch (error) {
    return {
      ok: false,
      reason: removing ? "remove-failed" : "recovery-required",
      next:
        safeRepairCommand(repairCommand) +
        (error instanceof BlockingContainer &&
        safeRepairCommand(error.message) === error.message.trim()
          ? error.message
          : ""),
    };
  }
}
