import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const version = "1.7.12";
const rerun = "node tools/lint-checks/actionlint.ts";
const retryDelays = [250, 1000];
const checksums: Record<string, string> = {
  linux_amd64: "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
  linux_arm64: "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6",
  darwin_amd64: "5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644",
  darwin_arm64: "aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f",
};
// SHA-256 of the `actionlint` executable inside each pinned archive. The cache
// keeps the extracted executable; every run verifies these bytes before it runs them.
const binaryChecksums: Record<string, string> = {
  linux_amd64: "c872d6db8c6bf83a8eaa704fc93999f027d55dffbc63b8a6abdccb47df5f4cd4",
  linux_arm64: "ac0323433c2853ec3fb978c611430c5b3dc5d43c58d1a1ec031b00ab572beb60",
  darwin_amd64: "d1f7cee75ae2873609bd9567b4600bebc5315a5e733e73202987a44fafdd53b2",
  darwin_arm64: "8db11704dc296f096216db4db65d86cd7f0ebfdf4c38453a1da276b137b88388",
};

class DownloadError extends Error {}

function verified(bytes: Buffer, checksum: string): boolean {
  return createHash("sha256").update(bytes).digest("hex") === checksum;
}

async function download(archive: string, checksum: string, cache: string): Promise<Buffer> {
  const configuredTimeout = process.env.SWARMREADY_ACTIONLINT_TIMEOUT_MS;
  const timeout = configuredTimeout === undefined ? 2500 : Number(configuredTimeout);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 4294967295) {
    throw new DownloadError(
      `Set SWARMREADY_ACTIONLINT_TIMEOUT_MS to an integer from 1 to 4294967295 milliseconds and run ${rerun}.`,
    );
  }
  const url = `https://github.com/rhysd/actionlint/releases/download/v${version}/${archive}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status} downloading ${archive}`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!verified(bytes, checksum)) throw new Error(`SHA-256 mismatch for ${archive}`);
      return bytes;
    } catch (error) {
      const backoff = retryDelays[attempt - 1];
      if (backoff === undefined) {
        throw new DownloadError(
          `Download failed (${String(error)}). Save ${url} in ${JSON.stringify(path.resolve(cache))} or set SWARMREADY_ACTIONLINT_TIMEOUT_MS to a longer per-attempt timeout, then run ${rerun}.`,
        );
      }
      await delay(backoff);
    }
  }
}

async function archivePath(cache: string, scratch: string, platform: string): Promise<string> {
  const checksum = checksums[platform];
  if (checksum === undefined) throw new Error(`unsupported actionlint platform ${platform}`);
  const archive = `actionlint_${version}_${platform}.tar.gz`;
  const cached = path.join(cache, archive);
  const bytes = await readFile(cached).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  // Extract the bytes we verified, even when another process replaces the cache entry.
  const input = path.join(scratch, archive);
  if (bytes !== undefined && verified(bytes, checksum)) {
    await writeFile(input, bytes);
  } else {
    await writeFile(input, await download(archive, checksum, cache));
    const staging = path.join(scratch, "download");
    await copyFile(input, staging);
    await rename(staging, cached);
  }
  return input;
}

