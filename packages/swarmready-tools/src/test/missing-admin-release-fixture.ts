import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext } from "node:test";

import { defaultJournalDir } from "../worktree/journal.ts";
import { ownerReceiptPath } from "../worktree/owner-receipt.ts";
import { computeClosePlanSha256 } from "../worktree/release.ts";
import { computeCheckoutId, readResourceRecord } from "../worktree/resource-registry.ts";
import {
  execFileSync,
  persistentFixtureRoot,
  restoreGitTemplate,
  spawnChild,
} from "./worktree-process.ts";

const cli = join(import.meta.dirname, "../cli.ts");
const repair = "project repair --inspect";
const repoTemplate = {
  commit: { message: "init", email: "test@localhost", files: { tracked: "tracked\n" } },
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function write(file: string, data: unknown): void {
  writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
}
export function read(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

function snapshot(path: string): unknown {
  const stat = lstatSync(path, { bigint: true });
  return [
    stat.dev,
    stat.ino,
    stat.mode,
    stat.mtimeNs,
    stat.isDirectory()
      ? readdirSync(path)
          .sort()
          .map((name) => [name, snapshot(join(path, name))])
      : stat.isFile()
        ? readFileSync(path)
        : stat.isSymbolicLink()
          ? readlinkSync(path)
          : "special",
  ];
}

// Inject only the process observation. Keep real Git, admission, hook subprocess,
// resource registry and CLI result/exit mapping, independent of the host's mounts.
const driver = `
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {run} from ${JSON.stringify(new URL("../tools/worktree.ts", import.meta.url).href)};
import {emit,resultEnvelope} from ${JSON.stringify(new URL("../shared/output.ts", import.meta.url).href)};
import {createLinuxProcessMountProvider} from ${JSON.stringify(new URL("../worktree/process-mount.ts", import.meta.url).href)};
const [mode,...args]=process.argv.slice(2);
if(mode==="wrong-uid"){
  const original=fs.lstatSync;
  fs.lstatSync=(path,...rest)=>{
    const stat=original(path,...rest);
    if(String(path).includes("/owner-")&&stat?.isFile())stat.uid+=1n;
    return stat;
  };
  syncBuiltinESMExports();
}
if(mode==="beforeSpawn" || mode==="hasLiveOwnership"){
  const original=fs.lstatSync;
  fs.lstatSync=(path,...rest)=>{
    if(String(path).includes("/close-") && new Error().stack.includes(mode) && fs.existsSync(path))
      fs.renameSync(path,path+".saved");
    return original(path,...rest);
  };
  syncBuiltinESMExports();
}
if(mode==="failed-sync"){
  const original=fs.fsyncSync;
  let failed=false;
  fs.fsyncSync=fd=>{
    if(!failed && fs.fstatSync(fd).isDirectory() && new Error().stack.includes("writeProgress")){
      failed=true;
      throw Object.assign(Error(),{code:"EIO"});
    }
    return original(fd);
  };
  syncBuiltinESMExports();
}
if(mode.startsWith("swap-")){
  const original=fs.fstatSync;
  fs.fstatSync=(fd,...rest)=>{
    const stat=original(fd,...rest);
    const path=fs.readlinkSync("/proc/self/fd/"+fd);
    if((mode==="swap-close" && path.includes("/close-")) ||
       (mode==="swap-progress" && path.includes("/release-")) ||
       (mode==="swap-owner-dir" && stat.isDirectory() && path.endsWith("/demo") && new Error().stack.includes("missing-admin-release.ts") && !new Error().stack.includes("resource-registry.ts")))
      stat.ino+=typeof stat.ino==="bigint"?1n:1;
    return stat;
  };
  syncBuiltinESMExports();
}
if(mode==="anchored"){
  const open=fs.openSync, rename=fs.renameSync;
  const check=path=>{
    if((String(path).endsWith("/wt/.git")||String(path).includes("/close-")||String(path).includes("/release-"))&&!String(path).startsWith("/proc/self/fd/"))
      throw Error("Unanchored recovery I/O");
  };
  fs.openSync=(path,...args)=>{ check(path); return open(path,...args); };
  fs.renameSync=(from,to)=>{ check(from); check(to); return rename(from,to); };
  syncBuiltinESMExports();
}
const observer=createLinuxProcessMountProvider({
  processSource:()=>({paths:[],complete:mode!=="proc",partial:mode==="proc",match:()=>({
    active:mode==="active", exposed:false,container:mode==="container",nested:mode==="nested"?"/nested":undefined
  })}),
  ...(mode==="mountinfo"?{readMountinfo(){throw Error()}}:{})
});
emit(resultEnvelope("worktree recover",await run(args,true,observer)),true);
`;
interface Options {
  flags?: string[];
  target?: string;
  ownership?: string | null;
  cwd?: string;
  scan?: string;
  next?: string;
  reason?: string;
  calls?: string[];
  realCli?: boolean;
}

interface ReleasePlan {
  ownerTarget: string;
  steps: { id: string; ownerTarget: string }[];
}

interface ReleaseFixture {
  check(
    options?: Options,
  ): Promise<{ reason: string; next: string; verdict: string; mutated: boolean }>;
  config: string;
  completed: {
    schema: number;
    allocationSha256: string;
    planSha256: string;
    steps: { id: string; status: string; updatedAt: string }[];
  };
  root: string;
  common: string;
  env: NodeJS.ProcessEnv & { XDG_STATE_HOME: string };
  admin: string;
  primary: string;
  target: string;
  receipt: string;
  owner: string;
  bind(planSha256: string, overrides?: Record<string, unknown>): string;
  allocation: {
    schema: number;
    bindingSha256: string;
    volumeStepIds: string[];
    head: string;
    branch: string;
    recordDir: string;
    plan: ReleasePlan;
    planSha256: string;
  };
  close: string;
  records: string;
  fail: string;
  progress: string;
  head: string;
}

export async function fixture(
  t: TestContext,
  opts: { intact?: boolean; preserve?: boolean; fallback?: boolean; missingBinary?: boolean } = {},
): Promise<ReleaseFixture> {
  const root = mkdtempSync(join(persistentFixtureRoot(), "recover-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const primary = join(root, "primary"),
    target = join(root, "wt"),
    common = join(primary, ".git"),
    admin = join(common, "worktrees/wt");
  const env = {
    ...process.env,
    HOME: root,
    XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "config"),
    AGENT_EVIDENCE_ROOT_WITHIN: root,
    TMPDIR: "/tmp",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: primary, env, encoding: "utf8" }).trim();
  restoreGitTemplate(primary, repoTemplate);
  git("worktree", "add", "-q", "-b", "topic", target);
  const head = git("rev-parse", "HEAD");
  const calls = join(root, "calls"),
    fail = join(root, "fail"),
    hook = join(root, "release.cjs");
  writeFileSync(
    hook,
    `
    const fs=require("node:fs");
    const req=JSON.parse(fs.readFileSync(0,"utf8"));
    const [id]=req.outstandingStepIds;
    fs.appendFileSync(${JSON.stringify(calls)},req.outstandingStepIds.join(",")+"\\n");
    const lockDir=${JSON.stringify(join(env.XDG_STATE_HOME, "swarmready/worktree-locks"))};
    if(fs.existsSync(${JSON.stringify(join(root, "lose-lock"))})){
      const name=fs.readdirSync(lockDir).find(n=>n.startsWith("1-"));
      fs.unlinkSync(lockDir+"/"+name);
    }
    if(fs.existsSync(${JSON.stringify(join(root, "crash"))}))process.exit(1);
    if(fs.existsSync(${JSON.stringify(join(root, "forge"))}))req.planSha256="0".repeat(64);
    const blocked=fs.existsSync(${JSON.stringify(fail)}) && id==="volume";
    console.log(JSON.stringify({schema:1,planSha256:req.planSha256,
      status:blocked?"retryable-failure":"released",remainingStepIds:blocked?[id]:[],
      steps:[{id,status:blocked?"blocked":"completed"}]}));
  `,
  );
  const command = [opts.missingBinary === true ? join(root, "absent") : process.execPath, hook];
  const projectId = "demo";
  const config = join(root, "project.json");
  write(config, {
    version: 1,
    projectId,
    exclude: [".worktree/records"],
    steps: [],
    profile: {
      allocate: "on-demand",
      projectId,
      slotCount: 32,
      ports: [{ name: "api", base: 45301 }],
      cachePath: ".worktree/profile.json",
    },
    retire: {
      requiresStoppedServices: true,
      releaseHook: { command, timeoutMs: 5000, outputFormat: "json" },
      preserveVolumesDefault: opts.preserve ?? false,
      onFailure: "keep-worktree",
      removeCheckoutAfter: "recheck",
    },
    commands: {
      setup: "setup",
      allocateRetry: "allocate",
      inspectResource: "inspect",
      applyProfileAfterStop: "apply",
      releaseRetry: "retry",
      ...(opts.fallback === true ? {} : { repair }),
    },
  });
  for (const cmd of ["setup", "resource"]) {
    const setup = await spawnChild(
      process.execPath,
      [cli, "worktree", cmd, "--target", target, "--config", config, "--json"],
      { cwd: primary, env },
    );
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
  }
  const checkoutId = computeCheckoutId(target, common);
  const owner = readResourceRecord({ projectId, checkoutId, env });
  assert.equal(owner.status, "found");
  const journalRoot = defaultJournalDir(env);
  assert.ok(journalRoot !== undefined);
  const receipt = ownerReceiptPath(journalRoot, Buffer.from(common), Buffer.from(target));
  const journal = dirname(receipt);
  const close = join(journal, "close-" + checkoutId + ".json");
  const progress = join(journal, "release-" + checkoutId + ".json");
  const records = join(target, ".worktree/records");
  mkdirSync(records, { recursive: true });
  writeFileSync(join(target, "rescue.txt"), "untracked work");
  const plan = {
    ownerTarget: target,
    steps: [
      { id: "service", ownerTarget: target },
      { id: "volume", ownerTarget: target },
    ],
  };
  const bind = (planSha256: string, overrides: Record<string, unknown> = {}) =>
    digest({
      owner: owner.record,
      command,
      head,
      branch: "topic",
      recordDir: ".worktree/records",
      volumeStepIds: ["volume"],
      planSha256,
      ...overrides,
    });
  const allocation = {
    schema: 1,
    bindingSha256: bind(computeClosePlanSha256(plan)),
    volumeStepIds: ["volume"],
    head,
    branch: "topic",
    recordDir: ".worktree/records",
    plan,
    planSha256: computeClosePlanSha256(plan),
  };
  write(close, allocation);
  if (opts.intact !== true) rmSync(admin, { recursive: true });
  const bin = join(root, "bin");
  mkdirSync(bin);
  const removal = join(root, "remove");
  writeFileSync(
    join(bin, "git"),
    '#!/bin/sh\ncase " $* " in *" worktree remove "*) touch "' +
      removal +
      '"; exit 1;; esac\nexec "' +
      execFileSync("which", ["git"], { encoding: "utf8" }).trim() +
      '" "$@"\n',
    { mode: 0o700 },
  );
  const driverFile = join(root, "driver.mjs");
  writeFileSync(driverFile, driver);
  async function check(o: Options = {}) {
    const selected = o.target ?? target;
    const before = snapshot(selected);
    const args = [
      "recover",
      "--config",
      config,
      "--repo-dir",
      primary,
      "--target",
      selected,
      ...(o.ownership === null ? [] : ["--ownership", o.ownership ?? "none"]),
      ...(o.flags ?? []),
    ];
    const res = await spawnChild(
      process.execPath,
      o.realCli === true
        ? [cli, "worktree", ...args, "--json"]
        : [driverFile, o.scan ?? "idle", ...args],
      {
        cwd: o.cwd ?? primary,
        env: { ...env, PATH: bin + ":" + process.env.PATH },
      },
    );
    assert.deepEqual(snapshot(selected), before);
    assert.equal(existsSync(removal), false);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.ok(res.stdout, res.stderr);
    const body = JSON.parse(res.stdout) as {
      data: { reason: string; next: string; verdict: string; mutated: boolean };
      error: { nextAction: string };
    };
    assert.equal(body.data.verdict, "keep");
    assert.equal(body.data.reason, o.reason ?? "recovery-required", res.stdout);
    assert.equal(body.data.next, o.next ?? repair);
    assert.equal(body.error.nextAction, o.next ?? repair);
    assert.deepEqual(
      existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
      o.calls ?? [],
      res.stdout,
    );
    return body.data;
  }
  return {
    check,
    config,
    completed: {
      schema: 1,
      allocationSha256: digest(allocation),
      planSha256: allocation.planSha256,
      steps: plan.steps.map(({ id }) => ({
        id,
        status: "completed",
        updatedAt: new Date().toISOString(),
      })),
    },
    root,
    common,
    env,
    admin,
    primary,
    target,
    receipt,
    owner: owner.path,
    bind,
    allocation,
    close,
    records,
    fail,
    progress,
    head,
  };
}
