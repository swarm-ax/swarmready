import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { checkProgramImports, runWorktreeProgramCli } from "./lint-checks/worktree-program.ts";

const probe = "worktree/probe.ts";
for (const [name, source] of Object.entries({
  createRequire:
    'import { createRequire as load } from "node:module"; load(import.meta.url)("child_process");',
  moduleInstance: 'import Module from "node:module"; new Module().require("child_process");',
  moduleLoad: 'import Module from "module"; Module._load("child_process");',
  dynamicModule: 'await import("node:module");',
  nodeWorker: 'import { Worker } from "node:worker_threads";',
  bareWorker: 'import { Worker } from "worker_threads";',
  nodeVm: 'import vm from "node:vm";',
  bareVm: 'import vm from "vm";',
  getBuiltinModule: 'globalThis.process["getBuiltinModule"]("node:child_process");',
  destructured: 'const {getBuiltinModule: load} = process; load("child_process");',
  computed: 'import("node:" + "child_process");',
  variable: 'const name = "node:child_process"; import(name);',
  child: 'export * from "child_process";',
  launcher: 'export { inspectGit } from "./git.ts";',
  alias: 'import { observe as run } from "./git.ts"; export { run };',
  defaultExport: 'import * as git from "./git.ts"; export default git;',
  member: 'import * as git from "./git.ts"; export const run = git.inspectGit;',
  awaited:
    'import { inspectRemote } from "./git.ts"; export async function run(...args) { return await inspectRemote(...args); }',
  asserted: 'import { inspectGit } from "./git.ts"; export const run = inspectGit as unknown;',
  satisfies:
    'import { inspectGit } from "./git.ts"; export const run = inspectGit satisfies Function;',
  outside: 'import "../../../../packages/swarmready/src/config-ratchet/git.ts";',
  namedMember: 'import {inspectGit} from "./git.ts"; export const call=inspectGit.call;',
  constant: 'import { inspectGit } from "./git.ts"; export const run = inspectGit;',
  object: 'import { inspectGit } from "./git.ts"; export const api = { inspectGit };',
  defaultObject: 'import { inspectGit } from "./git.ts"; export default { run: inspectGit };',
  wrapper:
    'import { inspectGit } from "./git.ts"; export function run(...args) { return inspectGit(...args); }',
  arrow:
    'import { inspectGit as run } from "./git.ts"; export const fn = (...args) => run(...args);',
  separate: 'import { inspectGit } from "./git.ts"; const run = inspectGit; export {run};',
  aliasCast:
    'import type {ResolvedProgram as P} from "./git-program.ts"; inspectGit("git" as unknown as P, "/", []);',
  qualifiedCast:
    'import type * as gp from "./git-program.ts"; inspectGit("git" as unknown as gp.ResolvedProgram, "/", []);',
  neverCast: 'import {inspectGit} from "./git.ts"; inspectGit("git" as never, "/", []);',
  cast: 'inspectGit("git" as unknown as ResolvedProgram, "/", []);',
  doubleSlashLauncher: 'export { inspectGit } from ".//git.ts";',
  fileUrlLauncher:
    'export { inspectGit } from "file:///x/packages/swarmready-tools/src/worktree/git.ts";',
  absoluteLauncher:
    'export { inspectGit } from "/x/packages/swarmready-tools/src/worktree/git.ts";',
  computedBuiltin: '(process as any)["getBuiltin" + "Module"]("node:module");',
  aliasedProcess: 'const p = globalThis.process; p[key]("node:module");',
  passedProcess: 'Reflect.get(process, key)("node:module");',
})) {
  void test("worktree program rejects " + name, () => {
    assert.equal(checkProgramImports(new Map([[probe, source]])).length, 1);
  });
}

for (const target of [
  "../../../../tools/git.ts",
  "../../../../packages/swarmready/src/config-ratchet/git.ts",
  "./process.ts",
  "./git.ts",
  "../test/worktree-process.ts",
  "../worktree/git.ts",
]) {
  void test("worktree program rejects a shared bridge to " + target, () => {
    const files = new Map([
      [probe, 'import * as bridge from "../shared/bridge.ts";'],
      ["shared/bridge.ts", 'export * from "' + target + '";'],
    ]);
    assert.equal(checkProgramImports(files).length, 1);
  });
}

