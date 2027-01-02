import { lstatSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import { shellQuote } from "../../shared/output.ts";
import { advertisedRefs } from "../forge.ts";
import type { Context, Failure, Gate } from "../gate.ts";
import { requireProgram } from "../git-program.ts";
import { inspectRemote, transportConfig, remoteCommand } from "../git.ts";
import { hasUserinfo } from "../remote-url.ts";

function lines(bytes: Buffer) {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\n").filter(Boolean);
}

// Invert exact and single-wildcard fetch mappings. Reject overlapping destinations.
function serverRef(specs: string[], tracking: string) {
  const sources: string[] = [];
  for (const spec of specs) {
    const [source, destination] = spec.replace(/^\+/u, "").split(":");
    if (source === undefined || destination === undefined || !source.startsWith("refs/"))
      return undefined;
    const [prefix = "", suffix] = destination.split("*");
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

// Only the physical top level is known to be free of symlinks.
function localTarget(base: string, url: string) {
  if (isAbsolute(url)) return url;
  let dir = base,
    rest = url;
  while (rest.startsWith("../")) {
    dir = dirname(dir);
    rest = rest.slice(3);
  }
  return (dir === "/" ? dir : dir + "/") + rest;
}

// Git can silently skip an inaccessible loose ref directory.
function checkLooseRefs(path: string, prefix: string, names: Set<string>) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined && prefix === "refs/worktree") return;
  if (stat?.isDirectory() === true) {
    for (const item of readdirSync(path, { encoding: "buffer" })) {
      const name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(item);
      checkLooseRefs(join(path, name), prefix + "/" + name, names);
    }
  } else if (stat?.isFile() !== true || !names.has(prefix)) {
    throw new Error("Incomplete worktree refs");
  }
}

const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const remoteRowPattern = /^refs\/remotes\/[^\t]+\t(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const revListChunkSize = 500;
const residualContainsConcurrency = 8;

function isEnoent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

// Skip git for-each-ref refs/worktree/ only on files refStorage when both
// <admin>/refs/worktree and <admin>/packed-refs are confirmed ENOENT.
function canSkipWorktreeRefs(common: string, admin: string): boolean {
  try {
    if (!lstatSync(join(common, "refs")).isDirectory()) return false;
  } catch {
    return false;
  }
  if (!isEnoent(join(common, "reftable")) || !isEnoent(join(admin, "reftable"))) return false;
  if (!isEnoent(join(admin, "packed-refs"))) return false;
  try {
    const adminRefs = lstatSync(join(admin, "refs"));
    if (!adminRefs.isDirectory()) return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  return isEnoent(join(admin, "refs/worktree"));
}

async function commits({ entry, git, admin, common }: Context) {
  // The identity gate verified this admin directory before this gate runs.
  if (admin === undefined) throw new Error("Unverified worktree admin directory");
  if (canSkipWorktreeRefs(common, admin)) {
    const result = new Set<string>();
    if (entry.branch === null) result.add(entry.head);
    return result;
  }
  const refs = lines(
    await git(entry.path, [
      "for-each-ref",
      "--format=%(refname)%09%(objectname)",
      "refs/worktree/",
    ]),
  );
  const result = new Set<string>();
  const names = new Set<string>();
  for (const row of refs) {
    const [name = "", sha = ""] = row.split("\t");
    if (name === "" || sha === "") throw new Error("Invalid worktree ref");
    names.add(name);
    result.add(sha);
  }
  checkLooseRefs(join(admin, "refs/worktree"), "refs/worktree", names);
  if (entry.branch === null) result.add(entry.head);
  return result;
}

async function contains({ git, options }: Context, sha: string, tip: string) {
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
  } catch {
    return false;
  }
}

async function verifyTrustedRemotes(
  first: Context,
  needed: Map<Context, Set<string>>,
  tracking: Map<string, string[]>,
) {
  const {
    git,
    options: { repo, trustedRemotes, lookupTimeoutMs = 15000 },
  } = first;
  const retries = new Map<string, Set<string>>();
  for (const [remote, url] of Array.from(trustedRemotes ?? new Map<string, string>())) {
    if (hasUserinfo(url) || !needed.size || !/^[\w][\w.-]*$/u.test(remote)) continue;
    try {
      const program = requireProgram(first.program);
      const names = (
        await transportConfig(program, repo, ["config", "--null", "--name-only", "--list"])
      )
        .toString()
        .split("\0");
      if (
        ["vcs", "uploadpack", "receivepack"].some((key) =>
          names.includes("remote." + remote + "." + key),
        )
      )
        continue;
      const expected = Buffer.from(url + "\n");
      if (
        !(
          await transportConfig(program, repo, ["config", "--get-all", "remote." + remote + ".url"])
        ).equals(expected) ||
        !(await transportConfig(program, repo, ["remote", "get-url", "--all", remote])).equals(
          expected,
        ) ||
        !(
          await transportConfig(program, repo, ["remote", "get-url", "--push", "--all", remote])
        ).equals(expected)
      )
        continue;
      const specs = lines(
        await transportConfig(program, repo, [
          "config",
          "--get-all",
          "remote." + remote + ".fetch",
        ]),
      );
      const candidates: { sha: string; ref: string; tip: string }[] = [];
      for (const [sha, rows] of Array.from(tracking)) {
        for (const row of rows) {
          const [trackingRef, tip] = row.split("\t");
          if (trackingRef === undefined || tip === undefined) continue;
          const ref = serverRef(specs, trackingRef);
          if (ref !== undefined) candidates.push({ sha, ref, tip });
        }
      }
      const patterns = [...new Set(candidates.map((c) => c.ref))].sort();
      if (!patterns.length) continue;
      // Protocol v2 can send the heads prefix (--heads is the portable
      // spelling of --branches). Git matches the exact patterns locally.
      const heads = patterns.every((p) => p.startsWith("refs/heads/"));
      // Resolve local paths before leaving the repository. Transport URLs
      // and host:path addresses already identify their own destination.
      // Git resolves relative paths from the work-tree top level, not from the
      // directory the inventory was started in.
      const transportUrl = /^[^/]+:/u.test(url);
      const base =
        transportUrl || isAbsolute(url)
          ? repo
          : (await git(repo, ["rev-parse", "--show-toplevel"])).toString().replace(/\n$/u, "");
      const target = transportUrl ? url : localTarget(base, url);
      const args = [
        "ls-remote",
        "--refs",
        ...(heads ? ["--heads"] : []),
        "--upload-pack=git-upload-pack",
        "--",
        target,
        ...patterns,
      ];
      const next = remoteCommand(args);
      for (const { sha } of candidates) {
        const commands = retries.get(sha) ?? new Set<string>();
        commands.add(next);
        retries.set(sha, commands);
      }
      const { remoteLookup } = first.options;
      const advertised = advertisedRefs(
        remoteLookup === undefined
          ? await inspectRemote(program, "/", args, lookupTimeoutMs)
          : await remoteLookup("/", args, lookupTimeoutMs),
      );
      for (const { sha, ref, tip } of candidates) {
        const current = advertised.get(ref);
        if (current !== undefined && (current === tip || (await contains(first, sha, current)))) {
          for (const shas of needed.values()) shas.delete(sha);
        }
      }
    } catch {
      continue;
    }
  }
  return retries;
}

async function fetchContainsBounded(
  git: Context["git"],
  repo: string,
  shas: readonly string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  let nextIndex = 0;
  const workerCount = Math.min(residualContainsConcurrency, shas.length);
  const workers: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push(
      (async () => {
        while (nextIndex < shas.length) {
          const sha = shas[nextIndex++];
          if (sha === undefined) break;
          try {
            const rows = lines(
              await git(repo, [
                "-c",
                "core.commitGraph=false",
                "for-each-ref",
                "--contains=" + sha,
                "--format=%(refname)%09%(objectname)",
                "refs/remotes/",
              ]),
            );
            result.set(sha, rows);
          } catch {
            result.set(sha, []);
          }
        }
      })(),
    );
  }
  await Promise.all(workers);
  return result;
}

// Returns the subset of `shas` that ARE reachable from `notArgs` (i.e. excluded by
// `git rev-list <shas> --not <notArgs>`), or undefined if any SHA is invalid or rev-list fails.
async function revListReachable(
  git: Context["git"],
  repo: string,
  shas: readonly string[],
  notArgs: readonly string[],
): Promise<Set<string> | undefined> {
  if (shas.length === 0) return new Set<string>();
  for (const sha of shas) {
    if (!shaPattern.test(sha)) return undefined;
  }
  const reachable = new Set<string>();
  for (let i = 0; i < shas.length; i += revListChunkSize) {
    const chunk = shas.slice(i, i + revListChunkSize);
    let output: string[];
    try {
      output = lines(
        await git(repo, [
          "-c",
          "core.commitGraph=false",
          "rev-list",
          ...chunk,
          "--not",
          ...notArgs,
        ]),
      );
    } catch {
      return undefined;
    }
    const excluded = new Set<string>(output);
    for (const sha of chunk) {
      if (!excluded.has(sha)) reachable.add(sha);
    }
  }
  return reachable;
}

function pickDefaultRemoteRef(
  first: Context,
  refTipByName: ReadonlyMap<string, string>,
): { readonly ref: string; readonly tip: string } | undefined {
  const defaultBranch = first.options.defaultBranch;
  if (defaultBranch === undefined || defaultBranch === "") return undefined;
  const remotes = first.options.trustedRemotes;
  if (remotes !== undefined) {
    for (const [remote] of Array.from(remotes)) {
      const ref = "refs/remotes/" + remote + "/" + defaultBranch;
      const tip = refTipByName.get(ref);
      if (tip !== undefined) return { ref, tip };
    }
  }
  const originRef = "refs/remotes/origin/" + defaultBranch;
  const originTip = refTipByName.get(originRef);
  if (originTip !== undefined) return { ref: originRef, tip: originTip };
  return undefined;
}

async function verifyMode(contexts: Context[]) {
  const failures = new Map<Context, Failure>();
  const first = contexts[0];
  if (!first) return failures;
  const {
    git,
    gitRepo,
    options: { repo, remoteReachability },
  } = first;
  const needed = new Map<Context, Set<string>>();
  const allShas = new Set<string>();
  for (const context of contexts) {
    try {
      const shas = await commits(context);
      if (shas.size) {
        needed.set(context, shas);
        for (const sha of shas) allShas.add(sha);
      }
    } catch {
      failures.set(context, {
        reason: "unpublished-commit",
        next: "git -C " + shellQuote(context.entry.path) + " for-each-ref refs/worktree/",
      });
    }
  }

  let retries: Map<string, Set<string>> | undefined;
  if (allShas.size > 0) {
    const tipRowsBySha = new Map<string, string[]>();
    const refTipByName = new Map<string, string>();
    let remoteRefsOk = false;
    try {
      const remoteRows = lines(
        await git(repo, [
          "-c",
          "core.commitGraph=false",
          "for-each-ref",
          "--format=%(refname)%09%(objectname)",
          "refs/remotes/",
        ]),
      );
      remoteRefsOk = true;
      for (const row of remoteRows) {
        if (!remoteRowPattern.test(row)) continue;
        const tab = row.indexOf("\t");
        const ref = row.slice(0, tab);
        const tip = row.slice(tab + 1);
        refTipByName.set(ref, tip);
        const list = tipRowsBySha.get(tip);
        if (list !== undefined) list.push(row);
        else tipRowsBySha.set(tip, [row]);
      }
    } catch {
      remoteRefsOk = false;
    }

    if (remoteRefsOk && refTipByName.size > 0) {
      if (remoteReachability === "local-tracking") {
        const reachable = new Set<string>();
        const remaining: string[] = [];
        for (const sha of allShas) {
          if (tipRowsBySha.has(sha)) reachable.add(sha);
          else remaining.push(sha);
        }
        if (remaining.length > 0) {
          const revReachable = await revListReachable(git, repo, remaining, ["--remotes"]);
          if (revReachable !== undefined) {
            for (const sha of revReachable) reachable.add(sha);
          } else {
            const fallback = await fetchContainsBounded(git, repo, remaining);
            for (const [sha, rows] of Array.from(fallback)) {
              if (rows.some((row) => remoteRowPattern.test(row))) reachable.add(sha);
            }
          }
        }
        for (const shas of needed.values()) {
          for (const sha of Array.from(shas)) {
            if (reachable.has(sha)) shas.delete(sha);
          }
        }
      } else {
        const tracking = new Map<string, string[]>();
        const expandedContains = new Set<string>();
        let remaining: string[] = [];
        for (const sha of allShas) {
          const tipRows = tipRowsBySha.get(sha);
          if (tipRows !== undefined) tracking.set(sha, tipRows);
          else remaining.push(sha);
        }
        const defaultRemote = pickDefaultRemoteRef(first, refTipByName);
        if (defaultRemote !== undefined && remaining.length > 0) {
          const defaultAncestors = await revListReachable(git, repo, remaining, [
            defaultRemote.tip,
          ]);
          if (defaultAncestors !== undefined) {
            const nextRemaining: string[] = [];
            const defaultRow = defaultRemote.ref + "\t" + defaultRemote.tip;
            for (const sha of remaining) {
              if (defaultAncestors.has(sha)) tracking.set(sha, [defaultRow]);
              else nextRemaining.push(sha);
            }
            remaining = nextRemaining;
          }
        }
        if (remaining.length > 0) {
          const remoteReachable = await revListReachable(git, repo, remaining, ["--remotes"]);
          if (remoteReachable !== undefined) {
            const residual: string[] = [];
            for (const sha of remaining) {
              if (remoteReachable.has(sha)) residual.push(sha);
              else {
                tracking.set(sha, []);
                expandedContains.add(sha);
              }
            }
            remaining = residual;
          }
        }
        if (remaining.length > 0) {
          const residualRows = await fetchContainsBounded(git, repo, remaining);
          for (const [sha, rows] of Array.from(residualRows)) {
            tracking.set(sha, rows);
            expandedContains.add(sha);
          }
        }
        retries = await verifyTrustedRemotes(first, needed, tracking);

        // Exact-parity fallback: if a SHA resolved via tip/default fast-path was not
        // verified on any trusted remote (e.g. deleted/rewound branch or untrusted tip),
        // expand full --contains once for those leftover SHAs and re-verify.
        const unexpanded = new Set<string>();
        for (const shas of needed.values()) {
          for (const sha of shas) {
            if (!expandedContains.has(sha)) unexpanded.add(sha);
          }
        }
        if (unexpanded.size > 0) {
          const extraRows = await fetchContainsBounded(git, repo, Array.from(unexpanded));
          const extraTracking = new Map<string, string[]>();
          for (const [sha, rows] of Array.from(extraRows)) {
            const seen = new Set<string>(tracking.get(sha) ?? []);
            const fresh = rows.filter((row) => !seen.has(row));
            if (fresh.length > 0) extraTracking.set(sha, fresh);
          }
          if (extraTracking.size > 0) {
            const extraRetries = await verifyTrustedRemotes(first, needed, extraTracking);
            for (const [sha, cmds] of Array.from(extraRetries)) {
              const existing = retries.get(sha) ?? new Set<string>();
              for (const cmd of cmds) existing.add(cmd);
              retries.set(sha, existing);
            }
          }
        }
      }
    }
  }

  for (const [context, shas] of Array.from(needed)) {
    for (const sha of shas) {
      failures.set(context, {
        reason: "unpublished-commit",
        next:
          [...(retries?.get(sha) ?? new Set<string>())].join("; ") ||
          gitRepo + " branch -r --contains " + sha,
      });
      break;
    }
  }
  return failures;
}
async function verify(contexts: Context[]) {
  const local = contexts.filter(({ options }) => options.remoteReachability === "local-tracking");
  if (local.length === 0 || local.length === contexts.length) return verifyMode(contexts);
  const trusted = contexts.filter(({ options }) => options.remoteReachability !== "local-tracking");
  const results = await Promise.all([verifyMode(local), verifyMode(trusted)]);
  return new Map(results.flatMap((failures) => [...failures]));
}

export const gate: Gate = {
  order: 210,
  reasons: ["unpublished-commit"],
  async check(context, pass) {
    pass.remoteResults ??= verify(pass.candidates);
    return (await pass.remoteResults).get(context);
  },
};
