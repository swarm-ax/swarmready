import { closeSync, readFileSync, readlinkSync, readdirSync } from "node:fs";

import type { ResolvedProgram } from "./git-program.ts";
import {
  launchObserver,
  protectTransports,
  superviseNativeObserver,
  type NativeConfiguredCommand,
} from "./git.ts";
import { activeWitness, type HelperWitnessLaunch } from "./witness-context.ts";

const limit = 16 * 1024 * 1024;

export function configuredEnvironment(
  env: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv | undefined {
  const filtered = Object.create(null) as NodeJS.ProcessEnv;
  for (const [key, value] of Object.entries(env)) {
    if (key === "SWARMREADY_WITNESS_LOCK" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) continue;
    if (value.includes("\0")) return undefined;
    filtered[key] = value;
  }
  return filtered;
}

export interface SuperviseOptions {
  input?: Buffer;
  rejectStderr?: boolean;
  keepLockEnv?: boolean;
  witnessed?: boolean;
  configured?: NativeConfiguredCommand;
}

export type SuperviseResult =
  | { readonly ok: true; readonly output: Buffer }
  | { readonly ok: false; readonly kind: "timeout" }
  | {
      readonly ok: false;
      readonly kind: "blocked";
      readonly scope: string;
      readonly witnessPath?: string | undefined;
      readonly diagnostic: string | undefined;
    }
  | { readonly ok: false; readonly kind: "failed" };

// Accept only a complete result and a successful exit within one deadline.
// A blocked child can retain stdout after SIGKILL. Release it without waiting.
export async function superviseProcessResult(
  executable: ResolvedProgram,
  args: string[],
  timeout = 2000,
  native = process.argv[0] === "scriptc",
  {
    input,
    rejectStderr = false,
    keepLockEnv = false,
    witnessed = true,
    configured,
  }: SuperviseOptions = {},
): Promise<SuperviseResult> {
  const deadline = performance.now() + timeout;
  if (
    !Number.isFinite(timeout) ||
    timeout > 2147483647 ||
    (configured !== undefined && (!native || process.platform !== "linux")) ||
    (input && input.length > limit)
  )
    return { ok: false, kind: "failed" };
  if (!(timeout > 0) || !Number.isFinite(deadline) || performance.now() >= deadline)
    return { ok: false, kind: "timeout" };
  const witness = witnessed ? activeWitness() : undefined;
  let witnessLaunch: HelperWitnessLaunch | undefined;
  if (witness !== undefined) {
    const prepared = await witness.prepareHelper(witness.scope);
    if (prepared.action === "blocked")
      return {
        ok: false,
        kind: "blocked",
        scope: witness.scope,
        witnessPath: prepared.witnessPath,
        diagnostic: prepared.diagnostic,
      };
    if (prepared.action === "launch") {
      witnessLaunch = prepared.launch;
      if (performance.now() >= deadline) {
        await witness.finishHelper(witness.scope, witnessLaunch.file, false, undefined);
        return { ok: false, kind: "timeout" };
      }
    }
  }
  const launch = witnessLaunch === undefined ? undefined : { ...witnessLaunch, keepLockEnv };
  if (native) {
    const result = await superviseNativeObserver(executable, args, deadline, {
      input,
      rejectStderr,
      ...(launch === undefined ? {} : { witness: launch }),
      ...(configured === undefined ? {} : { configured }),
    });
    if (witness !== undefined && witnessLaunch !== undefined)
      await witness
        .finishHelper(witness.scope, witnessLaunch.file, result.timedOut, result.pid)
        .catch(() => undefined);
    if (result.output !== undefined)
      return performance.now() < deadline
        ? { ok: true, output: result.output }
        : { ok: false, kind: "timeout" };
    return { ok: false, kind: result.timedOut ? "timeout" : "failed" };
  }
  return new Promise<SuperviseResult>((resolve) => {
    let observer: ReturnType<typeof launchObserver> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let exited = false;
    let timedOut = false;
    let ended = false;
    let silent = !rejectStderr;
    let sent = input === undefined;
    let size = 0;
    const chunks: Buffer[] = [];
    const cleanup = protectTransports();
    function finish(success: boolean, expired = false) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const child = observer?.child;
      const pid = child?.pid;
      child?.stdin?.destroy();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      if (!exited) child?.unref();
      let result: Buffer | undefined;
      try {
        if (!exited) observer?.stop();
        if (success && performance.now() < deadline) result = Buffer.concat(chunks);
      } catch {
        result = undefined;
      }
      cleanup();
      let outcome: SuperviseResult;
      if (result !== undefined && performance.now() < deadline)
        outcome = { ok: true, output: result };
      else if (timedOut || expired || (success && performance.now() >= deadline))
        outcome = { ok: false, kind: "timeout" };
      else outcome = { ok: false, kind: "failed" };
      if (witness !== undefined && witnessLaunch !== undefined) {
        void witness
          .finishHelper(witness.scope, witnessLaunch.file, timedOut, pid)
          .catch(() => undefined)
          .then(() => {
            if (outcome.ok && performance.now() >= deadline)
              resolve({ ok: false, kind: "timeout" });
            else resolve(outcome);
          });
        return;
      }
      resolve(outcome);
    }
    function complete() {
      if (exited && ended && silent && sent) finish(true);
    }
    try {
      if (performance.now() >= deadline) return finish(false, true);
      observer = launchObserver(
        executable,
        args,
        "pipe",
        input !== undefined,
        rejectStderr,
        launch,
      );
    } catch {
      finish(false);
      return;
    }
    const { child, stop } = observer;
    child.once("error", () => finish(false));
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      timedOut = true;
      return finish(false);
    }
    timer = setTimeout(() => {
      timedOut = true;
      finish(false);
    }, remaining);
    child.once("exit", (code) => {
      if (done) return;
      exited = true;
      // Release the group before waiting for pipe EOF to avoid PGID reuse.
      try {
        if (stop() || code !== 0) return finish(false);
      } catch {
        return finish(false);
      }
      complete();
    });
    const stream = child.stdout;
    if (!stream) return finish(false);
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) finish(false);
      else chunks.push(chunk);
    });
    stream.once("error", () => finish(false));
    stream.once("end", () => {
      ended = true;
      complete();
    });
    if (rejectStderr) {
      if (!child.stderr) return finish(false);
      child.stderr.once("error", () => finish(false));
      child.stderr.once("data", () => finish(false));
      child.stderr.once("end", () => {
        silent = true;
        complete();
      });
    }
    if (input) {
      if (!child.stdin) return finish(false);
      child.stdin.once("error", () => finish(false));
      child.stdin.once("finish", () => {
        sent = true;
        complete();
      });
      child.stdin.end(input);
    }
  });
}

