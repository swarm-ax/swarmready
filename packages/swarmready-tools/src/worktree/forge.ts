import { shellQuote } from "../shared/output.ts";
import { requireProgram, resolveProgram } from "./git-program.ts";
import { inspectGithub } from "./git.ts";

export interface Pull {
  number: number;
  repository: string;
  branch: string;
  state: "open" | "merged" | "closed" | "unknown";
  head: string;
  labels: string[];
  labelsComplete: boolean;
}
export interface Observation {
  pulls: Pull[];
  complete: boolean;
  observedAt: number;
  expiresAt: number;
  upstream: "present" | "deleted" | "unknown";
  retained_head_sha?: string;
  next?: string;
}
export interface ResolvedPull {
  number: number;
  branch: string;
  head: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  isCrossRepository: boolean;
}
export interface PullBatchObservation {
  pulls: ReadonlyMap<number, ResolvedPull>;
  complete: boolean;
  observedAt: number;
  expiresAt: number;
  failedNumbers?: readonly number[];
}
export interface BranchLookupOptions {
  readonly resolveUpstream?: boolean;
}
export interface Forge {
  repository: string;
  maxAgeMs: number;
  now(): number;
  lookup(branch: string): Observation | Promise<Observation>;
  lookupPulls?(numbers: readonly number[]): PullBatchObservation | Promise<PullBatchObservation>;
  lookupBranches?(
    branches: readonly string[],
    options?: BranchLookupOptions,
  ): ReadonlyMap<string, Observation> | Promise<ReadonlyMap<string, Observation>>;
}

export function matches(pull: Pull, repository: string, branch: string): boolean {
  return pull.repository.toLowerCase() === repository.toLowerCase() && pull.branch === branch;
}

export function advertisedRefs(bytes: Buffer): Map<string, string> {
  const refs = new Map<string, string>();
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  for (const line of text.split("\n")) {
    if (!line) continue;
    const [sha, ref, ...rest] = line.split("\t");
    if (
      sha === undefined ||
      ref === undefined ||
      rest.length ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sha) ||
      refs.has(ref)
    )
      throw new Error("Invalid remote response");
    refs.set(ref, sha);
  }
  return refs;
}

