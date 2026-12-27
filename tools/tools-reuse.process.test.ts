import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { runCommand } from "./git.ts";
import {
  artifactPrefix,
  linuxImages,
  maxAgeMs,
  releaseWorkflow,
  requiredJobs,
  runtimes,
  uploadStep,
} from "./tools-reuse.ts";

interface WorkflowJob {
  name?: string;
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  strategy?: { matrix: { os: string[]; node: string[] } };
  steps?: {
    id?: string;
    name?: string;
    if?: string;
    uses?: string;
    with?: Record<string, string>;
    run?: string;
    env?: Record<string, string>;
  }[];
}

function readWorkflow(name: string) {
  return parse(
    readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8"),
  ) as { jobs: Record<string, WorkflowJob | undefined> };
}

const repo = "owner/repo";
const repositoryId = 42;

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "tools-reuse-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, "scratch");
  mkdirSync(dir);
  function git(...args: string[]) {
    const result = runCommand("git", args, cwd);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.trim();
  }
  function write(file: string, contents: string) {
    const target = join(cwd, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  function commit(message: string) {
    git("add", "--all");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=noreply@example.invalid",
      "commit",
      "-qm",
      message,
    );
    return git("rev-parse", "HEAD");
  }
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "noreply@example.invalid");
  write(".gitignore", "/scratch/\n");
  for (const file of [
    releaseWorkflow,
    ".github/workflows/tools-build.yml",
    ".github/workflows/tools-matrix.yml",
    ".github/workflows/tools-main.yml",
    ".nvmrc",
    "tools/git.ts",
    "tools/tools-changed.sh",
    "tools/tools-reuse.ts",
  ]) {
    const target = join(cwd, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(new URL(`../${file}`, import.meta.url), target);
  }
  write("packages/swarmready-tools/tool.ts", "export const value = 1;\n");
  const base = commit("base");
  git("switch", "-qc", "topic");
  write("packages/swarmready-tools/tool.ts", "export const value = 2;\n");
  const head = commit("PR head");
  git("switch", "--detach", base);
  git("merge", "--no-ff", "-qm", "PR merge ref", head);

  const output = join(dir, "output");
  const api = join(dir, "api.json");
  const requests = join(dir, "requests");
  writeFileSync(
    join(dir, "gh"),
    `#!${process.execPath}
const fs = require("node:fs");
const endpoint = process.argv.at(-1);
fs.appendFileSync(process.env.REQUESTS, endpoint + "\\n");
const result = JSON.parse(fs.readFileSync(process.env.API, "utf8"))[endpoint];
if (result === undefined) process.exit(1);
process.stdout.write(JSON.stringify(result));
`,
    { mode: 0o755 },
  );
  function run(
    mode: "mark" | "probe",
    overrides: Record<string, string> = {},
    responses: Record<string, unknown> = {},
  ) {
    writeFileSync(output, "");
    writeFileSync(requests, "");
    writeFileSync(api, JSON.stringify(responses));
    const environment = {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: dir,
      RUNNER_OS: "Linux",
      RUNNER_ARCH: "X64",
      GITHUB_REPOSITORY: repo,
      GITHUB_REPOSITORY_ID: String(repositoryId),
      GITHUB_EVENT_NAME: mode === "mark" ? "pull_request" : "merge_group",
      GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1-test",
      GITHUB_REF_TYPE: "branch",
      GITHUB_SHA: git("rev-parse", "HEAD"),
      BASE_SHA: base,
      PR_BASE_REF: "main",
      PR_HEAD_REPOSITORY_ID: String(repositoryId),
      PR_HEAD_SHA: head,
      REQUESTS: requests,
      API: api,
      ...overrides,
    };
    const result = runCommand(
      "env",
      [
        "-i",
        `AGENT_EVIDENCE_ROOT_WITHIN=${dir}`,
        ...Object.entries(environment).map(([name, value]) => `${name}=${value}`),
        process.execPath,
        fileURLToPath(new URL("./tools-reuse.ts", import.meta.url)),
        mode,
      ],
      cwd,
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return { output: readFileSync(output, "utf8"), requests: readFileSync(requests, "utf8") };
  }
  return { base, head, run, git, write, commit };
}

function markerKey(output: string) {
  const key = /^key=([0-9a-f]{64})$/mu.exec(output)?.[1];
  assert.ok(key !== undefined, output);
  const marker = /^path=(.*)$/mu.exec(output)?.[1];
  assert.ok(marker !== undefined);
  assert.equal(readFileSync(marker, "utf8"), `${key}\n`);
  return key;
}

function records(key: string, base: string, head: string, consumerBase = base) {
  const now = Date.now();
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const id = 100;
  const artifact = {
    id: 200,
    name: artifactPrefix + key,
    created_at: ago(1_000),
    expired: false,
    workflow_run: {
      id,
      repository_id: repositoryId,
      head_repository_id: repositoryId,
      head_sha: head,
    },
  };
  const run = {
    id,
    path: releaseWorkflow,
    status: "completed",
    conclusion: "success",
    event: "pull_request",
    run_attempt: 1,
    repository: { id: repositoryId },
    head_repository: { id: repositoryId },
    head_sha: head,
    pull_requests: [
      {
        base: { ref: "main", sha: base, repo: { id: repositoryId } },
        head: { sha: head, repo: { id: repositoryId } },
      },
    ],
  };
  const jobs = [...requiredJobs].map(([name, steps]) => ({
    name,
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    head_sha: head,
    steps: steps.map((step) => ({
      name: step,
      status: "completed",
      conclusion: "success",
      started_at: ago(2_000),
      completed_at: ago(500),
    })),
  }));
  const compare = {
    status: "ahead",
    behind_by: 0,
    merge_base_commit: { sha: base },
    files: [{ filename: "packages/swarmready-tools/tool.ts", previous_filename: "" }],
  };
  const responses = {
    [`repos/${repo}/actions/artifacts?name=${artifact.name}&per_page=5`]: { artifacts: [artifact] },
    [`repos/${repo}/actions/runs/${id}`]: run,
    [`repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`]: [{ jobs }],
    [`repos/${repo}/compare/${consumerBase}...${head}`]: compare,
  };
  return { artifact, run, jobs, compare, responses, ago };
}

await test("a PR marker covers the matching tools subtree on merge groups and main pushes", (t) => {
  const { base, head, run, write, commit } = fixture(t);
  const key = markerKey(run("mark").output);
  const { responses } = records(key, base, head);
  write("README.md", "Unrelated queue changes\n");
  commit("queue head with extra docs");
  assert.equal(run("probe", {}, responses).output, "linux=true\n");
  const push = { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
  assert.equal(run("probe", push, responses).output, "linux=true\n");
  assert.equal(run("probe", { RUNNER_ARCH: "ARM64" }, responses).output, "linux=false\n");
  assert.equal(run("probe", { RUNNER_OS: "macOS" }, responses).output, "linux=false\n");

  write("packages/swarmready-tools/tool.ts", "export const value = 3;\n");
  commit("different tools content");
  assert.equal(run("probe", {}, responses).output, "linux=false\n");
});

await test("a diverged PR validates a later main base even after GitHub clears its association", (t) => {
  const { base, head, run, git, write, commit } = fixture(t);
  const key = markerKey(run("mark").output);
  git("switch", "main");
  write("README.md", "Main advanced with unrelated docs\n");
  const consumerBase = commit("advance main");
  git("merge", "--squash", "topic");
  commit("apply tools revision to new base");
  const data = records(key, base, head, consumerBase);
  data.compare.status = "diverged";
  data.compare.behind_by = 1;
  assert.equal(run("probe", { BASE_SHA: consumerBase }, data.responses).output, "linux=true\n");
  data.run.pull_requests = [];
  const push = {
    BASE_SHA: consumerBase,
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
  };
  assert.equal(run("probe", push, data.responses).output, "linux=true\n");
  data.compare.merge_base_commit.sha = "f".repeat(40);
  assert.equal(run("probe", push, data.responses).output, "linux=false\n");
});

await test("a missing first candidate and bounded timestamp skew still allow a verified PR", (t) => {
  const { base, head, run } = fixture(t);
  const key = markerKey(run("mark").output);
  const data = records(key, base, head);
  const candidate = {
    ...data.artifact,
    id: 201,
    workflow_run: { ...data.artifact.workflow_run, id: 999 },
  };
  const endpoint = `repos/${repo}/actions/artifacts?name=${artifactPrefix}${key}&per_page=5`;
  const responses = { ...data.responses, [endpoint]: { artifacts: [candidate, data.artifact] } };
  data.artifact.created_at = data.ago(-30_000);
  assert.equal(run("probe", {}, responses).output, "linux=true\n");
  data.artifact.created_at = data.ago(6_000);
  assert.equal(run("probe", {}, responses).output, "linux=true\n");
  data.artifact.created_at = data.ago(-65_000);
  assert.equal(run("probe", {}, responses).output, "linux=false\n");
});

await test("a missing marker or API failure selects the full matrix", (t) => {
  const { run } = fixture(t);
  const key = markerKey(run("mark").output);
  assert.equal(run("probe").output, "linux=false\n");
  const response = {
    [`repos/${repo}/actions/artifacts?name=${artifactPrefix}${key}&per_page=5`]: { artifacts: [] },
  };
  assert.equal(run("probe", {}, response).output, "linux=false\n");
});

await test("tags, non-main pushes, dispatch and scheduled runs never query artifacts", (t) => {
  const { run } = fixture(t);
  for (const event of [
    { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/tags/tools-v1", GITHUB_REF_TYPE: "tag" },
    { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/other", GITHUB_REF_TYPE: "branch" },
    { GITHUB_EVENT_NAME: "schedule" },
    { GITHUB_EVENT_NAME: "workflow_dispatch" },
    { GITHUB_EVENT_NAME: "pull_request" },
  ]) {
    assert.deepEqual(run("probe", event), { output: "linux=false\n", requests: "" });
    if (event.GITHUB_EVENT_NAME !== "pull_request") assert.equal(run("mark", event).output, "");
  }
});

await test("forks, mismatched checkout parents and producer drift cannot publish markers", (t) => {
  const { run, git, write, commit } = fixture(t);
  assert.equal(run("mark", { PR_HEAD_REPOSITORY_ID: "7" }).output, "");
  assert.equal(run("mark", { PR_BASE_REF: "release" }).output, "");
  assert.equal(run("mark", { PR_HEAD_SHA: "a".repeat(40) }).output, "");

  git("switch", "topic");
  write("tools/git.ts", "// unmerged producer\n");
  const head = commit("change producer");
  git("switch", "main");
  git("merge", "--no-ff", "-qm", "new PR merge ref", head);
  assert.equal(run("mark", { PR_HEAD_SHA: head }).output, "");
  assert.deepEqual(run("probe"), { output: "linux=false\n", requests: "" });
});

function entry<T>(list: readonly T[], index: number): T {
  const value = list.at(index);
  assert.ok(value !== undefined);
  return value;
}

function jobNamed(jobs: ReturnType<typeof records>["jobs"], name: string) {
  const job = jobs.find((candidate) => candidate.name === name);
  assert.ok(job !== undefined, name);
  return job;
}

const rejectionRows: [string, (data: ReturnType<typeof records>) => void][] = [
  [
    "an expired artifact",
    ({ artifact }) => {
      artifact.expired = true;
    },
  ],
  [
    "a marker over two hours old",
    ({ artifact, ago }) => {
      artifact.created_at = ago(maxAgeMs + 1);
    },
  ],
  [
    "a marker with the wrong key",
    ({ artifact }) => {
      artifact.name += "0";
    },
  ],
  [
    "a marker outside the gate upload window",
    ({ artifact, ago }) => {
      artifact.created_at = ago(8_000);
    },
  ],
  [
    "a marker bound to another head",
    ({ artifact }) => {
      artifact.workflow_run.head_sha = "f".repeat(40);
    },
  ],
  [
    "a marker bound to a fork",
    ({ artifact }) => {
      artifact.workflow_run.head_repository_id = 7;
    },
  ],
  [
    "a run on a fork",
    ({ run }) => {
      run.head_repository.id = 7;
    },
  ],
  [
    "a run with multiple pull request associations",
    ({ run }) => {
      run.pull_requests.push(entry(run.pull_requests, 0));
    },
  ],
  [
    "a run for a PR outside main",
    ({ run }) => {
      entry(run.pull_requests, 0).base.ref = "release";
    },
  ],
  [
    "a run for another workflow",
    ({ run }) => {
      run.path = ".github/workflows/validate.yml";
    },
  ],
  [
    "a run from a merge group",
    ({ run }) => {
      run.event = "merge_group";
    },
  ],
  [
    "an in-progress run",
    ({ run }) => {
      run.status = "in_progress";
    },
  ],
  [
    "a failed run",
    ({ run }) => {
      run.conclusion = "failure";
    },
  ],
  [
    "a changed producer",
    ({ compare }) => {
      entry(compare.files, 0).filename = "tools/tools-reuse.ts";
    },
  ],
  [
    "a changed packaging harness",
    ({ compare }) => {
      entry(compare.files, 0).filename = "packages/swarmready-tools/npm/smoke.sh";
    },
  ],
  [
    "a renamed producer",
    ({ compare }) => {
      entry(compare.files, 0).previous_filename = releaseWorkflow;
    },
  ],
  [
    "a truncated producer diff",
    ({ compare }) => {
      compare.files = Array.from({ length: 300 }, () => entry(compare.files, 0));
    },
  ],
  [
    "a missing matrix leg",
    ({ jobs }) => {
      const leg = jobNamed(jobs, "matrix / ubuntu-24.04 / bun");
      jobs.splice(jobs.indexOf(leg), 1);
    },
  ],
  [
    "a missing Darwin native build",
    ({ jobs }) => {
      jobs.splice(
        0,
        jobs.length,
        ...jobs.filter(({ name }) => name !== "build / native (darwin-arm64)"),
      );
    },
  ],
  [
    "a missing JavaScript package build step",
    ({ jobs }) => {
      const job = jobNamed(jobs, "build / package");
      job.steps = job.steps.filter(({ name }) => name !== "Build the JavaScript package");
    },
  ],
  [
    "a skipped build",
    ({ jobs }) => {
      jobNamed(jobs, "build / native (linux-arm64)").conclusion = "skipped";
    },
  ],
  [
    "a failed native build step",
    ({ jobs }) => {
      entry(jobNamed(jobs, "build / native (linux-x64)").steps, 0).conclusion = "failure";
    },
  ],
  [
    "an invalid run attempt even when every job has that attempt",
    ({ run, jobs }) => {
      run.run_attempt = 0;
      for (const job of jobs) job.run_attempt = 0;
    },
  ],
  [
    "a stale gate attempt",
    ({ run }) => {
      run.run_attempt++;
    },
  ],
  [
    "a gate rerun paired with an older build",
    ({ jobs }) => {
      jobNamed(jobs, "build / package").run_attempt = 0;
    },
  ],
  [
    "a skipped gate upload",
    ({ jobs }) => {
      entry(entry(jobs, -1).steps, -1).conclusion = "skipped";
    },
  ],
];

await test("reuse fails closed on incomplete or mismatched GitHub metadata", (t) => {
  const { base, head, run } = fixture(t);
  const key = markerKey(run("mark").output);
  for (const [name, edit] of rejectionRows) {
    const data = records(key, base, head);
    edit(data);
    assert.equal(run("probe", {}, data.responses).output, "linux=false\n", name);
  }
});

await test("reuse accepts a successful Darwin transport matrix and requires both transport lanes", (t) => {
  const { base, head, run } = fixture(t);
  const key = markerKey(run("mark").output);
  const data = records(key, base, head);
  const linux = jobNamed(data.jobs, "matrix / ubuntu-24.04 / 24.17.0");
  const linuxTransport = linux.steps.find(
    (step) => step.name === "Run the optimized GNU and musl transports",
  );
  assert.ok(linuxTransport !== undefined);
  const darwinTransport = {
    ...linuxTransport,
    name: "Run the cross-linked Darwin arm64 transport",
  };
  data.jobs.push({ ...linux, name: "matrix / macos-15", steps: [darwinTransport] });
  assert.equal(run("probe", {}, data.responses).output, "linux=true\n");
  darwinTransport.conclusion = "skipped";
  assert.equal(run("probe", {}, data.responses).output, "linux=false\n");
  darwinTransport.conclusion = "success";
  linuxTransport.conclusion = "skipped";
  assert.equal(run("probe", {}, data.responses).output, "linux=false\n");
});

await test("reuse requires strict retirement on both Linux architectures", (t) => {
  const { base, head, run } = fixture(t);
  const key = markerKey(run("mark").output);
  for (const os of linuxImages) {
    const data = records(key, base, head);
    const leg = jobNamed(data.jobs, `matrix / ${os} / 24.17.0`);
    const index = leg.steps.findIndex((step) => step.name === "Check strict retirement in Linux");
    const step = leg.steps[index];
    assert.ok(step);
    assert.equal(run("probe", {}, data.responses).output, "linux=true\n");
    step.conclusion = "skipped";
    assert.equal(run("probe", {}, data.responses).output, "linux=false\n");
    leg.steps.splice(index, 1);
    assert.equal(run("probe", {}, data.responses).output, "linux=false\n");
  }
});

await test("every required PR job and step matches the workflows", () => {
  const release = readWorkflow("tools-release");
  const { native, package: pack } = readWorkflow("tools-build").jobs;
  const nativeName = native?.name;
  assert.ok(nativeName !== undefined && pack !== undefined);
  const smoke = readWorkflow("tools-matrix").jobs.smoke;
  assert.deepEqual(smoke?.strategy?.matrix, { os: linuxImages, node: runtimes });
  const names = (job: WorkflowJob | undefined) => (job?.steps ?? []).map((step) => step.name);
  const stepsOf = new Map([
    ["changes", names(release.jobs.changes)],
    ...["linux-x64", "linux-arm64", "darwin-arm64"].map(
      (target) =>
        [`build / ${nativeName.replace("${{ matrix.target }}", target)}`, names(native)] as const,
    ),
    [`build / ${pack.name ?? "package"}`, names(pack)],
    ["tools-gate", names(release.jobs["tools-gate"])],
    ...linuxImages.flatMap((os) =>
      runtimes.map((runtime) => [`matrix / ${os} / ${runtime}`, names(smoke)] as const),
    ),
  ]);
  assert.deepEqual([...requiredJobs.keys()].sort(), [...stepsOf.keys()].sort());
  for (const [job, steps] of requiredJobs) {
    for (const step of steps)
      assert.ok(stepsOf.get(job)?.includes(step) === true, `${job}: ${step}`);
  }
});

await test("only a same-repository PR gate uploads a tools validation marker", () => {
  const release = readWorkflow("tools-release");
  const gate = release.jobs["tools-gate"];
  const checkout = gate?.steps?.find((step) => step.id === "marker-checkout");
  const upload = gate?.steps?.find((step) => step.name === uploadStep);
  assert.match(checkout?.if ?? "", /github.event_name == 'pull_request'/u);
  assert.match(
    checkout?.if ?? "",
    /github.event.pull_request.head.repo.id == github.repository_id/u,
  );
  assert.match(
    checkout?.if ?? "",
    /needs.build.result == 'success' && needs.matrix.result == 'success'/u,
  );
  assert.equal(upload?.uses?.startsWith("actions/upload-artifact@"), true);
  assert.equal(upload.with?.name, `${artifactPrefix}\${{ steps.marker.outputs.key }}`);
  assert.equal(upload.if, "steps.marker.outcome == 'success' && steps.marker.outputs.key != ''");
  for (const [name, job] of Object.entries(release.jobs)) {
    if (name !== "tools-gate")
      assert.ok(job?.steps?.every((step) => step.name !== uploadStep) ?? true);
  }
});

await test("tag pushes cannot select tools validation reuse", () => {
  const release = readWorkflow("tools-release");
  const main = readWorkflow("tools-main");
  assert.match(release.jobs.reuse?.if ?? "", /^github.event_name == 'merge_group' && /u);
  assert.match(
    release.jobs.build?.if ?? "",
    /!\(github.event_name == 'merge_group' && needs.reuse.result == 'success' && needs.reuse.outputs.linux == 'true'\)/u,
  );
  assert.match(main.jobs.reuse?.if ?? "", /^github.event_name == 'push' && /u);
  for (const workflow of [release, main]) {
    const reuse = workflow.jobs.reuse;
    assert.equal(reuse?.needs, "changes");
    assert.deepEqual(reuse.permissions, { actions: "read", contents: "read" });
    assert.deepEqual(reuse.outputs, { linux: "${{ steps.probe.outputs.linux }}" });
    assert.equal(
      reuse.steps?.find((step) => step.id === "probe")?.run,
      "node tools/tools-reuse.ts",
    );
  }
});
