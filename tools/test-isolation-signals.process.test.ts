import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const preload = fileURLToPath(new URL("./test-isolation.ts", import.meta.url));
void test("empty and absent override fall back to TMPDIR", () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "isolation-fallback-"));
  try {
    for (const value of [undefined, ""]) {
      const env = { ...process.env, TMPDIR: temp, SWARMREADY_TEST_TMPDIR: value };
      const result = spawnSync(
        process.execPath,
        ["--import", preload, "-e", "process.stdout.write(process.env.TMPDIR)"],
        { env, encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(path.dirname(result.stdout), temp);
      assert.equal(existsSync(result.stdout), false);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  void test(`${signal} removes the isolated directory`, async () => {
    const child = spawn(
      process.execPath,
      ["--import", preload, "-e", "console.log(process.env.TMPDIR); setInterval(() => {}, 1000)"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const [data] = (await once(child.stdout, "data")) as unknown[];
    const dir = String(data).trim();
    assert.equal(existsSync(dir), true);
    child.kill(signal);
    const [code] = (await once(child, "exit")) as unknown[];
    assert.equal(code, signal === "SIGTERM" ? 143 : 130);
    assert.equal(existsSync(dir), false);
  });
}
