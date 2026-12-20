import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { suite, test, type TestContext } from "node:test";

import { execFileSync, fixtureConcurrency, spawnChild } from "../test/worktree-process.ts";
import { createLinuxAdmissionProvider, pathAdmissionKey } from "./admission.ts";
import { builtInRecoveryCommand, defaultJournalDir } from "./journal.ts";
import { recover } from "./missing-admin-release.ts";
import { ownerReceiptPath } from "./owner-receipt.ts";
import { computeClosePlanSha256 } from "./release.ts";
import { computeCheckoutId, readResourceRecord } from "./resource-registry.ts";

const cli = join(import.meta.dirname, "../cli.ts");
const repair = "project repair --inspect";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function write(file: string, data: unknown) {
  writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
}
function read(file: string) {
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
import {createLinuxProcessMountProvider} from ${JSON.stringify(new URL("./process-mount.ts", import.meta.url).href)};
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

async function fixture(
  t: TestContext,
  opts: { intact?: boolean; preserve?: boolean; fallback?: boolean; missingBinary?: boolean } = {},
) {
  const base =
    process.env.XDG_STATE_HOME?.startsWith("/tmp") === false
      ? process.env.XDG_STATE_HOME
      : join(homedir(), ".local/state");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(base, "recover-"));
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
  mkdirSync(primary);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: primary, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(primary, "tracked"), "tracked\n");
  git("add", "tracked");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "commit",
    "--allow-empty",
    "-qm",
    "init",
  );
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

