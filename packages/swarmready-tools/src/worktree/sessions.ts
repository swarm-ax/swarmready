import { dirname, isAbsolute } from "node:path";

type TerminalState = "completed" | "closed" | "cancelled" | "failed" | "rolled_back";

type SessionPull = { forge: string; repo: string; id: number | string; head_sha?: string };

export type SessionRecord = {
  id: string;
  state: "running" | "open" | "paused" | TerminalState;
  settled: boolean;
  resumable: boolean;
  retry: boolean;
} & (
  | { checkout: "none"; path?: never; admin_dir?: never; branch?: never; pr?: never }
  | {
      checkout?: never;
      path?: string;
      admin_dir?: string;
      branch?: string;
      pr?: SessionPull;
    }
);

export interface SessionExport {
  repo: string;
  complete: boolean;
  observed_at: string;
  sessions: SessionRecord[];
}

export interface SessionReadInput {
  repo: string;
  /** Canonical paths from Git's worktree registrations. */
  primaryRoot: string;
  linkedWorktreeRoots: readonly string[];
  state?: string;
  lookupTimeoutMs?: number;
  now?: number;
}

export interface SessionHarnessAdapter {
  readonly id: string;
  read(input: SessionReadInput): Promise<SessionExport>;
}

export function sessionText(value: unknown): value is string {
  // oxlint-disable-next-line no-control-regex -- Reject ASCII control bytes in metadata and file paths.
  return typeof value === "string" && value.trim() !== "" && !/[\u0000-\u001f\u007f]/u.test(value);
}

/** commonDir is the real path to Git's common directory. */
export function sessionRepo(commonDir: string, origin?: string, override?: string): string {
  if (override !== undefined) {
    if (!sessionText(override)) throw new Error("Set a nonempty repository ID.");
    return override;
  }
  if (origin === undefined || origin === "") return dirname(commonDir);
  if (!sessionText(origin)) throw new Error("Supply a valid Git origin URL.");
  if (/^file:\/\//iu.test(origin) || isAbsolute(origin) || /^\.{1,2}\//u.test(origin))
    return dirname(commonDir);
  if (!origin.includes(":")) return dirname(commonDir);
  const url = /^(https?|ssh|git):\/\//iu.test(origin) ? URL.parse(origin) : null;
  const scp = origin.includes("://")
    ? null
    : /^(?:[^@/:\s]+@)?([\w.-]+|\[[\da-f:]+\]):([^:\s]+)$/iu.exec(origin);
  const host = url?.hostname ?? scp?.[1];
  const path = (url?.pathname ?? scp?.[2] ?? "")
    .replace(/^\/+|\/+$/gu, "")
    .replace(/\.git$/iu, "")
    .replace(/\/+$/gu, "");
  if (host !== undefined && host !== "" && path !== "") return (host + "/" + path).toLowerCase();
  throw new Error("Set a repository ID or configure a supported Git origin URL.");
}

export function sessionObservation(input: SessionReadInput): SessionExport {
  const now = Date.now();
  const observed = input.now ?? now;
  if (!sessionText(input.repo) || !Number.isSafeInteger(observed) || observed > now)
    throw new Error("Supply a repository ID and a valid observation clock.");
  const observed_at = new Date(observed).toISOString();
  if (observed_at.length !== 24) throw new Error("Supply a four-digit observation year.");
  return { repo: input.repo, complete: false, observed_at, sessions: [] };
}
