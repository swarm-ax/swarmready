import { shellQuote } from "../../shared/output.ts";
import { advertisedRefs, matches, type Forge, type Observation, type Pull } from "../forge.ts";
import type { Context, Gate, OriginPublicationState, Pass } from "../gate.ts";
import { requireProgram } from "../git-program.ts";
import {
  inspectGitInput,
  InspectionTimeoutError,
  inspectRemote,
  remoteCommand,
  transportConfig,
} from "../git.ts";
import { hasUserinfo } from "../remote-url.ts";
import { StalledWitnessError } from "../stall-witness.ts";

const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const refChunkSize = 100;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function validLabels(p: Pull) {
  return (
    p.labelsComplete === true &&
    Array.isArray(p.labels) &&
    p.labels.every((label) => typeof label === "string" && label.length > 0)
  );
}

function valid(p: Pull) {
  return (
    Number.isSafeInteger(p.number) &&
    p.number > 0 &&
    typeof p.repository === "string" &&
    p.repository.length > 0 &&
    typeof p.branch === "string" &&
    p.branch.length > 0 &&
    typeof p.head === "string" &&
    shaPattern.test(p.head) &&
    ["open", "merged", "closed"].includes(p.state) &&
    validLabels(p)
  );
}

function validBranchName(name: string | undefined): name is string {
  if (
    name === undefined ||
    name.length === 0 ||
    name.startsWith("-") ||
    name.startsWith("/") ||
    name.startsWith(".") ||
    name.startsWith("refs/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.endsWith(".lock")
  )
    return false;
  if (
    name.includes("//") ||
    name.includes("..") ||
    name.includes("@{") ||
    name.includes("/.") ||
    name.includes(".lock/") ||
    /[\p{Cc} ~^:?*[\\]/u.test(name)
  )
    return false;
  return true;
}

function decodeLines(bytes: Buffer): string[] {
  return utf8.decode(bytes).split("\n").filter(Boolean);
}

// Invert exact and single-wildcard fetch mappings. Reject overlapping or malformed specs.
function serverRef(specs: string[], tracking: string): string | undefined {
  const sources: string[] = [];
  for (const spec of specs) {
    const parts = spec.replace(/^\+/u, "").split(":");
    if (parts.length !== 2) return undefined;
    const [source, destination] = parts;
    if (source === undefined || destination === undefined || !source.startsWith("refs/"))
      return undefined;
    const destParts = destination.split("*");
    if (destParts.length > 2) return undefined;
    const [prefix = "", suffix] = destParts;
    if (suffix === undefined) {
      if (destination === tracking) sources.push(source);
    } else if (
      tracking.startsWith(prefix) &&
      tracking.endsWith(suffix) &&
      tracking.length > prefix.length + suffix.length
    ) {
      const part = tracking.slice(prefix.length, tracking.length - suffix.length);
      sources.push(source.replace("*", () => part));
    }
  }
  return sources.length === 1 ? sources[0] : undefined;
}

// Check both configured and effective URLs so a rewrite, push override or
// second URL cannot bind a negative PR lookup to another repository.
async function githubOrigin(context: Context): Promise<string | undefined> {
  const {
    options: { repo },
  } = context;
  try {
    const program = requireProgram(context.program);
    const raw = await transportConfig(program, repo, ["config", "--get-all", "remote.origin.url"]);
    const url = raw.toString().replace(/\n$/u, "");
    if (
      !/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[\w-]+\/[\w.-]+$/u.test(
        url,
      )
    )
      return undefined;
    if (
      !(await transportConfig(program, repo, ["remote", "get-url", "--all", "origin"])).equals(
        raw,
      ) ||
      !(
        await transportConfig(program, repo, ["remote", "get-url", "--push", "--all", "origin"])
      ).equals(raw)
    )
      return undefined;
    return url;
  } catch (error) {
    if (error instanceof StalledWitnessError) throw error;
    return undefined;
  }
}

async function sameRepository(context: Context, pass: Pass, repository: string) {
  const { repo, trustedRemotes } = context.options;
  pass.githubOrigins ??= new Map();
  let lookup = pass.githubOrigins.get(repo);
  if (!lookup) {
    lookup = githubOrigin(context);
    pass.githubOrigins.set(repo, lookup);
  }
  const url = await lookup;
  const trusted = trustedRemotes?.get("origin");
  if (url === undefined || (trusted !== undefined && trusted !== url)) return false;
  const slug = url.slice(url.indexOf("github.com") + "github.com/".length).replace(/\.git$/u, "");
  return slug.toLowerCase() === repository.toLowerCase();
}

interface AncestryBatchResult {
  readonly ok: boolean;
  readonly timedOut: boolean;
  readonly checkedHeads: ReadonlySet<string>;
  readonly notAncestors: ReadonlySet<string> | undefined;
}
interface AncestryCache {
  readonly group: readonly Context[];
  readonly byTip: Map<string, Promise<AncestryBatchResult>>;
}
interface BranchLookupEntry {
  readonly forge: Forge;
  readonly resolveUpstream: boolean;
  readonly results: Promise<ReadonlyMap<string, Observation>>;
}
const ancestryCaches = new WeakMap<OriginPublicationState, AncestryCache>();
const branchLookups = new WeakMap<Pass, BranchLookupEntry[]>();
const emptySet: ReadonlySet<string> = new Set<string>();

async function isAncestor({ git, options }: Context, sha: string, tip: string): Promise<boolean> {
  if (sha === tip) return true;
  try {
    await git(options.repo, [
      "-c",
      "core.commitGraph=false",
      "merge-base",
      "--is-ancestor",
      sha,
      tip,
    ]);
    return true;
  } catch (error) {
    if (error instanceof StalledWitnessError) throw error;
    return false;
  }
}

async function batchNotAncestors(
  context: Context,
  group: readonly Context[],
  tip: string,
): Promise<AncestryBatchResult> {
  const failed = (timedOut: boolean): AncestryBatchResult => ({
    ok: false,
    timedOut,
    checkedHeads: emptySet,
    notAncestors: undefined,
  });
  if (context.program === undefined || !shaPattern.test(tip)) return failed(false);
  const headSet = new Set<string>();
  for (const candidate of group) {
    const head = candidate.entry.head;
    if (shaPattern.test(head) && head !== tip) headSet.add(head);
  }
  if (headSet.size === 0) {
    return {
      ok: true,
      timedOut: false,
      checkedHeads: emptySet,
      notAncestors: emptySet,
    };
  }
  if (headSet.size === 1) return failed(false);
  const heads = [...headSet].sort();
  try {
    const raw = await inspectGitInput(
      requireProgram(context.program),
      context.options.repo,
      ["-c", "core.commitGraph=false", "rev-list", "^" + tip, "--stdin"],
      heads.join("\n") + "\n",
    );
    const notAncestors = new Set<string>();
    for (const line of decodeLines(raw)) {
      if (!shaPattern.test(line)) return failed(false);
      notAncestors.add(line);
    }
    return {
      ok: true,
      timedOut: false,
      checkedHeads: headSet,
      notAncestors,
    };
  } catch (error) {
    if (error instanceof StalledWitnessError) throw error;
    if (error instanceof InspectionTimeoutError) return failed(true);
    return failed(false);
  }
}

async function isAncestorBatched(
  context: Context,
  state: OriginPublicationState,
  sha: string,
  tip: string,
): Promise<boolean> {
  if (sha === tip) return true;
  const cache = ancestryCaches.get(state);
  if (cache === undefined) return isAncestor(context, sha, tip);
  let pending = cache.byTip.get(tip);
  if (pending === undefined) {
    pending = batchNotAncestors(context, cache.group, tip);
    cache.byTip.set(tip, pending);
  }
  const result = await pending;
  if (result.ok && result.notAncestors !== undefined && result.checkedHeads.has(sha))
    return !result.notAncestors.has(sha);
  if (result.timedOut) return false;
  return isAncestor(context, sha, tip);
}

async function lookupBranch(
  context: Context,
  pass: Pass,
  forge: Forge,
  branch: string,
): Promise<Observation> {
  const resolveUpstream = context.options.branchPublication !== "remote-reachable";
  if (forge.lookupBranches === undefined) return forge.lookup(branch);
  const group = pass.candidates.filter(
    (candidate) =>
      candidate.options.forge === forge &&
      candidate.entry.branch !== null &&
      (candidate.options.branchPublication !== "remote-reachable") === resolveUpstream,
  );
  if (!group.includes(context)) group.push(context);
  const branchSet = new Set<string>();
  for (const candidate of group) {
    if (candidate.entry.branch !== null) branchSet.add(candidate.entry.branch);
  }
  const branches = [...branchSet].sort();
  if (resolveUpstream && branches.length <= 1) return forge.lookup(branch);
  let entries = branchLookups.get(pass);
  if (entries === undefined) {
    entries = [];
    branchLookups.set(pass, entries);
  }
  let cached = entries.find(
    (item) => item.forge === forge && item.resolveUpstream === resolveUpstream,
  );
  if (cached === undefined) {
    const lookupBranches = forge.lookupBranches.bind(forge);
    cached = {
      forge,
      resolveUpstream,
      results: Promise.resolve().then(() => lookupBranches(branches, { resolveUpstream })),
    };
    entries.push(cached);
  }
  const map = await cached.results;
  const observed = map.get(branch);
  if (observed === undefined) throw new Error("Missing branch observation");
  return observed;
}

async function readOriginRefs(
  context: Context,
  requestedRefs: readonly string[],
): Promise<Map<string, string>> {
  const refs = new Map<string, string>();
  if (requestedRefs.length === 0) return refs;
  const { git, options } = context;
  for (let i = 0; i < requestedRefs.length; i += refChunkSize) {
    const chunk = new Set(requestedRefs.slice(i, i + refChunkSize));
    const raw = await git(options.repo, [
      "-c",
      "core.commitGraph=false",
      "for-each-ref",
      "--format=%(refname)%09%(objecttype)%09%(objectname)%09%(symref)",
      ...chunk,
    ]);
    // Git also lists descendants of a ref prefix. Only accept the requested name.
    for (const line of decodeLines(raw)) {
      const [name = "", type, sha = "", symref, ...extra] = line.split("\t");
      if (!chunk.has(name)) continue;
      if (extra.length || refs.has(name)) throw new Error("Invalid origin ref listing");
      if (type === "commit" && symref === "" && shaPattern.test(sha)) refs.set(name, sha);
    }
  }
  return refs;
}

function batchKey(context: Context): string {
  const { options } = context;
  return JSON.stringify([
    options.repo,
    options.remoteReachability ?? "trusted-remote",
    options.defaultBranch ?? "",
    options.trustedRemotes?.get("origin") ?? "",
    options.lookupTimeoutMs ?? 15000,
  ]);
}

async function loadOriginPublication(
  first: Context,
  group: readonly Context[],
): Promise<OriginPublicationState> {
  const {
    options: { repo, remoteReachability, defaultBranch, trustedRemotes, lookupTimeoutMs = 15000 },
  } = first;
  const mode = remoteReachability === "local-tracking" ? "local-tracking" : "trusted-remote";
  const defaultRef = validBranchName(defaultBranch)
    ? "refs/remotes/origin/" + defaultBranch
    : undefined;
  const requested = new Set<string>();
  if (defaultRef !== undefined) requested.add(defaultRef);
  for (const candidate of group) {
    if (
      candidate.entry.branch !== null &&
      validBranchName(candidate.entry.branch) &&
      shaPattern.test(candidate.entry.head)
    )
      requested.add("refs/remotes/origin/" + candidate.entry.branch);
  }
  const empty: OriginPublicationState = {
    mode,
    defaultRef,
    localRefs: new Map(),
    mappedRefs: new Set(),
    advertised: undefined,
    retry: undefined,
  };
  let localRefs: Map<string, string>;
  try {
    localRefs = await readOriginRefs(first, [...requested].sort());
  } catch (error) {
    if (error instanceof StalledWitnessError) throw error;
    return empty;
  }
  if (mode === "local-tracking") return { ...empty, localRefs };
  const originUrl = trustedRemotes?.get("origin");
  if (originUrl === undefined || hasUserinfo(originUrl)) return empty;
  const mappedRefs = new Set<string>();
  let retry: string | undefined;
  try {
    const program = requireProgram(first.program);
    const names = (
      await transportConfig(program, repo, ["config", "--null", "--name-only", "--list"])
    )
      .toString()
      .split("\0");
    if (["vcs", "uploadpack", "receivepack"].some((key) => names.includes("remote.origin." + key)))
      return empty;
    const specs = decodeLines(
      await transportConfig(program, repo, ["config", "--get-all", "remote.origin.fetch"]),
    );
    const patternSet = new Set<string>();
    if (
      defaultRef !== undefined &&
      defaultBranch !== undefined &&
      localRefs.has(defaultRef) &&
      serverRef(specs, defaultRef) === "refs/heads/" + defaultBranch
    ) {
      mappedRefs.add(defaultRef);
      patternSet.add("refs/heads/" + defaultBranch);
    }
    for (const candidate of group) {
      const branch = candidate.entry.branch;
      if (branch === null || !validBranchName(branch) || !shaPattern.test(candidate.entry.head))
        continue;
      const tracking = "refs/remotes/origin/" + branch;
      if (
        localRefs.get(tracking) === candidate.entry.head &&
        serverRef(specs, tracking) === "refs/heads/" + branch
      ) {
        mappedRefs.add(tracking);
        patternSet.add("refs/heads/" + branch);
      }
    }
    const patterns = [...patternSet].sort();
    if (patterns.length === 0) return empty;
    const args = [
      "ls-remote",
      "--refs",
      "--heads",
      "--upload-pack=git-upload-pack",
      "--",
      originUrl,
      ...patterns,
    ];
    retry = remoteCommand(args);
    const { remoteLookup } = first.options;
    const advertised = advertisedRefs(
      remoteLookup === undefined
        ? await inspectRemote(program, "/", args, lookupTimeoutMs)
        : await remoteLookup("/", args, lookupTimeoutMs),
    );
    return { mode, defaultRef, localRefs, mappedRefs, advertised, retry };
  } catch (error) {
    if (error instanceof StalledWitnessError) throw error;
    return { mode, defaultRef, localRefs, mappedRefs, advertised: undefined, retry };
  }
}

async function verifyOriginBranchReachable(
  context: Context,
  pass: Pass,
  // One record shape, not an `ok`-discriminated union: scriptc tags a `{ ok: false }`
  // literal as the shape-identical `{ ok: true }` arm and aborts when it is narrowed.
): Promise<{ readonly ok: boolean; readonly next?: string }> {
  const {
    entry: { branch, head },
    options: { defaultBranch, remoteLookup },
  } = context;
  if (branch === null || !validBranchName(branch) || !shaPattern.test(head)) return { ok: false };
  const key = batchKey(context);
  pass.originPublication ??= [];
  let cached = pass.originPublication.find(
    (item) => item.key === key && item.remoteLookup === remoteLookup,
  );
  if (cached === undefined) {
    const group = pass.candidates.filter(
      (candidate) =>
        candidate.options.branchPublication === "remote-reachable" &&
        candidate.entry.branch !== null &&
        candidate.options.remoteLookup === remoteLookup &&
        batchKey(candidate) === key,
    );
    if (!group.includes(context)) group.push(context);
    cached = {
      key,
      remoteLookup,
      state: loadOriginPublication(context, group).then((loaded) => {
        ancestryCaches.set(loaded, { group, byTip: new Map() });
        return loaded;
      }),
    };
    pass.originPublication.push(cached);
  }
  const state = await cached.state;
  const branchRef = "refs/remotes/origin/" + branch;
  const localDefaultSha =
    state.defaultRef === undefined ? undefined : state.localRefs.get(state.defaultRef);
  const localDefaultMatch =
    localDefaultSha !== undefined &&
    (await isAncestorBatched(context, state, head, localDefaultSha));
  const localBranchMatch = state.localRefs.get(branchRef) === head;
  if (state.mode === "local-tracking") {
    return localDefaultMatch || localBranchMatch ? { ok: true } : { ok: false };
  }
  if (
    localDefaultMatch &&
    state.defaultRef !== undefined &&
    defaultBranch !== undefined &&
    state.mappedRefs.has(state.defaultRef) &&
    state.advertised !== undefined
  ) {
    const liveDefault = state.advertised.get("refs/heads/" + defaultBranch);
    if (
      liveDefault !== undefined &&
      (liveDefault === localDefaultSha ||
        (await isAncestorBatched(context, state, head, liveDefault)))
    )
      return { ok: true };
  }
  if (localBranchMatch && state.mappedRefs.has(branchRef) && state.advertised !== undefined) {
    if (state.advertised.get("refs/heads/" + branch) === head) return { ok: true };
  }
  const hadMappedLocalMatch =
    (localDefaultMatch &&
      state.defaultRef !== undefined &&
      state.mappedRefs.has(state.defaultRef)) ||
    (localBranchMatch && state.mappedRefs.has(branchRef));
  return hadMappedLocalMatch && state.retry !== undefined
    ? { ok: false, next: state.retry }
    : { ok: false };
}

export const gate: Gate = {
  order: 200,
  reasons: ["unknown-pr", "open-pr", "unpublished-head"],
  async check(context, pass) {
    const {
      options,
      entry: { branch, head },
      gitRepo,
    } = context;
    const { forge, automatic, autoRetireEnabled, optOutLabels, releasedAt, branchPublication } =
      options;
    const retryNext = options.singlePathRetry?.(context) ?? context.retry;
    if (automatic === true) {
      if (autoRetireEnabled === false)
        return { reason: "automatic-retirement-opt-out", next: retryNext };
      if (autoRetireEnabled !== true)
        return { reason: "unverified-policy", next: "swarmready help worktree" };
    }
    if (branch === null) return undefined;
    const next = forge
      ? "gh pr list --repo " +
        shellQuote(forge.repository) +
        " --state all --head " +
        shellQuote(branch) +
        " --limit 100"
      : "swarmready help worktree";
    const unknown = { reason: "unknown-pr", next };
    const autoOptOut = { reason: "automatic-retirement-opt-out", next: retryNext };
    if (!forge) return automatic === true ? autoOptOut : unknown;
    let result: Observation;
    let pulls: Pull[];
    try {
      result = await lookupBranch(context, pass, forge, branch);
      const now = forge.now();
      const fresh =
        result.complete === true &&
        Number.isFinite(result.observedAt) &&
        Number.isFinite(result.expiresAt) &&
        Number.isFinite(forge.maxAgeMs) &&
        forge.maxAgeMs > 0 &&
        Number.isFinite(now) &&
        result.observedAt >= (releasedAt ?? -Infinity) &&
        result.observedAt <= now &&
        now - result.observedAt <= forge.maxAgeMs &&
        result.expiresAt > now;
      if (!fresh) return automatic === true ? autoOptOut : unknown;
      if (!Array.isArray(result.pulls)) return automatic === true ? autoOptOut : unknown;
      // B4: in automatic mode validate label completeness and opt-out labels
      // before generic unknown-pr so automatic opt-out is never masked.
      if (automatic === true || branchPublication === "remote-reachable") {
        const optOutSet = new Set((optOutLabels ?? []).map((label) => label.toLowerCase()));
        for (const pull of result.pulls) {
          if (!validLabels(pull)) return automatic === true ? autoOptOut : unknown;
          if (
            typeof pull.repository === "string" &&
            typeof pull.branch === "string" &&
            (branchPublication === "remote-reachable"
              ? pull.branch === branch
              : matches(pull, forge.repository, branch)) &&
            pull.labels.some((label) => optOutSet.has(label.toLowerCase()))
          )
            return autoOptOut;
        }
      }
      if (!result.pulls.every(valid)) return unknown;
      pulls = result.pulls.filter((p) => matches(p, forge.repository, branch));
    } catch {
      return automatic === true ? autoOptOut : unknown;
    }
    const open = branchPublication === "remote-reachable" ? result.pulls : pulls;
    if (open.some((p) => p.branch === branch && p.state === "open"))
      return { reason: "open-pr", next };
    if (
      branchPublication === "remote-reachable" &&
      !(await sameRepository(context, pass, forge.repository))
    )
      return unknown;
    const pull = pulls[0];
    const strictExactPr =
      pull !== undefined &&
      pulls.length === 1 &&
      pull.head === head &&
      (result.upstream === "present" ||
        (result.upstream === "deleted" && result.retained_head_sha === head));
    if (!strictExactPr) {
      if (branchPublication !== "remote-reachable") {
        if (!pull || pulls.length !== 1) return unknown;
        if (pull.head !== head)
          return { reason: "unpublished-head", next: gitRepo + " log -1 " + head + " --" };
        return { reason: "unknown-pr", next: result.next ?? next };
      }
      const reached = await verifyOriginBranchReachable(context, pass);
      if (!reached.ok)
        return {
          reason: "unpublished-head",
          next: reached.next ?? gitRepo + " log -1 " + head + " --",
        };
    }
    context.forgeObservation = {
      observedAt: result.observedAt,
      expiresAt: result.expiresAt,
      maxAgeMs: forge.maxAgeMs,
    };
    return undefined;
  },
};
