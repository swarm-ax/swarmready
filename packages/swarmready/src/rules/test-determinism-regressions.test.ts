import { ruleHarness } from "../test/rule-harness.ts";

const wall = ruleHarness("no-wall-clock-assertions");
wall.valid(
  "an assertion can verify the type of a timestamp",
  'import assert from "node:assert/strict"; assert.equal(typeof Date.now(), "number");',
);
wall.valid(
  "an assertion can verify a date object",
  'import assert from "node:assert/strict"; assert.equal(isDate(new Date()), true);',
);
wall.valid(
  "an assertion can verify date-shaped schema data",
  'import { deepStrictEqual } from "node:assert/strict"; deepStrictEqual(schema.match({ d: new Date() }));',
);
wall.valid(
  "a timestamp cutoff and an unused expectation do not assert elapsed time",
  "assert.ok(Date.now() > cutoff); expect(Date.now() - startedAt);",
);
wall.invalid(
  "an assertion compares elapsed time against a fixed deadline",
  `import assert from "node:assert/strict";
  assert.ok(Date.now() - startedAt < 8000);`,
  "asserts elapsed wall time",
);
wall.invalid(
  "a matcher compares a local holding elapsed time",
  `import { expect } from "vitest";
  const elapsed = performance.now() - startedAt;
  expect(elapsed).not.toBeLessThan(8000);`,
  "asserts elapsed wall time",
);

const real = ruleHarness("no-real-time-sleeps");
real.invalid(
  "recognizes a renamed Node promisify wrapping a global timer",
  'import { promisify as wrap } from "node:util"; const sleep = wrap(setTimeout); await sleep(5000);',
  "setTimeout uses a real timer",
);
real.invalid(
  "recognizes a default Node util import wrapping a timer",
  'import util from "node:util"; const sleep = util.promisify(setTimeout); await sleep(5000);',
  "setTimeout uses a real timer",
);
real.valid(
  "a locally shadowed promisify is unrelated to the Node API",
  `import { promisify } from "node:util";
  async function run(promisify) { const sleep = promisify(setTimeout); await sleep(5000); }`,
);
const long = ruleHarness("no-long-fixed-sleeps");
long.invalid(
  "starts reading the delay at argument zero after promisification",
  `import * as util from "node:util";
  import { setTimeout as timer } from "node:timers";
  const sleep = util.promisify(timer);
  await sleep(5000);`,
  "fixed 5000 ms",
);
long.valid(
  "a promisified short timer and extra immediate arguments do not imply a long delay",
  `import { promisify } from "node:util";
  const sleep = promisify(setTimeout);
  await sleep(10, 5000);
  setImmediate(callback, 5000);`,
);
ruleHarness("no-unit-child-processes").invalid(
  "follows a promisified child process alias to the actual invocation",
  `import { promisify } from "node:util";
  import { exec as run } from "node:child_process";
  const execAsync = promisify(run);
  await execAsync("fixture");`,
  "exec starts a child process",
);

const customLane = { runtimeFilePattern: String.raw`(?:^|/)fixture\.ts$` };
ruleHarness("no-real-time-sleeps", customLane).valid(
  "a custom runtime lane permits a real timer",
  "setTimeout(callback, 5000);",
);
ruleHarness("no-long-fixed-sleeps", customLane).valid(
  "a custom runtime lane honors a documented real timeout regression",
  'import { setTimeout } from "node:timers/promises";\n// timing-exception: no-long-fixed-sleeps #16 Time expiry\nawait setTimeout(5000);',
);
ruleHarness("no-fixed-listen-ports", customLane).valid(
  "a custom runtime lane honors an isolated port exception",
  "// timing-exception: no-fixed-listen-ports #16 Isolated fixture\nserver.listen(4321);",
);
ruleHarness("no-short-runtime-timeouts", customLane).valid(
  "a custom runtime lane honors a short contract deadline",
  'import test from "node:test";\n// timing-exception: no-short-runtime-timeouts #16 Contract deadline\ntest("timeout", { timeout: 5 }, fn);',
);
ruleHarness("no-wall-clock-assertions", customLane).valid(
  "a custom performance lane honors a calibrated measurement exception",
  "// timing-exception: no-wall-clock-assertions #16 Calibrated benchmark\nassert.ok(Date.now() - start < 10);",
);
ruleHarness("no-unit-child-processes", customLane).valid(
  "a custom process lane permits a fixture process",
  'import { spawn } from "node:child_process"; spawn("fixture");',
);
ruleHarness("no-real-time-sleeps", { runtimeFilePattern: "[" }).invalid(
  "invalid regular expressions fail with the rule and option",
  "const example = 1;",
  "runtimeFilePattern",
);

