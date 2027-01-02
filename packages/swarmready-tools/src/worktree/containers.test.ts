import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

void test("WL-process-container-mount WL-process-container-outside inspect Unix sockets and canonical sources", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const socket = join(root, "docker.sock"),
    target = join(root, "work"),
    alias = join(root, "alias");
  mkdirSync(target);
  mkdirSync(join(target, "child"));
  mkdirSync(target + "2");
  symlinkSync(target, alias);
  let source = root;
  const server = createServer((req, res) =>
    res.end(
      JSON.stringify(
        req.url === "/containers/json"
          ? [{ Id: "abc" }]
          : { Mounts: [{ Type: "bind", Source: source }] },
      ),
    ),
  );
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");
  const { containerMounts } = await import("./containers.ts");
  for (source of [root, target, alias, join(target, "child"), target + "2"]) {
    const mounts = await containerMounts([join(root, "absent"), socket]);
    assert.equal(mounts(target), source !== target + "2");
  }
  source = join(root, "missing");
  await assert.rejects(containerMounts([socket]), (error: Error) => {
    assert.match(error.message, /bind source/u);
    assert.doesNotMatch(error.message, /not accessible/u);
    return true;
  });
});

void test("WL-process-container-mount a host-root bind exposes every checkout (#579)", async (t) => {
  // `-v /:/host` gives the container every path on the host, including
  // checkouts that share no prefix with the bind source text.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const socket = join(root, "docker.sock");
  const server = createServer((req, res) =>
    res.end(
      JSON.stringify(
        req.url === "/containers/json"
          ? [{ Id: "abc" }]
          : { Mounts: [{ Type: "bind", Source: "/" }] },
      ),
    ),
  );
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");
  const { containerMounts } = await import("./containers.ts");
  const mounts = await containerMounts([socket]);
  for (const target of [join(root, "work"), join(root, "work", "nested"), "/srv/checkout"])
    assert.equal(mounts(target), true, target);
});

void test("WL-process-container-mount a host-root bind after another mount exposes every checkout (#621)", async (t) => {
  // Listing an unrelated bind before `{ Type: "bind", Source: "/" }` checks that
  // containerMounts inspects every mount and applies the host-root rule even
  // when a container has multiple mount sources.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const socket = join(root, "docker.sock");
  const unrelated = join(root, "unrelated");
  mkdirSync(unrelated);
  const server = createServer((req, res) =>
    res.end(
      JSON.stringify(
        req.url === "/containers/json"
          ? [{ Id: "abc" }]
          : {
              Mounts: [
                { Type: "bind", Source: unrelated },
                { Type: "bind", Source: "/" },
              ],
            },
      ),
    ),
  );
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");
  const { containerMounts } = await import("./containers.ts");
  const mounts = await containerMounts([socket]);
  for (const target of [join(root, "work"), join(root, "work", "nested"), "/srv/checkout"])
    assert.equal(mounts(target), true, target);
});

void test("WL-process-container-mount a host-root bind first with other mount types and on a later container exposes every checkout (#621)", async (t) => {
  // Position-independence checks: `/` listed first alongside multiple binds,
  // tmpfs, and a volume; and `/` appearing only on a second container.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const unrelated = join(root, "unrelated");
  const unrelated2 = join(root, "unrelated2");
  const dataRoot = join(root, "docker-data");
  mkdirSync(unrelated);
  mkdirSync(unrelated2);
  mkdirSync(dataRoot);
  const targets = [join(root, "work"), join(root, "work", "nested"), "/srv/checkout"];

  const firstSock = join(root, "first.sock");
  const firstServer = createServer((req, res) => {
    const data: Record<string, unknown> = {
      "/containers/json": [{ Id: "c1" }],
      "/containers/c1/json": {
        Mounts: [
          { Type: "bind", Source: "/" },
          { Type: "bind", Source: unrelated },
          { Type: "bind", Source: unrelated2 },
          { Type: "tmpfs" },
          { Type: "volume", Name: "cache", Source: "/unreadable" },
        ],
      },
      "/volumes/cache": { Driver: "local", Options: null },
      "/info": { DockerRootDir: dataRoot },
    };
    res.end(JSON.stringify(data[req.url ?? ""]));
  });

  const secondSock = join(root, "second.sock");
  const secondServer = createServer((req, res) => {
    const data: Record<string, unknown> = {
      "/containers/json": [{ Id: "first" }, { Id: "second" }],
      "/containers/first/json": { Mounts: [{ Type: "bind", Source: unrelated }] },
      "/containers/second/json": { Mounts: [{ Type: "bind", Source: "/" }] },
    };
    res.end(JSON.stringify(data[req.url ?? ""]));
  });

  t.after(() => {
    firstServer.close();
    secondServer.close();
    rmSync(root, { recursive: true, force: true });
  });
  firstServer.listen(firstSock);
  secondServer.listen(secondSock);
  await Promise.all([once(firstServer, "listening"), once(secondServer, "listening")]);

  const { containerMounts } = await import("./containers.ts");
  const firstMounts = await containerMounts([firstSock]);
  for (const target of targets) assert.equal(firstMounts(target), true, "first-pos: " + target);

  const secondMounts = await containerMounts([secondSock]);
  for (const target of targets) assert.equal(secondMounts(target), true, "second-ctr: " + target);
});

void test("WL-process-container-mount a bind on an earlier container is retained across later containers (#628)", async (t) => {
  // Listing the host-root bind on the first container followed by a container
  // without it pins inspecting every container and retaining sources across containers.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const unrelated = join(root, "unrelated");
  mkdirSync(unrelated);
  const socket = join(root, "docker.sock");
  const server = createServer((req, res) => {
    const data: Record<string, unknown> = {
      "/containers/json": [{ Id: "first" }, { Id: "second" }],
      "/containers/first/json": { Mounts: [{ Type: "bind", Source: "/" }] },
      "/containers/second/json": { Mounts: [{ Type: "bind", Source: unrelated }] },
    };
    res.end(JSON.stringify(data[req.url ?? ""]));
  });
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");
  const { containerMounts } = await import("./containers.ts");
  const mounts = await containerMounts([socket]);
  for (const target of [join(root, "work"), join(root, "work", "nested"), "/srv/checkout"])
    assert.equal(mounts(target), true, target);
});