interface GithubPull {
  number: number;
  headRepositoryOwner: { login: string } | null;
  headRepository: { name: string } | null;
  headRefName: string;
  headRefOid: string;
  state: string;
  labels: { name: string }[];
}
function decodePull(row: GithubPull): Pull {
  const login = row.headRepositoryOwner?.login;
  const name = row.headRepository?.name;
  if (typeof login !== "string" || !login || typeof name !== "string" || !name)
    throw new Error("Missing head repository");
  return {
    number: row.number,
    repository: login + "/" + name,
    branch: row.headRefName,
    head: row.headRefOid,
    state:
      row.state === "OPEN"
        ? "open"
        : row.state === "MERGED"
          ? "merged"
          : row.state === "CLOSED"
            ? "closed"
            : "unknown",
    labels: row.labels.map((label) => label.name),
    labelsComplete: row.labels.length < 100,
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeResolvedPull(row: unknown, number: number): ResolvedPull | undefined {
  if (!record(row) || row.number !== number) return;
  const { headRefName, headRefOid, isCrossRepository, state } = row;
  if (
    typeof headRefName !== "string" ||
    headRefName.trim() === "" ||
    /[\p{Cc}]/u.test(headRefName) ||
    typeof headRefOid !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(headRefOid) ||
    typeof isCrossRepository !== "boolean" ||
    (state !== "OPEN" && state !== "MERGED" && state !== "CLOSED")
  )
    return;
  return { number, branch: headRefName, head: headRefOid, isCrossRepository, state };
}

const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
// 25 * 100 PRs * 100 labels = 250k nodes, half of GitHub's 500k GraphQL node limit.
const branchBatchSize = 25;
const branchBatchConcurrency = 4;

function failedObservation(observedAt: number, maxAgeMs: number): Observation {
  return {
    observedAt,
    expiresAt: observedAt + maxAgeMs,
    pulls: [],
    complete: false,
    upstream: "unknown",
  };
}

function validBranchQueryName(branch: string): boolean {
  return branch.length > 0 && !/[\p{Cc}]/u.test(branch);
}

function decodeGraphqlPulls(connection: unknown): Pull[] | undefined {
  if (!record(connection) || !record(connection.pageInfo) || !Array.isArray(connection.nodes))
    return undefined;
  if (connection.pageInfo.hasNextPage !== false || connection.nodes.length >= 100) return undefined;
  const pulls: Pull[] = [];
  for (const row of connection.nodes) {
    if (!record(row)) return undefined;
    const { number, state, headRefOid, headRefName, headRepository, headRepositoryOwner, labels } =
      row;
    if (
      typeof number !== "number" ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      typeof state !== "string" ||
      typeof headRefOid !== "string" ||
      !shaPattern.test(headRefOid) ||
      typeof headRefName !== "string" ||
      !record(labels) ||
      !record(labels.pageInfo) ||
      typeof labels.pageInfo.hasNextPage !== "boolean" ||
      !Array.isArray(labels.nodes)
    )
      return undefined;
    const totalCount = labels.totalCount;
    if (
      totalCount !== undefined &&
      (typeof totalCount !== "number" || !Number.isSafeInteger(totalCount) || totalCount < 0)
    )
      return undefined;
    const labelNames: string[] = [];
    for (const label of labels.nodes) {
      if (!record(label) || typeof label.name !== "string" || label.name.length === 0)
        return undefined;
      labelNames.push(label.name);
    }
    if (
      headRepository === null &&
      headRepositoryOwner === null &&
      (state === "CLOSED" || state === "MERGED")
    )
      continue;
    const login = record(headRepositoryOwner) ? headRepositoryOwner.login : undefined;
    const repoName = record(headRepository) ? headRepository.name : undefined;
    if (typeof login !== "string" || !login || typeof repoName !== "string" || !repoName)
      return undefined;
    const labelsComplete =
      labels.nodes.length < 100 &&
      labels.pageInfo.hasNextPage === false &&
      (totalCount === undefined || totalCount === labels.nodes.length);
    pulls.push({
      number,
      repository: login + "/" + repoName,
      branch: headRefName,
      head: headRefOid,
      state:
        state === "OPEN"
          ? "open"
          : state === "MERGED"
            ? "merged"
            : state === "CLOSED"
              ? "closed"
              : "unknown",
      labels: labelNames,
      labelsComplete,
    });
  }
  return pulls;
}

function decodeGraphqlUpstream(
  repoData: Record<string, unknown>,
  alias: string,
  branch: string,
): Observation["upstream"] {
  if (!Object.hasOwn(repoData, alias)) return "unknown";
  const ref = repoData[alias];
  if (ref === null) return "deleted";
  if (
    record(ref) &&
    ref.prefix === "refs/heads/" &&
    ref.name === branch &&
    record(ref.target) &&
    ref.target.__typename === "Commit" &&
    typeof ref.target.oid === "string" &&
    shaPattern.test(ref.target.oid)
  )
    return "present";
  return "unknown";
}

export function github(
  repository: string,
  timeout: number,
  maxAgeMs: number,
  now = Date.now,
  lookup?: (args: string[]) => Promise<string>,
): Forge & Required<Pick<Forge, "lookupPulls" | "lookupBranches">> {
  const program = lookup === undefined ? resolveProgram("gh").catch(() => undefined) : undefined;
  const gh =
    lookup ?? (async (args) => inspectGithub(requireProgram(await program), args, timeout));
  async function lookupRetainedHead(result: Observation, number: number): Promise<void> {
    const ref = "pull/" + number + "/head";
    const args = ["api", "--hostname", "github.com", "repos/" + repository + "/git/ref/" + ref];
    result.next = "gh " + args.map(shellQuote).join(" ");
    try {
      const sha = retainedRefSha(JSON.parse(await gh(args)), "refs/" + ref);
      if (sha !== undefined) result.retained_head_sha = sha;
    } catch {
      // Leave retained_head_sha unset so exact-pr fails closed with result.next.
    }
  }
  return {
    repository,
    maxAgeMs,
    now,
    async lookup(branch) {
      const observedAt = now();
      const result: Observation = {
        observedAt,
        expiresAt: observedAt + maxAgeMs,
        pulls: [],
        complete: false,
        upstream: "unknown",
      };
      const rows: unknown = JSON.parse(
        await gh([
          "pr",
          "list",
          "--repo",
          "github.com/" + repository,
          "--state",
          "all",
          "--head",
          branch,
          "--limit",
          "100",
          "--json",
          "number,state,headRefOid,headRefName,headRepository,headRepositoryOwner,labels",
        ]),
      );
      if (!Array.isArray(rows) || rows.length >= 100) return result;
      result.pulls = rows
        .filter(
          (row: GithubPull) =>
            row.headRepository !== null ||
            row.headRepositoryOwner !== null ||
            (row.state !== "CLOSED" && row.state !== "MERGED"),
        )
        .map(decodePull);
      result.complete = true;
      const candidates = result.pulls.filter((p) => matches(p, repository, branch));
      const pull = candidates[0];
      if (
        !pull ||
        candidates.length !== 1 ||
        pull.state === "open" ||
        !Number.isSafeInteger(pull.number)
      )
        return result;
      // GitHub can return null for a retained pull ref through GraphQL.
      // The Git refs REST API exposes it under the same authenticated host.
      async function query(path: string) {
        const args = ["api", "--hostname", "github.com", "repos/" + repository + "/git/" + path];
        result.next = "gh " + args.map(shellQuote).join(" ");
        return JSON.parse(await gh(args)) as unknown;
      }
      try {
        const path = branch
          .split("/")
          .map((part) => encodeURIComponent(part))
          .join("/");
        const refs = await query("matching-refs/heads/" + path);
        if (!Array.isArray(refs) || !refs.every(validRef)) return result;
        const exact = refs.filter((ref) => ref.ref === "refs/heads/" + branch);
        if (exact.length === 1) result.upstream = "present";
        else if (exact.length === 0) {
          result.upstream = "deleted";
          const ref = "pull/" + pull.number + "/head";
          const sha = retainedRefSha(await query("ref/" + ref), "refs/" + ref);
          if (sha !== undefined) result.retained_head_sha = sha;
        }
      } catch {
        return result;
      }
      return result;
    },
    async lookupPulls(numbers) {
      const observedAt = now();
      const times = { observedAt, expiresAt: observedAt + maxAgeMs };
      const failed = (failedNumbers: readonly number[]): PullBatchObservation => ({
        ...times,
        pulls: new Map(),
        complete: false,
        failedNumbers,
      });
      const [owner, name, ...rest] = repository.split("/");
      if (
        owner === undefined ||
        owner === "" ||
        name === undefined ||
        name === "" ||
        rest.length ||
        numbers.some((id) => !Number.isSafeInteger(id) || id < 1)
      )
        return failed(numbers);
      const sorted = [...new Set(numbers)].sort((a, b) => a - b);
      const pulls = new Map<number, ResolvedPull>();
      for (let offset = 0; offset < sorted.length; offset += 50) {
        const chunk = sorted.slice(offset, offset + 50);
        const fields = chunk.map(
          (id) =>
            "p" +
            id +
            ": pullRequest(number: " +
            id +
            ") { number headRefName headRefOid isCrossRepository state }",
        );
        const query =
          "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { " +
          fields.join(" ") +
          " } }";
        try {
          const response: unknown = JSON.parse(
            await gh([
              "api",
              "--hostname",
              "github.com",
              "graphql",
              "-f",
              "owner=" + owner,
              "-f",
              "name=" + name,
              "-f",
              "query=" + query,
            ]),
          );
          if (!record(response) || !record(response.data) || !record(response.data.repository))
            return failed(chunk);
          const missing: number[] = [];
          for (const id of chunk) {
            const pull = decodeResolvedPull(response.data.repository["p" + id], id);
            if (pull === undefined) missing.push(id);
            else pulls.set(id, pull);
          }
          if (missing.length) return failed(missing);
          if (
            response.errors !== undefined &&
            (!Array.isArray(response.errors) || response.errors.length)
          )
            return failed(chunk);
        } catch {
          return failed(chunk);
        }
      }
      return { ...times, pulls, complete: true };
    },
    async lookupBranches(branches, options) {
      const unique = [...new Set(branches)].sort();
      const results = new Map<string, Observation>();
      if (unique.length === 0) return results;
      const [owner, name, ...rest] = repository.split("/");
      if (owner === undefined || owner === "" || name === undefined || name === "" || rest.length) {
        const observedAt = now();
        for (const branch of unique) results.set(branch, failedObservation(observedAt, maxAgeMs));
        return results;
      }
      const resolveUpstream = options?.resolveUpstream ?? true;
      const validBranches: string[] = [];
      for (const branch of unique) {
        if (validBranchQueryName(branch)) validBranches.push(branch);
        else results.set(branch, failedObservation(now(), maxAgeMs));
      }
      const chunks: string[][] = [];
      for (let offset = 0; offset < validBranches.length; offset += branchBatchSize)
        chunks.push(validBranches.slice(offset, offset + branchBatchSize));
      const runChunk = async (chunk: readonly string[]) => {
        const observedAt = now();
        const varDefs = ["$owner: String!", "$name: String!"];
        const fields: string[] = [];
        const args = [
          "api",
          "--hostname",
          "github.com",
          "graphql",
          "-f",
          "owner=" + owner,
          "-f",
          "name=" + name,
        ];
        for (let i = 0; i < chunk.length; i++) {
          const branch = chunk[i];
          if (branch === undefined) continue;
          varDefs.push("$b" + i + ": String!");
          args.push("-f", "b" + i + "=" + branch);
          fields.push(
            "b" +
              i +
              ": pullRequests(headRefName: $b" +
              i +
              ", first: 100, states: [OPEN, MERGED, CLOSED]) { pageInfo { hasNextPage } nodes { number state headRefOid headRefName headRepository { name } headRepositoryOwner { login } labels(first: 100) { totalCount pageInfo { hasNextPage } nodes { name } } } }",
          );
          if (resolveUpstream) {
            varDefs.push("$r" + i + ": String!");
            args.push("-f", "r" + i + "=refs/heads/" + branch);
            fields.push(
              "r" +
                i +
                ": ref(qualifiedName: $r" +
                i +
                ") { prefix name target { __typename oid } }",
            );
          }
        }
        const query =
          "query(" +
          varDefs.join(", ") +
          ") { repository(owner: $owner, name: $name) { " +
          fields.join(" ") +
          " } }";
        args.push("-f", "query=" + query);
        let repoData: Record<string, unknown>;
        try {
          const response: unknown = JSON.parse(await gh(args));
          if (
            !record(response) ||
            !record(response.data) ||
            !record(response.data.repository) ||
            (response.errors !== undefined &&
              (!Array.isArray(response.errors) || response.errors.length > 0))
          ) {
            for (const branch of chunk)
              results.set(branch, failedObservation(observedAt, maxAgeMs));
            return;
          }
          repoData = response.data.repository;
        } catch {
          for (const branch of chunk) results.set(branch, failedObservation(observedAt, maxAgeMs));
          return;
        }
        for (let i = 0; i < chunk.length; i++) {
          const branch = chunk[i];
          if (branch === undefined) continue;
          const prAlias = "b" + i;
          const pulls = Object.hasOwn(repoData, prAlias)
            ? decodeGraphqlPulls(repoData[prAlias])
            : undefined;
          if (pulls === undefined) {
            results.set(branch, failedObservation(observedAt, maxAgeMs));
            continue;
          }
          const result: Observation = {
            observedAt,
            expiresAt: observedAt + maxAgeMs,
            pulls,
            complete: true,
            upstream: resolveUpstream
              ? decodeGraphqlUpstream(repoData, "r" + i, branch)
              : "unknown",
          };
          if (resolveUpstream && result.upstream === "deleted") {
            const candidates = result.pulls.filter((p) => matches(p, repository, branch));
            const pull = candidates[0];
            if (
              pull !== undefined &&
              candidates.length === 1 &&
              (pull.state === "merged" || pull.state === "closed") &&
              Number.isSafeInteger(pull.number)
            )
              await lookupRetainedHead(result, pull.number);
          }
          results.set(branch, result);
        }
      };
      for (let i = 0; i < chunks.length; i += branchBatchConcurrency) {
        const wave = chunks.slice(i, i + branchBatchConcurrency);
        await Promise.all(wave.map((chunk) => runChunk(chunk)));
      }
      const ordered = new Map<string, Observation>();
      for (const branch of unique) {
        const obs = results.get(branch);
        if (obs !== undefined) ordered.set(branch, obs);
      }
      return ordered;
    },
  };
}
interface Ref {
  ref: string;
  object: { type: string; sha: string };
}
function validRef(value: unknown): value is Ref {
  if (!record(value) || typeof value.ref !== "string" || !record(value.object)) return false;
  return (
    value.object.type === "commit" &&
    typeof value.object.sha === "string" &&
    shaPattern.test(value.object.sha)
  );
}
function retainedRefSha(value: unknown, expectedRef: string): string | undefined {
  if (!record(value) || value.ref !== expectedRef || !record(value.object)) return undefined;
  const { type, sha } = value.object;
  if (type !== "commit" || typeof sha !== "string" || !shaPattern.test(sha)) return undefined;
  return sha;
}
