# Changelog

## 0.11.0

### Added

- Add the opt-in design acceptance criteria catalog check.

### Changed

- Extend `swarmready/no-skipped-node-tests` to detect pending-test modifiers, inline contextual pending calls, and literal, non-literal, spread, or conditional pending options with the existing quarantine and capability exemptions; unconditionally reject focused `.only` and `{ only }` tests; evaluate option objects and spreads left-to-right; and normalize default re-export aliases from `node:test`. Closes #872.

## 0.10.0

### Removed

- Remove the `swarmready-agent-guard`, `swarmready-hotspots`, `swarmready-config-ratchet`, and `swarmready-ci-classify` CLIs, `./ci-recovery`, `dist/agent-guard/cli.js`, `dist/ci-recovery/github.js`, `templates/ci-recovery.yml`, and the `jsonc-parser` dependency. Upgrade to `@swarm-ax/swarmready@0.10.0` and add `@swarm-ax/swarmready-tools@0.9.1` in one change, following https://github.com/swarm-ax/swarmready/blob/main/docs/adopt.md#move-to-the-cli-tools-package.

## 0.9.0

### Added

- Add an opt-in rule for shared-target browser emulation.

### Changed

- Add fast checks and bound test concurrency.

### Deprecated

- Deprecate the `swarmready-agent-guard`, `swarmready-hotspots`, `swarmready-config-ratchet`, and `swarmready-ci-classify` CLIs, `./ci-recovery`, `dist/agent-guard/cli.js`, `dist/ci-recovery/github.js`, and `templates/ci-recovery.yml`; use `@swarm-ax/swarmready-tools@0.9.1`, following https://github.com/swarm-ax/swarmready/blob/main/docs/adopt.md#move-to-the-cli-tools-package.

### Fixed

- Recognize transient pnpm registry and Git HTTP(S) network failures in CI recovery.
- Require config ratchet exceptions for new external ignore patterns and changes to lint flag counts across root package scripts.
- CI recovery detects failures from colored Vitest output, pytest, node:test spec, and Playwright after a transient signature in the same failed step. Failure markers also veto a retry when they appear in a passing pytest rerun's traceback (`--rerun-show-tracebacks`) or captured output (`-rA` or `-rP`). Terminal control stripping handles long sequences in linear time.
- Detect reordering of overlapping Oxlint overrides that can weaken a protected rule.
- Include rules newly protected by scoped policies when comparing Oxlint configurations.
- The config ratchet escapes line and paragraph separators so each applied exception prints one line.
- Deleting a protected rule entry with options now needs one config ratchet exception, as turning it off does.
- Recognize the named runner form of the lost-communication message, such as `The hosted runner: <name> lost communication with the server.`, as an infrastructure failure in CI recovery.

## 0.8.0

### Added

- Report newly applied config ratchet exceptions with their reasons.
- Add a generated opt-in strict preset and strict catalog verdict.

### Changed

- The base and node-cli presets now report CommonJS through `import/no-commonjs`. Migrate to ESM or configure an Oxlint override to disable the rule for intentional `.cjs` files.
- The base and derived presets now report import cycles with `import/no-cycle`. Extract shared code into a leaf module to break a cycle; fix violations without a baseline by default. Reciprocal `export type * from` re-exports are reported too; rewrite them as `export type { Name } from`.
- The catalog now discourages `typescript/no-misused-promises`, so no preset enables it, including the new strict preset.

### Fixed

- Protect type-aware Oxlint options in the config ratchet.
- Detect policy regressions in committed nested Oxlint JSON and JSONC configs.

## 0.7.1

### Fixed

- Use GitHub step conclusions to recover current CI failures safely, including merge queue, scheduled, and manually dispatched runs.
- Retry transient CI failures only when each failed job has transient evidence in its failing steps and the workflow run is still current.

## 0.7.0

### Added

- Classify failed CI job logs locally and opt into one GitHub Actions recovery attempt for recognized transient failures.
- Add evidence-based guidance for converting recurring instructions to tooling (rules/process/instructions-to-tooling).
- Add evidence-based worktree retirement, resource ownership, and evidence storage guidance (rules/process/worktree-retire-command, worktree-owned-resources, evidence-outside-worktree).
- Add `swarmready-config-ratchet` to catch weakened Oxlint rules, new exclusions, and protected-list removals against a Git base.

### Changed

- The base and node-cli presets no longer set 21 lint rules whose only evidence was adoption elsewhere, because a history search of three sibling repos and t3code found no defect they caught: `eslint/eqeqeq`, `eslint/no-shadow`, `eslint/no-warning-comments`, `eslint/require-unicode-regexp`, `import/no-commonjs`, `import/no-cycle`, `import/no-duplicates`, `import/no-mutable-exports`, `typescript/await-thenable`, `typescript/ban-ts-comment`, `typescript/consistent-type-exports`, `typescript/no-deprecated`, `typescript/no-import-type-side-effects`, `typescript/no-misused-promises`, `typescript/no-unnecessary-type-assertion`, `typescript/only-throw-error`, `typescript/prefer-promise-reject-errors`, `typescript/require-await`, `typescript/switch-exhaustiveness-check`, `unicorn/prefer-node-protocol`, and `unicorn/prefer-string-replace-all`. Lint that extends a preset stops reporting these rules, so code that violates them no longer fails CI. Oxlint's default correctness category still runs `typescript/await-thenable` with type-aware linting. To keep the old behaviour, set each rule's configuration value from its catalog entry under `rules` in `.oxlintrc.json`, for example `"eslint/eqeqeq": "error"`.
- `typescript/return-await` and `typescript/no-floating-promises` stay in the presets and now cite measured incidents. `swarmready/no-policy-suppression` cites an estimated split of policy suppressions, and the per-rule callback timings come from a documented seven-run procedure.