void test("WL-process-container-mount mounts from an earlier live socket are retained across later sockets (#628)", async (t) => {
  // Passing two live runtime sockets in one call where the first binds `/` and
  // the second does not pins accumulating sources across sockets without reset.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const unrelated = join(root, "unrelated");
  mkdirSync(unrelated);
  const firstSock = join(root, "first.sock");
  const firstServer = createServer((req, res) =>
    res.end(
      JSON.stringify(
        req.url === "/containers/json"
          ? [{ Id: "c1" }]
          : { Mounts: [{ Type: "bind", Source: "/" }] },
      ),
    ),
  );
  const secondSock = join(root, "second.sock");
  const secondServer = createServer((req, res) =>
    res.end(
      JSON.stringify(
        req.url === "/containers/json"
          ? [{ Id: "c2" }]
          : { Mounts: [{ Type: "bind", Source: unrelated }] },
      ),
    ),
  );
  t.after(() => {
    firstServer.close();
    secondServer.close();
    rmSync(root, { recursive: true, force: true });
  });
  firstServer.listen(firstSock);
  secondServer.listen(secondSock);
  await Promise.all([once(firstServer, "listening"), once(secondServer, "listening")]);
  const { containerMounts } = await import("./containers.ts");
  const targets = [join(root, "work"), join(root, "work", "nested"), "/srv/checkout"];
  const mounts = await containerMounts([firstSock, secondSock]);
  for (const target of targets) assert.equal(mounts(target), true, "first-then-second: " + target);
  const reversed = await containerMounts([secondSock, firstSock]);
  for (const target of targets)
    assert.equal(reversed(target), true, "second-then-first: " + target);
});

void test("WL-process-container-mount a tmpfs mount before a bind does not stop mount inspection (#628)", async (t) => {
  // Listing `tmpfs` before the host-root bind pins continuing past `tmpfs`
  // entries instead of breaking out of the mount loop.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const socket = join(root, "docker.sock");
  const server = createServer((req, res) =>
    res.end(
      JSON.stringify(
        req.url === "/containers/json"
          ? [{ Id: "c1" }]
          : {
              Mounts: [{ Type: "tmpfs" }, { Type: "bind", Source: "/" }],
            },
      ),
    ),
  );
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");
  const { containerMounts } = await import("./containers.ts");
  const mounts = await containerMounts([socket]);
  for (const target of [join(root, "work"), join(root, "work", "nested"), "/srv/checkout"])
    assert.equal(mounts(target), true, target);
});

void test("WL-process-runtime-sockets includes Unix overrides and rootless defaults", async () => {
  const { runtimeSockets } = await import("./containers.ts");
  assert.deepEqual(runtimeSockets({}), ["/var/run/docker.sock", "/run/podman/podman.sock"]);
  assert.deepEqual(
    runtimeSockets({
      XDG_RUNTIME_DIR: "/run/user/42",
      DOCKER_HOST: "unix:///docker",
      CONTAINER_HOST: "unix:///podman",
    }),
    [
      "/var/run/docker.sock",
      "/run/podman/podman.sock",
      "/run/user/42/docker.sock",
      "/run/user/42/podman/podman.sock",
      "/docker",
      "/podman",
    ],
  );
  for (const key of ["DOCKER_HOST", "CONTAINER_HOST"])
    assert.throws(() => runtimeSockets({ [key]: "tcp://example.invalid" }));
});

void test("WL-process-container-query-failed WL-process-no-container-runtime distinguishes absent and failing sockets", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const socket = join(root, "podman.sock");
  const server = createServer((_req, res) => res.end("[{}]"));
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");
  const { containerMounts } = await import("./containers.ts");
  const absent = [join(root, "absent-docker.sock"), join(root, "absent-podman.sock")];
  assert.equal((await containerMounts(absent))(root), false);
  await assert.rejects(containerMounts([socket]));
  await assert.rejects(containerMounts([socket + "/child"]));
  const link = join(root, "refused");
  symlinkSync(join(root, "gone"), link);
  await assert.rejects(containerMounts([link]));
  // Real stale Unix socket (ECONNREFUSED, kills M12).
  const live = join(root, "live.sock");
  const stale = join(root, "stale.sock");
  const netSrv = createNetServer();
  netSrv.listen(live);
  await once(netSrv, "listening");
  linkSync(live, stale);
  netSrv.close();
  await once(netSrv, "close");
  await assert.rejects(containerMounts([stale]), (error: NodeJS.ErrnoException) => {
    assert.equal(error.code, "ECONNREFUSED");
    assert.ok(error.message.includes(stale));
    assert.ok(error.message.includes("ECONNREFUSED"));
    return true;
  });
  // Unreadable Unix socket (EACCES, non-root only).
  if (process.getuid?.() !== 0) {
    const denied = join(root, "denied.sock");
    const deniedSrv = createServer((_req, res) => res.end("[]"));
    t.after(() => {
      try {
        chmodSync(denied, 0o600);
      } catch {
        // Already removed.
      }
      deniedSrv.close();
    });
    deniedSrv.listen(denied);
    await once(deniedSrv, "listening");
    chmodSync(denied, 0o000);
    await assert.rejects(containerMounts([denied]), (error: NodeJS.ErrnoException) => {
      assert.equal(error.code, "EACCES");
      assert.ok(error.message.includes(denied));
      assert.ok(error.message.includes("EACCES"));
      return true;
    });
    chmodSync(denied, 0o600);
  }
  // HTTP 500 with valid JSON body [] must still reject (kills M14).
  const errSock = join(root, "err500.sock");
  const errSrv = createServer((_req, res) => {
    res.statusCode = 500;
    res.end("[]");
  });
  t.after(() => errSrv.close());
  errSrv.listen(errSock);
  await once(errSrv, "listening");
  await assert.rejects(containerMounts([errSock]));
  // Oversized response (> 16 MiB) must reject (kills M17).
  const bigSock = join(root, "big.sock");
  const bigSrv = createServer((_req, res) => {
    const chunk = Buffer.alloc(1024 * 1024, 0x20);
    for (let i = 0; i < 17; i++) res.write(chunk);
    res.end("[]");
  });
  t.after(() => {
    bigSrv.closeAllConnections();
    bigSrv.close();
  });
  bigSrv.listen(bigSock);
  await once(bigSrv, "listening");
  await assert.rejects(containerMounts([bigSock]), /too large/u);
  // Non-JSON / truncated JSON body must never leak response fragments into diagnostics (O1).
  let rawBody: string | Buffer = "token=ghp_FAKEFAKE0123456789 not json";
  const badSock = join(root, "bad-body.sock");
  const badSrv = createServer((_req, res) => res.end(rawBody));
  t.after(() => badSrv.close());
  badSrv.listen(badSock);
  await once(badSrv, "listening");
  for (const body of [
    "token=ghp_FAKEFAKE0123456789 not json",
    '[{"Id":"c1","Env":["DB_PASSWORD=hunter2-FAKE"',
  ]) {
    rawBody = body;
    await assert.rejects(containerMounts([badSock]), (error: Error) => {
      assert.match(error.message, /invalid JSON response/u);
      assert.doesNotMatch(error.message, /token=|ghp_|DB_PASSWORD|hunter2/u);
      return true;
    });
  }
  // Invalid UTF-8 response must report encoding failure, not "not accessible" (O2).
  rawBody = Buffer.from([0x5b, 0xff, 0x5d]);
  await assert.rejects(containerMounts([badSock]), (error: Error) => {
    assert.match(error.message, /encoding/iu);
    assert.doesNotMatch(error.message, /not accessible/u);
    return true;
  });
});