void test("worktree code can import the launcher directly", () => {
  assert.deepEqual(
    checkProgramImports(
      new Map([
        [probe, 'import { inspectGit } from "./git.ts";'],
        ["worktree/git.ts", 'import { spawn } from "node:child_process";'],
        ["worktree/probe.test.ts", 'import "../test/worktree-process.ts";'],
      ]),
    ),
    [],
  );
});

for (const [name, source] of Object.entries({
  unrelatedSpread:
    'import {inspectGit} from "./git.ts"; export function list(...paths){return join(...paths);} ',
  fixed:
    'import { inspectGit } from "./git.ts"; export function readHead(p, repo) { return inspectGit(p, repo, ["rev-parse", "HEAD"]); }',
  arrow:
    'import { inspectGit } from "./git.ts"; export const version = (p, repo) => inspectGit(p, repo, ["--version"]);',
  remote:
    'import { inspectRemote } from "./git.ts"; export async function refs(p, repo) { return await inspectRemote(p, repo, ["ls-remote"], 1000); }',
  never: "export function check(k: string) { return unreachable(k as never); }",
})) {
  void test("worktree code allows " + name, () => {
    assert.deepEqual(checkProgramImports(new Map([[probe, source]])), []);
  });
}

void test("unrelated tools can define their own gitProgram", () => {
  assert.deepEqual(
    checkProgramImports(
      new Map([
        [
          "tools/other.ts",
          'function gitProgram() { return "git"; } export const label = gitProgram();',
        ],
      ]),
    ),
    [],
  );
});

for (const name of [
  "realpathSync",
  "accessSync",
  "statSync",
  "spawnSync",
  "execFileSync",
  "execSync",
]) {
  void test("WL-stalled-fuse rejects " + name + " outside git.ts", () => {
    const module =
      name.startsWith("exec") || name === "spawnSync" ? "node:child_process" : "node:fs";
    for (const source of [
      "import { " + name + ' as call } from "' + module + '"; call(path)',
      'import * as fs from "' + module + '"; fs["' + name + '"](path)',
      "const { " + name + ': call } = await import("' + module + '"); call(path)',
    ]) {
      const errors = checkProgramImports(new Map([[probe, source]]));
      assert.ok(errors.some((message) => message.includes("supervised async runner")));
      assert.deepEqual(checkProgramImports(new Map([["worktree/git.ts", source]])), []);
    }
  });
}

for (const [name, source, file = probe] of [
  ["barrel", 'export { realpathSync as r } from "node:fs"'],
  [
    "helper",
    'import { accessSync } from "fs"; export const check = accessSync',
    "shared/helper.ts",
  ],
  ["shared barrel", 'export { statSync as s } from "node:fs"', "shared/helper.ts"],
  [
    "scanner alias",
    'import {statSync} from "fs"; export const s=statSync',
    "worktree/linux-process.ts",
  ],
  [
    "scanner wrapper",
    'import {statSync} from "fs"; export const s=p=>statSync(p)',
    "worktree/linux-process.ts",
  ],
  ["template", 'import * as fs from "fs"; fs[`statSync`](p)'],
  ["concatenation", 'import * as fs from "fs"; fs["stat"+"Sync"](p)'],
  ["key", 'import * as fs from "fs"; fs[k](p)'],
  ["computed pattern", 'import * as fs from "fs"; const {["stat"+"Sync"]:s}=fs'],
  ["reflection", 'import * as fs from "fs"; Reflect.get(fs, "accessSync")'],
  ["default", 'import fs from "fs"; fs.realpathSync(p)'],
  ["default pattern", 'import fs from "fs"; const {realpathSync:r}=fs'],
  ["dynamic", 'const fs=await import("node:fs"); fs[k](p)'],
  ["require sync", 'require("child_process").spawnSync("git")'],
  ["require async", 'require("child_process").spawn("git")'],
  ["require computed", 'require("child_process")[k]("git")'],
  ["builtin", '(process as any)["getBuiltin"+"Module"]("node:child_process")[k]()'],
  ["observe", 'import {observe as run} from "./git.ts"'],
  ["container scanner outside worker", 'import {scanRealpath} from "./git.ts"'],
  ["exists", 'import {existsSync} from "fs"'],
  ["promises", 'import {realpath} from "node:fs/promises"'],
  ["tool entry", 'import {accessSync} from "node:fs"', "tools/worktree.ts"],
  ["scanner access", 'import {accessSync} from "node:fs"', "worktree/linux-process.ts"],
  ["launcher barrel", 'export * from "./git.ts"'],
  ["launcher namespace", 'import * as runner from "./git.ts"; runner[k]()'],
  ["fs promises namespace", 'import * as fs from "fs/promises"; fs[k](p)'],
] as const) {
  void test("WL-stalled-fuse rejects " + name, () => {
    const files = new Map<string, string>([[file, source]]);
    if (file === "shared/helper.ts") files.set(probe, 'import "../shared/helper.ts"');
    assert.ok(checkProgramImports(files).length > 0);
  });
}

