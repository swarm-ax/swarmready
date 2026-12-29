import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { scanBatch } from "./observation.ts";

const inactiveHost = () => ({
  paths: [],
  complete: true,
  partial: false,
  match: () => ({ active: false, exposed: false }),
});

const exited = {
  Status: "exited",
  Running: false,
  Paused: false,
  Restarting: false,
  Dead: false,
  Pid: 0,
};
const running = { ...exited, Status: "running", Running: true, Pid: 4321 };
const linux = { skip: process.platform !== "linux" };

async function runtime(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const socket = join(root, "docker.sock");
  const requested: string[] = [];
  const responses: Record<string, unknown> = {};
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    requested.push(path);
    const body = responses[path];
    if (body === undefined) res.statusCode = 404;
    res.end(JSON.stringify(body));
  });
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");
  function directory(name: string) {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  }
  const target = directory("eligible");
  const admin = directory("admin");
  const scan = (targets = [target], admins: (string | undefined)[] = [admin]) =>
    scanBatch(targets, undefined, process.pid, admins, [socket], inactiveHost);
  return { root, target, directory, requested, responses, scan };
}

void test(
  "WL-process-container-mount scanBatch skips only corroborated inactive mounts (#803)",
  linux,
  async (t) => {
    const { root, target, directory, requested, responses, scan } = await runtime(t);
    const busy = directory("busy");
    const admin = directory("busy-admin");
    const missing = [{ Type: "bind", Source: join(root, "gone") }];
    responses["/containers/json"] = [
      { Id: "one", State: "exited", Status: "Exited (137) 5 minutes ago" },
      { Id: "two", State: "created" },
      { Id: "live", State: "running" },
    ];
    responses["/containers/one/json"] = {
      Id: "one",
      State: { ...exited, RemovalInProgress: false },
      Mounts: missing,
    };
    responses["/containers/two/json"] = {
      State: { ...exited, Status: "created" },
      Mounts: missing,
    };
    responses["/containers/live/json"] = {
      State: running,
      Mounts: [busy, admin].map((Source) => ({ Type: "bind", Source })),
    };
    const result = await scan(
      [target, busy, directory("other")],
      [directory("first-admin"), directory("second-admin"), admin],
    );
    assert.deepEqual(requested, [
      "/containers/json",
      "/containers/one/json",
      "/containers/two/json",
      "/containers/live/json",
    ]);
    assert.equal(result.complete, true);
    assert.equal(result.partial, false);
    assert.ok(result.matches?.[0]);
    assert.equal(result.matches[0].exposed, false);
    assert.equal(result.matches[0].uncertain, undefined);
    for (const match of result.matches.slice(1)) {
      assert.equal(match?.container, true);
      assert.equal(match.exposed, true);
      assert.deepEqual(
        match.containerMounts?.map((m) => m.id),
        ["live"],
      );
    }
  },
);

void test(
  "WL-process-container-query-failed unresolved active sources block every checkout without leaking details (#803)",
  linux,
  async (t) => {
    const { root, target, directory, responses, scan } = await runtime(t);
    const alias = join(root, "secret-alias");
    symlinkSync(target, alias);
    unlinkSync(alias);
    const missing = join(directory("unrelated"), "secret-source");
    responses["/containers/json"] = [
      {
        Id: "live",
        State: "running",
        Names: ["/secret-worker"],
        Image: "https://supersecret@localhost/private/app:v1",
      },
    ];
    async function blocked(mount: unknown, kind: string, code = "ENOENT") {
      responses["/containers/live/json"] = { State: running, Mounts: [mount] };
      const result = await scan([target, join(root, "unrelated")], [undefined, undefined]);
      assert.equal(result.complete, false);
      assert.equal(result.partial, true);
      assert.equal(result.matches?.length, 2);
      for (const match of result.matches) {
        const detail = match?.uncertain ?? "";
        assert.ok(
          detail.includes("container live " + kind + " could not be resolved (" + code + ")"),
          detail,
        );
        assert.doesNotMatch(detail, /secret|localhost|private\/app/u);
      }
    }
    for (const Source of [missing, alias]) await blocked({ Type: "bind", Source }, "bind source");
    const volume = { Type: "volume", Name: "secret-volume" };
    responses["/volumes/secret-volume"] = {
      Driver: "local",
      Options: { o: "bind", device: missing },
    };
    await blocked(volume, "volume device");
    responses["/volumes/secret-volume"] = { Driver: "local", Options: null };
    responses["/info"] = { DockerRootDir: missing };
    await blocked(volume, "runtime data root");
    if (process.getuid?.() !== 0) {
      const denied = directory("denied");
      chmodSync(denied, 0);
      try {
        await blocked(
          { Type: "bind", Source: join(denied, "secret-child") },
          "bind source",
          "EACCES",
        );
      } finally {
        chmodSync(denied, 0o700);
      }
    }
  },
);

void test(
  "WL-process-container-query-failed incomplete or contradictory inactivity evidence keeps the checkout (#803)",
  linux,
  async (t) => {
    const { root, responses, scan } = await runtime(t);
    const listed = { Id: "ctr", State: "exited", Names: ["/worker"] };
    const inspected = {
      Id: "ctr",
      Name: "/worker",
      State: exited,
      Mounts: [{ Type: "bind", Source: join(root, "missing") }],
    };
    async function blocked(
      list: unknown[],
      inspect: unknown,
      expected = /bind source could not be resolved \(ENOENT\)/u,
    ) {
      responses["/containers/json"] = list;
      responses["/containers/ctr/json"] = inspect;
      const result = await scan();
      const label = JSON.stringify({ list, inspect });
      assert.equal(result.complete, false, label);
      assert.equal(result.partial, true, label);
      assert.match(result.matches?.[0]?.uncertain ?? "", expected, label);
    }
    for (const change of [
      { State: undefined },
      { State: "EXITED" },
      { State: "running" },
      { State: "created" },
      { Pid: 1 },
      { RemovalInProgress: true },
      { Status: "Removal In Progress" },
    ])
      await blocked([{ ...listed, ...change }], inspected);
    for (const change of [
      { State: undefined },
      { State: [] },
      { State: running },
      { Id: null },
      { Id: "different" },
      { Name: "/different" },
      { RemovalInProgress: true },
    ])
      await blocked([listed], { ...inspected, ...change });
    for (const change of [
      { Status: "created" },
      { Running: true },
      { Paused: true },
      { Restarting: true },
      { Dead: true },
      { Running: "false" },
      { Running: undefined },
      { Pid: 1 },
      { Pid: "0" },
      { Pid: undefined },
      { RemovalInProgress: true },
      { RemovalInProgress: "false" },
      { Removing: true },
    ])
      await blocked([listed], { ...inspected, State: { ...exited, ...change } });
    for (const Dead of [true, false])
      await blocked([{ ...listed, State: "dead" }], {
        ...inspected,
        State: { ...exited, Status: "dead", Dead },
      });
    for (const Id of ["ctr", "CTR"]) await blocked([listed, { ...listed, Id }], inspected);
    await blocked([listed], undefined, /HTTP status 404/u);
    await blocked([listed], { ...inspected, Mounts: undefined }, /missing mount list/u);
  },
);