void test("WL-process-container-volume checks local bind devices and runtime data roots", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const socket = join(root, "podman.sock");
  let options: unknown = null;
  const server = createServer((req, res) => {
    const data: Record<string, unknown> = {
      "/containers/json": [{ Id: "abc" }],
      "/containers/abc/json": {
        Mounts: [{ Type: "volume", Name: "cache", Source: "/unreadable" }],
      },
      "/volumes/cache": { Driver: "local", Options: options },
      "/info": { DockerRootDir: root },
    };
    res.end(JSON.stringify(data[req.url ?? ""]));
  });
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");
  const { containerMounts } = await import("./containers.ts");
  const mounts = await containerMounts([socket]);
  assert.ok(mounts(root));
  assert.ok(!mounts(root + "2"));
  for (const o of ["rw,bind", "rbind"]) {
    options = { o, device: root };
    assert.ok((await containerMounts([socket]))(root));
    options = { o, device: join(root, "missing") };
    await assert.rejects(
      containerMounts([socket]),
      /container abc volume device could not be resolved \(ENOENT\)/u,
    );
    options = { o };
    await assert.rejects(containerMounts([socket]));
  }
  // Explicit empty Options object counts as a normal volume, while missing Options key keeps (B2).
  options = {};
  assert.ok((await containerMounts([socket]))(root));
  options = undefined;
  await assert.rejects(containerMounts([socket]));
});

void test("WL-process-container-mount volume after bind and bind after volume retain all mounts (#630)", async (t) => {
  // Pins S4 (ignoring a volume once sources.size > 0) and S5 (breaking after a
  // volume), plus continuing past tmpfs before later mounts.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const unrelated = join(root, "unrelated");
  const target = join(root, "target");
  const dataRoot = join(root, "docker-data");
  mkdirSync(unrelated);
  mkdirSync(target);
  mkdirSync(dataRoot);

  // S4: unrelated bind listed before a volume backed by target.
  const s4Sock = join(root, "s4.sock");
  const s4Server = createServer((req, res) => {
    const data: Record<string, unknown> = {
      "/containers/json": [{ Id: "c1" }],
      "/containers/c1/json": {
        Mounts: [
          { Type: "bind", Source: unrelated },
          { Type: "volume", Name: "vol", Source: "/unreadable" },
        ],
      },
      "/volumes/vol": { Driver: "local", Options: null },
      "/info": { DockerRootDir: target },
    };
    res.end(JSON.stringify(data[req.url ?? ""]));
  });

  // S5: tmpfs and volume listed before a bind to target.
  const s5Sock = join(root, "s5.sock");
  const s5Server = createServer((req, res) => {
    const data: Record<string, unknown> = {
      "/containers/json": [{ Id: "c1" }],
      "/containers/c1/json": {
        Mounts: [
          { Type: "tmpfs" },
          { Type: "volume", Name: "cache", Source: "/unreadable" },
          { Type: "bind", Source: target },
        ],
      },
      "/volumes/cache": { Driver: "local", Options: null },
      "/info": { DockerRootDir: dataRoot },
    };
    res.end(JSON.stringify(data[req.url ?? ""]));
  });

  t.after(() => {
    s4Server.close();
    s5Server.close();
    rmSync(root, { recursive: true, force: true });
  });
  s4Server.listen(s4Sock);
  s5Server.listen(s5Sock);
  await Promise.all([once(s4Server, "listening"), once(s5Server, "listening")]);

  const { containerMounts } = await import("./containers.ts");
  const s4Mounts = await containerMounts([s4Sock]);
  assert.equal(s4Mounts(target), true, "S4: volume after bind must be retained");
  assert.equal(s4Mounts(unrelated), true, "S4: initial bind must be retained");

  const s5Mounts = await containerMounts([s5Sock]);
  assert.equal(s5Mounts(target), true, "S5: bind after tmpfs and volume must be retained");
  assert.equal(s5Mounts(dataRoot), true, "S5: volume before bind must be retained");
});

void test("WL-process-container-mount empty Mounts does not stop later containers (#630)", async (t) => {
  // Pins S14 (breaking on a container with Mounts: [] before a container that
  // binds the checkout) and retaining earlier containers alongside later ones.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const targetA = join(root, "target-a");
  const targetB = join(root, "target-b");
  mkdirSync(targetA);
  mkdirSync(targetB);
  const socket = join(root, "docker.sock");
  const server = createServer((req, res) => {
    const data: Record<string, unknown> = {
      "/containers/json": [{ Id: "first" }, { Id: "empty" }, { Id: "binder" }],
      "/containers/first/json": { Mounts: [{ Type: "bind", Source: targetA }] },
      "/containers/empty/json": { Mounts: [] },
      "/containers/binder/json": { Mounts: [{ Type: "bind", Source: targetB }] },
    };
    res.end(JSON.stringify(data[req.url ?? ""]));
  });
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");

  const { containerMounts } = await import("./containers.ts");
  const mounts = await containerMounts([socket]);
  assert.equal(mounts(targetA), true, "earlier container bind must be retained");
  assert.equal(mounts(targetB), true, "S14: container after empty Mounts must be inspected");
});