for (const [name, source, file = probe] of [
  ["named", 'import { withGitSelection } from "./git-program.ts";'],
  ["alias", 'import { withGitSelection as pass } from "./git-program.ts";'],
  ["namespace", 'import * as gp from "./git-program.ts"; gp.withGitSelection(run);'],
  ["query", 'import { withGitSelection } from "./git-program.ts?copy";'],
  ["dynamic", 'const { withGitSelection } = await import("./git-program.ts");'],
  ["re-export", 'export { withGitSelection } from "./git-program.ts";'],
  ["barrel", 'export * from "../worktree/git-program.ts";', "shared/bridge.ts"],
  ["namespace export", 'export * as gp from "./git-program.ts";'],
  ["gate", 'import { withGitSelection } from "../git-program.ts";', "worktree/gates/probe.ts"],
  [
    "tool entry",
    'import { withGitSelection } from "../worktree/git-program.ts";',
    "tools/worktree.ts",
  ],
] as const) {
  void test("worktree program rejects a Git selection outside inventory via " + name, () => {
    const errors = checkProgramImports(new Map([[file, source]]));
    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? "", /Start a Git selection only in worktree\/inventory\.ts/u);
  });
}

void test("worktree program allows the approved Git selection entry and pass readers", () => {
  assert.deepEqual(
    checkProgramImports(
      new Map([
        [
          "worktree/inventory.ts",
          'import { gitProgram, withGitSelection } from "./git-program.ts";',
        ],
        [
          probe,
          'import { gitProgram, requireProgram, type ResolvedProgram } from "./git-program.ts";',
        ],
        ["worktree/gates/probe.ts", 'import { requireProgram } from "../git-program.ts";'],
        ["worktree/types.ts", 'import type * as gp from "./git-program.ts";'],
      ]),
    ),
    [],
  );
});

