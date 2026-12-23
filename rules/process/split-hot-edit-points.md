---
id: process/split-hot-edit-points
kind: check
verdict: adopt
applies-to: [git]
blocking: false
---

## Agent failure it prevents

Agents working on independent items edit the same registry, handwritten list, internal barrel, broad test suite, or shared baseline. Overlapping edits trigger rebases, repeat validation, and merge-queue ejections.

## Configuration

Install `@swarm-ax/swarmready-tools` and run `pnpm exec swarmready hotspots` from a checkout with local history; `@swarm-ax/swarmready` 0.10.0 removed its `swarmready-hotspots` copy. The check looks for at least four commits touching a path within any 48-hour interval in the latest 100 first-parent commits. A rebase-merged pull request counts once per commit. A squash or merge commit counts once per pull request, with merge paths taken from its first-parent diff. Use squash or merge commits when the goal is to count distinct pull requests. The local default-branch ref comes from `origin/HEAD`, with fallbacks to `origin/main`, `origin/master`, `main`, and `master`.

Use `--ref <local-ref>`, `--limit <commits>`, `--interval-hours <hours>`, and `--min-touches <count>` to adjust the sample. Anyone running the same options against the same commit and available history gets the same result. `--blocking` exits 1 for findings, and usage or Git errors exit 2.

## Message contract

Print one line per surviving path with the peak touch count and an admissible repair. Sort by peak touch count descending. Break ties by putting likely shared-entry files first, then test suites, then other files; sort paths alphabetically within each class. Shared entries include baselines, indexes with re-export syntax, and YAML or JSON list entries with an id or path. Treat GitHub Actions workflows as ordinary files. Exclude lockfiles and files marked `linguist-generated` at the selected ref. Print nothing when no path qualifies.

Give each independently edited entry its own file beside its owner. Split hot suites by responsibility and keep one fragment per source file for unavoidable baselines. Import directly from owners within a package and keep its supported public entrypoints.

## Evidence

A sibling repo #788 and a sibling repo #814 report that a shared baseline contributed to six of ten observed conflict removals. Three involved only the baseline. A controlled replay conflicted with the shared JSON and merged cleanly with per-file fragments. The migration required a rebase and repeat validation.

A sibling repo #1115 introduced test-size and internal re-export ratchets. A sibling repo #1119 split three frequently edited test files by responsibility. Same-path overlap went from four of nine concurrent pairs editing those files before the split to zero of one pair editing their replacements after the split, across two 36-hour samples. The small post-split sample limits attribution. A sibling repo #1714 and a sibling repo #1729 record registry conflicts during migrations to ownership-local files.

A November replay in a sibling repo found zero simulated conflicts for a frequently touched main lint config. Use the ranking to find candidates for inspection. Touches alone do not establish shared ownership, concurrent work, or a conflict. The precision of the detector against real merge conflicts has not been measured.

## Cost

On swarmready at `2f3e6da`, the former compiled `@swarm-ax/swarmready` CLI took a median 40.3 ms over 15 warm runs and printed 38 lines (5,156 bytes). Oxlint wall-time medians were 220.3 ms before and 222.8 ms after across nine alternating pairs using `--threads=2 --debug=timings`. The check runs on demand without a shared registry or network requests.

## Exceptions

Inspect a candidate's structure before splitting. Keep documented package endpoints and required generated indexes. Related entries owned and edited together can share a file. If the sample reaches a shallow boundary, the check exits 2 before reporting findings. Run `git fetch --deepen=<n>` or `git fetch --unshallow` and retry.

## Bypass

Compare the repair against the original entries, test declarations, and public exports. Run their existing tests and compare the discovered entries before and after the split. For a reported drop in touches, rerun against the intended branch with the same window and enough local history to cover it.