void test("WL-process-container-query-failed fails closed on invalid socket paths, non-array lists, missing Mounts, and unknown mount types (#630)", async (t) => {
  // Pins socket path validation, non-array /containers/json, S7 (missing or
  // non-array Mounts), and S9 (unknown mount.Type).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const unrelated = join(root, "unrelated");
  mkdirSync(unrelated);
  let containersPayload: unknown = [];
  let secondInspectPayload: unknown = { Mounts: [] };
  const socket = join(root, "docker.sock");
  const server = createServer((req, res) => {
    if (req.url === "/containers/json") {
      res.end(JSON.stringify(containersPayload));
      return;
    }
    if (req.url === "/containers/good/json") {
      res.end(JSON.stringify({ Mounts: [{ Type: "bind", Source: unrelated }] }));
      return;
    }
    if (req.url === "/containers/bad/json") {
      res.end(JSON.stringify(secondInspectPayload));
      return;
    }
    res.statusCode = 500;
    res.end("[]");
  });
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");

  const { containerMounts } = await import("./containers.ts");

  // Socket path validation: relative path and >107-byte path reject; 107-byte ENOENT path resolves.
  await assert.rejects(containerMounts(["relative.sock"]), /Invalid runtime socket/u);
  const maxLenPath = join(root, "a".repeat(107 - Buffer.byteLength(root) - 1));
  assert.equal(Buffer.byteLength(maxLenPath), 107);
  await containerMounts([maxLenPath]);
  await assert.rejects(containerMounts([maxLenPath + "x"]), /Invalid runtime socket/u);

  // Non-array /containers/json (including iterable empty string "") must fail closed.
  for (const payload of ["", {}]) {
    containersPayload = payload;
    await assert.rejects(
      containerMounts([socket]),
      /container runtime socket .*: missing container list/u,
    );
  }

  // S7: missing or non-array Mounts (including iterable "") on a later container must fail closed.
  containersPayload = [{ Id: "good" }, { Id: "bad" }];
  for (const payload of [{}, { Mounts: null }, { Mounts: "" }]) {
    secondInspectPayload = payload;
    await assert.rejects(
      containerMounts([socket]),
      /container runtime socket .*: missing mount list/u,
    );
  }

  // S9: unknown mount.Type after a valid bind must fail closed.
  secondInspectPayload = {
    Mounts: [
      { Type: "bind", Source: unrelated },
      { Type: "image", Source: unrelated },
    ],
  };
  await assert.rejects(
    containerMounts([socket]),
    /container runtime socket .*: unknown mount type/u,
  );

  // Later container inspect query error after an earlier container returned mounts must fail closed.
  containersPayload = [{ Id: "good" }, { Id: "err500" }];
  await assert.rejects(containerMounts([socket]), /HTTP status 500/u);
});

void test("WL-process-container-query-failed later socket errors fail closed after an earlier socket returned mounts (#630)", async (t) => {
  // Pins S16 (swallowing a query error on a later socket once sources.size > 0)
  // and S17 (swallowing a non-ENOENT lstat error on a later socket once
  // sources.size > 0), plus retaining mounts across two live sockets.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const targetA = join(root, "target-a");
  const targetB = join(root, "target-b");
  mkdirSync(targetA);
  mkdirSync(targetB);

  const goodSock = join(root, "good.sock");
  const goodServer = createServer((req, res) =>
    res.end(
      JSON.stringify(
        req.url === "/containers/json"
          ? [{ Id: "c1" }]
          : { Mounts: [{ Type: "bind", Source: targetA }] },
      ),
    ),
  );
  const secondSock = join(root, "second.sock");
  const secondServer = createServer((req, res) =>
    res.end(
      JSON.stringify(
        req.url === "/containers/json"
          ? [{ Id: "c2" }]
          : { Mounts: [{ Type: "bind", Source: targetB }] },
      ),
    ),
  );
  const errSock = join(root, "err500.sock");
  const errServer = createServer((_req, res) => {
    res.statusCode = 500;
    res.end("[]");
  });

  const live = join(root, "live.sock");
  const stale = join(root, "stale.sock");
  const netSrv = createNetServer();
  netSrv.listen(live);
  await once(netSrv, "listening");
  linkSync(live, stale);
  netSrv.close();
  await once(netSrv, "close");

  t.after(() => {
    goodServer.close();
    secondServer.close();
    errServer.close();
    rmSync(root, { recursive: true, force: true });
  });
  goodServer.listen(goodSock);
  secondServer.listen(secondSock);
  errServer.listen(errSock);
  await Promise.all([
    once(goodServer, "listening"),
    once(secondServer, "listening"),
    once(errServer, "listening"),
  ]);

  const { containerMounts } = await import("./containers.ts");

  // Multi-socket accumulation retains mounts from both sockets.
  const both = await containerMounts([goodSock, secondSock]);
  assert.equal(both(targetA), true, "first socket bind must be retained");
  assert.equal(both(targetB), true, "second socket bind must be retained");

  // S16: later socket query failure (ECONNREFUSED and HTTP 500) must reject.
  await assert.rejects(containerMounts([goodSock, stale]), (error: NodeJS.ErrnoException) => {
    assert.equal(error.code, "ECONNREFUSED");
    return true;
  });
  await assert.rejects(containerMounts([goodSock, errSock]), /HTTP status 500/u);

  // S17: later socket non-ENOENT lstat error (ENOTDIR) must reject.
  await assert.rejects(
    containerMounts([goodSock, goodSock + "/child"]),
    (error: NodeJS.ErrnoException) => {
      assert.equal(error.code, "ENOTDIR");
      return true;
    },
  );
});