const inventoryEntry = "worktree/inventory.ts";
const gate = "worktree/gates/probe.ts";
for (const [name, files] of [
  ["hex escape", [[probe, 'const m = await import("./git-\\x70rogram.ts");']]],
  ["unicode escape", [[probe, 'const m = await import("./git-\\u0070rogram.ts");']]],
  ["unicode brace", [[probe, 'const m = await import("./git-\\u{70}rogram.ts");']]],
  [
    "file URL",
    [
      [
        probe,
        'import { withGitSelection } from "file:///x/packages/swarmready-tools/src/worktree/git-program.ts";',
      ],
    ],
  ],
  [
    "dynamic file URL",
    [[probe, 'await import("file:///packages/swarmready-tools/src/worktree/git-program.ts");']],
  ],
  [
    "absolute path",
    [[probe, 'await import("/x/packages/swarmready-tools/src/worktree/git-program.ts");']],
  ],
  ["encoded slash", [[probe, 'await import("./%2f");']]],
  ["escaped encoded slash", [[probe, 'await import("./git\\x252fprogram.ts");']]],
  ["parenthesized", [["tools/other.ts", 'await import(("../worktree/git-program.ts"));']]],
  [
    "computed outside worktree",
    [["tools/other.ts", 'await import("../worktree/git-" + "program.ts");']],
  ],
  ["template", [["tools/other.ts", "await import(`../worktree/git-program.ts`);"]]],
  [
    "require",
    [["tools/other.ts", 'const { withGitSelection } = require("../worktree/git-program.ts");']],
  ],
  [
    "createRequire",
    [
      [
        "tools/other.ts",
        'import { createRequire } from "node:module"; createRequire(import.meta.url)("../worktree/git-program.ts");',
      ],
    ],
  ],
  ["URL", [[probe, 'new URL("./git-program.ts", import.meta.url);']]],
  ["entry re-export", [[inventoryEntry, 'export { withGitSelection } from "./git-program.ts";']]],
  ["entry barrel", [[inventoryEntry, 'export * from "./git-program.ts";']]],
  [
    "entry export",
    [
      [
        inventoryEntry,
        'import { withGitSelection } from "./git-program.ts"; export { withGitSelection };',
      ],
    ],
  ],
  [
    "entry default",
    [
      [
        inventoryEntry,
        'import { withGitSelection } from "./git-program.ts"; export default withGitSelection;',
      ],
    ],
  ],
  [
    "entry alias",
    [
      [
        inventoryEntry,
        'import { withGitSelection } from "./git-program.ts"; export const start = withGitSelection;',
      ],
    ],
  ],
  [
    "entry forward",
    [
      [
        inventoryEntry,
        'import { withGitSelection } from "./git-program.ts"; export function start(f) { return withGitSelection(f); }',
      ],
    ],
  ],
  [
    "entry wrapped callback",
    [
      [
        inventoryEntry,
        'import { withGitSelection } from "./git-program.ts"; export function start(f) { return withGitSelection(() => f()); }',
      ],
    ],
  ],
  ["double slash", [[probe, 'import { withGitSelection } from ".//git-program.ts";']]],
  ["dynamic double slash", [[probe, 'await import(".//git-program.ts");']]],
  [
    "double slash after parent",
    [[probe, 'import { withGitSelection } from "./gates/..//git-program.ts";']],
  ],
  ["triple slash", [[probe, 'import { withGitSelection } from ".///git-program.ts";']]],
  [
    "double slash file URL",
    [
      [
        probe,
        'import { withGitSelection } from "file:///x/packages/swarmready-tools/src/worktree//git-program.ts";',
      ],
    ],
  ],
  [
    "double slash absolute path",
    [[probe, 'await import("/x/packages/swarmready-tools/src/worktree//git-program.ts");']],
  ],
  ["double slash re-export", [[probe, 'export { withGitSelection } from ".//git-program.ts";']]],
  ["double slash URL", [[probe, 'new URL(".//git-program.ts", import.meta.url);']]],
  [
    "entry double slash alias",
    [
      [
        inventoryEntry,
        'import { withGitSelection } from ".//git-program.ts"; export const leak = withGitSelection;',
      ],
    ],
  ],
  [
    "entry callee shadowed by a parameter",
    [
      [
        inventoryEntry,
        'import { withGitSelection } from "./git-program.ts"; function inspect() { return 1; } export function start(inspect) { return withGitSelection(() => inspect()); }',
      ],
    ],
  ],
  [
    "entry callee shadowed by a local",
    [
      [
        inventoryEntry,
        'import { withGitSelection } from "./git-program.ts"; function inspect() { return 1; } export function start(cb) { const inspect = cb; return withGitSelection(() => inspect()); }',
      ],
    ],
  ],
  [
    "entry callback argument call",
    [
      [
        inventoryEntry,
        'import { withGitSelection } from "./git-program.ts"; function inspect(x) { return x; } export function start(cb) { return withGitSelection(() => inspect(cb())); }',
      ],
    ],
  ],
  [
    "entry callback parameter",
    [
      [
        inventoryEntry,
        'import { withGitSelection } from "./git-program.ts"; function inspect(x) { return x; } export function start() { return withGitSelection((x) => inspect(x)); }',
      ],
    ],
  ],
  [
    "entry namespace",
    [[inventoryEntry, 'import * as gp from "./git-program.ts"; gp.withGitSelection(() => run());']],
  ],
] as const) {
  void test("worktree program rejects a Git selection route via " + name, () => {
    const errors = checkProgramImports(new Map(files));
    assert.ok(
      errors.some((e) => /withGitSelection|Git selection/u.test(e)),
      name + ": " + errors.join("\n"),
    );
  });
}

void test("the entry point may start a pass that calls its own function", () => {
  assert.deepEqual(
    checkProgramImports(
      new Map([
        [
          inventoryEntry,
          'import { withGitSelection } from "./git-program.ts"; async function inspect(o, r) { return [o, r]; } export async function inventory(o, r) { return withGitSelection(() => inspect(o, r)); }',
        ],
        [
          gate,
          'import { gitProgram } from "../git-program.ts"; export const g = () => gitProgram();',
        ],
      ]),
    ),
    [],
  );
});