for (const [name, source] of [
  ["absolute value", "assert.ok(Math.abs(Date.now() - t0) < 100);"],
  ["numeric maximum", "assert.ok(Math.max(0, Date.now() - t0) < 100);"],
  ["rounded duration", "const el = Date.now() - t0; assert.ok(Math.round(el / 100) < 2);"],
  ["object property", "const r = { ms: Date.now() - t0 }; assert.ok(r.ms < 100);"],
  ["relative deadline", "assert.ok(Date.now() < t0 + 100);"],
  ["reversed relative deadline", "const deadline = 100 + t0; assert.ok(deadline >= Date.now());"],
  [
    "renamed global clock",
    "const { performance: perf } = globalThis; assert.ok(perf.now() - t0 < 100);",
  ],
] as const) {
  wall.invalid(`flags elapsed time through ${name}`, source, "asserts elapsed wall time");
}
wall.valid(
  "allows an absolute cutoff computed from constants",
  "assert.ok(Date.now() < 1_700_000_000_000 + 100);",
);
wall.valid("allows an opaque consumer of a duration", "assert.ok(store(Date.now() - t0));");
wall.valid(
  "allows a shadowed Math API",
  "function run(Math) { assert.ok(Math.abs(Date.now() - t0)); }",
);
wall.valid(
  "allows a reassigned object property",
  "const r = { ms: Date.now() - t0 }; r.ms = 0; assert.ok(r.ms < 100);",
);
wall.valid(
  "allows an object property reassigned by a helper",
  "const r = { ms: Date.now() - t0 }; reset(r); assert.ok(r.ms < 100);",
);

const spawn = ruleHarness("no-unit-child-processes");
spawn.invalid(
  "follows the first callback of a direct dynamic import",
  "import('node:child_process').then((m) => m.spawn('fixture'));",
  "starts a child process",
);
spawn.valid(
  "allows a then callback on an ordinary promise",
  "Promise.resolve(adapter).then((m) => m.spawn('fixture'));",
);

