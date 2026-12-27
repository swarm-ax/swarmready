import { tracingChannel } from "node:diagnostics_channel";
// Draft measurement only. Observe spawn to close, excluding witness preparation.
import type { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
const scans: [number, number | string | null][] = [];
tracingChannel("child_process.spawn").start.subscribe((event) => {
  const { process: child } = event as { process: EventEmitter & { spawnargs: string[] } };
  if (!child.spawnargs.includes("--mounts")) return;
  const start = performance.now();
  child.once("close", (code: number | null, signal: string | null) => {
    scans.push([Math.round(performance.now() - start), signal ?? code]);
  });
});
process.on("exit", () => writeFileSync("scans", JSON.stringify(scans)));