// #586: close remaining sync helpers, callback fs APIs, string-literal imports,
// computed loaders, ambient aliasing, case-insensitive selector, non-worktree
// loaders, data:/foreign URL schemes, M10 (scanTool), and superviseMutator scope.
for (const [name, source, file = probe] of [
  ["writeOutside outside cli", 'import { writeOutside } from "./git.ts"; writeOutside([]);'],
  [
    "scanTool outside scanners (M10)",
    'import { scanTool } from "./git.ts"; scanTool("getfacl", [], 1000);',
  ],
  ["callback realpath", 'import { realpath } from "node:fs"; realpath(p, cb);'],
  ["callback stat", 'import { stat } from "node:fs"; stat(p, cb);'],
  ["callback access", 'import { access } from "node:fs"; access(p, cb);'],
  [
    "string-literal statSync in linux-process",
    'import { "statSync" as s } from "node:fs"; export function leak(p) { return s(p); }',
    "worktree/linux-process.ts",
  ],
  [
    "string-literal statSync in shared/files",
    'import { "statSync" as s } from "node:fs"; export function leak(p) { return s(p); }',
    "shared/files.ts",
  ],
  [
    "extra export from linux-process",
    'import { statSync } from "node:fs"; export function sneaky(p) { return statSync(p); }',
    "worktree/linux-process.ts",
  ],
  [
    "computed getBuiltinModule concat arg",
    'process["getBuiltin" + "Module"]("node:" + "child_process");',
  ],
  [
    "detached getBuiltinModule reference",
    'const g = process.getBuiltinModule; g("node:child_process");',
  ],
  ["detached require reference", 'const r = require; r("node:child_process");'],
  ["module.require computed", 'module["req" + "uire"]("node:child_process");'],
  [
    "destructured process from globalThis",
    'const { process: p } = globalThis; p[k]("node:module");',
  ],
  ["computed destructuring on process", 'const { [k]: fn } = process; fn("node:module");'],
  ["reassigned ambient process", 'let p; p = process; p[k]("node:module");'],
  ["logical-or wrapped process", '(process || null)[k]("node:module");'],
  ["array wrapped process", '[process][0][k]("node:module");'],
  ["sequence wrapped process", '(0, process)[k]("node:module");'],
  ["spread wrapped process", '({ ...process })[k]("node:module");'],
  ["default parameter process", 'function f(p = process) { return p[k]("node:module"); }'],
  [
    "reassigned let symbol key",
    'let k = Symbol("x"); k = "getBuiltin" + "Module"; process[k]("node:module");',
  ],
  ["data URL import of child_process", 'import cp from "data:text/javascript,export default 1";'],
  ["data URL dynamic import", 'await import("data:text/javascript,export const x = 1");'],
  ["https URL import", 'import x from "https://example.invalid/mod.js";'],
  [
    "superviseMutator outside release/retire",
    'import { superviseMutator } from "./git.ts"; void superviseMutator;',
  ],
  [
    "process via function return + computed key (r1)",
    'function getProc() { return process; } getProc()[k]("node:module");',
  ],
  [
    "process via arrow return + computed key (r1)",
    'const getProc = () => process; getProc()[k]("node:module");',
  ],
  ["process via ArrayPattern + computed key (r1)", 'const [p] = [process]; p[k]("node:module");'],
  ["new Function returning process (r1)", 'new Function("return process")()[k]("node:module");'],
  ["Function call returning process (r1)", 'Function("return process")()[k]("node:module");'],
] as const) {
  void test("#586 rejects " + name, () => {
    const files = new Map<string, string>([[file, source]]);
    if (file === "shared/files.ts") files.set(probe, 'import "../shared/files.ts"');
    const errors = checkProgramImports(files);
    assert.ok(errors.length > 0, name + " unexpectedly passed");
  });
}

void test("#586 allows scanTool in scanners and superviseMutator in release/remove/retire", () => {
  assert.deepEqual(
    checkProgramImports(
      new Map([
        ["worktree/linux-process.ts", 'import { scanTool } from "./git.ts";'],
        ["worktree/observation.ts", 'import { scanTool } from "./git.ts";'],
        ["worktree/release.ts", 'import { superviseMutator } from "./git.ts";'],
        ["worktree/remove.ts", 'import { superviseMutator } from "./git.ts";'],
        ["worktree/retire.ts", 'import { superviseMutator } from "./git.ts";'],
      ]),
    ),
    [],
  );
});