### Fixed

- Pin packaged catalog.md links to the release tag and report package build catalog errors as one line per failure.
- Correct hotspot registry detection and ranking, and omit lockfiles and generated files.
- Catch built-in Oxlint plugin removals, protected rule option changes, and removed ignore negations in the configuration ratchet. Diagnostics include a complete exception fragment to copy.
- Preserve Oxlint ignore pattern ordering in the configuration ratchet and require one severity exception when a protected error rule with options is disabled.

## 0.6.0

### Added

- Add evidence-based documentation and skill guidance.

### Fixed

- Exempt exact package export targets from the internal-barrel rule automatically.
- Lead changelog sections with breaking changes and point rule references to the published catalog.
- Align the local pre-commit checks with CI and clarify line counting and Dependabot cooldown guidance.

## 0.5.0

### Changed

- The base and node-cli presets no longer enable eight numerical size and structure rules or `swarmready/no-internal-barrels`: universal thresholds lack validation and internal barrels need project-specific public entrypoint exclusions. To retain a numerical rule, set `"<rule-id>": <the entry configuration value>` under `rules` in `.oxlintrc.json`, for example `"eslint/max-depth": ["error", {"max": 4}]`; see `catalog.md`. To retain `swarmready/no-internal-barrels`, configure its scoped override and exclude public entrypoints as described in `catalog.md`.

## 0.4.0

### Added

- Generate a browsable catalog of all guardrail entries.
- Add a consumer AGENTS.md template with task and skill pointers.
- Add a local Git history check for frequently edited shared files.

### Changed

- Add verified evidence to catalog entries
- Reduce descriptor-lock-identity lint time by resolving scopes only in files with a potential fs acquisition source.
- Count code lines in the file size preset and clarify scoped rule evidence.
- Run compiler diagnostics in lint instead of a duplicate typecheck gate.
- Existing TypeScript compiler errors (for example TS2307, TS6133, or TS2322) now fail lint: fix them or set `options.typeCheck: false`; if disabling `typeAware`, set both options to `false`. After comparing coverage, remove a duplicate tsc/tsrs step; lint does not check ignored files.

### Fixed

- Correct two evidence citations in swarmready/no-unit-child-processes.
- Document the callback-reassigned variable false positive in typescript/no-unnecessary-condition and the AbortController alternative.
- Detect escaped CommonJS lock acquisition names in descriptor-lock-identity.

## 0.3.2

### Changed

- Document check command exit codes, empty PR body handling, and silent success.
- Show a bounded list of failing test names before the gate output tail.

### Fixed

- Report concatenated and type-converted patterns in no-raw-regex, and child processes started in import("node:child_process").then callbacks in no-unit-child-processes.
- Pin the documented package installation version.
- Catch additional process-group, lock-identity, parity, barrel, and test-determinism lint violations.
- Clarify suppression directive locations in component script blocks.

## 0.3.1

### Fixed

- Recognize device mismatch exit guards in inode identity checks.
- Normalize workspace patterns before matching package boundaries.
- Preserve workspace patterns containing hashes and apply later exclusions.
- Bound glob scans and ignore installed dependencies when checking package boundaries.
- Warn once when a package or workspace manifest cannot be read.
- Skip comment-only pnpm workspace sequence items.
- Allow scoped child process signals with optional kill flags.
- Allow scoped child and process-group signals and bounded GitHub reads.
- Suggest a bounded GitHub run watch in polling diagnostics.
- Block discovery-to-signal loops and additional command wrappers in the agent guard.
- Include the blocked command segment in agent guard diagnostics.

## 0.3.0

### Added

- Add the swarmready-agent-guard CLI, a pre-tool Bash hook that blocks kills by process name and unbounded GitHub polling loops (#80).
- Add opt-in rules no-relative-package-imports, no-inode-only-identity and no-signal-zero-liveness (#82).

### Fixed

- Skip unreadable and non-regular package manifests in no-relative-package-imports.

## 0.2.1

### Changed

- Publish from the release workflow with npm provenance. 0.2.0 was published manually without a provenance attestation; the package contents are unchanged.

## 0.2.0

### Changed

- Rename the npm package from `@osnoser1/swarmready` to `@swarm-ax/swarmready`.
- **BREAKING:** Replace the dev dependency, update Oxlint `extends` paths to use `node_modules/@swarm-ax/swarmready/presets/`, and update any package-specific release-age exclusions. The `swarmready/...` rule IDs stay the same.

## 0.1.1

### Fixed

- Report disallowed inline disable directives at the end of the file in both ESLint directive modes, with the line and column of the directive in each message. With Oxlint 1.97, overlapping disables leave these guard diagnostics visible (#25).

### Changed

- Explain why consumers need an explicit dependency exclusion and include compact block directives in the migration inventory (#26).

- Document package-specific release-age exemptions for pnpm and Bun, grouped updates for exact pins, and guardrail costs for concurrent agents.

## 0.1.0

- Add the evidence-backed guardrail catalog covering lint, repository checks, and agent workflows.
- Ship the Swarmready Oxlint plugin with 14 rules for suppression governance, module boundaries, runtime coordination, and deterministic tests.
- Ship catalog-generated `base` and `node-cli` presets for TypeScript projects and Node.js CLIs and libraries.