void test(
  "WL-process-container-query-failed the supervised scan bounds a silent socket",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { superviseProcess } = await import("./supervise-process.ts");
    const { runtimeProgram } = await import("./git-program.ts");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
    const socket = join(root, "podman.sock");
    let queried = false;
    const server = createServer(() => {
      queried = true;
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    });
    server.listen(socket);
    await once(server, "listening");
    const result = await superviseProcess(
      runtimeProgram(),
      [
        join(import.meta.dirname, "../cli.ts"),
        "--worktree-process-scan",
        "null",
        "--mounts",
        JSON.stringify([[], [socket]]),
        root,
      ],
      // CI shard load (concurrent node --test files) can push child startup past
      // 5 s before connecting to the socket; keep production deadlines unchanged.
      15_000,
    );
    assert.equal(result, undefined);
    assert.ok(queried);
  },
);

void test(
  "WL-process-container-mount supervised scan checks target and admin overlaps and reports inaccessible socket (F4, F5, F6)",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { superviseProcess } = await import("./supervise-process.ts");
    const { runtimeProgram } = await import("./git-program.ts");
    const { gate } = await import("./gates/checkout-process.ts");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
    const target = join(root, "worktree");
    const admin = join(root, "repo-admin");
    const adminAlias = join(root, "admin-alias");
    mkdirSync(target);
    mkdirSync(admin);
    symlinkSync(admin, adminAlias);
    let source = target;
    const sock = join(root, "docker.sock");
    const requested: string[] = [];
    const server = createServer((req, res) => {
      if (req.url !== undefined) requested.push(req.url);
      res.end(
        JSON.stringify(
          req.url === "/containers/json"
            ? [{ Id: "c1", Names: ["/exporter"], Image: "prom/node-exporter" }]
            : { Mounts: [{ Type: "bind", Source: source, Destination: "/host", RW: false }] },
        ),
      );
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    });
    server.listen(sock);
    await once(server, "listening");

    async function runScan(sockets: string[], rules: unknown[] = []) {
      const output = await superviseProcess(
        runtimeProgram(),
        [
          join(import.meta.dirname, "../cli.ts"),
          "--worktree-process-scan",
          "null",
          "--mounts",
          JSON.stringify([[admin], sockets, rules]),
          target,
        ],
        // Give child startup enough headroom under concurrent CI shard load
        // without changing production superviseProcess deadlines.
        15_000,
      );
      assert.ok(output);
      return JSON.parse(output.toString()) as {
        complete: boolean;
        partial?: boolean;
        containerWarning?: string;
        matches: ({
          active: boolean;
          exposed: boolean;
          nested?: string;
          container?: boolean;
          uncertain?: string;
        } | null)[];
      };
    }

    // 1. Container bind on target (kills M15).
    source = target;
    const targetScan = await runScan([sock]);
    assert.equal(targetScan.matches[0]?.container, true);
    assert.equal(targetScan.matches[0].exposed, true);
    const targetDecision = await gate.check(
      {
        entry: { path: target },
        target,
        admin,
        options: {},
        processes: async () => ({
          paths: [],
          complete: targetScan.complete,
          partial: targetScan.partial,
          match: () => {
            const m = targetScan.matches[0];
            assert.ok(m);
            return m;
          },
        }),
      } as never,
      { candidates: [{ target, admin } as never] },
    );
    assert.equal(targetDecision?.reason, "container-mount");

    assert.match(targetDecision.next, /prom\/node-exporter.*host.*ro/u);
    requested.length = 0;
    const scoped = await runScan(
      [sock],
      [{ source: target, destination: "/host", readOnly: true, name: "/exporter" }],
    );
    assert.deepEqual(requested, ["/containers/json", "/containers/c1/json"]);
    assert.equal(scoped.containerWarning, undefined);
    assert.ok(scoped.matches[0]);
    assert.notEqual(scoped.matches[0].active, true);
    assert.equal(scoped.matches[0].nested, undefined);
    assert.notEqual(scoped.matches[0].container, true);
    // Host /proc scan may still set uncertain for an unrelated mount; assert no container-runtime failure.
    assert.notEqual(scoped.matches[0].uncertain, "container runtime inspection failed");
    assert.equal(scoped.matches[0].uncertain?.includes(sock) ?? false, false);
    assert.equal(
      scoped.matches[0].uncertain?.includes("container runtime socket ") ?? false,
      false,
    );
    // 2. Container bind on admin (via symlink) while target is elsewhere (F4).
    source = adminAlias;
    const adminScan = await runScan([sock]);
    assert.equal(adminScan.matches[0]?.container, true);
    assert.equal(adminScan.matches[0].exposed, true);

    // 3. Stale socket (ECONNREFUSED) surfaces socket path & code (kills M16, F6).
    const live = join(root, "live.sock");
    const stale = join(root, "stale.sock");
    const netSrv = createNetServer();
    netSrv.listen(live);
    await once(netSrv, "listening");
    linkSync(live, stale);
    netSrv.close();
    await once(netSrv, "close");
    const failedScan = await runScan([stale]);
    assert.equal(failedScan.partial, true);
    assert.equal(failedScan.complete, false);
    assert.ok(failedScan.matches[0]?.uncertain?.includes(stale) === true);
    assert.ok(failedScan.matches[0].uncertain.includes("ECONNREFUSED"));
    const failedDecision = await gate.check(
      {
        entry: { path: target },
        target,
        admin,
        options: {},
        processes: async () => ({
          paths: [],
          complete: failedScan.complete,
          partial: failedScan.partial,
          match: () => {
            const m = failedScan.matches[0];
            assert.ok(m);
            return m;
          },
        }),
      } as never,
      { candidates: [{ target, admin } as never] },
    );
    assert.equal(failedDecision?.reason, "unknown-checkout-process");
    assert.ok(failedDecision.next.includes(stale));
    assert.ok(failedDecision.next.includes("ECONNREFUSED"));

    // 4. Production processObservation() batch path forwards admin to the worker (kills R27).
    const { processObservation } = await import("./observation.ts");
    const batchView = await processObservation()([{ target, admin: "/proc" }]);
    assert.equal(batchView.match?.(target).nested, "/proc");
  },
);

