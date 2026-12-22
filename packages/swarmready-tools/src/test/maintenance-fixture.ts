import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";

import { DAY } from "../evidence/retention.ts";
import { makeStore } from "../evidence/store.ts";
import type {
  CommittedRun,
  DurableRunOptions,
  RepoEvidenceStore,
  StoreConfig,
} from "../evidence/types.ts";
import { childProcess } from "./worktree-process.ts";

interface MaintenanceFixture {
  base: string;
  repo: string;
  store: RepoEvidenceStore;
  config: StoreConfig & { root: string };
  put: (opts?: Partial<DurableRunOptions>) => Promise<CommittedRun & { result: void }>;
  crash: (step: string) => void;
}

export function setup(t: TestContext, repo = "github.com/test/store"): MaintenanceFixture {
  const root = mkdtempSync(join(tmpdir(), "maint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, "v2", repo);
  const config = {
    root,
    policy: {
      inspectPath() {},
      inspector() {
        return { update() {}, finish() {} };
      },
    },
    quotas: { diskHeadroomBytes: 0 },
  };
  const store = makeStore(config).openRepo(repo);
  const put = (opts: Partial<DurableRunOptions> = {}) =>
    store.withDurableRun({ producer: "test", ...opts }, async ({ dir }) => {
      writeFileSync(join(dir, "a"), "data");
    });
  function crash(step: string) {
    const child = childProcess.spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
import {makeStore} from "./store.ts";
import {writeFileSync} from "node:fs";
const [root,repo,step]=process.argv.slice(1);
const store=makeStore({root,policy:{inspectPath(){},inspector(){return {update(){},finish(){}}}},quotas:{diskHeadroomBytes:0}},{checkpoint(name){if(name===step)process.kill(process.pid,"SIGKILL")}}).openRepo(repo);
if(step==="published")await store.withDurableRun({producer:"test",pr:4,idempotencyKey:"key",pin:{ref:"r",reason:"test"}},async({dir})=>{writeFileSync(dir+"/a","x");});
else await store.prune({apply:true,now:new Date(Date.now()+40*86400000)});
`,
        root,
        repo,
        step,
      ],
      { cwd: join(import.meta.dirname, "../evidence"), encoding: "utf8", timeout: 10000 },
    );
    assert.equal(child.signal, "SIGKILL", child.stderr);
  }
  return { base, repo, store, put, crash, config };
}

export function future(days = 40): Date {
  return new Date(Date.now() + days * DAY);
}
export function crPath(base: string, id: string): string {
  return join(base, "links/change-request", id, ".cr-state.json");
}