// Open a regular executable file without following a final symlink or blocking
// on a FIFO, and return its bytes only when they match the pinned checksum.
function readVerified(file: string, checksum: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ELOOP" || code === "EMLINK") return undefined;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (info.isFile() && (info.mode & 0o100) !== 0) {
      const bytes = readFileSync(fd);
      if (verified(bytes, checksum)) return bytes;
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

async function cleanStaleRuns(root: string, runName: RegExp): Promise<void> {
  const cutoff = Date.now() - 60 * 60 * 1000;
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !runName.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    const info = await lstat(directory).catch(() => undefined);
    if (info?.isDirectory() === true && info.uid === process.getuid?.() && info.mtimeMs < cutoff) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function reportFindings(output: string, full: boolean): void {
  const findings = output.split("\n").filter(Boolean);
  const shown = full ? findings : findings.slice(0, 10);
  const suffix = `. Correct the workflow and run ${rerun}.`;
  const limit = 200 - suffix.length;
  let truncated = 0;
  for (const line of shown) {
    if (!full && line.length > limit) truncated++;
    const message = !full && line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
    console.error(message + suffix);
  }
  const omitted = findings.length - shown.length;
  const summary = [];
  if (omitted > 0) summary.push(`${omitted} ${omitted === 1 ? "finding" : "findings"} omitted`);
  if (truncated > 0) summary.push(`${truncated} ${truncated === 1 ? "line" : "lines"} truncated`);
  if (summary.length > 0) {
    console.error(`${summary.join(", ")}. Run ${rerun} --full for complete diagnostics.`);
  }
}

async function workflowFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  return entries
    .filter((entry) => !entry.isDirectory() && /\.ya?ml$/u.test(entry.name))
    .map(({ name }) => path.join(directory, name));
}

async function runVerified(prefix: string, bytes: Buffer, args: string[]) {
  // Execute the verified bytes from a private 0700 directory.
  const scratch = await mkdtemp(prefix);
  try {
    const copy = path.join(scratch, "actionlint-verified");
    await writeFile(copy, bytes, { mode: 0o700, flag: "wx" });
    return spawnSync(copy, args, { encoding: "utf8" });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function lint(): Promise<void> {
  const workflows = (
    await Promise.all([".github/workflows", "templates/workflows"].map(workflowFiles))
  )
    .flat()
    .sort();
  if (workflows.length === 0) return;
  const cache =
    process.env.SWARMREADY_ACTIONLINT_CACHE ??
    path.join(homedir(), ".cache", "swarmready-actionlint");
  const platform = `${process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`;
  const binaryChecksum = binaryChecksums[platform];
  if (binaryChecksum === undefined) throw new Error(`unsupported actionlint platform ${platform}`);
  await mkdir(cache, { recursive: true });
  await cleanStaleRuns(cache, /^\.run-/u);
  const configuredTemp = process.env.SWARMREADY_TEST_TMPDIR;
  const execTempDir =
    configuredTemp === undefined || configuredTemp === "" ? tmpdir() : configuredTemp;
  await cleanStaleRuns(execTempDir, /^swarmready-actionlint-[A-Za-z0-9]{6}$/u);
  const cached = path.join(cache, `actionlint_${version}_${platform}`);
  const args = ["-shellcheck=", "-pyflakes=", "-no-color", "-oneline", ...workflows];
  let scratch: string | undefined;
  try {
    let bytes = readVerified(cached, binaryChecksum);
    if (bytes === undefined) {
      scratch = await mkdtemp(path.join(cache, ".run-"));
      const archive = await archivePath(cache, scratch, platform);
      const extraction = spawnSync("tar", ["-xzf", archive, "-C", scratch, "actionlint"], {
        encoding: "utf8",
      });
      if (extraction.status !== 0)
        throw new Error(extraction.error?.message ?? extraction.stderr.trim());
      const extracted = path.join(scratch, "actionlint");
      bytes = readVerified(extracted, binaryChecksum);
      if (bytes === undefined) throw new Error(`SHA-256 mismatch for the extracted actionlint`);
      // Publish the verified file atomically for future runs.
      await rename(extracted, cached);
    }
    let result = await runVerified(path.join(execTempDir, "swarmready-actionlint-"), bytes, args);
    // A noexec temporary filesystem refuses the spawn with EACCES.
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "EACCES") {
      result = await runVerified(path.join(cache, ".run-"), bytes, args);
    }
    const output = [result.stdout, result.stderr].join("\n").trim();
    if (
      result.error !== undefined ||
      result.signal !== null ||
      (result.status !== 0 && output === "")
    ) {
      throw new Error(
        result.error?.message ?? `actionlint exited with ${result.signal ?? result.status}`,
      );
    }
    reportFindings(output, process.argv.includes("--full"));
    process.exitCode = result.status ?? 1;
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await lint().catch((error: unknown) => {
    const message =
      error instanceof DownloadError
        ? error.message
        : `${String(error)}. Run ${rerun} with tar on Linux or macOS (x64 or ARM64).`;
    console.error(`tools/lint-checks/actionlint.ts:1: ${message.replaceAll(/\s+/gu, " ")}`);
    process.exitCode = 1;
  });
}
