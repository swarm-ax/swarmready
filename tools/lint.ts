import { spawn } from "node:child_process";
import { globSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { repositoryRoot } from "./git.ts";

const root = repositoryRoot();
const oxlint = fileURLToPath(new URL("../node_modules/oxlint/bin/oxlint", import.meta.url));
const checks = globSync("tools/lint-checks/*.ts", { cwd: root }).sort();

const results = await Promise.all([
  run([oxlint, "--deny-warnings", "--format=agent", "."]),
  ...checks.map((check) => run([check])),
]);
for (const { output, status, error } of results) {
  for (const [stream, chunk] of output) stream.write(chunk);
  if (error !== undefined) throw error;
  if (status !== 0) process.exitCode = status ?? 1;
}

function run(args: string[]) {
  return new Promise<{
    output: [NodeJS.WriteStream, Buffer][];
    status: number | null;
    error: Error | undefined;
  }>((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: ["inherit", "pipe", "pipe"] });
    const output: [NodeJS.WriteStream, Buffer][] = [];
    let error: Error | undefined;
    child.stdout.on("data", (chunk: Buffer) => output.push([process.stdout, chunk]));
    child.stderr.on("data", (chunk: Buffer) => output.push([process.stderr, chunk]));
    child.once("error", (cause) => (error = cause));
    child.once("close", (status) => resolve({ output, status, error }));
  });
}
