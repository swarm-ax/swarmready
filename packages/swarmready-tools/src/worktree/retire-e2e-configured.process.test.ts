import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  symlinkSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { ageTree, cliPath, first, makeFixture } from "../test/retire-e2e-fixture.ts";
import { childProcess } from "../test/worktree-process.ts";
import {
  adminAdmissionKey,
  admissionLockFilename,
  createLinuxAdmissionProvider,
  pathAdmissionKey,
} from "./admission.ts";
import { defaultJournalDir } from "./journal.ts";
import { createDispatchRecord, utf8PathBytes, writeDispatchRecord } from "./journal.ts";
import { loadRetireProject } from "./missing-admin-release.ts";
import { ownerReceiptPath } from "./owner-receipt.ts";
import { captureCheckoutPins } from "./recovery.ts";
import { computeClosePlanSha256 } from "./release.ts";
import { computeCheckoutId, readResourceRecord } from "./resource-registry.ts";
import { retire } from "./retire.ts";

const { spawnSync } = childProcess;

function hookFixture(t: TestContext, mode: string) {
  const fx = makeFixture(t);
  const { root, common, head, repo } = fx;
  const { target, admin } = fx.addDetached("configured");
  const env = { ...fx.env.env, AGENT_EVIDENCE_ROOT_WITHIN: root };
  const config = join(root, "project.json"),
    request = join(root, "request"),
    hook = join(root, "hook.cjs");
  const command = [process.execPath, hook];
  const projectId = "demo";
  writeFileSync(
    hook,
    `
    const fs=require("node:fs");
    const req=JSON.parse(fs.readFileSync(0,"utf8"));
    fs.writeFileSync(${JSON.stringify(request)},JSON.stringify(req));
    const mode=${JSON.stringify(mode)};
    const locks=${JSON.stringify([pathAdmissionKey(common, target), adminAdmissionKey(common, admin)].map((key) => join(root, "state/swarmready/worktree-locks", admissionLockFilename(key))))};
    for(const path of locks){
      if(!fs.existsSync(path) || require("node:child_process").spawnSync("/usr/bin/flock",["-sn",path,"true"]).status!==1)process.exit(2);
    }
    if(mode==="timeout")setTimeout(()=>{},30000);
    else if(mode==="invalid")console.log("bad");
    else {
      const blocked=mode==="retry";
      const preserve=["flag","default","unexpected"].includes(mode);
      const volume=preserve||mode==="completed"||mode==="released";

      console.log(JSON.stringify({schema:1,planSha256:mode==="digest"?"0".repeat(64):req.planSha256,
        status:blocked?"retryable-failure":preserve?"preserved-by-policy":"released",remainingStepIds:blocked?["service"]:[],
        steps:[{id:"service",status:blocked?"blocked":"completed"},...(volume?[{id:"volume",status:preserve?"preserved by policy":"completed"}]:[])]}));
    }
  `,
  );
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      projectId,
      steps: [],
      exclude: [],
      profile: {
        allocate: "on-demand",
        projectId,
        slotCount: 32,
        ports: [{ name: "api", base: 45301 }],
        cachePath: ".worktree/profile.json",
      },
      retire: {
        requiresStoppedServices: true,
        onFailure: "keep-worktree",
        removeCheckoutAfter: "recheck",
        preserveVolumesDefault: mode === "default",
        releaseHook: { command, timeoutMs: mode === "timeout" ? 500 : 5000, outputFormat: "json" },
      },
      commands: {
        setup: "setup",
        allocateRetry: "allocate",
        inspectResource: "inspect",
        applyProfileAfterStop: "apply",
        releaseRetry: "retry",
      },
    }),
    { mode: 0o600 },
  );
  const run = (args: string[], preload: string[] = []) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        new URL("../test/idle-process.ts", import.meta.url).href,
        ...preload,
        cliPath,
        "worktree",
        ...args,
        "--config",
        config,
        "--json",
      ],
      { cwd: repo, env, encoding: "utf8" },
    );
  for (const cmd of ["setup", "resource"]) {
    const r = run([cmd, "--target", target]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  rmSync(join(target, ".worktree"), { recursive: true, force: true });
  if (mode === "link") {
    mkdirSync(join(root, "external", "records"), { recursive: true });
    // Insert the link after eligibility, before the allocation is read.
    writeFileSync(
      join(root, "link.mjs"),
      `
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      const original=fs.lstatSync, link=${JSON.stringify(join(target, "a"))};
      fs.lstatSync=(path,...args)=>{
        if(String(path).includes("/close-") && !fs.existsSync(link))
          fs.symlinkSync(${JSON.stringify(join(root, "external"))},link);
        return original(path,...args);
      };
      syncBuiltinESMExports();
    `,
    );
  } else mkdirSync(join(target, "records"));
  ageTree(target, admin);
  const checkoutId = computeCheckoutId(target, common);
  const owner = readResourceRecord({ projectId, checkoutId, env });
  assert.equal(owner.status, "found");
  const journalRoot = defaultJournalDir(env);
  assert.ok(journalRoot !== undefined);
  const journal = dirname(ownerReceiptPath(journalRoot, Buffer.from(common), Buffer.from(target)));
  const plan = { ownerTarget: target, steps: [{ id: "service", ownerTarget: target }] };
  const volume = ["flag", "default", "unexpected", "completed", "released"].includes(mode);
  if (volume) plan.steps.push({ id: "volume", ownerTarget: target });
  const planSha256 = computeClosePlanSha256(plan);
  const fields = {
    head,
    branch: null,
    recordDir: mode === "link" ? "a/records" : "records",
    volumeStepIds: mode === "kept" ? ["service"] : volume ? ["volume"] : [],
    planSha256,
  };
  const bindingSha256 = createHash("sha256")
    .update(JSON.stringify({ owner: owner.record, command, ...fields }))
    .digest("hex");
  if (mode !== "missing")
    writeFileSync(
      join(journal, "close-" + checkoutId + ".json"),
      JSON.stringify({ schema: 1, bindingSha256, ...fields, plan }),
      { mode: 0o600 },
    );
  function check(flags: string[], preload: string[] = []) {
    const r = run(["retire", ...fx.baseFlags(["--path", target, ...flags])], preload);
    const data = JSON.parse(r.stdout) as { data?: { reason: string; next: string }[] };
    assert.ok(data.data?.[0], r.stdout + r.stderr);
    return data.data[0];
  }
  return {
    fx,
    env,
    head,
    journalRoot,
    owner: owner.path,
    baseFlags: (args: string[]) => fx.baseFlags(args),
    common,
    admin,
    target,
    planSha256,
    request,
    check,
    journal,
    config,
    run,
    root,
  };
}

void test("configured retire previews without dispatch and commits the admitted release receipt", (t) => {
  for (const mode of ["flag", "default"]) {
    const f = hookFixture(t, mode);
    const flags = mode === "flag" ? ["--preserve-volumes"] : [];
    if (mode === "flag") {
      const userConfig = join(f.root, "retire-user.json");
      writeFileSync(userConfig, '{"linuxProcessVisibility":"same-uid-visible"}', { mode: 0o600 });
      flags.push("--user-config", userConfig, "--process-visibility", "same-uid-visible");
    }
    const preview = f.check(flags);
    assert.equal(preview.reason, "eligible", JSON.stringify(preview));
    assert.match(preview.next, /--config/u);
    assert.ok(!existsSync(f.request) && existsSync(f.target));
    const result = f.check(["--apply", ...flags]);
    assert.equal(result.reason, "retired", JSON.stringify(result));
    assert.deepEqual(JSON.parse(readFileSync(f.request, "utf8")), {
      schema: 1,
      repoCommon: f.common,
      canonicalTarget: f.target,
      adminDir: f.admin,
      planSha256: f.planSha256,
      preserveVolumes: true,
      outstandingStepIds: ["service"],
    });
    assert.ok(!existsSync(f.target));
    assert.equal(
      (JSON.parse(readFileSync(f.owner, "utf8")) as { status: string }).status,
      "preserved-by-policy",
    );
    const receipt = first(readdirSync(f.journal).filter((name) => name.startsWith("release-")));
    assert.match(readFileSync(join(f.journal, receipt), "utf8"), /completed/u);
  }
});
for (const [mode, expiry] of [
  ["released", "pool lock"],
  ["kept", "zero-step admission"],
  ["released", "owner record admission"],
  ["flag", "owner record admission"],
] as const) {
  void test(`configured release rechecks ownership after ${expiry} (${mode})`, async (t) => {
    const f = hookFixture(t, mode);
    const ownership = join(f.root, "ownership.json");
    const snapshot = join(f.root, "snapshot.json");
    writeFileSync(
      ownership,
      JSON.stringify({
        repo: "example/project",
        requiredSources: ["plans"],
        maxAgeMs: 60_000,
        file: snapshot,
      }),
    );
    let now = Date.now();
    writeFileSync(
      snapshot,
      JSON.stringify({
        repo: "example/project",
        observed_at: new Date(now).toISOString(),
        valid_until: new Date(now + 60_000).toISOString(),
        complete: true,
        sources: [{ id: "plans", status: "ok" }],
        claims: [],
      }),
    );
    const provider = createLinuxAdmissionProvider({
      lockDir: join(f.root, "state/swarmready/worktree-locks"),
      now: () => now,
    });
    let expired = false;
    let checks = 0;
    const expire = () => {
      expired = true;
      now += 120_000;
    };
    const base = f.baseFlags(["--apply", "--path", f.target, "--config", f.config]);
    if (mode === "kept" || mode === "flag") base.push("--preserve-volumes");
    const owner = readFileSync(f.owner, "utf8");
    const result = await retire(
      base.toSpliced(base.indexOf("--ownership") + 1, 1, ownership),
      true,
      { ...f.fx.env, env: { ...f.env, AGENT_EVIDENCE_ROOT_WITHIN: f.root } },
      f.fx.baseOverrides({
        now: () => now,
        admission: {
          ...provider,
          acquire: async (keys, lock, deadline) => {
            const hold = await provider.acquire(keys, lock, deadline);
            if (expiry === "pool lock" && keys.some((key) => key.rank === 2)) expire();
            return hold;
          },
          verifyHeldExclusive: async (hold, keys) => {
            const caller = new Error().stack?.split("\n")[2] ?? "";
            const held = await provider.verifyHeldExclusive(hold, keys);
            checks++;
            // Without pending steps the third check precedes the first receipt.
            if (expiry === "zero-step admission" && checks === 3) expire();
            if (expiry === "owner record admission" && caller.includes("missing-admin-release.ts"))
              expire();
            return held;
          },
        },
        // The configured resource binding points at the journal from setup.
        journalDir: f.journalRoot,
      }),
    );
    const row = first(result.rows);
    const dispatched = expiry === "owner record admission";
    assert.ok(expired, JSON.stringify(row));
    assert.equal(existsSync(f.request), dispatched);
    assert.equal(readFileSync(f.owner, "utf8"), owner);
    assert.equal(row.reason, "unknown-orchestration-owner", JSON.stringify(row));
    assert.equal(row.mutated, dispatched);
    assert.ok(existsSync(f.target));
    const receipts = readdirSync(f.journal).filter((name) => name.startsWith("release-"));
    if (dispatched) {
      assert.equal(receipts.length, 1);
      assert.match(readFileSync(join(f.journal, first(receipts)), "utf8"), /"status":"completed"/u);
    } else {
      assert.deepEqual(receipts, []);
    }
  });
}

void test("configured retire keeps checkouts on uncertain release", (t) => {
  for (const mode of ["missing", "retry", "digest", "invalid", "timeout", "swap"]) {
    const f = hookFixture(t, mode);
    const preload = join(f.root, "swap.mjs");
    writeFileSync(
      preload,
      `
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      const original=fs.lstatSync, config=${JSON.stringify(f.config)};
      fs.lstatSync=(path,...args)=>{
        if(String(path).includes("/close-") && !fs.existsSync(config+".old")){
          fs.renameSync(config,config+".old");
          fs.copyFileSync(config+".old",config);
        }
        return original(path,...args);
      };
      syncBuiltinESMExports();
    `,
    );
    const result = f.check(["--apply"], mode === "swap" ? ["--import", preload] : []);
    assert.equal(
      result.reason,
      mode === "swap"
        ? "resource-ownership-unknown"
        : mode === "retry" || mode === "timeout"
          ? "release-failed"
          : "release-plan-invalid",
      mode + JSON.stringify(result),
    );
    assert.ok(existsSync(f.target));
    if (mode === "swap" || mode === "missing") assert.ok(!existsSync(f.request));
  }
});
void test("configured retire rejects unsafe configuration and malformed flags", (t) => {
  const f = hookFixture(t, "invalid");
  chmodSync(f.config, 0o620);
  for (const args of [
    [],
    ["--config", "x"],
    ["--config", ""],
    ["--config", "--apply"],
    ["--config", "https://user" + "@example.org"],
  ]) {
    const r = f.run(["retire", ...args]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, args.length === 0 ? /WORKTREE_CONFIG/u : /WORKTREE_USAGE/u);
  }
  assert.ok(existsSync(f.target) && !existsSync(f.request));
});

void test("configured retire rejects inconsistent volume receipts and linked record paths", (t) => {
  for (const mode of ["completed", "released", "unexpected", "link"]) {
    const f = hookFixture(t, mode);
    const result = f.check(
      ["--apply", ...(mode === "unexpected" ? [] : ["--preserve-volumes"])],
      mode === "link" ? ["--import", join(f.root, "link.mjs")] : [],
    );
    assert.equal(
      result.reason,
      mode === "link" ? "unsafe-record-entry" : "release-plan-invalid",
      mode + JSON.stringify(result),
    );
    assert.ok(existsSync(f.target) && existsSync(f.owner));
    if (mode === "link") assert.ok(!existsSync(f.request));
  }
});
void test("configured preview resolves aliases, respects automatic policy and reports missing registrations", async (t) => {
  const f = hookFixture(t, "preview");
  const preview = (args: string[], status: number, reason: string) => {
    const r = f.run(["retire", ...f.baseFlags(args)]);
    assert.equal(r.status, status, r.stdout + r.stderr);
    const rows = (JSON.parse(r.stdout) as { data: { reason: string; next: string }[] }).data;
    assert.equal(rows.length, 1);
    assert.equal(first(rows).reason, reason, r.stdout);
    return first(rows);
  };
  const alias = join(f.root, "alias");
  symlinkSync(f.target, alias);
  preview(["--path", alias], 0, "eligible");
  preview(["--apply", "--branch", "feature"], 0, "unverified-policy");
  const user = join(f.root, "preferences");
  writeFileSync(user, JSON.stringify({ retire: "auto", autoRetireEnabled: false }), {
    mode: 0o600,
  });
  preview(
    ["--apply", "--branch", "feature", "--user-config", user],
    0,
    "automatic-retirement-opt-out",
  );
  preview(["--path", join(f.root, "unknown")], 1, "registration-missing");
  const pins = await captureCheckoutPins(utf8PathBytes(f.target), utf8PathBytes(f.admin));
  assert.equal(pins.ok, true);
  const record = createDispatchRecord({
    commonBytes: utf8PathBytes(f.common),
    canonicalTargetBytes: utf8PathBytes(f.target),
    rawTargetBytes: utf8PathBytes(f.target),
    canonicalAdminBytes: utf8PathBytes(f.admin),
    branch: null,
    headOid: f.head,
    pins: pins.pins,
  });
  rmSync(f.admin, { recursive: true });
  assert.match(preview(["--path", f.target], 1, "registration-missing").next, /recover/u);
  assert.ok(writeDispatchRecord(f.journalRoot, record).ok);
  preview(["--path", alias], 1, "recovery-required");
  assert.ok(!existsSync(f.request) && existsSync(f.target));
});
void test("retire rechecks raw project bytes, permissions and link count", (t) => {
  const { config } = hookFixture(t, "preview");
  const bytes = readFileSync(config, "utf8");
  const original = loadRetireProject(config);
  assert.ok(original.unchanged());
  writeFileSync(config, bytes.replace('"inspect"', '"INSPECT"'));
  assert.ok(!original.unchanged());
  const edited = loadRetireProject(config);
  chmodSync(config, 0o620);
  assert.ok(!edited.unchanged());
  chmodSync(config, 0o600);
  const restored = loadRetireProject(config);
  linkSync(config, config + ".link");
  assert.ok(!restored.unchanged());
});