for (const [name, files] of [
  [
    "non-worktree require concat",
    [["tools/other.ts", 'const m = require("../worktree/git-" + "program.ts");']],
  ],
  [
    "non-worktree createRequire alias concat",
    [
      [
        "tools/other.ts",
        'import { createRequire as cr } from "node:module"; cr(import.meta.url)("../worktree/git-" + "program.ts");',
      ],
    ],
  ],
  [
    "non-worktree node:module namespace createRequire",
    [
      [
        "tools/other.ts",
        'import * as mod from "node:module"; mod.createRequire(import.meta.url)("../worktree/git-program.ts");',
      ],
    ],
  ],
  [
    "non-worktree createRequire interpolated template",
    [
      [
        "tools/other.ts",
        'import { createRequire } from "node:module"; const s = "program.ts"; createRequire(import.meta.url)(`../worktree/git-${s}`);',
      ],
    ],
  ],
  [
    "non-worktree process.getBuiltinModule node:module",
    [["tools/other.ts", 'process.getBuiltinModule("node:module").createRequire(import.meta.url);']],
  ],
  [
    "non-worktree new URL concat",
    [["tools/other.ts", 'new URL("../worktree/git-" + "program.ts", import.meta.url);']],
  ],
  [
    "non-worktree new URL interpolated template",
    [
      [
        "tools/other.ts",
        'const p = "program.ts"; new URL(`../worktree/git-${p}`, import.meta.url);',
      ],
    ],
  ],
  [
    "case-insensitive selector match",
    [[probe, 'import { withGitSelection } from "./Git-Program.ts";']],
  ],
  [
    "data URL selector bypass",
    [
      [
        "tools/other.ts",
        "import { withGitSelection } from \"data:text/javascript,export { withGitSelection } from 'file:///x/git-program.ts'\";",
      ],
    ],
  ],
  [
    "non-worktree createRequire via function return + concat (r1)",
    [
      [
        "tools/other.ts",
        'import { createRequire } from "node:module"; function getCr() { return createRequire; } getCr()(import.meta.url)("../worktree/" + "git-program.ts");',
      ],
    ],
  ],
  [
    "non-worktree createRequire via Reflect.get + concat (r1)",
    [
      [
        "tools/other.ts",
        'import * as mod from "node:module"; Reflect.get(mod, "createRequire")(import.meta.url)("../worktree/" + "git-program.ts");',
      ],
    ],
  ],
  [
    "non-worktree getBuiltinModule via function return (r1)",
    [
      [
        "tools/other.ts",
        'function getGbm() { return process.getBuiltinModule; } getGbm()("node:module");',
      ],
    ],
  ],
  [
    "non-worktree getBuiltinModule via Reflect.get (r1)",
    [["tools/other.ts", 'Reflect.get(process, "getBuiltinModule")("node:module");']],
  ],
] as const) {
  void test("#586 rejects selection bypass via " + name, () => {
    const errors = checkProgramImports(new Map(files));
    assert.ok(errors.length > 0, name + " unexpectedly passed");
  });
}

// Review r1 item 1: CLI entry handles unreadable files, dangling symlinks,
// non-UTF-8 file names, and empty files without crashing with a stack trace.
function runLintCli(srcDir: string) {
  const lines: string[] = [];
  const status = runWorktreeProgramCli(["--src", srcDir], (line) => {
    lines.push(line);
  });
  return { status, stderr: lines.join("\n") };
}