void suite("missing Git admin recovery", { concurrency: fixtureConcurrency }, () => {
  void test("WL-missing-git-admin: path1 releases verified resource and keeps directory with repair command", async (t) => {
    const f = await fixture(t);
    const calls = ["service", "volume"];
    assert.equal((await f.check({ calls })).mutated, true);
    assert.equal(lstatSync(f.progress).mode & 0o777, 0o600);
    assert.equal(existsSync(f.owner), false);
    await f.check({ calls });
  });

  void test("WL-missing-git-admin: path1 preserves volume on explicit --preserve-volumes", async (t) => {
    for (const preserve of [false, true]) {
      const f = await fixture(t, { preserve });
      await f.check({ flags: preserve ? [] : ["--preserve-volumes"], calls: ["service"] });
      assert.equal(read(f.owner).status, "preserved-by-policy");
      assert.equal(
        (read(f.progress).steps as { status: string }[])[1]?.status,
        "preserved by policy",
      );
      await f.check({ calls: ["service"] });
    }
  });

  void test("WL-missing-git-admin: path1 resumes partial release from durable receipts", async (t) => {
    const f = await fixture(t);
    write(f.fail, true);
    const calls = ["service", "volume"];
    await f.check({ calls, reason: "release-failed" });
    assert.deepEqual(
      (read(f.progress).steps as { status: string }[]).map((s) => s.status),
      ["completed", "blocked"],
    );
    unlinkSync(f.fail);
    await f.check({ calls: [...calls, "volume"] });
  });

  void test("WL-missing-git-admin: path1 rejects missing ownership receipt", async (t) => {
    const f = await fixture(t);
    const record = read(f.owner);
    delete record.targetPin;
    write(f.owner, record);
    await f.check();
    unlinkSync(f.owner);
    await f.check();
    unlinkSync(f.receipt);
    await f.check({ realCli: true });
  });

  void test("WL-missing-git-admin: path1 rejects mismatched ownerId / projectId / repoCommon", async (t) => {
    const f = await fixture(t);
    const data = read(f.receipt);
    for (const [key, value] of [
      ["ownerId", "f".repeat(64)],
      ["projectId", "foreign"],
      ["commonHex", "2f78"],
    ] as const) {
      write(f.receipt, { ...data, [key]: value });
      await f.check();
    }
  });

  void test("WL-missing-git-admin: path1 rejects replaced directory (path substitution)", async (t) => {
    const f = await fixture(t);
    renameSync(f.target, f.target + "-old");
    mkdirSync(f.target);
    writeFileSync(join(f.target, ".git"), readFileSync(join(f.target + "-old", ".git")));
    await f.check();
  });

  void test("WL-missing-git-admin: path1 rejects symlinked target or symlinked receipt", async (t) => {
    const f = await fixture(t);
    renameSync(f.target, f.target + "-old");
    symlinkSync(f.target + "-old", f.target);
    await f.check();
    unlinkSync(f.target);
    renameSync(f.target + "-old", f.target);
    await f.check({ scan: "wrong-uid" });
    const copy = f.receipt + ".copy";
    renameSync(f.receipt, copy);
    symlinkSync(copy, f.receipt);
    await f.check();
    unlinkSync(f.receipt);
    linkSync(copy, f.receipt);
    await f.check();
    unlinkSync(copy);
    chmodSync(f.receipt, 0o644);
    await f.check();
    chmodSync(f.receipt, 0o600);
    writeFileSync(f.receipt, "{");
    await f.check();
  });

  void test("WL-missing-git-admin: path1 refuses intact Git admin directory", async (t) => {
    const f = await fixture(t, { intact: true });
    await f.check({ realCli: true });
    assert.ok(existsSync(f.admin));
    renameSync(f.admin, f.admin + "-renamed");
    await f.check();
  });

  void test("WL-missing-git-admin: path1 blocks on active or unknown orchestration ownership", async (t) => {
    const f = await fixture(t);
    const ownership = join(f.root, "ownership"),
      file = join(f.root, "snapshot");
    const config = { repo: "org/repo", requiredSources: ["adapter"], maxAgeMs: 60000 };
    write(ownership, { ...config, file });
    const snapshot = {
      repo: config.repo,
      observed_at: new Date().toISOString(),
      valid_until: new Date(Date.now() + 60000).toISOString(),
      sources: [{ id: "adapter", status: "ok" }],
      complete: true,
      claims: [],
    };
    await f.check({ ownership: null });
    for (const selector of [
      { path: f.target },
      { admin_dir: f.admin },
      { branch: "refs/heads/topic" },
      { pr: { repo: config.repo, forge: "github", id: 42, head_sha: f.head } },
    ]) {
      write(file, { ...snapshot, claims: [{ state: "active", owner_ref: "thread", ...selector }] });
      await f.check({ ownership });
      if (selector.branch !== undefined) {
        const patch = { branch: selector.branch };
        write(f.close, {
          ...f.allocation,
          ...patch,
          bindingSha256: f.bind(f.allocation.planSha256, patch),
        });
        await f.check({ ownership, reason: "release-plan-invalid" });
        write(f.close, f.allocation);
      }
    }
    write(file, { ...snapshot, complete: false });
    await f.check({ ownership });
    write(file, { ...snapshot, observed_at: new Date(0).toISOString() });
    await f.check({ ownership });
    write(ownership, { ...config, command: ["/bin/false"], timeoutMs: 1000 });
    await f.check({ ownership });
    write(file, snapshot);
    write(ownership, { ...config, file });
    await f.check({ ownership, calls: ["service", "volume"] });
  });

  void test("WL-missing-git-admin: path1 blocks on active process, nested mount, or container mount", async (t) => {
    const f = await fixture(t);
    for (const scan of ["active", "nested", "container", "proc", "mountinfo"])
      await f.check({ scan });
  });

  void test("WL-missing-git-admin: path1 blocks on protected primary checkout or invoking cwd", async (t) => {
    const f = await fixture(t);
    await f.check({ target: f.primary });
    await f.check({ cwd: f.records });
  });

  void test("WL-missing-git-admin: path1 blocks on tampered close plan or unsafe record directory", async (t) => {
    const f = await fixture(t);
    const { allocation } = f;
    const reason = "release-plan-invalid";
    unlinkSync(f.close);
    await f.check({ reason });
    write(f.close, {
      ...allocation,
      planSha256: "0".repeat(64),
      bindingSha256: f.bind("0".repeat(64)),
    });
    await f.check({ reason });
    assert.ok(allocation.plan.steps[0]);
    const plan = {
      ...allocation.plan,
      steps: [allocation.plan.steps[0], { id: "volume", ownerTarget: f.primary }],
    };
    const planSha256 = computeClosePlanSha256(plan);
    write(f.close, { ...allocation, plan, planSha256, bindingSha256: f.bind(planSha256) });
    await f.check({ reason });
    write(f.close, allocation);
    const bad = join(f.records, "bad");
    symlinkSync(f.primary, bad);
    await f.check({ reason: "unsafe-record-entry" });
    unlinkSync(bad);
    execFileSync("mkfifo", [bad]);
    await f.check({ reason: "unsafe-record-entry" });
  });

  void test("WL-missing-git-admin: path1 admission timeout keeps directory with zero release", async (t) => {
    const f = await fixture(t);
    const admission = createLinuxAdmissionProvider({
      lockDir: join(f.env.XDG_STATE_HOME, "swarmready/worktree-locks"),
    });
    const hold = await admission.acquire(
      [pathAdmissionKey(f.common, f.target)],
      "exclusive",
      performance.now() + 5000,
    );
    assert.ok(hold);
    try {
      await f.check({ reason: "admission-timeout", realCli: true });
    } finally {
      await admission.release(hold);
    }
  });

  void test("WL-missing-git-admin: path1 loses admission during a hook and keeps its pending receipt", async (t) => {
    const f = await fixture(t);
    write(join(f.root, "lose-lock"), true);
    const calls = ["service"];
    await f.check({ reason: "admission-lost", calls });
    assert.equal(read(f.progress).pending, "service");
    assert.deepEqual(read(f.progress).steps, []);
    await f.check({ reason: "record-failed", calls });
  });

  void test("WL-missing-git-admin: path1 built-in fallback when repair command unconfigured", async (t) => {
    const f = await fixture(t, { fallback: true });
    const next = builtInRecoveryCommand({
      branch: "missingAdmin",
      journalPath: "",
      journalExists: false,
      repoPath: f.primary,
      targetPath: f.target,
    });
    assert.ok(!next.includes("cat ") && !next.includes("@"));
    await f.check({ next, calls: ["service", "volume"] });
  });

  for (const mode of ["forge", "crash"]) {
    void test("reconcile a hook after " + mode + " before retrying", async (t) => {
      const f = await fixture(t);
      write(join(f.root, mode), true);
      const calls = ["service"];
      await f.check({
        calls,
        reason: mode === "forge" ? "release-plan-invalid" : "release-failed",
      });
      assert.equal(read(f.progress).pending, "service");
      assert.deepEqual(read(f.progress).steps, []);
      await f.check({ calls, reason: "record-failed" });
      assert.ok(existsSync(f.owner));
    });
  }
  for (const scan of ["missing-binary", "beforeSpawn", "hasLiveOwnership", "failed-sync"]) {
    void test("leave no receipt when launch fails at " + scan, async (t) => {
      const f = await fixture(t, { missingBinary: scan === "missing-binary" });
      assert.equal(
        (
          await f.check({
            scan,
            reason: scan === "hasLiveOwnership" ? "resource-ownership-unknown" : "release-failed",
          })
        ).mutated,
        false,
      );
      assert.equal(existsSync(f.progress), false);
      assert.ok(existsSync(f.owner));
      if (scan !== "missing-binary") {
        if (scan !== "failed-sync") renameSync(f.close + ".saved", f.close);
        await f.check({ calls: ["service", "volume"] });
      }
    });
  }

  void test("reject noncanonical branches, duplicate volumes and unsafe record paths even with matching bindings", async (t) => {
    const f = await fixture(t);
    for (const patch of [
      ...["-flag", "HEAD", "a b", "a..b", "a.lock", "x/.y", "a@{b", "a[", "x\ud800"].map(
        (branch) => ({ branch }),
      ),
      { volumeStepIds: ["volume", "volume"] },
      ...["rec\nord", "rec\\ord", "rec\ud800ord"].map((recordDir) => ({ recordDir })),
    ]) {
      write(f.close, {
        ...f.allocation,
        ...patch,
        bindingSha256: f.bind(f.allocation.planSha256, patch),
      });
      await f.check({ reason: "release-plan-invalid" });
    }
  });
  void test("reject unknown keys throughout the allocation and progress files", async (t) => {
    const f = await fixture(t);
    const { allocation, completed } = f;
    for (const key of ["__proto__", "constructor", "prototype", "extra"]) {
      const extra = { [key]: true };
      for (const data of [
        { ...allocation, ...extra },
        { ...allocation, plan: { ...allocation.plan, ...extra } },
        {
          ...allocation,
          plan: { ...allocation.plan, steps: [{ ...allocation.plan.steps[0], ...extra }] },
        },
      ]) {
        write(f.close, data);
        await f.check({ reason: "release-plan-invalid" });
      }
      write(f.close, allocation);
      for (const data of [
        { ...completed, ...extra },
        { ...completed, steps: [{ ...completed.steps[0], ...extra }] },
      ]) {
        write(f.progress, data);
        await f.check({ reason: "record-failed" });
      }
    }
  });
  void test("recheck every gate on terminal receipts before removing or updating the owner", async (t) => {
    const f = await fixture(t);
    const prefs = join(f.root, "prefs");
    write(prefs, { retire: "off" });
    for (const status of ["completed", "preserved by policy"]) {
      write(f.progress, {
        ...f.completed,
        steps: [f.completed.steps[0], { ...f.completed.steps[1], status }],
      });
      await f.check({ ownership: null });
      assert.equal(read(f.owner).status, "active");
      await f.check({ scan: "active" });
      assert.equal(read(f.owner).status, "active");
      const link = join(f.records, "link");
      symlinkSync(f.primary, link);
      await f.check({ reason: "unsafe-record-entry" });
      unlinkSync(link);
      await f.check({ flags: ["--user-config", prefs], reason: "user-retirement-disabled" });
      assert.equal(read(f.owner).status, "active");
    }
    write(f.progress, f.completed);
    await f.check();
    assert.equal(existsSync(f.owner), false);
  });
  void test("reject missing record directory and malformed CLI values", async (t) => {
    const f = await fixture(t);
    rmSync(f.records, { recursive: true });
    await f.check({ reason: "unsafe-record-entry" });
    return assert.rejects(
      recover(["--target", f.target, "--config", f.config, "--ownership", "\ud800"]),
      /Invalid worktree recover options/,
    );
  });
  void test("anchor git pointer and journal I/O to directory descriptors", async (t) => {
    const f = await fixture(t);
    await f.check({ scan: "anchored", calls: ["service", "volume"] });
    assert.equal(existsSync(f.owner), false);
  });
  for (const scan of ["swap-close", "swap-progress", "swap-owner-dir"]) {
    void test("refuse a different opened inode at " + scan, async (t) => {
      const f = await fixture(t);
      write(f.progress, f.completed);
      await f.check({
        scan,
        reason:
          scan === "swap-close"
            ? "release-plan-invalid"
            : scan === "swap-progress"
              ? "record-failed"
              : "admission-lost",
      });
      assert.ok(existsSync(f.owner));
    });
  }
});
