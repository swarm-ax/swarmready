---
id: ci/actionlint-pinned
kind: ci
verdict: adopt
applies-to: [github-actions]
blocking: true
---

## Agent failure it prevents

A workflow syntax or expression error can stop CI before a job starts. A workflow linter fetched without a checksum also lets the same commit run different bytes on different machines.

## Configuration

Run `node tools/lint-checks/actionlint.ts` from the repository root, or run `pnpm lint`. Pin the upstream version, the archive SHA-256, and the SHA-256 of the extracted executable for each supported platform. Cache the verified archive and the extracted executable. On every invocation, open the cached executable without following symlinks or blocking on a FIFO (`O_NOFOLLOW | O_NONBLOCK`) and verify its bytes before running them; on a missing, non-regular, symlinked, or mismatched entry, extract the verified archive again in a private directory and replace the cached executable atomically. On all platforms, write the verified bytes to a private `0700` copy with mode `0700`, execute that copy, and remove it afterwards, so concurrent writes to the cache cannot change the executed bytes. Set `SWARMREADY_ACTIONLINT_TIMEOUT_MS` to a positive integer in milliseconds to adjust the per-attempt download timeout (default 2500). The runner disables ShellCheck and Pyflakes so locally installed tools do not change results.

## Message contract

Print up to ten findings with the workflow path, line, column, and repair command. Limit each finding to 200 characters and report omitted findings and truncated lines. Run `node tools/lint-checks/actionlint.ts --full` for complete diagnostics. On download failure, print the pinned asset URL and the destination cache directory for offline installation (default `~/.cache/swarmready-actionlint`, configurable with `SWARMREADY_ACTIONLINT_CACHE`). Succeed silently.

## Evidence

A sibling repo added verified downloads and bounded retries in PR #1607. See the [actionlint command reference](https://github.com/rhysd/actionlint/blob/v1.7.12/docs/usage.md).

## Cost

On Linux x64, Node 26, a local run over both swarmready workflows took 0.90 s with an empty archive cache and 0.43 s with a warm cache, including pnpm startup. It found zero existing violations and reported one injected invalid step.

## Exceptions

Use the pinned archive on Linux or macOS (x64 or ARM64). Change the version and checksums together when upgrading. Keep the check enabled for workflows that publish packages.

Removing the actionlint invocation or weakening the checker is not detected by actionlint itself; review CI and checker changes and retain the process tests.
