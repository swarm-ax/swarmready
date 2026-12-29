import { execFile, execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";

import { isTimestamp } from "./files.ts";

export interface Owner {
  pid: number;
  processToken: string | null;
  startedAt: string;
}

// The start time tells a live owner apart from a process that reused its PID.
// Fixed TZ and locale keep the macOS token equal across callers.
export function processToken(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): string | null {
  try {
    if (platform === "darwin")
      return (
        execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
          encoding: "utf8",
          env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
          stdio: ["ignore", "pipe", "ignore"],
        }).trim() || null
      );
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

export function currentOwner(): Owner {
  return {
    pid: process.pid,
    processToken: processToken(process.pid),
    startedAt: new Date().toISOString(),
  };
}

export function parseOwner(value: unknown): Owner | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { pid, processToken: token, startedAt } = value as Record<string, unknown>;
  // process.kill accepts signed 32-bit PIDs. Zero and negative values can target groups.
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1 || pid > 2147483647)
    return undefined;
  if ((token !== null && (typeof token !== "string" || token === "")) || !isTimestamp(startedAt))
    return undefined;
  return { pid, processToken: token, startedAt };
}

// Unknown tokens count as alive, so callers never take over a running owner.
export function ownerAlive(owner: Owner): boolean {
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code !== "EPERM") throw error;
  }
  const token = processToken(owner.pid);
  return token === null || owner.processToken === null || token === owner.processToken;
}

export function runCommand(argv: string[], input: string, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      argv[0] ?? "",
      argv.slice(1),
      { timeout, killSignal: "SIGKILL" },
      (error, out) => (error ? reject(error) : resolve(out)),
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });
}