const skip = ruleHarness("no-skipped-node-tests");
skip.invalid(
  "rejects a bare environment skip flag",
  "import test from 'node:test'; test('fixture', { skip: process.env.FOO }, fn);",
  "needs a tracked reason",
);
skip.invalid(
  "rejects a boolean expression that always skips",
  "import test from 'node:test'; test('fixture', { skip: process.platform === 'win32' || true }, fn);",
  "needs a tracked reason",
);
skip.valid(
  "allows an environment capability check with a reason",
  "import test from 'node:test';\n// capability: runner needs the fixture service\ntest('fixture', { skip: !process.env.FIXTURE_SERVICE }, fn);",
);
skip.valid(
  "keeps issue state outside the offline lint check",
  "import test from 'node:test';\n// quarantine: #999999999 external tracker\ntest.skip('fixture', fn);",
);
ruleHarness("no-wall-clock-assertions", {}, false, { path: "sample.perf.test.ts" }).valid(
  "keeps timing exception issue state outside the offline lint check",
  "// timing-exception: no-wall-clock-assertions #999999999 external tracker\nassert.ok(Date.now() - t0 < 100);",
);
skip.valid(
  "retains explicit runtime environment lanes",
  "import test from 'node:test'; test('fixture', { skip: process.env.RUN_FIXTURE !== '1' }, fn);",
);
skip.valid(
  "retains composed platform and UID capability guards",
  "import test from 'node:test'; test('fixture', { skip: process.platform === 'win32' || (requiresReadOnly && process.getuid?.() === 0) }, fn);",
);
skip.invalid(
  "a capability marker does not excuse an unconditional skip option",
  "import test from 'node:test';\n// capability: always disabled\ntest('fixture', { skip: true }, fn);",
  "needs a tracked reason",
);
skip.invalid(
  "rejects test.todo without a tracked quarantine",
  "import test from 'node:test'; test.todo('pending', fn);",
  'Todo test "pending" needs a tracked reason',
);
skip.invalid(
  "rejects describe.todo without a tracked quarantine",
  "import { describe } from 'node:test'; describe.todo('suite', fn);",
  'Todo test "suite" needs a tracked reason',
);
skip.invalid(
  "rejects it.todo without a tracked quarantine",
  "import { it } from 'node:test'; it.todo('case', fn);",
  'Todo test "case" needs a tracked reason',
);
skip.invalid(
  "rejects aliased todo modifier without a tracked quarantine",
  "import { test as nodeTest } from 'node:test'; const defer = nodeTest.todo; defer('aliased', fn);",
  'Todo test "aliased" needs a tracked reason',
);
skip.invalid(
  "rejects contextual t.todo without a tracked quarantine or capability guard",
  "import test from 'node:test'; test('contextual', (t) => { t.todo('not ready'); });",
  'Todo test "contextual" needs a tracked reason',
);
skip.invalid(
  "rejects literal boolean todo option",
  "import test from 'node:test'; test('bool', { todo: true }, fn);",
  'Todo test "bool" needs a tracked reason',
);
skip.invalid(
  "rejects literal string todo option",
  "import test from 'node:test'; test('str', { todo: 'later' }, fn);",
  'Todo test "str" needs a tracked reason',
);
skip.invalid(
  "rejects non-literal todo option values",
  "import test from 'node:test'; test('dynamic', { todo: divergent }, fn);",
  'Todo test "dynamic" needs a tracked reason',
);
skip.invalid(
  "rejects conditional todo option values",
  "import test from 'node:test'; test('branch', { todo: cond ? 'reason' : false }, fn);",
  'Todo test "branch" needs a tracked reason',
);
skip.invalid(
  "rejects conditional option objects containing todo",
  "import test from 'node:test'; test('conditional-obj', divergent === undefined ? {} : { todo: divergent }, fn);",
  'Todo test "conditional-obj" needs a tracked reason',
);
skip.invalid(
  "rejects conditional option objects containing todo in subtests",
  "import test from 'node:test'; test('outer', (t) => t.test('inner', cond ? {} : { todo: reason }, fn));",
  'Todo test "inner" needs a tracked reason',
);
skip.invalid(
  "a capability marker does not excuse an unconditional todo option",
  "import test from 'node:test';\n// capability: always pending\ntest('fixture', { todo: true }, fn);",
  'Todo test "fixture" needs a tracked reason',
);
skip.valid(
  "allows todo disabled with literal false or undefined",
  `import test from 'node:test';
  test('false-todo', { todo: false }, fn);
  test('undef-todo', { todo: undefined }, fn);
  test('undef-skip', { skip: undefined }, fn);
  test('branch-disabled', cond ? { todo: false } : { todo: undefined }, fn);`,
);
skip.valid(
  "allows tracked quarantines and capability guards on todo",
  `import test from 'node:test';
  // quarantine: #123 tracked parity divergence
  test.todo('tracked-method', fn);
  // quarantine: #123 tracked parity divergence
  test('tracked-dynamic', divergent === undefined ? {} : { todo: divergent }, fn);
  test('tracked-ctx', (t) => {
    // quarantine: #123 tracked parity divergence
    t.todo('pending');
  });
  test('cap-ctx', (t) => {
    if (process.arch !== 'arm64') t.todo('arm64 required');
  });
  test('cap-opt', { todo: process.platform === 'win32' }, fn);
  // capability: runner needs the fixture service
  test('cap-env', { todo: !process.env.FIXTURE_SERVICE }, fn);`,
);
skip.invalid(
  "rejects test.only unconditionally",
  "import test from 'node:test'; test.only('focused', fn);",
  'Focused test "focused" skips the rest of the suite',
);
skip.invalid(
  "rejects describe.only unconditionally",
  "import { describe } from 'node:test'; describe.only('suite', fn);",
  'Focused test "suite" skips the rest of the suite',
);
skip.invalid(
  "rejects it.only unconditionally",
  "import { it } from 'node:test'; it.only('case', fn);",
  'Focused test "case" skips the rest of the suite',
);
skip.invalid(
  "rejects aliased only modifier unconditionally",
  "import { test as nodeTest } from 'node:test'; const focus = nodeTest.only; focus('aliased', fn);",
  'Focused test "aliased" skips the rest of the suite',
);
skip.invalid(
  "rejects literal only option unconditionally",
  "import test from 'node:test'; test('lit', { only: true }, fn);",
  'Focused test "lit" skips the rest of the suite',
);
skip.invalid(
  "rejects non-literal only option unconditionally",
  "import test from 'node:test'; test('dyn', { only: flag }, fn);",
  'Focused test "dyn" skips the rest of the suite',
);
skip.invalid(
  "rejects conditional option objects containing only",
  "import test from 'node:test'; test('cond-only', cond ? {} : { only: flag }, fn);",
  'Focused test "cond-only" skips the rest of the suite',
);
skip.invalid(
  "does not exempt test.only with a quarantine comment",
  "import test from 'node:test';\n// quarantine: #123 debug\ntest.only('focused', fn);",
  'Focused test "focused" skips the rest of the suite',
);
skip.invalid(
  "does not exempt only option with a quarantine comment",
  "import test from 'node:test';\n// quarantine: #123 debug\ntest('quarantined-only', { only: true }, fn);",
  'Focused test "quarantined-only" skips the rest of the suite',
);
skip.invalid(
  "does not exempt only option with a capability check",
  "import test from 'node:test'; test('cap-only', { only: process.platform === 'win32' }, fn);",
  'Focused test "cap-only" skips the rest of the suite',
);
skip.invalid(
  "does not exempt test.only inside a capability guard",
  "import test from 'node:test'; if (process.platform === 'win32') test.only('guarded-only', fn);",
  'Focused test "guarded-only" skips the rest of the suite',
);
skip.valid(
  "allows only disabled with literal false or undefined and shadowed lookalikes",
  `import test from 'node:test';
  test('false-only', { only: false }, fn);
  test('undef-only', { only: undefined }, fn);
  test('cond-disabled-only', cond ? {} : { only: false }, fn);
  function custom(test) { test.todo('other', fn); test.only('other', fn); }`,
);
skip.valid(
  "allows an unconditional later spread that disables skip, todo, or only",
  `import test from 'node:test';
  test('re-enabled-skip', { skip: true, ...{ skip: false } }, fn);
  test('re-enabled-todo', { todo: true, ...{ todo: false } }, fn);
  test('re-enabled-only', { only: true, ...{ only: false } }, fn);`,
);
skip.invalid(
  "rejects a later spread that enables skip",
  "import test from 'node:test'; test('spread-skip', { skip: false, ...{ skip: true } }, fn);",
  'Skipped test "spread-skip" needs a tracked reason',
);
skip.invalid(
  "rejects a conditional spread that only sometimes disables skip",
  "import test from 'node:test'; test('maybe-skip', { skip: true, ...(cond ? {} : { skip: false }) }, fn);",
  'Skipped test "maybe-skip" needs a tracked reason',
);
skip.invalid(
  "rejects default-reexport alias check.only",
  "import { default as check } from 'node:test'; check.only('focused', fn);",
  'Focused test "focused" skips the rest of the suite',
);
skip.invalid(
  "rejects default-reexport alias check.todo",
  "import { default as check } from 'node:test'; check.todo('pending', fn);",
  'Todo test "pending" needs a tracked reason',
);
skip.invalid(
  "rejects default-reexport alias check.skip",
  "import { default as check } from 'node:test'; check.skip('omitted', fn);",
  'Skipped test "omitted" needs a tracked reason',
);
skip.invalid(
  "rejects t.todo inside a module-local function declaration callback",
  "import test from 'node:test'; function run(t) { t.todo('later'); } test('fn-decl', run);",
  'Todo test "fn-decl" needs a tracked reason',
);
skip.invalid(
  "rejects t.skip inside a module-local const arrow callback",
  "import test from 'node:test'; const run = (t) => { t.skip('later'); }; test('const-arrow', run);",
  'Skipped test "const-arrow" needs a tracked reason',
);
skip.invalid(
  "rejects t.todo inside a module-local const arrow callback",
  "import test from 'node:test'; const run = (t) => { t.todo('later'); }; test('const-arrow-todo', run);",
  'Todo test "const-arrow-todo" needs a tracked reason',
);
skip.valid(
  "allows quarantined t.todo inside module-local named callbacks and unrelated helpers",
  `import test from 'node:test';
  function runDecl(t) {
    // quarantine: #123 tracked parity divergence
    t.todo('later');
  }
  const runArrow = (t) => {
    // quarantine: #123 tracked parity divergence
    t.todo('later');
  };
  function unrelated(t) { t.todo('not a node:test callback'); }
  test('fn-decl', runDecl);
  test('const-arrow', runArrow);
  invoke(unrelated);`,
);
skip.invalid(
  "rejects t.todo when a module-local function declaration shadows its own name inside its body",
  "import test from 'node:test'; function run(t) { const run = 1; t.todo('later'); } test('self-shadow', run);",
  'Todo test "self-shadow" needs a tracked reason',
);
skip.valid(
  "allows a reassigned function declaration and a shadowed outer callback",
  `import test from 'node:test';
  function reassigned(t) { t.todo('later'); }
  reassigned = () => {};
  test('reassigned', reassigned);
  function outer(t) { t.todo('later'); }
  {
    const outer = () => {};
    test('shadowed', outer);
  }`,
);
wall.valid(
  "retains controlled-clock relative deadlines",
  "import test from 'node:test'; test('deadline', (t) => { t.mock.timers.enable({ apis: ['Date'] }); const t0 = Date.now(); t.mock.timers.tick(50); assert.ok(Date.now() < t0 + 100); });",
);
