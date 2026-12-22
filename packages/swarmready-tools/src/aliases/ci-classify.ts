#!/usr/bin/env node
// Package managers may install bins as shims that hide the invoked name, so
// each alias gets its own entry instead of relying on argv[1].
import { main } from "../main.ts";

await main(["ci-classify", ...process.argv.slice(2)]);
