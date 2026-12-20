import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runCommand } from "./git.ts";

interface Job {
  id: number;
  name: string;
  status: string;
  check_run_url?: string;
  conclusion: string | null;
  steps?: readonly { conclusion: string | null }[];
}

interface JobPage {
  jobs: readonly Job[];
}

type JobPages = readonly JobPage[];

interface Annotation {
  annotation_level: string;
  message: string;
}

interface IssueMessage {
  body: string | null;
  user: { login: string } | null;
}

interface Issue extends IssueMessage {
  number: number;
  title: string;
  state: string;
  comments: number;
  pull_request?: object;
}

// One macOS image runs the three runtimes from tools-matrix.yml.
const expectedMacOSLegs = 3;

function macOSJobs(pages: JobPages) {
  const current = new Map<string, Job>();
  for (const { jobs } of pages) {
    for (const job of jobs) {
      if (!job.name.startsWith("matrix / macos-")) continue;
      // Failed-job reruns keep jobs from earlier attempts that were not retried.
      const previous = current.get(job.name);
      if (previous === undefined || job.id > previous.id) current.set(job.name, job);
    }
  }
  return [...current.values()];
}

function requireMacOS(pages: JobPages) {
  const jobs = macOSJobs(pages);
  return (
    jobs.length === expectedMacOSLegs &&
    jobs.every((job) => job.status === "completed" && job.conclusion === "success")
  );
}

const issueTitle = "macOS tools validation failed on main";
const runnerFailureMessage =
  /^(?:The job was not acquired by Runner\b|The (?:self-hosted |hosted )?runner(?:: [^\r\n]{1,256}?)? (?:has )?(?:lost communication|lost connection|stopped communicating) with (?:the server|GitHub)\b|The runner has received a shutdown signal\b)/iu;

function environment(name: string) {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`Set ${name} in the tools workflow.`);
  return value;
}

function gh(args: string[]) {
  const result = runCommand("gh", args, process.cwd());
  if (result.status !== 0) {
    throw new Error(
      `GitHub CLI ${args[0]} failed: ${result.stderr.trim()}. Check the workflow token and run gh run rerun ${environment("GITHUB_RUN_ID")} --failed.`,
    );
  }
  return result.stdout;
}

function listPages<T>(endpoint: string) {
  return JSON.parse(gh(["api", "--paginate", "--slurp", endpoint])) as T[];
}

function runnerAnnotations(repo: string, job: Job) {
  const checkId = /\/check-runs\/([1-9]\d*)$/u.exec(job.check_run_url ?? "")?.[1] ?? job.id;
  const endpoint = `repos/${repo}/check-runs/${checkId}/annotations?per_page=100`;
  try {
    return listPages<Annotation[]>(endpoint)
      .flat()
      .filter((annotation) => annotation.annotation_level === "failure")
      .map((annotation) => annotation.message);
  } catch {
    console.error(
      `::warning::Could not read check-run annotations for job ${job.id}. Inspect them with gh api ${endpoint}.`,
    );
    return [];
  }
}

function hasReport(message: IssueMessage, marker: string) {
  return (
    message.user?.login === "github-actions[bot]" &&
    message.body?.split("\n").includes(marker) === true
  );
}

function reportMacOS() {
  const repo = environment("GITHUB_REPOSITORY");
  const runId = environment("GITHUB_RUN_ID");
  const pages = listPages<JobPage>(
    `repos/${repo}/actions/runs/${runId}/jobs?filter=all&per_page=100`,
  );
  const failed: string[] = [];
  const runnerFailures: string[] = [];
  for (const job of macOSJobs(pages)) {
    if (job.conclusion !== "cancelled" && job.conclusion !== "failure") continue;
    if (
      job.conclusion === "failure" &&
      job.steps?.some((step) => step.conclusion === "failure") === true
    ) {
      failed.push(job.name);
      continue;
    }
    const messages = runnerAnnotations(repo, job);
    const timeout = messages.some((message) =>
      /^The job has exceeded the maximum execution time\b/iu.test(message),
    );
    const runnerFailure = messages.some((message) => runnerFailureMessage.test(message));
    (runnerFailure && !timeout ? runnerFailures : failed).push(job.name);
  }

  if (runnerFailures.length > 0) {
    const summary = [
      "macOS jobs with confirmed runner failures:",
      ...runnerFailures.map((name) => `- ${name}`),
      `Inspect runner status and run \`gh run rerun ${runId} --failed\` once.`,
    ];
    appendFileSync(environment("GITHUB_STEP_SUMMARY"), summary.join("\n") + "\n");
  }
  if (failed.length === 0) return;

  const sha = environment("GITHUB_SHA");
  const marker = `<!-- tools-macos-commit:${sha} -->`;
  const issues = listPages<Issue[]>(`repos/${repo}/issues?state=all&per_page=100`)
    .flat()
    .filter((issue) => issue.pull_request === undefined && issue.title === issueTitle);
  for (const issue of issues) {
    if (hasReport(issue, marker)) return;
    if (issue.comments === 0) continue;
    const comments = listPages<IssueMessage[]>(
      `repos/${repo}/issues/${issue.number}/comments?per_page=100`,
    ).flat();
    if (comments.some((comment) => hasReport(comment, marker))) return;
  }

  const body = [
    marker,
    "",
    `Tools validation failed on merged commit \`${sha}\`.`,
    "",
    `Run: ${environment("GITHUB_SERVER_URL")}/${repo}/actions/runs/${runId}/attempts/${environment("GITHUB_RUN_ATTEMPT")}`,
    "",
    ...failed.map((name) => `- ${name}`),
  ];
  const bodyFile = join(environment("RUNNER_TEMP"), "tools-macos-issue.md");
  writeFileSync(bodyFile, body.join("\n") + "\n");
  const open = issues.find((issue) => issue.state === "open");
  const action =
    open === undefined ? ["create", "--title", issueTitle] : ["comment", String(open.number)];
  const url = gh(["issue", ...action, "--repo", repo, "--body-file", bodyFile]);
  console.log(url.trim());
}

if (import.meta.main) {
  try {
    if (process.argv[2] === "require-macos") {
      const pages = JSON.parse(readFileSync(0, "utf8")) as JobPages;
      if (!requireMacOS(pages)) {
        throw new Error(
          `Expected ${expectedMacOSLegs} successful macOS jobs. Inspect the matrix, then run gh run rerun ${environment("GITHUB_RUN_ID")} --failed.`,
        );
      }
    } else if (process.argv[2] === "report-macos") {
      reportMacOS();
    } else {
      throw new Error(
        "Use require-macos with Actions jobs JSON on stdin, or report-macos in the main workflow.",
      );
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message.replaceAll(/\s+/gu, " ")}`);
    process.exitCode = 1;
  }
}
