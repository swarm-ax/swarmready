import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

import { envelope } from "../shared/output.ts";
import { processFixture } from "../test/process-retire.ts";
import { containerMounts } from "./containers.ts";

for (const code of ["EACCES", "EPERM"])
  for (const [uid, mode] of [
    [0, 0o660],
    [process.getuid?.(), 0o600],
  ] as const)
    void test(`WL-process-container-opt-out ${code} uid=${uid} mode=${mode.toString(8)}`, async (t) => {
      const socket = "/run/private\nservice/docker.sock";
      const fixture = process.platform === "linux" ? processFixture(t) : undefined;
      const original = fs.lstatSync;
      t.mock.method(fs, "lstatSync", (...args: Parameters<typeof original>) =>
        args[0] === socket ? { uid, mode } : original(...args),
      );
      t.mock.method(http, "get", () => {
        const request = new EventEmitter();
        queueMicrotask(() => request.emit("error", Object.assign(new Error("secret"), { code })));
        return request;
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(containerMounts([socket]), (error: NodeJS.ErrnoException) => {
          assert.equal(error.code, code);
          assert.ok(error.message.includes("/run/private\\nservice/docker.sock"), error.message);
          assert.doesNotMatch(error.message, /[\r\n]|secret/u);
          assert.match(error.message, /grant access.*containers: none.*user or host/iu);
          return true;
        });
        if (fixture) {
          const { row, warnings } = await fixture.preview(idle, [], socket);
          assert.equal(row.verdict, "keep");
          assert.equal(row.reason, "unknown-checkout-process", JSON.stringify(row));
          assert.match(row.next, /grant access.*containers: none/iu);
          assert.deepEqual(warnings, []);
        }
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    });

const idle = () => ({
  paths: [],
  complete: true,
  partial: false,
  match: () => ({ active: false, exposed: false }),
});
void test(
  "WL-process-container-opt-out containers: none skips an overlapping runtime and records the verdict in JSON",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { preview, config, untrusted, root, target } = processFixture(t);
    const socket = join(root, "docker.sock");
    let requests = 0;
    const server = http.createServer((req, res) => {
      requests++;
      res.end(
        JSON.stringify(
          req.url === "/containers/json"
            ? [{ Id: "running" }]
            : { Mounts: [{ Type: "bind", Source: target }] },
        ),
      );
    });
    server.listen(socket);
    await once(server, "listening");
    t.after(() => server.close());
    const normal = await preview(idle, [], socket);
    assert.equal(normal.row.reason, "container-mount", JSON.stringify(normal.row));
    assert.deepEqual(normal.warnings, []);
    assert.equal(requests, 2);
    const repo = await preview(idle, ["--user-config", untrusted], socket);
    assert.equal(repo.row.reason, "unknown-retirement-preference");
    const flags = ["--user-config", config];
    fs.writeFileSync(config, JSON.stringify({ retire: "advise", containers: "none" }), {
      mode: 0o600,
    });
    const result = await preview(idle, flags, socket);
    assert.equal(result.row.verdict, "retire", JSON.stringify(result.row));
    assert.equal(result.row.container_inspection, "skipped-by-config");
    assert.match(
      JSON.stringify(envelope("worktree", [result.row])),
      /"container_inspection":"skipped-by-config"/u,
    );
    assert.deepEqual(result.warnings, []);
    assert.equal(requests, 2);
    fs.writeFileSync(config, JSON.stringify({ retire: "advise", containers: "invalid" }));
    const invalid = await preview(idle, flags, socket);
    assert.equal(invalid.row.verdict, "keep");
    assert.equal(invalid.row.reason, "unknown-retirement-preference");
    assert.match(invalid.row.message ?? "", /invalid containers/u);
  },
);