export async function superviseProcess(
  executable: ResolvedProgram,
  args: string[],
  timeout = 2000,
  native = process.argv[0] === "scriptc",
  options: SuperviseOptions = {},
): Promise<Buffer | undefined> {
  const result = await superviseProcessResult(executable, args, timeout, native, options);
  return result.ok ? result.output : undefined;
}

export interface Descriptors {
  list: () => string[];
  flags: (fd: number) => string;
  close: (fd: number) => void;
  target?: (fd: number) => string | undefined;
}
const procDescriptors: Descriptors = {
  list: () => readdirSync("/proc/self/fd"),
  flags: (fd) => readFileSync("/proc/self/fdinfo/" + fd, "latin1"),
  close: (fd) => {
    closeSync(fd);
  },
  target: (fd) => {
    try {
      return readlinkSync("/proc/self/fd/" + fd);
    } catch {
      return undefined;
    }
  },
};
// O_CLOEXEC in the octal flags of /proc/self/fdinfo.
const closeOnExec = 0o2000000;
// Both runtimes can pass through descriptors inherited by the parent.
// On Linux, close these above stderr before decoding the scan request.
// Leave the runtime's own close-on-exec descriptors and the active stall
// witness lock descriptor alone.
export function closeInherited(fds: Descriptors = procDescriptors, keepPath?: string): void {
  const keep = keepPath ?? process.env.SWARMREADY_WITNESS_LOCK;
  if (keepPath === undefined && process.env.SWARMREADY_WITNESS_LOCK !== undefined)
    delete process.env.SWARMREADY_WITNESS_LOCK;
  if (process.platform !== "linux" && fds === procDescriptors) return;
  for (const name of fds.list()) {
    const fd = Number(name);
    if (!Number.isInteger(fd) || fd < 3) continue;
    let flags: string | undefined;
    try {
      flags = /^flags:\s+([0-7]+)$/mu.exec(fds.flags(fd))?.[1];
    } catch {
      // The listing's own directory descriptor is already closed.
      continue;
    }
    if (flags !== undefined && (Number.parseInt(flags, 8) & closeOnExec) === 0) {
      if (keep !== undefined && fds.target?.(fd) === keep) continue;
      fds.close(fd);
    }
  }
}
