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
export interface Forge {
  repository: string;
  maxAgeMs: number;
  now(): number;
  lookup(branch: string): Observation | Promise<Observation>;
  lookupPulls?(numbers: readonly number[]): PullBatchObservation | Promise<PullBatchObservation>;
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
    headRefOid.length !== 40 ||
    !/^[a-f0-9]+$/u.test(headRefOid) ||
    typeof isCrossRepository !== "boolean" ||
    (state !== "OPEN" && state !== "MERGED" && state !== "CLOSED")
  )
    return;
  return { number, branch: headRefName, head: headRefOid, isCrossRepository, state };
}

export function github(
  repository: string,
  timeout: number,
  maxAgeMs: number,
  now = Date.now,
  lookup?: (args: string[]) => Promise<string>,
): Forge & Required<Pick<Forge, "lookupPulls">> {
  const program = lookup === undefined ? resolveProgram("gh").catch(() => undefined) : undefined;
  const gh =
    lookup ?? (async (args) => inspectGithub(requireProgram(await program), args, timeout));
  return {
    repository,
    maxAgeMs,
    now,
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
          const retained = await query("ref/" + ref);
          if (validRef(retained) && retained.ref === "refs/" + ref)
            result.retained_head_sha = retained.object.sha;
        }
      } catch {
        return result;
      }
      return result;
    },
  };
}
interface Ref {
  ref: string;
  object: { type: string; sha: string };
}
function validRef(value: unknown): value is Ref {
  const ref = value as Partial<Ref>;
  return (
    value !== null &&
    typeof ref.ref === "string" &&
    ref.object?.type === "commit" &&
    typeof ref.object.sha === "string" &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(ref.object.sha)
  );
}
