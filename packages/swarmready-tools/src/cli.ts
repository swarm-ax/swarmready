#!/usr/bin/env node
import { basename } from "node:path";

import { evidenceProofFlag, writeEvidenceProof } from "./evidence/proof-worker.ts";
import { main } from "./main.ts";
import { ioFlag, writeOutside } from "./worktree/git.ts";
import { scanFlag, writeProcessScan } from "./worktree/observation.ts";

const args = process.argv.slice(2);
if (args[0] === ioFlag) writeOutside(args.slice(1));
else if (args[0] === scanFlag) {
  try {
    await writeProcessScan(args.slice(1));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    process.stderr.write("USAGE Invalid process scan. Run swarmready worktree inventory.\n");
    process.exitCode = 2;
  }
} else if (args[0] === evidenceProofFlag) {
  try {
    await writeEvidenceProof(args.slice(1));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    process.stderr.write("USAGE Invalid evidence proof request. Run swarmready help worktree.\n");
    process.exitCode = 2;
  }
} else await main(args, basename(process.argv[1] ?? ""));