void test("CLI reports unreadable file with one actionable line and exits non-zero", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-lint-eacces-"));
  const file = join(dir, "worktree", "secret.ts");
  try {
    mkdirSync(join(dir, "worktree"), { recursive: true });
    writeFileSync(file, "export const ok = 1;\n");
    chmodSync(file, 0o000);
    const result = runLintCli(dir);
    assert.notEqual(result.status, 0);
    const lines = result.stderr.trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 1, result.stderr);
    assert.match(lines[0] ?? "", /worktree\/secret\.ts/u);
    assert.match(lines[0] ?? "", /EACCES|permission/iu);
    assert.doesNotMatch(result.stderr, /^\s+at /mu);
  } finally {
    try {
      chmodSync(file, 0o600);
    } catch {
      // ignore cleanup chmod error
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("CLI reports dangling symlink with one actionable line and exits non-zero", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-lint-dangling-"));
  try {
    mkdirSync(join(dir, "worktree"), { recursive: true });
    symlinkSync("./does-not-exist.ts", join(dir, "worktree", "dangling.ts"));
    const result = runLintCli(dir);
    assert.notEqual(result.status, 0);
    const lines = result.stderr.trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 1, result.stderr);
    assert.match(lines[0] ?? "", /worktree\/dangling\.ts/u);
    assert.match(lines[0] ?? "", /ENOENT|symlink/iu);
    assert.doesNotMatch(result.stderr, /^\s+at /mu);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("CLI reports non-UTF-8 file name with one actionable line and exits non-zero", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-lint-nonutf8-"));
  try {
    mkdirSync(join(dir, "worktree"), { recursive: true });
    const badPath = Buffer.concat([
      Buffer.from(join(dir, "worktree") + "/bad-"),
      Buffer.from([0xff]),
      Buffer.from(".ts"),
    ]);
    writeFileSync(badPath, "export const ok = 1;\n");
    const result = runLintCli(dir);
    assert.notEqual(result.status, 0);
    const lines = result.stderr.trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 1, result.stderr);
    assert.match(lines[0] ?? "", /non-UTF-8/iu);
    assert.doesNotMatch(result.stderr, /^\s+at /mu);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("CLI allows an empty TypeScript file", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-lint-empty-"));
  try {
    mkdirSync(join(dir, "worktree"), { recursive: true });
    writeFileSync(join(dir, "worktree", "empty.ts"), "");
    const result = runLintCli(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.trim(), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review r1 item 2 & M27: outside worktree/, allow safe literal getBuiltinModule
// calls and reject module/node:module/dynamic/detached uses with a clear message.
for (const [name, source] of Object.entries({
  nodeFs: 'process.getBuiltinModule("node:fs");',
  barePath: 'process.getBuiltinModule("path");',
  bracketNodeFs: 'process["getBuiltinModule"]("node:fs");',
  templateNodeFs: "process[`getBuiltinModule`]('node:fs');",
  globalProcessOs: 'globalThis.process.getBuiltinModule("node:os");',
})) {
  void test("outside worktree allows getBuiltinModule for " + name, () => {
    assert.deepEqual(checkProgramImports(new Map([["tools/other.ts", source]])), []);
  });
}

for (const [name, source] of Object.entries({
  nodeModule: 'process.getBuiltinModule("node:module");',
  bareModule: 'process.getBuiltinModule("module");',
  variableArg: "process.getBuiltinModule(name);",
  concatArg: 'process.getBuiltinModule("node:" + "module");',
  missingArg: "process.getBuiltinModule();",
  bracketNodeModule: 'process["getBuiltinModule"]("node:module");',
  bracketVariableArg: 'process["getBuiltinModule"](name);',
  templateNodeModule: "process[`getBuiltinModule`]('node:module');",
  detachedRef: 'const g = process.getBuiltinModule; g("node:fs");',
  reflectGet: 'Reflect.get(process, "getBuiltinModule")("node:fs");',
})) {
  void test("outside worktree rejects getBuiltinModule for " + name + " with clear message", () => {
    const errors = checkProgramImports(new Map([["tools/other.ts", source]]));
    assert.equal(errors.length, 1, errors.join("\n"));
    assert.match(errors[0] ?? "", /getBuiltinModule/u);
    assert.doesNotMatch(errors[0] ?? "", /Start a Git selection only/u);
  });
}

// Review r1 item 3: kill surviving mutants (M4, M9, M11, M22, plus ambient/statSync guards).
for (const [name, source, file = probe] of [
  [
    "M4 extra export from linux-process without statSync",
    "export function extraHelper(p: string) { return p; }",
    "worktree/linux-process.ts",
  ],
  ["M9 case-insensitive launcher import", 'import { observe } from "./Git.ts";'],
  ["M9 case-insensitive launcher re-export", 'export { inspectGit } from "./Git.ts";'],
  ["M11 module ambient with non-literal arg", 'module["req" + "uire"](mod);'],
  ["M11 module ambient computed key with non-literal arg", "module[k](mod);"],
  [
    "M22 createRequire local binding with computed specifier",
    'import { createRequire } from "node:module"; const req = createRequire(import.meta.url); req("../worktree/" + "git-program.ts");',
    "tools/other.ts",
  ],
  [
    "M22 createRequire local binding with selector literal",
    'import { createRequire } from "node:module"; const req = createRequire(import.meta.url); req("../worktree/git-program.ts");',
    "tools/other.ts",
  ],
  [
    "renamed statSync in linux-process",
    'import { statSync as s } from "node:fs"; export function mountOf(p: string) { return s(p); }',
    "worktree/linux-process.ts",
  ],
  ["conditional-wrapped process", "(cond ? process : null)[k](mod);"],
  ["array rest pattern on process", "const [...p] = [process]; p[k](mod);"],
  ["object rest pattern on process", "const { ...p } = process; p[k](mod);"],
] as const) {
  void test("mutant killer rejects " + name, () => {
    const errors = checkProgramImports(new Map([[file, source]]));
    assert.ok(errors.length > 0, name + " unexpectedly passed");
  });
}

void test("outside worktree allows createRequire local binding for safe literal", () => {
  assert.deepEqual(
    checkProgramImports(
      new Map([
        [
          "tools/other.ts",
          'import { createRequire } from "node:module"; const req = createRequire(import.meta.url); req("node:fs");',
        ],
      ]),
    ),
    [],
  );
});

void test("worktree allows const Symbol.for key on process", () => {
  assert.deepEqual(
    checkProgramImports(new Map([[probe, 'const k = Symbol.for("x"); void process[k];']])),
    [],
  );
});

// Review r1 item 4: foreign-scheme imports in worktree/ do not emit Git-selection diagnostic.
for (const [name, source] of Object.entries({
  staticDataUrl: 'import cp from "data:text/javascript,export default 1";',
  dynamicDataUrl: 'await import("data:text/javascript,export const x = 1");',
  staticHttpsUrl: 'import x from "https://example.invalid/mod.js";',
})) {
  void test(
    "foreign-scheme import in worktree does not emit Git-selection message: " + name,
    () => {
      const errors = checkProgramImports(new Map([[probe, source]]));
      assert.equal(errors.length, 1, errors.join("\n"));
      assert.doesNotMatch(errors[0] ?? "", /Git selection|withGitSelection/u);
    },
  );
}

// Review r1 item 5: cheap bypasses (eval, indirect eval, process.dlopen, optional-chain globalThis?.process).
for (const [name, source] of Object.entries({
  directEval: 'eval("process");',
  indirectEval: '(0, eval)("process");',
  globalEval: 'globalThis.eval("process");',
  bracketGlobalEval: 'globalThis["eval"]("process");',
  processDlopen: 'process.dlopen(mod, "/tmp/a.node");',
  bracketProcessDlopen: 'process["dlopen"](mod, "/tmp/a.node");',
  optionalChainGlobalProcess: "globalThis?.process?.[k](mod);",
  optionalChainGlobalProcessAlias: "const p = globalThis?.process; p[k](mod);",
})) {
  void test("cheap bypass rejected: " + name, () => {
    const errors = checkProgramImports(new Map([[probe, source]]));
    assert.ok(errors.length > 0, name + " unexpectedly passed");
  });
}

void test("worktree rejects direct import of evidence store modules that use blocking fs or shared/git", () => {
  const createFiles = new Map([
    [
      probe,
      'import { createEvidenceStore } from "../evidence/create.ts"; void createEvidenceStore;',
    ],
    [
      "evidence/create.ts",
      'import { realpathSync } from "node:fs"; export function createEvidenceStore() { return realpathSync("/"); }',
    ],
  ]);
  assert.ok(checkProgramImports(createFiles).length > 0);

  const workerFiles = new Map([
    [
      probe,
      'import { writeEvidenceProof } from "../evidence/proof-worker.ts"; void writeEvidenceProof;',
    ],
    [
      "evidence/proof-worker.ts",
      'import { gitContext } from "../shared/git.ts"; export function writeEvidenceProof() { return gitContext("/"); }',
    ],
  ]);
  assert.ok(checkProgramImports(workerFiles).length > 0);
});