void test("WL-process-container-mount exceptions match a single complete read-only bind", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-")));
  const socket = join(root, "docker.sock");
  const rule = {
    source: "/",
    destination: "/host",
    readOnly: true,
    image: "prom/node-exporter:v1",
    name: "exporter",
  } as const;
  const container = { Id: "c1", Image: rule.image, Names: ["/exporter"] };
  const mount = { Type: "bind", Source: "/", Destination: "/host", RW: false };
  let list: unknown[] = [container],
    binds: unknown[] = [mount];
  let inspectName: string | undefined;
  const server = createServer((req, res) =>
    res.end(
      JSON.stringify(
        req.url === "/containers/json"
          ? list
          : req.url === "/volumes/data"
            ? { Driver: "local", Options: { o: "bind", device: "/" } }
            : { Name: inspectName, Mounts: binds },
      ),
    ),
  );
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");
  const { containerMounts, containerNext } = await import("./containers.ts");
  const inspect = async () => (await containerMounts([socket], undefined, [rule])).matches([root]);
  assert.deepEqual(await inspect(), []);
  for (const changes of [
    { RW: true },
    { RW: "false" },
    { RW: undefined },
    { Destination: "/other" },
    { Destination: undefined },
    { Destination: 1 },
    { Source: root },
  ]) {
    binds = [{ ...mount, ...changes }];
    assert.equal((await inspect()).length, 1);
  }
  binds = [mount];
  for (const changes of [
    { Image: "prom/node-exporter:v2" },
    { Image: undefined },
    { Image: 1 },
    { Names: ["/other"] },
    { Names: undefined },
    { Names: "exporter" },
  ]) {
    list = [{ ...container, ...changes }];
    assert.equal((await inspect()).length, 1);
  }
  list = [{ ...container, Names: ["/backup", "/exporter"] }];
  for (inspectName of ["/backup", undefined]) assert.equal((await inspect()).length, 1);
  list = [container];
  binds = [{ ...mount, Type: "volume", Name: "data" }];
  assert.equal((await inspect()).length, 1);
  const alias = join(root, "alias");
  symlinkSync("/", alias);
  binds = [{ ...mount, Source: alias }];
  assert.deepEqual(await inspect(), []);
  assert.equal(
    (await containerMounts([socket], undefined, [{ ...rule, source: alias }])).matches([root])
      .length,
    1,
  );
  binds = [mount];
  list = [container, { ...container, Id: "c2", Names: ["/backup"] }];
  assert.deepEqual(
    (await inspect()).map((m) => m.id),
    ["c2"],
  );
  list = [container];
  binds = [mount, { ...mount, Destination: "/other\n$(id)\u2028" }, { ...mount, RW: true }];
  const blocked = await inspect();
  assert.equal(blocked.length, 2);
  const next = containerNext(blocked);
  assert.doesNotMatch(next, /[\n$\u2028]/u);
  assert.equal(next, containerNext(blocked.reverse()));
});

void test("WL-process-container-mount redacts URL credentials in mount evidence", async () => {
  const { containerNext } = await import("./containers.ts");
  const url = "https://token@localhost/img:v1";
  const next = containerNext([
    {
      id: url,
      names: [url],
      image: url,
      source: "/tmp/" + url,
      destination: "/tmp/" + url,
      mode: "rw",
    },
  ]);
  assert.doesNotMatch(next, /token/u);
  assert.equal(next.split("[redacted]").length, 6);
});

void test(
  "WL-process-container-mount scanBatch distinguishes allowlisted RO bind, HTTP 500, non-matching rule, and unresolved bind (#803)",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { scanBatch } = await import("./observation.ts");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sb-")));
    const target = join(root, "worktree");
    const admin = join(root, "repo-admin");
    mkdirSync(target);
    mkdirSync(admin);
    const sock = join(root, "docker.sock");
    let inspectStatus = 200;
    let source = target;
    let image = "prom/node-exporter";
    const requested: string[] = [];
    const server = createServer((req, res) => {
      if (req.url !== undefined) requested.push(req.url);
      if (req.url === "/containers/c1/json" && inspectStatus !== 200) {
        res.statusCode = inspectStatus;
        res.end("internal error");
        return;
      }
      res.end(
        JSON.stringify(
          req.url === "/containers/json"
            ? [{ Id: "c1", Names: ["/exporter"], Image: image, State: "running" }]
            : {
                State: { Running: true, Status: "running" },
                Mounts: [{ Type: "bind", Source: source, Destination: "/host", RW: false }],
              },
        ),
      );
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    });
    server.listen(sock);
    await once(server, "listening");

    const inactiveHost = () => ({
      paths: [],
      complete: true,
      partial: false,
      match: () => ({ active: false, exposed: false }),
    });
    const matchingRule = {
      source: target,
      destination: "/host",
      readOnly: true as const,
      name: "/exporter",
    };

    // 1. Matching RO allowlist rule against HTTP 200 succeeds cleanly.
    requested.length = 0;
    inspectStatus = 200;
    const allowed = await scanBatch(
      [target],
      undefined,
      process.pid,
      [admin],
      [sock],
      inactiveHost,
      [matchingRule],
    );
    assert.deepEqual(requested, ["/containers/json", "/containers/c1/json"]);
    assert.equal(allowed.complete, true);
    assert.equal(allowed.partial, false);
    assert.equal(allowed.containerWarning, undefined);
    assert.ok(allowed.matches?.[0]);
    assert.notEqual(allowed.matches[0].container, true);
    assert.equal(allowed.matches[0].uncertain, undefined);

    // 2. HTTP 500 on /containers/c1/json fails closed with partial scan and socket diagnostic.
    requested.length = 0;
    inspectStatus = 500;
    const failed = await scanBatch(
      [target],
      undefined,
      process.pid,
      [admin],
      [sock],
      inactiveHost,
      [matchingRule],
    );
    assert.deepEqual(requested, ["/containers/json", "/containers/c1/json"]);
    assert.equal(failed.partial, true);
    assert.equal(failed.complete, false);
    assert.notEqual(failed.matches?.[0]?.uncertain, undefined);
    assert.equal(
      failed.matches?.[0]?.uncertain,
      "container runtime socket " + sock + ": HTTP status 500",
    );

    // 3. Non-matching allowlist rule still flags the container mount.
    requested.length = 0;
    inspectStatus = 200;
    const blocked = await scanBatch(
      [target],
      undefined,
      process.pid,
      [admin],
      [sock],
      inactiveHost,
      [{ ...matchingRule, destination: "/other" }],
    );
    assert.deepEqual(requested, ["/containers/json", "/containers/c1/json"]);
    assert.equal(blocked.complete, true);
    assert.equal(blocked.partial, false);
    assert.ok(blocked.matches?.[0]);
    assert.equal(blocked.matches[0].container, true);

    // A missing source on a running container blocks even an unrelated checkout.
    const other = join(root, "other");
    mkdirSync(other);
    source = join(target, "private-source");
    image = "https://token@localhost/private/app:v1";
    const unresolved = await scanBatch(
      [target, other],
      undefined,
      process.pid,
      [admin, undefined],
      [sock],
      inactiveHost,
    );
    assert.equal(unresolved.complete, false);
    assert.equal(unresolved.partial, true);
    assert.equal(unresolved.matches?.length, 2);
    for (const match of unresolved.matches) {
      assert.equal(
        match?.uncertain,
        "container runtime socket " +
          sock +
          ": container c1 bind source could not be resolved (ENOENT)",
      );
    }
  },
);

