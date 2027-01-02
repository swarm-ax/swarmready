import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  readFileSync,
  readdirSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { assertStopped, fixturePid } from "./gates-test-fixture.ts";

function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "check-native-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(path: string, content: string, mode = 0o644) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
}

for (const signal of ["SIGINT", "SIGTERM"] as const)
  void test(signal + " stops the compiler group and removes partial IR", async (t) => {
    const root = temporary(t);
    const dir = join(root, "packages", "tools");
    for (const file of [
      "check-native.ts",
      "native/check-ir.ts",
      "native/map-iteration.ts",
      "native/union-retype.ts",
      "../../tools/git.ts",
    ])
      write(
        join(dir, file),
        readFileSync(join(import.meta.dirname, "../packages/swarmready-tools", file), "utf8"),
      );
    write(join(dir, "package.json"), '{"type":"module","bin":"dist/test.js"}');
    write(join(dir, "src/test.ts"), "");
    const pkg = join(dir, "node_modules/scriptc");
    write(join(pkg, "package.json"), "{}");
    const compiler = join(pkg, "bin/scriptc.exe");
    write(compiler + ".json", "{}");
    write(
      compiler,
      `#!/bin/sh
[ "$1" = coverage ] && exit 0
for output do :; done
echo partial > "$output"
sleep 30 &
echo $! > child.tmp
mv child.tmp child.pid
wait
`,
      0o755,
    );
    const child = spawn(process.execPath, ["check-native.ts"], {
      cwd: dir,
      env: { ...process.env, TMPDIR: root },
    });
    const done = once(child, "close");
    t.after(() => {
      child.kill("SIGTERM");
    });
    const limit = performance.now() + 15000;
    let pid = await fixturePid(dir, "child");
    while (pid === undefined && child.exitCode === null && performance.now() < limit) {
      await delay(20);
      pid = await fixturePid(dir, "child");
    }
    assert.ok(pid !== undefined);
    assert.ok(child.kill(signal));
    assert.equal((await done)[0] as unknown, signal === "SIGINT" ? 130 : 143);
    assert.deepEqual(
      readdirSync(root).filter((name) => name.startsWith("sr-ir-")),
      [],
    );
    await assertStopped(pid);
  });
