import { resolve } from "node:path";

import { isTimestamp } from "../shared/files.ts";
import { shellQuote } from "../shared/output.ts";
import type { ResolvedPull } from "./forge.ts";
import type { Options, Context } from "./gate.ts";
import { requireProgram, resolveProgram } from "./git-program.ts";
import { adapter, outside } from "./git.ts";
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
async function read(path: string): Promise<unknown> {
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
async function validClaim(
  value: unknown,
  length: number,
  realPath: (path: string) => Promise<string>,
) {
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
    const path = value[key];
    return text(path) && (await realPath(path)) === path;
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
  realPath: (path: string) => Promise<string>,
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
  for (const claim of data.claims) {
    if (!(await validClaim(claim, length, realPath))) return;
    const valid = claim as Claim;
    // Open world: only a physical checkout identity can grant clearance.
    if (
      unclaimed === "unknown" &&
      valid.state === "clear" &&
      (valid.branch !== undefined || valid.pr !== undefined)
    )
      return;
    if (requireClearPin && valid.state === "clear" && valid.checkout_pin === undefined) return;
    claims.push(valid);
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

export interface Ownership {
  mode: "none" | "snapshot" | "unknown";
  next: string;
  check(context: Inspected): OwnershipState;
  // One flat shape for every outcome keeps scriptc narrowing safe.
  inspect(context: Inspected): { readonly state: OwnershipState; readonly next: string };
}

export async function ownershipPass(
  options: Options,
  length: number,
  witness?: StallWitnessProvider,
  repoScope?: string,
): Promise<Ownership> {
  const { ownership } = options;
  if (ownership === "none")
    return {
      mode: "none",
      next: "",
      check: () => "clear",
      inspect: () => ({ state: "clear", next: "" }),
    };
  let next = "swarmready help worktree";
  const unknown = (): Ownership => ({
    mode: "unknown",
    next,
    check: () => "unknown",
    inspect: () => ({ state: "unknown", next }),
  });
  if (ownership === undefined) return unknown();
  const claimScope = repoScope ?? configWitnessScope(ownership);
  const readConfig = (path: string) =>
    witness === undefined
      ? read(path)
      : witness.wrapHelper(configWitnessScope(path), () => read(path));
  const resolveClaimPath = (path: string) =>
    witness === undefined
      ? outside("real", path)
      : witness.wrapHelper(claimScope, () => outside("real", path));
  const resolveAdapter = (commandName: string) => {
    const scope = commandName.includes("/") ? configWitnessScope(commandName) : claimScope;
    return witness === undefined
      ? resolveProgram(commandName)
      : witness.wrapHelper(scope, () => resolveProgram(commandName));
  };
  try {
    next = "cat " + shellQuote(ownership);
    const config = await readConfig(ownership);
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
      const path = resolve(file);
      next = "cat " + shellQuote(path);
      data = await readConfig(path);
    } else if (
      file === undefined &&
      Array.isArray(command) &&
      command.length &&
      command.every(text) &&
      positive(timeoutMs)
    ) {
      const argv = command.map((arg) => (arg === "{repo-dir}" ? options.repo : arg));
      next = argv.map(shellQuote).join(" ");
      const program = requireProgram(await resolveAdapter(argv[0] ?? ""));
      data = await adapter(program, argv.slice(1), timeoutMs);
    } else return unknown();
    const snapshot = await validate(data, repo, requiredSources, length, resolveClaimPath);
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
      const batch = await forge.lookupPulls([...new Set(pending.map(({ id }) => id))]);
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
      let state: Claim["state"] | undefined;
      let conflict = false;
      let pinnedClearMatched = false;
      let unpinnedClearMatched = false;
      let mismatchedClear = false;
      let mismatchedOther = false;
      for (const claim of claims) {
        if (claim.admin_dir !== undefined && admin === undefined) return result("unknown");
        const pr = claim.pr?.repo.toLowerCase() === repo.toLowerCase() ? claim.pr : undefined;
        const pull =
          pr !== undefined && pr.head_sha === undefined ? resolved?.get(Number(pr.id)) : undefined;
        if (!(
          (target !== undefined &&
            (claim.path === target ||
              // A clear claim names one checkout; a nested one never frees its parent.
              // A pinned path claim matches only the exact checkout root.
              (claim.state !== "clear" &&
                claim.checkout_pin === undefined &&
                claim.path?.startsWith(target + "/") === true))) ||
          (admin !== undefined && claim.admin_dir === admin) ||
          (entry.branch !== null && claim.branch === "refs/heads/" + entry.branch) ||
          (pr?.head_sha !== undefined && pr.head_sha.toLowerCase() === entry.head) ||
          (pull !== undefined &&
            (pull.head.toLowerCase() === entry.head || pull.branch === entry.branch))
        ))
          continue;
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
    };
  } catch {
    return unknown();
  }
}