export function detached(argv: string[], env: Record<string, string>): void {
  const child = spawn(argv[0] ?? "", argv.slice(1), {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  child.on("error", () => {
    /* Scheduled maintenance can retry a missed request. */
  });
  child.unref();
}

export interface ExecProgramResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  errorCode: string | undefined;
  errorMessage: string | undefined;
}

export function execProgram(
  program: string,
  args: readonly string[],
  timeoutMs: number,
  maxBufferBytes = 4 * 1024 * 1024,
  signal?: AbortSignal,
): Promise<ExecProgramResult> {
  if (signal?.aborted === true) {
    return Promise.resolve({
      status: null,
      signal: null,
      stdout: "",
      stderr: "",
      errorCode: "ABORT_ERR",
      errorMessage: "Operation aborted",
    });
  }
  return new Promise((resolve) => {
    const useProcessGroup = process.platform !== "win32";
    const child = useProcessGroup
      ? spawn(program, [...args], {
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        })
      : spawn(program, [...args], {
          stdio: ["ignore", "pipe", "pipe"],
        });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function killGroup(): void {
      const pid = child.pid;
      if (useProcessGroup && pid !== undefined && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            try {
              child.kill("SIGKILL");
            } catch {
              // Child already exited before signal delivery.
            }
          }
        }
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // Child already exited before signal delivery.
        }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }

    function finish(result: ExecProgramResult): void {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener("abort", onAbort);
      resolve(result);
    }

    function onAbort(): void {
      killGroup();
      finish({
        status: null,
        signal: "SIGKILL",
        stdout: "",
        stderr: "",
        errorCode: "ABORT_ERR",
        errorMessage: "Operation aborted",
      });
    }

    if (signal !== undefined) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        killGroup();
        finish({
          status: null,
          signal: "SIGKILL",
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          errorCode: "ETIMEDOUT",
          errorMessage: `Command timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);
      timer.unref();
    }

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBufferBytes) {
        killGroup();
        finish({
          status: null,
          signal: "SIGKILL",
          stdout: "",
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          errorCode: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          errorMessage: "stdout maxBuffer length exceeded",
        });
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (settled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > maxBufferBytes) {
        killGroup();
        finish({
          status: null,
          signal: "SIGKILL",
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: "",
          errorCode: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          errorMessage: "stderr maxBuffer length exceeded",
        });
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({
        status: null,
        signal: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        errorCode: typeof error.code === "string" ? error.code : undefined,
        errorMessage: error.message !== "" ? error.message : String(error),
      });
    });

    child.on("close", (code, exitSignal) => {
      finish({
        status: code,
        signal: exitSignal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        errorCode: undefined,
        errorMessage: code !== 0 && code !== null ? `Command exited with code ${code}` : undefined,
      });
    });
  });
}

export interface LineProcessCallbacks {
  onStdoutLine(line: string): void;
  onStderrLine(line: string): void;
  onExit(code: number | null, signal: NodeJS.Signals | null): void;
  onError(errorCode: string | undefined, errorMessage: string): void;
}

export interface LineProcessHandle {
  readonly pid: number | undefined;
  terminate(graceMs?: number): Promise<void>;
}

export const MAX_STREAM_LINE_BYTES = 1024 * 1024;
export const MAX_STREAM_LINE_CHARS = MAX_STREAM_LINE_BYTES;

export interface LineDecoder {
  push(chunk: Buffer | string): void;
  flush(): void;
}

export function createLineDecoder(
  onLine: (line: string) => void,
  onOverflow?: (limitBytes: number) => void,
): LineDecoder {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let chunks: Buffer[] = [];
  let lineBytes = 0;
  let overflowing = false;

  function emitBuffered(): void {
    if (lineBytes === 0) {
      onLine("");
      return;
    }
    const raw = chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, lineBytes);
    chunks = [];
    lineBytes = 0;
    const trimmed = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.subarray(0, -1) : raw;
    onLine(decoder.decode(trimmed));
  }

  return {
    push(chunk: Buffer | string): void {
      const raw = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      let start = 0;
      for (;;) {
        const nl = raw.indexOf(0x0a, start);
        if (nl === -1) break;
        const part = raw.subarray(start, nl);
        start = nl + 1;
        if (overflowing) {
          overflowing = false;
          chunks = [];
          lineBytes = 0;
          continue;
        }
        if (lineBytes + part.length > MAX_STREAM_LINE_BYTES) {
          chunks = [];
          lineBytes = 0;
          onOverflow?.(MAX_STREAM_LINE_BYTES);
          continue;
        }
        if (part.length > 0) {
          chunks.push(Buffer.from(part));
          lineBytes += part.length;
        }
        emitBuffered();
      }
      if (start < raw.length && !overflowing) {
        const tail = raw.subarray(start);
        if (lineBytes + tail.length > MAX_STREAM_LINE_BYTES) {
          chunks = [];
          lineBytes = 0;
          overflowing = true;
          onOverflow?.(MAX_STREAM_LINE_BYTES);
        } else if (tail.length > 0) {
          chunks.push(Buffer.from(tail));
          lineBytes += tail.length;
        }
      }
    },
    flush(): void {
      if (!overflowing && lineBytes > 0) {
        emitBuffered();
      }
      chunks = [];
      lineBytes = 0;
      overflowing = false;
    },
  };
}

export function spawnLineProcess(
  program: string,
  args: readonly string[],
  callbacks: LineProcessCallbacks,
): LineProcessHandle {
  const useProcessGroup = process.platform !== "win32";
  const child = useProcessGroup
    ? spawn(program, [...args], {
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      })
    : spawn(program, [...args], {
        stdio: ["ignore", "pipe", "pipe"],
      });
  const stdoutLines = createLineDecoder((line) => callbacks.onStdoutLine(line));
  const stderrLines = createLineDecoder((line) => callbacks.onStderrLine(line));
  let closed = false;
  let closeWaiters: (() => void)[] = [];
  let terminationPromise: Promise<void> | undefined;

  function markClosed(): void {
    if (closed) return;
    closed = true;
    const waiters = closeWaiters;
    closeWaiters = [];
    for (const wake of waiters) wake();
  }

  child.stdout.on("data", (chunk: Buffer | string) => {
    stdoutLines.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer | string) => {
    stderrLines.push(chunk);
  });
  child.on("error", (error: NodeJS.ErrnoException) => {
    markClosed();
    callbacks.onError(
      typeof error.code === "string" ? error.code : undefined,
      error.message !== "" ? error.message : String(error),
    );
  });
  child.on("close", (code, signal) => {
    stdoutLines.flush();
    stderrLines.flush();
    markClosed();
    callbacks.onExit(code, signal);
  });

  // Signal the entire detached process group on POSIX so non-exec wrapper scripts
  // (e.g. a bash wrapper invoking gh) cannot leave orphaned grandchild listeners behind.
  function sendSignal(sig: NodeJS.Signals): void {
    const pid = child.pid;
    if (useProcessGroup && pid !== undefined && pid > 0) {
      try {
        process.kill(-pid, sig);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      }
    }
    try {
      child.kill(sig);
    } catch {
      // Child already exited before signal delivery.
    }
  }

  return {
    get pid(): number | undefined {
      return child.pid;
    },
    terminate(graceMs = 500): Promise<void> {
      if (closed) return Promise.resolve();
      if (terminationPromise !== undefined) return terminationPromise;
      terminationPromise = new Promise<void>((resolve) => {
        let finished = false;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        function done(): void {
          if (finished) return;
          finished = true;
          if (graceTimer !== undefined) clearTimeout(graceTimer);
          if (killTimer !== undefined) clearTimeout(killTimer);
          child.stdout.destroy();
          child.stderr.destroy();
          resolve();
        }

        closeWaiters.push(done);
        sendSignal("SIGTERM");
        graceTimer = setTimeout(() => {
          if (closed || finished) return;
          sendSignal("SIGKILL");
          killTimer = setTimeout(done, 200);
          killTimer.unref();
        }, graceMs);
        graceTimer.unref();
      });
      return terminationPromise;
    },
  };
}
