---
id: process/oxlint-config-ratchet
kind: check
verdict: adopt
applies-to: [git, oxlint]
blocking: true
---

## Agent failure it prevents

A PR can weaken an Oxlint rule or exclude source from lint while the lint run still passes. A Git comparison catches the policy change as part of the PR and lets reviewers approve exceptions individually.

## Configuration

Install `@swarm-ax/swarmready-tools` and run `pnpm exec swarmready config-ratchet --base <target-ref>` against a committed PR head in CI. The `swarmready-config-ratchet` copy in `@swarm-ax/swarmready` is deprecated. See [adoption and exception fragments](../../docs/adopt.md#keep-oxlint-policy-from-weakening) for selecting the JSON config, declaring protected rules, and approving an exception.

## Message contract

Exit 0 on success, silent unless the PR adds exception fragments that the check applies: then print one stdout line per applied fragment with its path, change, and reason, so reviewers see each exception the PR grants itself. Exit 1 with one line per reported change, including the source path, repair, destination directory, and complete JSON to copy into a new exception fragment. Exit 2 for setup errors with one line naming the repair. An executable `--config`, or a root `oxlint.config.*` in place of the default JSON config, is a setup error that names both [supported setups](../../docs/adopt.md#executable-oxlint-configs); these diagnostics are in `@swarm-ax/swarmready-tools`. Fetch the target's Git history when the base is unavailable.

The check never imports or runs a JS or TS config: that would execute untrusted code from a PR or an old base commit. In `@swarm-ax/swarmready-tools`, each tracked `oxlint.config.{ts,mts,cts,js,mjs,cjs}` at any depth that a PR adds, modifies, or renames is one exit 1 change. Its `executable-config` record holds the path, Git mode, and Git object ID.

## Evidence

[Swarmready #277](https://github.com/swarm-ax/swarmready/issues/277) reproduced three configuration changes that passed ordinary lint and the rule probes: a new disabling override, an added ignore pattern, and a removed protected rule. The Git process fixtures also exercise error-severity drops, built-in plugin removals, option edits, ignore pattern ordering, and exact-match approvals.

[Swarmready #304](https://github.com/swarm-ax/swarmready/issues/304) reproduced disabling a protected rule through a nested config. The process fixtures cover additions, edits, removals, and path-specific exceptions for nested configs.

[Swarmready #295](https://github.com/swarm-ax/swarmready/issues/295) reproduced a reorder that dropped a protected rule from error to off in an overlapping directory. The process fixture verifies that the ratchet requires one exception and that the exception still applies after a Git rebase over an unrelated override insertion.

[Swarmready #312](https://github.com/swarm-ax/swarmready/issues/312) reported that external ignores let source escape lint. With Oxlint 1.97.0, a fixture reported a `debugger` statement until the directory was excluded by a root `.eslintignore` line, an `--ignore-pattern` argument, or an `--ignore-path` file. Each changed source yielded one unapproved regression in the corresponding ratchet fixture before an exception was added.

[Swarmready #715](https://github.com/swarm-ax/swarmready/issues/715) reported a repository configured with `oxlint.config.ts`, which the check could not read. The missing-config message pointed at a JSON file, and adding an executable config next to a ratcheted JSON config raised nothing. The process fixtures cover both diagnostics and each kind of executable config change.

## Cost

These timings are for the `@swarm-ax/swarmready` copy unless they name `swarmready config-ratchet`. On this repository with Node 26.15.0 and Oxlint 1.97.0, the compiled CLI took a median 49.2 ms with unchanged configuration and 55.4 ms with a config change and its approved fragments over 11 warm runs per case. The unchanged case emitted zero bytes. The approved-fragment case was measured before applied fragments were reported; it now also prints one stdout line per applied fragment, 227 bytes for the fragment in the adoption guide example, and the change added a 4.2 ms median in a separate measurement. Oxlint `--print-config` took 101.4 ms for one snapshot. Paired `oxlint --threads=2 --debug=timings .` runs measured a +15.5 ms wall-time delta over main, including linting the new source and tests. Reading Git blobs avoids loading JavaScript plugins or building their entry points for both revisions.

Over 11 paired warm runs with Node 26.15.0, nested config discovery took 43.08 ms median wall time on this repository with unchanged configs and no nested files, compared with 49.36 ms on main. Fixtures with 10 and 100 unchanged nested configs extending the root took 53.93 ms and 241.25 ms, compared with 35.58 ms and 37.61 ms on main. With 100 nested configs and an unrelated `package.json` edit, the median was 632.27 ms, compared with 41.92 ms on main. All runs emitted zero bytes. A change to any `.json` or `.jsonc` path triggers the full comparison, including changes outside Oxlint config paths. With no such changes, the check validates HEAD and skips the base comparison.

With 2,000 `packages/package-N/**` overrides alternating `max-params` between off and error, the compiled CLI ran on Node 26.15.0 for 21 paired warm runs per case. An `env` edit with order preserved took 71.90 ms on main and 76.82 ms with the order check (median paired delta +4.18 ms). Swapping one disjoint pair took 73.03 ms and 75.48 ms (+2.02 ms). Moving `package-2` to the end took 71.53 ms and 77.18 ms (+4.13 ms).

The order check compares each inverted pair for a protected rule, so a full reversal makes the number of comparisons quadratic in the number of overrides that set the rule. Reversing all 2,000 overrides took 72.52 ms on main and 336.00 ms with the order check (+262.46 ms median paired delta). All cases emitted zero bytes.

For external ignore coverage, 11 interleaved warm runs of the compiled CLI with Node 26.15.0 measured median wall times of 50.82 ms on main, 52.79 ms before review fixes, and 50.42 ms after them on an unchanged repository (−0.40 ms versus main, 10 Git subprocesses each). A fixture with a README edit measured 44.34, 46.89, and 45.32 ms (+0.98 ms versus main, 9, 11, and 11 Git subprocesses). A fixture with an `.eslintignore` line and a script flag with matching exceptions measured 46.84, 65.29, and 63.91 ms (+17.07 ms versus main, 13, 26, and 24 Git subprocesses). The first two cases stayed silent. The last printed two applied fragments on both PR revisions.

The round-two review measured a fixture with 201,003 tracked files and 1,000 nested ignore files. Across 11 warm runs, a README-only diff rose from 80.88 to 198.74 ms (+117.86 ms, 9 to 11 Git subprocesses). Deleting all 1,000 ignore files took 4.123 s and 1,012 Git subprocesses in one run, compared with 127 ms and 9 subprocesses on main. The check scans the tracked tree to find symlinks and reads one blob per existing version of each changed ignore file.

Executable config detection was measured with the compiled `swarmready config-ratchet`, Node 24.17.0, and 11 paired warm runs on a two-file fixture. A README edit took 125.44 ms before and 126.17 ms after (median paired delta −1.74 ms) and runs no added Git subprocess. An added `oxlint.config.ts` took 132.03 ms and 133.99 ms (+4.15 ms) with two added Git subprocesses, and now reports one 481-byte line.

## Exceptions

Approve each reported change with one new exact-match fragment in the reported source's directory under `.swarmready/config-ratchet/`. Add one fragment per new external ignore pattern and per script flag-and-value pair whose count increases or decreases. Script flag approval identifies the flag, its unnormalized value, and the direction of the count change. Ignore-file reordering, duplication of an existing pattern, and removal of a negation use before-and-after sequences. The check applies only fragments added in the change under review and prints each one it applies.

Copy the diagnostic's `override-order` change for a reordered pair. It records the protected rule and the previous and next winning assignments, each with its files, exclusions, severity, and options. It applies independently of unrelated override insertions or edits.

## Bypass

The check compares explicit rule severities, options for rules that remain enabled, protected-rule membership, and built-in `plugins` that provide protected rules. It also protects the root `options.typeAware` and `options.typeCheck` settings from being disabled or removed. Each override scope is identified by its literal file glob and exclusion set.

When two existing scopes swap precedence for a protected rule, the check reports a severity drop or changed options on an enabled rule where the globs might overlap. It proves disjointness from incompatible anchored literal prefixes or suffixes, different exact paths, and exact exclusions. It assumes overlap when those checks cannot resolve it, including complex glob syntax. A third override can still mask the reported change on particular paths. Review those paths with ordinary lint and inspect the overrides in `oxlint --print-config`.

The last matching `ignorePatterns` entry takes precedence. Removing non-negated patterns is allowed when the remaining entries keep their order. Other changes, including adding duplicates, reordering entries, and removing negations, require an exception matching the full before and after lists.

Review changes to override glob overlap and ordering. Removing an `error` override can expose an earlier `off` override even when the root sets the rule to `error`. Adding a `warn` override after an overlapping `error` override can lower severity.

The ratchet compares tracked `.eslintignore` files at any depth and files selected by literal `--ignore-path` values in any root package script, including files used by other tools such as Prettier. Replace symlinked ignore files with regular files at the same paths. Across all root `package.json` scripts, it compares counts for literal `--ignore-path`, `--ignore-pattern`, `--no-ignore`, and `--disable-nested-config` flag-and-value pairs. It reads only the root manifest even with a subdirectory `--config`. See [the exact script and path scope](../../docs/adopt.md#keep-oxlint-policy-from-weakening). A changed root manifest must be readable and valid. If the base manifest or an unchanged head manifest is absent, unreadable, or invalid, it contributes no scripts.

In `@swarm-ax/swarmready-tools`, an executable config is matched by its own path. With the deprecated `@swarm-ax/swarmready` copy, review every JS or TS config directly. A change to a module or policy it imports, or to the target of a symlinked config, raises no `executable-config` regression. Require CODEOWNERS review for those files, dismiss stale approvals on new commits, and detect a bypass by comparing `oxlint --print-config` at the base and head. Other executable filenames selected with `-c` or `--config` are also outside the match.

Review categories, plugin configuration under `settings`, JavaScript plugin declarations under `jsPlugins`, inline directives, workflow-defined commands, working directory changes, workspace manifests, dynamically generated arguments, quoted command strings, external script files, and VCS ignore files directly. Check for reordering or reassignment of flags that leaves the overall counts unchanged. Also check which script or command the lint entry point runs, since `lint` can switch to an existing laxer `lint:quick` without changing any flag. CI commands can delegate to a tracked root package script to keep literal flags in scope. To catch a narrowed positional target such as `oxlint tools`, compare the file lists from `oxlint --debug=files` with the base and head arguments. Review `-c` and `--config` changes to see whether the command selects a different policy. Review newly added `-A` and `--allow` arguments against the protected rules and categories. Run lint on a known violation of the affected rule with the base and head arguments to verify whether it still reports the violation.

The ratchet covers the selected root and the discovered nested `.oxlintrc.json` and `.oxlintrc.jsonc` entry points. Review any additional JSON config entry points used by lint. Inspect affected paths with ordinary lint and inspect the resolved config with `oxlint --print-config` when reviewing those edits. Keep normal lint and [no-policy-suppression](../swarmready/no-policy-suppression.md) in CI. Compare installed preset upgrades separately, or track their configuration in Git.