void test("WL-process-container-volume caches GET /info once per socket and deduplicates /volumes/<name>", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-cache-")));
  const dataRootA = join(root, "data-a");
  const dataRootB = join(root, "data-b");
  const bindDir = join(root, "bind-dir");
  mkdirSync(dataRootA);
  mkdirSync(dataRootB);
  mkdirSync(bindDir);

  const makeSocket = async (label: string, dataRoot: string) => {
    const sock = join(root, label + ".sock");
    const counts = new Map<string, number>();
    const bump = (url: string) => counts.set(url, (counts.get(url) ?? 0) + 1);
    const server = createServer((req, res) => {
      const url = req.url ?? "";
      bump(url);
      const data: Record<string, unknown> = {
        "/containers/json": [{ Id: "c1" }, { Id: "c2" }, { Id: "c3" }],
        "/containers/c1/json": {
          Mounts: [
            { Type: "volume", Name: "shared", Source: "/unreadable" },
            { Type: "volume", Name: "shared", Source: "/unreadable" },
            { Type: "volume", Name: "unique1", Source: "/unreadable" },
          ],
        },
        "/containers/c2/json": {
          Mounts: [
            { Type: "volume", Name: "shared", Source: "/unreadable" },
            { Type: "volume", Name: "localbind", Source: "/unreadable" },
          ],
        },
        "/containers/c3/json": {
          Mounts: [
            { Type: "volume", Name: "unique1", Source: "/unreadable" },
            { Type: "volume", Name: "localbind", Source: "/unreadable" },
          ],
        },
        "/volumes/shared": { Driver: "local", Options: null },
        "/volumes/unique1": { Driver: "local", Options: {} },
        "/volumes/localbind": { Driver: "local", Options: { o: "bind", device: bindDir } },
        "/info": { DockerRootDir: dataRoot },
      };
      if (!Object.hasOwn(data, url)) {
        res.statusCode = 404;
        res.end("{}");
        return;
      }
      res.end(JSON.stringify(data[url]));
    });
    t.after(() => server.close());
    server.listen(sock);
    await once(server, "listening");
    return { sock, counts };
  };

  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = await makeSocket("first", dataRootA);
  const second = await makeSocket("second", dataRootB);
  const { containerMounts } = await import("./containers.ts");

  const mounts = await containerMounts([first.sock, second.sock]);
  for (const { counts } of [first, second]) {
    assert.equal(counts.get("/info"), 1, "GET /info must be called once per socket");
    assert.equal(counts.get("/volumes/shared"), 1, "duplicate volume 'shared' fetched once");
    assert.equal(counts.get("/volumes/unique1"), 1, "duplicate volume 'unique1' fetched once");
    assert.equal(counts.get("/volumes/localbind"), 1, "duplicate volume 'localbind' fetched once");
  }
  // Exact mount results preserved: 7 mounts per socket (14 total).
  assert.equal(mounts(dataRootA), true);
  assert.equal(mounts(dataRootB), true);
  assert.equal(mounts(bindDir), true);
  assert.equal(mounts.matches([dataRootA]).length, 5);
  assert.equal(mounts.matches([dataRootB]).length, 5);
  assert.equal(mounts.matches([bindDir]).length, 4);
  assert.deepEqual(
    mounts.matches([dataRootA]).map((m) => m.id),
    ["c1", "c1", "c1", "c2", "c3"],
  );
  assert.deepEqual(
    mounts.matches([bindDir]).map((m) => m.id),
    ["c2", "c3", "c2", "c3"],
  );
});

