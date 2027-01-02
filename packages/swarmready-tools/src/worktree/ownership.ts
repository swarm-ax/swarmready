import { resolve } from "node:path";

import { isTimestamp } from "../shared/files.ts";
import { shellQuote } from "../shared/output.ts";
import type { ResolvedPull } from "./forge.ts";
import type { Options, Context } from "./gate.ts";
import { requireProgram, resolveProgram } from "./git-program.ts";
import { adapter, outside, outsideBatch } from "./git.ts";
import type { CheckoutPins, InodePin } from "./journal.ts";
import type { StallWitnessProvider } from "./platform.ts";
import { configWitnessScope } from "./stall-witness.ts";

const ROOT_KEYS = [
  "repo",
  "observed_at",
  "valid_until",
  "complete",
  "sources",
  "claims",
  "unclaimed",
  "require_clear_pin",
];
const PR_KEYS = ["forge", "repo", "id", "head_sha"];
const PIN_KEYS = ["target", "git_file", "admin"];
const INODE_PIN_KEYS = ["dev", "ino", "birthtime_ns"];
const NON_NEG_INT = /^(?:0|[1-9][0-9]*)$/u;
const POS_INT = /^[1-9][0-9]*$/u;
const PATH_BATCH_BYTES = 64 * 1024;
type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    !value.includes("\0") &&
    !value.includes("\n") &&
    !value.includes("\r")
  );
}
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
async function read(
  path: string,
  onOutside?: (op: string, count: number) => void,
): Promise<unknown> {
  if (onOutside !== undefined) onOutside("record", 1);
  return JSON.parse(await outside("record", path)) as unknown;
}
interface PinSpec {
  dev: string;
  ino: string;
  birthtime_ns: string;
}
interface CheckoutPinSpec {
  target?: PinSpec;
  git_file?: PinSpec;
  admin?: PinSpec;
}
interface Claim {
  owner_ref: string;
  state: "active" | "unknown" | "clear";
  path?: string;
  admin_dir?: string;
  branch?: string;
  pr?: { forge: string; repo: string; id: string | number; head_sha?: string };
  checkout_pin?: CheckoutPinSpec;
}
function validInodePin(value: unknown): value is PinSpec {
  if (!record(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== INODE_PIN_KEYS.length || !keys.every((key) => INODE_PIN_KEYS.includes(key)))
    return false;
  return (
    typeof value.dev === "string" &&
    NON_NEG_INT.test(value.dev) &&
    typeof value.ino === "string" &&
    NON_NEG_INT.test(value.ino) &&
    typeof value.birthtime_ns === "string" &&
    POS_INT.test(value.birthtime_ns)
  );
}
function validCheckoutPin(value: unknown, selector: string): value is CheckoutPinSpec {
  if (!record(value) || !Object.keys(value).every((key) => PIN_KEYS.includes(key))) return false;
  if (value.target !== undefined && !validInodePin(value.target)) return false;
  if (value.git_file !== undefined && !validInodePin(value.git_file)) return false;
  if (value.admin !== undefined && !validInodePin(value.admin)) return false;
  if (selector === "path") return value.target !== undefined && value.git_file !== undefined;
  if (selector === "admin_dir") return value.admin !== undefined;
  return false;
}
function matchPin(expected: PinSpec, live: InodePin | undefined): "match" | "mismatch" | "missing" {
  if (live === undefined || live.birthtimeNs === "0" || !POS_INT.test(live.birthtimeNs))
    return "missing";
  return expected.dev === live.dev &&
    expected.ino === live.ino &&
    expected.birthtime_ns === live.birthtimeNs
    ? "match"
    : "mismatch";
}
function matchCheckoutPin(
  expected: CheckoutPinSpec,
  pins: CheckoutPins | undefined,
  targetPin: InodePin | undefined,
  gitFilePin: InodePin | undefined,
): "match" | "mismatch" | "missing" {
  const liveTarget = pins !== undefined ? pins.target : targetPin;
  const liveGitFile = pins !== undefined ? pins.gitFile : gitFilePin;
  const liveAdmin = pins !== undefined ? pins.admin : undefined;
  let mismatch = false;
  if (expected.target !== undefined) {
    const res = matchPin(expected.target, liveTarget);
    if (res === "missing") return "missing";
    if (res === "mismatch") mismatch = true;
  }
  if (expected.git_file !== undefined) {
    const res = matchPin(expected.git_file, liveGitFile);
    if (res === "missing") return "missing";
    if (res === "mismatch") mismatch = true;
  }
  if (expected.admin !== undefined) {
    const res = matchPin(expected.admin, liveAdmin);
    if (res === "missing") return "missing";
    if (res === "mismatch") mismatch = true;
  }
  return mismatch ? "mismatch" : "match";
}
function chunkPaths(paths: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let bytes = 2;
  for (const path of paths) {
    const encoded = Buffer.byteLength(JSON.stringify(path), "utf8");
    const added = encoded + (chunk.length > 0 ? 1 : 0);
    if (chunk.length > 0 && bytes + added > PATH_BATCH_BYTES) {
      chunks.push(chunk);
      chunk = [path];
      bytes = 2 + encoded;
    } else {
      chunk.push(path);
      bytes += added;
    }
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}
function pushClaim(index: Map<string, Claim[]>, key: string, claim: Claim): void {
  const list = index.get(key);
  if (list === undefined) index.set(key, [claim]);
  else list.push(claim);
}
function validClaimSyntax(value: unknown, length: number): value is Claim {
  if (
    !record(value) ||
    !text(value.owner_ref) ||
    !["active", "unknown", "clear"].some((state) => state === value.state)
  )
    return false;
  const keys = Object.keys(value).filter(
    (key) => key !== "state" && key !== "owner_ref" && key !== "checkout_pin",
  );
  if (keys.length !== 1) return false;
  const [key] = keys;
  if (key === undefined) return false;
  if (value.checkout_pin !== undefined && !validCheckoutPin(value.checkout_pin, key)) return false;
  if (key === "path" || key === "admin_dir") {
    const fsPath = value[key];
    return text(fsPath) && Buffer.byteLength(JSON.stringify([fsPath]), "utf8") <= PATH_BATCH_BYTES;
  }
  if (key === "branch") {
    if (!text(value.branch) || !value.branch.startsWith("refs/heads/")) return false;
    const ref = value.branch;
    // Full refs follow Git check-ref-format (without --branch shorthand expansion).
    return (
      !ref.endsWith(".") &&
      !ref.includes("..") &&
      !ref.includes("@{") &&
      !/[ ~^:?*[\\]/u.test(ref) &&
      !Array.from(ref).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
      ref
        .split("/")
        .every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"))
    );
  }
  const { pr } = value;
  return (
    key === "pr" &&
    record(pr) &&
    Object.keys(pr).every((name) => PR_KEYS.includes(name)) &&
    text(pr.forge) &&
    text(pr.repo) &&
    (text(pr.id) || positive(pr.id)) &&
    (pr.head_sha === undefined ||
      (text(pr.head_sha) &&
        (length === 40 || length === 64) &&
        pr.head_sha.length === length &&
        /^[0-9a-f]+$/iu.test(pr.head_sha)))
  );
}

async function validate(
  data: unknown,
  repo: string,
  required: string[],
  length: number,
  realPaths: (paths: string[]) => Promise<(string | null)[]>,
) {
  if (
    !record(data) ||
    !Object.keys(data).every((key) => ROOT_KEYS.includes(key)) ||
    (data.unclaimed !== undefined && data.unclaimed !== "clear" && data.unclaimed !== "unknown") ||
    (data.require_clear_pin !== undefined && typeof data.require_clear_pin !== "boolean") ||
    data.repo !== repo ||
    data.complete !== true ||
    !Array.isArray(data.sources) ||
    !Array.isArray(data.claims) ||
    !isTimestamp(data.observed_at) ||
    !isTimestamp(data.valid_until)
  )
    return;
  const ids = new Set<string>();
  for (const source of data.sources) {
    if (
      !record(source) ||
      Object.keys(source).length !== 2 ||
      !text(source.id) ||
      ids.has(source.id) ||
      source.status !== "ok"
    )
      return;
    ids.add(source.id);
  }
  if (!required.every((id) => ids.has(id))) return;
  const unclaimed: "clear" | "unknown" = data.unclaimed === "unknown" ? "unknown" : "clear";
  const requireClearPin = data.require_clear_pin === true;
  const claims: Claim[] = [];
  const seenPaths = new Set<string>();
  const uniquePaths: string[] = [];
  for (const claim of data.claims) {
    if (!validClaimSyntax(claim, length)) return;
    // Open world: only a physical checkout identity can grant clearance.
    if (
      unclaimed === "unknown" &&
      claim.state === "clear" &&
      (claim.branch !== undefined || claim.pr !== undefined)
    )
      return;
    if (requireClearPin && claim.state === "clear" && claim.checkout_pin === undefined) return;
    claims.push(claim);
    const fsPath = claim.path ?? claim.admin_dir;
    if (fsPath !== undefined && !seenPaths.has(fsPath)) {
      seenPaths.add(fsPath);
      uniquePaths.push(fsPath);
    }
  }
  for (const chunk of chunkPaths(uniquePaths)) {
    const resolved = await realPaths(chunk);
    for (let i = 0; i < chunk.length; i++) {
      if (resolved[i] !== chunk[i]) return;
    }
  }
  return {
    claims,
    observed: Date.parse(data.observed_at),
    until: Date.parse(data.valid_until),
    unclaimed,
  };
}

type OwnershipState = "active" | "unknown" | "clear";
type Inspected = Pick<Context, "entry" | "target"> & {
  admin: string | undefined;
  pins?: CheckoutPins | undefined;
  targetPin?: InodePin | undefined;
  gitFilePin?: InodePin | undefined;
};

export type OwnershipTimeoutStage =
  | "ownership-adapter"
  | "ownership-realpath"
  | "ownership-pr-lookup";

export interface OwnershipBudgetInfo {
  readonly mode: "none" | "file" | "command" | "unknown";
  readonly timeoutMs?: number;
  readonly hasPendingPrs?: boolean;
  readonly pendingPrCount?: number;
  readonly lastStage?: OwnershipTimeoutStage;
  readonly timedOutStage?: OwnershipTimeoutStage;
}

export interface Ownership {
  mode: "none" | "snapshot" | "unknown";
  next: string;
  check(context: Inspected): OwnershipState;
  // One flat shape for every outcome keeps scriptc narrowing safe.
  inspect(context: Inspected): { readonly state: OwnershipState; readonly next: string };
  budget?: OwnershipBudgetInfo;
}

export async function ownershipPass(
  options: Options,
  length: number,
  witness?: StallWitnessProvider,
  repoScope?: string,
): Promise<Ownership> {
  const { ownership, onOutside } = options;
  if (ownership === "none")
    return {
      mode: "none",
      next: "",
      check: () => "clear",
      inspect: () => ({ state: "clear", next: "" }),
      budget: { mode: "none" },
    };
  const clockMono = options.monotonic;
  const deadline = options.deadlineMs;
  let sourceMode: "file" | "command" | "unknown" = "unknown";
  let sourceTimeoutMs: number | undefined;
  let hasPendingPrs = false;
  let pendingPrCount = 0;
  let lastStage: OwnershipTimeoutStage = "ownership-adapter";
  let timedOutStage: OwnershipTimeoutStage | undefined;
  const noteDeadline = (stage: OwnershipTimeoutStage) => {
    if (
      timedOutStage === undefined &&
      clockMono !== undefined &&
      deadline !== undefined &&
      clockMono() >= deadline
    )
      timedOutStage = stage;
  };
  const buildBudget = (): OwnershipBudgetInfo => ({
    mode: sourceMode,
    ...(sourceTimeoutMs === undefined ? {} : { timeoutMs: sourceTimeoutMs }),
    ...(hasPendingPrs ? { hasPendingPrs: true } : {}),
    ...(pendingPrCount > 0 ? { pendingPrCount } : {}),
    lastStage,
    ...(timedOutStage === undefined ? {} : { timedOutStage }),
  });
  let next = "swarmready help worktree";
  const unknown = (): Ownership => ({
    mode: "unknown",
    next,
    check: () => "unknown",
    inspect: () => ({ state: "unknown", next }),
    budget: buildBudget(),
  });
  if (ownership === undefined) return unknown();
  const claimScope = repoScope ?? configWitnessScope(ownership);
  const readConfig = (path: string) =>
    witness === undefined
      ? read(path, onOutside)
      : witness.wrapHelper(configWitnessScope(path), () => read(path, onOutside));
  const resolveClaimPaths = (paths: string[]) => {
    if (onOutside !== undefined) onOutside("paths", paths.length);
    return witness === undefined
      ? outsideBatch("paths", paths)
      : witness.wrapHelper(claimScope, () => outsideBatch("paths", paths));
  };
  const resolveAdapter = (commandName: string) => {
    const scope = commandName.includes("/") ? configWitnessScope(commandName) : claimScope;
    return witness === undefined
      ? resolveProgram(commandName)
      : witness.wrapHelper(scope, () => resolveProgram(commandName));
  };
  try {
    next = "cat " + shellQuote(ownership);
    lastStage = "ownership-adapter";
    const config = await readConfig(ownership);
    noteDeadline("ownership-adapter");
    if (!record(config)) return unknown();
    const { repo, requiredSources, maxAgeMs, command, file, timeoutMs } = config;
    if (
      !text(repo) ||
      !Array.isArray(requiredSources) ||
      !requiredSources.length ||
      !requiredSources.every(text) ||
      !positive(maxAgeMs)
    )
      return unknown();
    let data: unknown;
    if (text(file) && command === undefined) {
      sourceMode = "file";
      const path = resolve(file);
      next = "cat " + shellQuote(path);
      lastStage = "ownership-adapter";
      data = await readConfig(path);
      noteDeadline("ownership-adapter");
    } else if (
      file === undefined &&
      Array.isArray(command) &&
      command.length &&
      command.every(text) &&
      positive(timeoutMs)
    ) {
      sourceMode = "command";
      sourceTimeoutMs = timeoutMs;
      const argv = command.map((arg) => (arg === "{repo-dir}" ? options.repo : arg));
      next = argv.map(shellQuote).join(" ");
      lastStage = "ownership-adapter";
      const program = requireProgram(await resolveAdapter(argv[0] ?? ""));
      data = await adapter(program, argv.slice(1), timeoutMs);
      noteDeadline("ownership-adapter");
    } else return unknown();
    lastStage = "ownership-realpath";
    const snapshot = await validate(data, repo, requiredSources, length, resolveClaimPaths);
    noteDeadline("ownership-realpath");
    if (!snapshot) return unknown();
    const { claims, observed, until, unclaimed } = snapshot;
    const clock = options.now ?? Date.now;
    // Check again for each checkout because the batch can outlive the observation.
    const fresh = (now: number) =>
      observed <= now &&
      now < until &&
      now - observed <= maxAgeMs &&
      observed >= (options.releasedAt ?? -Infinity);
    if (!fresh(clock())) return unknown();
    const pending = claims.flatMap(({ pr, owner_ref }) =>
      pr !== undefined && pr.repo.toLowerCase() === repo.toLowerCase() && pr.head_sha === undefined
        ? [{ pr, owner_ref, id: Number(pr.id) }]
        : [],
    );
    let resolved: ReadonlyMap<number, ResolvedPull> | undefined;
    let freshPulls = (_now: number) => true;
    const first = pending[0];
    if (first !== undefined) {
      hasPendingPrs = true;
      const uniquePendingIds = [...new Set(pending.map(({ id }) => id))];
      pendingPrCount = uniquePendingIds.length;
      const { forge } = options;
      const slug = repo.toLowerCase().replace(/^github\.com\//u, "");
      const describe = ({ pr, owner_ref }: (typeof pending)[number]) =>
        "PR #" + shellQuote(String(pr.id)) + " (owner_ref " + shellQuote(owner_ref) + ")";
      for (const claim of pending) {
        if (!["github", "github.com"].includes(claim.pr.forge.toLowerCase())) {
          next =
            describe(claim) +
            " could not be resolved. Set its full head_sha in the ownership producer and regenerate the snapshot.";
          return unknown();
        }
        if (!positive(claim.id) || String(claim.id) !== String(claim.pr.id)) {
          next =
            describe(claim) +
            " could not be resolved. Set its positive decimal GitHub PR number in the ownership producer and regenerate the snapshot.";
          return unknown();
        }
      }
      if (forge?.lookupPulls === undefined || forge.repository.toLowerCase() !== slug) {
        next =
          describe(first) +
          " could not be resolved. Rerun with --github-repo " +
          shellQuote(slug) +
          " and a GitHub adapter that supports PR lookup.";
        return unknown();
      }
      const lookupFailure = (affected: typeof pending) =>
        affected.map(describe).join(", ") +
        " could not be resolved. Run gh pr view " +
        (affected[0]?.id ?? first.id) +
        " --repo " +
        shellQuote("github.com/" + slug) +
        " for the first listed PR and repeat for the other listed numbers. Correct any invalid claims in the ownership producer and regenerate the snapshot.";
      const retry = next;
      next = lookupFailure([first]);
      lastStage = "ownership-pr-lookup";
      const batch = await forge.lookupPulls(uniquePendingIds);
      noteDeadline("ownership-pr-lookup");
      const maxPullAge = forge.maxAgeMs;
      freshPulls = (now) =>
        batch.observedAt >= (options.releasedAt ?? -Infinity) &&
        batch.observedAt <= now &&
        now - batch.observedAt <= maxPullAge &&
        now < batch.expiresAt;
      const missing = pending.filter(({ id }) =>
        batch.complete
          ? batch.pulls.get(id)?.head.length !== length
          : batch.failedNumbers?.includes(id) === true,
      );
      const checkedAt = clock();
      if (!fresh(checkedAt)) {
        next =
          pending.map(describe).join(", ") +
          " could not be checked before the ownership snapshot expired. Regenerate the snapshot and rerun. Inspect the ownership source with " +
          retry;
        return unknown();
      }
      if (!batch.complete || missing.length || !freshPulls(checkedAt)) {
        if (missing.length) next = lookupFailure(missing);
        return unknown();
      }
      resolved = batch.pulls;
      next = retry;
    }
    const query = next;
    const mismatchClearNext =
      query + " # checkout_pin mismatch; attribute live checkout generation";
    const mismatchOtherNext = query + " # checkout_pin mismatch; verify checkout generation";
    const repoLower = repo.toLowerCase();
    const byExactPath = new Map<string, Claim[]>();
    const activeByAncestor = new Map<string, Claim[]>();
    const byAdminDir = new Map<string, Claim[]>();
    const byBranch = new Map<string, Claim[]>();
    const byPrHeadSha = new Map<string, Claim[]>();
    const pendingPulls: {
      readonly claim: Claim;
      readonly head: string;
      readonly branch: string;
    }[] = [];
    let hasAdminClaims = false;
    for (const claim of claims) {
      if (claim.path !== undefined) {
        pushClaim(byExactPath, claim.path, claim);
        // A clear claim names one checkout; a nested one never frees its parent.
        // A pinned path claim matches only the exact checkout root.
        if (claim.state !== "clear" && claim.checkout_pin === undefined) {
          let slash = claim.path.lastIndexOf("/");
          while (slash > 0) {
            pushClaim(activeByAncestor, claim.path.slice(0, slash), claim);
            slash = claim.path.lastIndexOf("/", slash - 1);
          }
        }
      } else if (claim.admin_dir !== undefined) {
        hasAdminClaims = true;
        pushClaim(byAdminDir, claim.admin_dir, claim);
      } else if (claim.branch !== undefined) {
        pushClaim(byBranch, claim.branch, claim);
      } else if (claim.pr !== undefined && claim.pr.repo.toLowerCase() === repoLower) {
        if (claim.pr.head_sha !== undefined) {
          pushClaim(byPrHeadSha, claim.pr.head_sha.toLowerCase(), claim);
        } else {
          const pull = resolved?.get(Number(claim.pr.id));
          if (pull !== undefined) {
            pendingPulls.push({
              claim,
              head: pull.head.toLowerCase(),
              branch: pull.branch,
            });
          }
        }
      }
    }
    const inspect = ({
      entry,
      target,
      admin,
      pins,
      targetPin,
      gitFilePin,
    }: Inspected): { readonly state: OwnershipState; readonly next: string } => {
      const result = (state: OwnershipState) => ({ state, next: query });
      const checkedAt = clock();
      if (!fresh(checkedAt) || !freshPulls(checkedAt)) return result("unknown");
      if (hasAdminClaims && admin === undefined) return result("unknown");
      const matchedLists: (Claim[] | undefined)[] = [];
      if (target !== undefined) {
        matchedLists.push(byExactPath.get(target), activeByAncestor.get(target));
      }
      if (admin !== undefined) matchedLists.push(byAdminDir.get(admin));
      if (entry.branch !== null) matchedLists.push(byBranch.get("refs/heads/" + entry.branch));
      matchedLists.push(byPrHeadSha.get(entry.head));
      if (pendingPulls.length > 0) {
        const pullMatches: Claim[] = [];
        for (const pendingPull of pendingPulls) {
          if (pendingPull.head === entry.head || pendingPull.branch === entry.branch) {
            pullMatches.push(pendingPull.claim);
          }
        }
        if (pullMatches.length > 0) matchedLists.push(pullMatches);
      }
      let state: Claim["state"] | undefined;
      let conflict = false;
      let pinnedClearMatched = false;
      let unpinnedClearMatched = false;
      let mismatchedClear = false;
      let mismatchedOther = false;
      for (const list of matchedLists) {
        if (list === undefined) continue;
        for (const claim of list) {
          if (claim.checkout_pin !== undefined) {
            const pinOutcome = matchCheckoutPin(claim.checkout_pin, pins, targetPin, gitFilePin);
            if (pinOutcome === "missing") return result("unknown");
            if (pinOutcome === "mismatch") {
              if (claim.state === "clear") mismatchedClear = true;
              else mismatchedOther = true;
              continue;
            }
            if (claim.state === "clear") pinnedClearMatched = true;
          } else if (claim.state === "clear") {
            unpinnedClearMatched = true;
          }
          if (state !== undefined && state !== claim.state) conflict = true;
          state = claim.state;
        }
      }
      if (mismatchedOther) return { state: "unknown", next: mismatchOtherNext };
      if (conflict) return result("unknown");
      if (mismatchedClear && !(pinnedClearMatched && !unpinnedClearMatched && state === "clear"))
        return { state: "unknown", next: mismatchClearNext };
      if (state !== undefined) return result(state);
      return unclaimed === "unknown"
        ? {
            state: unclaimed,
            next: query + " # unclaimed=unknown; attribute checkout or wait for idle",
          }
        : result("clear");
    };
    return {
      mode: "snapshot",
      next: query,
      check: (context) => inspect(context).state,
      inspect,
      budget: buildBudget(),
    };
  } catch {
    noteDeadline(lastStage);
    return unknown();
  }
}
