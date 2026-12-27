import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";

import { shellProgram } from "./src/worktree/git-program.ts";
import { adapter, peerGitSnapshot } from "./src/worktree/git.ts";
import { peerGitFlag, writePeerGitSnapshot } from "./src/worktree/identity-worker.ts";
import { superviseProcess } from "./src/worktree/supervise-process.ts";

const [mode = "", fixture = "", marker = "", group = ""] = process.argv.slice(2);
if (mode !== peerGitFlag && !fixture.startsWith("/"))
  throw new Error("Pass an absolute fixture path.");

function requireResult(condition: boolean, name: string): void {
  if (!condition) throw new Error("Native POSIX transport: " + name);
}

function observe(
  args: string[],
  options?: { input?: Buffer; rejectStderr?: boolean },
  timeout = 2000,
) {
  return superviseProcess(
    shellProgram(),
    ["-c", 'exec "$@"', "fixture", fixture, ...args],
    timeout,
    undefined,
    options,
  );
}

if (mode === peerGitFlag) {
  writePeerGitSnapshot(process.argv.slice(3));
} else if (mode === "peer-snapshot") {
  const paths = process.argv.slice(4).map((hex) => Buffer.from(hex, "hex"));
  try {
    console.log(JSON.stringify(await peerGitSnapshot(paths)));
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "Incomplete peer .git snapshot") throw error;
    console.log("incomplete peer snapshot");
  }
} else if (mode === "round-trip") {
  const binary = Buffer.from([0, 255, 65, 128, 0]);
  for (const input of [binary, Buffer.alloc(0)]) {
    const output = await observe(["copy"], { input, rejectStderr: true });
    requireResult(output?.toString("hex") === input.toString("hex"), "binary or empty stdin");
  }
  for (const mode of ["closed-stdin", "short-stdin"])
    requireResult(
      (await observe([mode], { input: Buffer.alloc(512 * 1024) })) === undefined,
      "early stdin close",
    );
  requireResult(
    (await observe(["noise"], { rejectStderr: true })) === undefined,
    "strict stderr rejects one byte",
  );
  requireResult((await observe(["noise"]))?.length === 0, "allow diagnostic stderr");
  requireResult(
    (await observe(["ok"], { rejectStderr: true }))?.length === 0,
    "strict stderr accepts clean EOF",
  );
  requireResult(
    (await observe(["missing"])) === undefined &&
      (await superviseProcess(shellProgram(), ["bad\0argument"])) === undefined,
    "failed exec or invalid argument",
  );
} else if (mode === "bounds") {
  const limit = 16 * 1024 * 1024;
  const output = await observe(["emit", String(limit)], {}, 5000);
  requireResult(
    output?.length === limit && output[0] === 97 && output[limit - 1] === 97,
    "accept exactly 16 MiB",
  );
  requireResult(
    (await observe(["emit", String(limit + 1)], {}, 5000)) === undefined,
    "refuse 16 MiB plus one byte",
  );
} else if (mode === "group") {
  const timeout = group === "deadline" ? 200 : group === "signal" ? 15000 : 5000;
  if (group === "escaped" || group === "adapter") {
    let rejected = false;
    try {
      await adapter(
        shellProgram(),
        ["-c", 'exec "$@"', "fixture", fixture, "group", marker, group],
        timeout,
      );
    } catch (error) {
      rejected = error instanceof Error && error.message.includes("Inspection failed");
    }
    requireResult(rejected, "refuse an incomplete adapter response");
  } else {
    requireResult(
      (await observe(["group", marker, group], { rejectStderr: true }, timeout)) === undefined,
      "refuse a surviving process group",
    );
  }
} else if (mode === "adapter") {
  const parse = (data: string) =>
    adapter(shellProgram(), ["-c", 'printf %s "$1"', "fixture", data], 2000);
  requireResult(JSON.stringify(await parse("{}")) === "{}", "accept one JSON document");
  for (const data of ["{", "{}{}", "{} extra"]) {
    let rejected = false;
    try {
      await parse(data);
    } catch (error) {
      rejected = error instanceof SyntaxError;
    }
    requireResult(rejected, "reject an incomplete or additional JSON document");
  }
} else if (mode === "rapid") {
  const store = new AsyncLocalStorage<string>();
  const run = (tag: string) =>
    store.run(tag, async () => {
      for (let index = 0; index < 125; index++) {
        const output = await observe(["echo", tag], { rejectStderr: true });
        requireResult(output?.toString() === tag, "preserve each observer's bytes");
        requireResult(store.getStore() === tag, "preserve concurrent async context");
      }
    });
  await Promise.all([run("left"), run("right")]);
  requireResult(store.getStore() === undefined, "release async context");
} else {
  throw new Error("Select round-trip, bounds, group, adapter, rapid or peer-snapshot.");
}
if (mode !== peerGitFlag && mode !== "peer-snapshot") console.log(mode + " ok");