void test("WL-process-container-mount inspects containers with bounded concurrency and preserves order and fail-closed errors", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-par-")));
  const dirs = Array.from({ length: 20 }, (_, i) => {
    const dir = join(root, "wt-" + i);
    mkdirSync(dir);
    return dir;
  });
  const sock = join(root, "docker.sock");
  let inFlight = 0;
  let maxInFlight = 0;
  let holdResponses = true;
  let failId: string | undefined;
  let failVolume = false;
  const volumeCalls = new Map<string, number>();
  const pending: (() => void)[] = [];
  let onWaveFull: (() => void) | undefined;
  const flushPending = () => {
    while (pending.length > 0) pending.shift()?.();
  };

  const server = createServer((req, res) => {
    const url = req.url ?? "";
    if (url === "/containers/json") {
      res.end(JSON.stringify(dirs.map((_, i) => ({ Id: "c" + i }))));
      return;
    }
    if (url.startsWith("/volumes/")) {
      volumeCalls.set(url, (volumeCalls.get(url) ?? 0) + 1);
      if (failVolume) {
        res.statusCode = 500;
        res.end("boom");
        return;
      }
      res.end(JSON.stringify({ Driver: "local", Options: { o: "bind", device: dirs[0] } }));
      return;
    }
    const match = /^\/containers\/c(\d+)\/json$/u.exec(url);
    if (match !== null) {
      const idx = Number(match[1]);
      const id = "c" + idx;
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      const respond = () => {
        inFlight -= 1;
        if (failId === id) {
          res.statusCode = 500;
          res.end("error");
          return;
        }
        const mountsList =
          failVolume && idx < 4
            ? [{ Type: "volume", Name: "broken", Source: "/unreadable" }]
            : [{ Type: "bind", Source: dirs[idx] }];
        res.end(JSON.stringify({ Mounts: mountsList }));
      };
      if (holdResponses) {
        pending.push(respond);
        if (pending.length === 8) onWaveFull?.();
      } else {
        respond();
      }
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  t.after(() => {
    flushPending();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(sock);
  await once(server, "listening");
  const { containerMounts } = await import("./containers.ts");

  const waveReady = new Promise<void>((resolve) => {
    onWaveFull = resolve;
  });
  const mountsPromise = containerMounts([sock]);
  await waveReady;
  assert.equal(inFlight, 8, "expected first wave capped at 8 in-flight container inspects");
  assert.equal(pending.length, 8);
  holdResponses = false;
  flushPending();
  const mounts = await mountsPromise;
  assert.ok(
    maxInFlight > 1,
    "expected parallel container inspection, got maxInFlight=" + maxInFlight,
  );
  assert.ok(maxInFlight <= 8, "expected bounded concurrency <= 8, got maxInFlight=" + maxInFlight);
  assert.equal(mounts.matches([root]).length, 20);
  assert.deepEqual(
    mounts.matches([root]).map((m) => m.id),
    dirs.map((_, i) => "c" + i),
  );

  // Fail closed when one container inspect fails.
  failId = "c5";
  await assert.rejects(containerMounts([sock]), /HTTP status 500/u);

  // Fail closed when a deduplicated volume lookup fails, fetching it at most once.
  failId = undefined;
  failVolume = true;
  volumeCalls.clear();
  await assert.rejects(containerMounts([sock]), /HTTP status 500/u);
  assert.equal(volumeCalls.get("/volumes/broken"), 1);
});

void test("WL-process-container-mount deduplicates scanRealpath per call across 20 containers without cross-call caching", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-realpath-dedup-")));
  const targetA = join(root, "target-a");
  const targetB = join(root, "target-b");
  const uniqueDir = join(root, "unique");
  const dataRoot = join(root, "docker-data");
  const alias = join(root, "shared-alias");
  mkdirSync(targetA);
  mkdirSync(targetB);
  mkdirSync(uniqueDir);
  mkdirSync(dataRoot);
  symlinkSync(targetA, alias);
  let localtimeSource = "/etc/localtime";
  if (!existsSync(localtimeSource)) {
    const tzFile = join(root, "utc");
    writeFileSync(tzFile, "UTC\n");
    localtimeSource = join(root, "localtime");
    symlinkSync(tzFile, localtimeSource);
  }

  const sock = join(root, "docker.sock");
  const containerIds = Array.from({ length: 20 }, (_, i) => "c" + String(i).padStart(2, "0"));
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    if (url === "/containers/json") {
      res.end(
        JSON.stringify(
          containerIds.map((id) => ({
            Id: id,
            Names: ["/" + id],
            Image: "alpine:3.20",
          })),
        ),
      );
      return;
    }
    if (url === "/volumes/shared-vol") {
      res.end(JSON.stringify({ Driver: "local", Options: null }));
      return;
    }
    if (url === "/info") {
      res.end(JSON.stringify({ DockerRootDir: dataRoot }));
      return;
    }
    const match = /^\/containers\/(c\d\d)\/json$/u.exec(url);
    if (match !== null) {
      const id = match[1];
      const mountsList: Record<string, unknown>[] = [
        { Type: "bind", Source: "/", Destination: "/host", RW: false },
        { Type: "bind", Source: localtimeSource, Destination: "/etc/localtime", RW: false },
      ];
      if (id === "c00" || id === "c01")
        mountsList.push({ Type: "bind", Source: alias, Destination: "/shared", RW: false });
      if (id === "c02" || id === "c03")
        mountsList.push({ Type: "volume", Name: "shared-vol", Source: "/unreadable" });
      if (id === "c19")
        mountsList.push({ Type: "bind", Source: uniqueDir, Destination: "/unique", RW: true });
      res.end(JSON.stringify({ Id: id, Name: "/" + id, Mounts: mountsList }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(sock);
  await once(server, "listening");

  const { containerMounts } = await import("./containers.ts");
  const { scanRealpath } = await import("./git.ts");

  const calls = new Map<string, number>();
  const spy = (path: string): string => {
    calls.set(path, (calls.get(path) ?? 0) + 1);
    return scanRealpath(path);
  };

  const mounts = await containerMounts([sock], undefined, [], spy);
  const reference = await containerMounts([sock]);

  assert.equal(calls.get("/"), 1, "shared '/' bind must invoke scanRealpath once per call");
  assert.equal(
    calls.get(localtimeSource),
    1,
    "shared '/etc/localtime' bind must invoke scanRealpath once per call",
  );
  assert.equal(calls.get(alias), 1, "shared symlink source must invoke scanRealpath once per call");
  assert.equal(calls.get(uniqueDir), 1, "unique bind source must invoke scanRealpath once");
  assert.equal(calls.get(dataRoot), 1, "shared DockerRootDir must invoke scanRealpath once");
  assert.equal(calls.size, 5);

  for (const probe of [targetA, targetB, uniqueDir, dataRoot, root]) {
    assert.deepEqual(mounts.matches([probe]), reference.matches([probe]));
  }
  assert.deepEqual(
    mounts
      .matches([targetA])
      .filter((m) => m.destination === "/shared")
      .map((m) => ({ id: m.id, source: m.source })),
    [
      { id: "c00", source: targetA },
      { id: "c01", source: targetA },
    ],
  );

  // Per-call ONLY: retargeting a symlink between calls must re-resolve fresh on the next call.
  rmSync(alias);
  symlinkSync(targetB, alias);
  calls.clear();

  const second = await containerMounts([sock], undefined, [], spy);
  assert.equal(calls.get("/"), 1, "second call must not reuse cross-call cache for '/'");
  assert.equal(
    calls.get(localtimeSource),
    1,
    "second call must not reuse cross-call cache for '/etc/localtime'",
  );
  assert.equal(calls.get(alias), 1, "second call must re-resolve retargeted symlink");
  assert.deepEqual(
    second
      .matches([targetB])
      .filter((m) => m.destination === "/shared")
      .map((m) => ({ id: m.id, source: m.source })),
    [
      { id: "c00", source: targetB },
      { id: "c01", source: targetB },
    ],
  );
  assert.deepEqual(
    second.matches([targetA]).filter((m) => m.destination === "/shared"),
    [],
  );
});
