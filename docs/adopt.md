# Adopt swarmready

Use Node.js 22.17 or later and a project `tsconfig.json`. The presets enable type-aware lint, which uses the `tsrs` runner.

The presets enable `options.typeCheck`, so lint reports TypeScript compiler diagnostics. Oxlint 1.97 inherits this option through `extends`; set overrides in the root config, since nested configs cannot set it.

Before replacing a separate compiler check, compare the files and diagnostics in your own project, including declarations. Files excluded from lint by `.gitignore` or `ignorePatterns` will no longer be type-checked by that lint pass even if the separate checker included them. The [repository parity experiment](../research/oxlint-typecheck-parity.md) covers only its stated corpus and probes.

Tag-triggered releases include provenance (verify with `npm audit signatures`). The workflow uses OIDC trusted publishing, a protected `npm-release` environment, and an admin-only `v*` tag ruleset. See [the release workflow and setup](../RELEASING.md). Keep your package manager's release-age gate, such as pnpm's `minimumReleaseAge` or Bun's `minimumReleaseAge`, for swarmready as for any other dependency. A new release installs once it clears that gate.

Install the plugin with an exact version and use [Dependabot updates](#keep-the-lint-toolchain-together) to bump the pin automatically.

```sh
pnpm add -DE @swarm-ax/swarmready@0.8.0 oxlint@~1.97.0 @oxlint/plugins@~1.97.0 tsrs@7.1.0-rc.3
```

```sh
npm install --save-dev --save-exact @swarm-ax/swarmready@0.8.0 oxlint@~1.97.0 @oxlint/plugins@~1.97.0 tsrs@7.1.0-rc.3
```

Use `base` for TypeScript projects. Add this to the project's `.oxlintrc.json`:

```json
{
  "extends": ["./node_modules/@swarm-ax/swarmready/presets/base.json"],
  "ignorePatterns": ["**/node_modules/**"]
}
```

For an existing TypeScript config, import the preset as an object and compose it with the shared config. For example, with a local `shared-oxlint.config.ts` exporting a config object:

```ts
import { fileURLToPath } from "node:url";

import preset from "@swarm-ax/swarmready/presets/base.json" with { type: "json" };
import { defineConfig, type OxlintConfig } from "oxlint";

import shared from "./shared-oxlint.config.ts";

const swarmready = {
  ...preset,
  jsPlugins: [fileURLToPath(import.meta.resolve("@swarm-ax/swarmready"))],
} as unknown as OxlintConfig;

export default defineConfig({
  extends: [shared, swarmready],
  ignorePatterns: ["**/node_modules/**"],
});
```

Oxlint's TypeScript config `extends` accepts config objects, not paths. The preset's `../dist/index.js` plugin path is relative to the JSON file; after importing the object, replace it with the resolved package entry point as shown. The double assertion is needed because TypeScript widens JSON rule tuples; it bypasses static validation of the imported preset, so keep the package pin and validate with Oxlint. Later configs take precedence; check the resolved configuration when shared rules overlap.

For a Node.js CLI or library, use `node-cli` to include the Node-specific rules:

```json
{
  "extends": ["./node_modules/@swarm-ax/swarmready/presets/node-cli.json"],
  "ignorePatterns": ["**/node_modules/**"]
}
```

Keep the explicit `node_modules` ignore in the consumer config. Oxlint 1.97 does not inherit `ignorePatterns` from extended configs. When `.gitignore` leaves `node_modules` unexcluded, Oxlint can scan installed dependencies with any package manager.

Both presets load the swarmready plugin and change four options project-wide. Set overrides in your own config's `options` object.

| Preset option                            | Effect                                                               | Override                                                                                            |
| ---------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `typeCheck: true`                        | Reports TypeScript compiler diagnostics during lint.                 | Set `typeCheck` to `false` to disable compiler diagnostics in lint.                                 |
| `typeAware: true`                        | Runs lint rules that use TypeScript types.                           | Set both `typeAware` and `typeCheck` to `false` if the project lacks a compatible TypeScript setup. |
| `respectEslintDisableDirectives: false`  | Oxlint ignores existing `eslint-disable` directives for suppression. | Set `respectEslintDisableDirectives` to `true` if you need those directives during migration.       |
| `reportUnusedDisableDirectives: "error"` | Fails lint on unused disable directives.                             | Set `reportUnusedDisableDirectives` to `"off"` to turn off this check.                              |

With `noUnusedLocals: true`, an unused local can produce both `eslint/no-unused-vars` and TS6133. To avoid duplicate reports while retaining the catalog recommendation for `noUnusedLocals`, turn off `eslint/no-unused-vars` for TypeScript files in an Oxlint override. Compare their coverage before changing either check.

In both modes, the suppression guards inspect `oxlint-disable` and `eslint-disable` directives. Oxlint 1.97 can suppress the underlying rule's diagnostic when it honors a directive. The guards report disallowed directives at the end of the file, outside the disable ranges, and include each directive's line and column in the message.

## Opt into strict rules

The generated strict preset adds rules for observed agent failure shapes that need more evidence before promotion to base. Extend it after base or node-cli:

```json
{
  "extends": [
    "./node_modules/@swarm-ax/swarmready/presets/base.json",
    "./node_modules/@swarm-ax/swarmready/presets/strict.json"
  ],
  "ignorePatterns": ["**/node_modules/**"]
}
```

Each strict catalog entry links its tracking issue and promotion criterion. To promote a strict lint rule to adopt, change its verdict to `adopt` and set `blocking: true`, then regenerate the presets. The preset enables type-aware lint and may report additional violations; configure project-specific exceptions where justified.

## pnpm workspaces

Install the tooling at the workspace root:

```sh
pnpm add -DEw @swarm-ax/swarmready@0.8.0 oxlint@~1.97.0 @oxlint/plugins@~1.97.0 tsrs@7.1.0-rc.3
```

Keep one `.oxlintrc.json` at the root so `extends` resolves relative to the root install. Apply package-specific rules with root-relative `overrides`:

```json
{
  "extends": ["./node_modules/@swarm-ax/swarmready/presets/base.json"],
  "ignorePatterns": ["**/node_modules/**"],
  "overrides": [
    {
      "files": ["packages/cli/**/*.ts"],
      "rules": { "eslint/no-console": "error" }
    }
  ]
}
```

Run the root binary from the workspace root. The ignore pattern excludes dependency directories at the root and inside packages.

```sh
./node_modules/.bin/oxlint --deny-warnings .
```

A config-shape test must inspect the resolved configuration (for example, `oxlint --print-config` or the equivalent for your Oxlint version), rather than only the raw workspace files: inherited rules may live in `extends`. A sibling repo #1170 encountered this during adoption.

Isolated installs do not automatically inherit the workspace release-age policy. Copy the relevant `minimumReleaseAge` and `minimumReleaseAgeExclude` settings into each staging directory, deployment install, or Docker build context that performs its own install. Verify the effective policy for that install; copying only the lockfile is insufficient.

## Unit test helpers

The preset enables `swarmready/no-real-time-sleeps` for test and spec files. Opt helper files into the same rule with a naming convention reserved for unit-only helpers, for example in `.oxlintrc.json`:

```json
{
  "extends": ["./node_modules/@swarm-ax/swarmready/presets/base.json"],
  "ignorePatterns": ["**/node_modules/**"],
  "overrides": [
    {
      "files": ["**/*.unit-support.ts"],
      "rules": { "swarmready/no-real-time-sleeps": "error" }
    }
  ]
}
```

Use this suffix only for helpers owned by unit tests. Keep helpers shared with process or integration suites outside this scope, such as `*.process-support.ts`. The preset's `*.process.test.ts` and `*.integration.test.ts` files retain their runtime exceptions; a helper's name does not inherit an exception from its callers.

## Install agent skills

Install the skills referenced by the [agent instructions template](../templates/AGENTS.template.md) once for your repository:

```sh
npx skills add mattpocock/skills --skill writing-for-agents -y
npx skills add swarm-ax/agent-orchestration --skill agent-orchestration -y
```

The generated `skills-lock.json` records each installed skill’s pinned commit.

## Beyond lint

After installation, `node_modules/@swarm-ax/swarmready/catalog.md` lists checks, templates, and CI practices alongside lint rules, including discouraged entries. Follow the Configuration links for adoption guidance, or browse [`rules/`](https://github.com/swarm-ax/swarmready/tree/main/rules) on GitHub.

## Move to the CLI tools package

The agent guard, hotspot, config ratchet, and CI classifier CLIs live in `@swarm-ax/swarmready-tools`. `@swarm-ax/swarmready` 0.10.0 removed its copies, including `./ci-recovery` and the CI recovery files. The lint plugin and presets stay in `@swarm-ax/swarmready`.

```sh
pnpm add -DE @swarm-ax/swarmready-tools@0.9.1
```

In a pnpm workspace, add `-w` to install at the root. Each CLI runs as `swarmready <tool>`, or under its `swarmready-<tool>` alias.

| Removed from `@swarm-ax/swarmready`   | Replacement from `@swarm-ax/swarmready-tools`   |
| ------------------------------------- | ----------------------------------------------- |
| `swarmready-agent-guard`              | `swarmready agent-guard`                        |
| `node .../dist/agent-guard/cli.js`    | [Agent guard hook](agent-command-guard.md)      |
| `swarmready-hotspots`                 | `swarmready hotspots`                           |
| `swarmready-config-ratchet`           | `swarmready config-ratchet`                     |
| `swarmready-ci-classify`              | `swarmready ci-classify`                        |
| `./ci-recovery` import and copy files | [`./ci-recovery` and its files](ci-recovery.md) |

Add `@swarm-ax/swarmready-tools` in the same change that upgrades `@swarm-ax/swarmready` to 0.10.0 or later, so `swarmready-*` scripts keep working. `@swarm-ax/swarmready` 0.9.0 and earlier declare the same `swarmready-*` names: if you install the tools package next to one of those, the package manager picks which copy `node_modules/.bin` runs, so invoke `swarmready <tool>`. A global install (`npm install -g @swarm-ax/swarmready-tools@0.9.1`) leaves `node_modules/.bin` alone; run `swarmready <tool>` without `pnpm exec`.

The tools package installs on Linux and macOS. On Windows, stay on `@swarm-ax/swarmready` 0.9.0, the last release that includes the copies. Without a native binary, as on Intel macOS (`darwin-x64`), the CLIs run on Node.js or Bun and each call prints one extra line on stderr.

## Check design acceptance criteria

Run `pnpm exec swarmready design-criteria scaffold` when drafting a design.
Fill in a status and specific evidence or reason for each criterion, then run
`pnpm exec swarmready design-criteria check docs/designs/proposal.md`.
Use the [design criteria guide](design-criteria.md) to configure project criteria,
check edits from a harness, or set up the packaged GitHub Actions workflow.

## Find shared edit points

Run `pnpm exec swarmready hotspots` to find files touched by at least four commits within 48 hours across the last 100 first-parent commits of the local default branch. Review shared registries, internal indexes, lists, baselines, and test suites before splitting work by owner. Results are ordered by peak touches, with shared entries and test suites breaking ties. Lockfiles and files marked `linguist-generated` are excluded. The check runs offline and is advisory by default. Use `--help` to see the window, ref, threshold, and blocking options. See [the hotspot check](../rules/process/split-hot-edit-points.md) for how to interpret the results.

## Keep Oxlint policy from weakening

Add this command to your CI check step alongside the normal Oxlint run:

```sh
pnpm exec swarmready config-ratchet --base origin/main
```

In pull request CI, give `--base` the target branch commit and check out the PR head with enough history to find their merge base. For example, use `fetch-depth: 0` with GitHub's checkout action. The check reads committed configs at the merge base and `HEAD`. Select the root policy with `--config path/to/config.json` when it differs from the default `.oxlintrc.json`. The first root config establishes the policy.

The check also discovers committed `.oxlintrc.json` and `.oxlintrc.jsonc` files in subdirectories. Keep one of those files per directory. For a new nested config or one the check cannot load at the merge base, it uses the nearest loadable ancestor at the merge base. For a removed nested config, it uses the nearest ancestor at `HEAD`. These comparisons fall back to the selected root config if there is no nested ancestor. When first adopting a root config, `HEAD` supplies the root policy. To keep an ancestor's rules active in a new nested config, include that config in its `extends`.

The check uses the same default protected rules as `swarmready/no-policy-suppression`. To customize the list, set `rules["swarmready/no-policy-suppression"]` to a tuple such as `["error", {"rules": ["eslint/max-params", "eslint/complexity"]}]`. This replaces the default selection and keeps the two suppression guards protected. The check compares both revisions' selections, so removing a rule from the list requires review.

The check reports protected rules falling below error, new overrides disabling protected rules, removals from the protected list, and changes to enabled protected rule options. Option comparison ignores object key order, preserves array order, and treats a single empty options object like omitted options. The check also reports removal of a built-in plugin that provides a protected rule, including when an explicit `plugins` list omits a default plugin.

Oxlint uses the last matching `ignorePatterns` entry. The check allows removal of non-negated patterns when the remaining entries keep their order. Additions (including duplicates), reordering, and removal of `!` negations require an exception that records the full before and after lists.

The check also compares tracked `.eslintignore` files at any depth and files selected by literal `--ignore-path` values in any root script at either revision. A bare filename selects matching files at any depth. A repository-relative value containing a slash selects the corresponding tracked path from the repository root. This covers other tools too. A script that passes `--ignore-path .prettierignore` makes added lines in those files require fragments. Commit ignore files as regular files. A tracked symlink at an ignore-file path is a setup error, even when only its target changed.

Across all root `package.json` scripts, the check counts literal occurrences of each `--ignore-pattern`, `--ignore-path`, `--no-ignore`, and `--disable-nested-config` flag and value. It reads arguments forwarded after `--` and treats `--ignore-path=value` and `--ignore-path value` as equivalent. Bare switches have no value. The check removes shell quoting and preserves the resulting value, so `./lint.ignore` and `lint.ignore` differ. Each flag-and-value pair whose count increases or decreases needs one exception for that direction. A replacement reports the removal and the addition. Script names and flag order do not affect the counts. In ignore files, removing non-negated lines in place stays silent. Reordering or duplicating existing patterns, or removing a negation, requires an exception for the sequence change.

The check reads only the root `package.json`, even when ratchet `--config` points to a config in a subdirectory. Review workspace manifests, flags moved between invocations or reordered with the same counts, changes to which script or command a lint entry point runs (such as `lint` switching to an existing laxer `lint:quick` without changing any flag), arguments generated by expansion, flags embedded in quoted command strings or external shell files, and commands written directly in CI workflows separately. The check does not resolve script working directories or read absolute paths or files outside the repository. Review VCS ignore behavior separately, including ordinary `.gitignore` files.

The check accepts Oxlint's severity aliases and JSON comments and follows tracked JSON `extends` in Oxlint's precedence order. For an extension under `node_modules/@swarm-ax/swarmready/presets/`, both snapshots use the CLI's bundled copy of that preset. Oxlint loads the preset installed with `@swarm-ax/swarmready`, so review upgrades of that package for preset changes, or commit the preset JSON to compare its changes across revisions. Upgrading `@swarm-ax/swarmready-tools` updates the snapshot embedded in the ratchet. Review changes under `settings` and `jsPlugins` separately. See [the check's scope and limits](../rules/process/oxlint-config-ratchet.md).

### Executable Oxlint configs

`config-ratchet` compares two commits without running them: importing an `oxlint.config.ts` from a PR or an old base would execute untrusted code, and its plugins and imports may not match either revision. Use one of two setups:

1. Keep the config in `.oxlintrc.json` or `.oxlintrc.jsonc`.
2. Keep `oxlint.config.ts` as a loader for a tracked JSON policy, and ratchet the JSON.

For the second setup, put every rule, override, plugin, and ignore pattern in `oxlint.policy.json`. The loader requires a flat policy with no `extends` entries: `defineConfig` expects config objects in `extends`, so Oxlint 1.97.0 rejects the path strings that JSON holds. The check sees only that file, so anything the TypeScript file adds, including an imported preset, relies on review.

```ts
import { defineConfig, type OxlintConfig } from "oxlint";

import policy from "./oxlint.policy.json" with { type: "json" };

export default defineConfig(policy as unknown as OxlintConfig);
```

```sh
pnpm exec swarmready config-ratchet --base origin/main --config oxlint.policy.json
```

Require code owner review for the loader, and add an entry for any other module it imports:

```text
oxlint.config.* @your-org/policy-owners
```

In branch protection, require code owner review and enable **Dismiss stale pull request approvals when new commits are pushed**. A later commit can edit the config and replace its exception fragment so that the check exits `0` again; dismissal makes the owner review that diff.

The check exits `2` when `--config` names a `.ts`, `.mts`, `.cts`, `.js`, `.mjs`, or `.cjs` file, or when you omit `--config`, `HEAD` has no `.oxlintrc.json`, and it has a root `oxlint.config.*` with one of those extensions.

A PR that adds, modifies, or renames a tracked `oxlint.config.*` with one of those extensions, at any depth, gets one regression per file and exits `1`. This includes the PR that first adds the loader. Approve it with an [exception fragment](#exception-fragments) under `.swarmready/config-ratchet/<path>/`. The change records the file's Git mode and object ID, so a later edit, mode change, or conversion to a symlink needs a new approval. Untouched and deleted files pass.

### Exception fragments

For an intentional exception, put the change up for review with one new `.json` fragment per reported change. Under `.swarmready/config-ratchet/<source-path>/`, add a uniquely named file such as `.swarmready/config-ratchet/.oxlintrc.json/legacy-callback.json`. Use the source path named in the diagnostic, for example `.eslintignore` for a line in that file or `package.json` for a script flag. Copy the complete JSON from the diagnostic and replace the `"..."` placeholder with a concrete reason.

```json
{
  "change": ["rule", "eslint/max-params", "warn"],
  "reason": "Keep the published callback signature until the next major release."
}
```

The exception applies to that exact change when the fragment is added. The check prints one line with the path, change, and reason for each new fragment it applies; unused fragments and fragments present at the base produce no such output. Protect the config, CI invocation, and exception directory with the same review requirements. For example, add this entry to `CODEOWNERS` to require review from your policy owners when the exception directory changes (replace the team with your own):

```text
/.swarmready/config-ratchet/ @your-org/policy-owners
```

Enable required code owner reviews in branch protection or a ruleset for the entry to enforce review.

## Measure and migrate

1. Run the installed binary from the directory containing the config and record the diagnostic counts and elapsed time. Repeat with the current configuration for comparison. The report contains diagnostics even when lint exits with failures. Run the counting command separately after lint completes.

   ```sh
   time ./node_modules/.bin/oxlint --deny-warnings --format json . > oxlint-report.json
   ```

   ```sh
   node -e 'const counts = new Map(); for (const { code } of require("./oxlint-report.json").diagnostics) counts.set(code, (counts.get(code) ?? 0) + 1); for (const [code, count] of [...counts].sort((a, b) => b[1] - a[1])) console.log(count, code);'
   ```

2. Fix existing violations outright when practical. If the volume makes that impractical, roll out by package or rule. Use a baseline only when pre-existing debt would otherwise block adoption. Mirror the source path with one fragment per file, for example `.lint-baseline/src/parse.ts.json` containing `{"eslint/complexity": 2}` for two existing diagnostics in `src/parse.ts`. Have CI reject counts above the existing allowance, shrink allowances as violations are fixed, and take the lower value on merge conflict. Remove a fragment when the file passes or is deleted, and move it with a rename. For function-specific allowances, give each declaration a unique identity and use source positions to distinguish anonymous functions. The [baseline catalog entry](../rules/process/per-file-baseline-fragments.md) describes the policy. Implement enforcement in your consumer tooling.
3. Add your local `jsPlugins`, `rules`, and `overrides` alongside `extends` in the same config. Keep repo-specific rules local. Compare options and file scopes before removing a duplicate. Propose reusable rules using the issue outline below. A temporary local rule can cite the upstream issue until a release covers it.
4. [Migrate existing suppressions](#migrate-existing-suppressions) before turning on the CI gate.
5. Run lint in CI after installing the lockfile's dependencies. Use the same root binary and source scope as in the measurement:

   ```sh
   ./node_modules/.bin/oxlint --deny-warnings .
   ```

## Migrate existing suppressions

With the default preset, `// eslint-disable-next-line no-explicit-any` stops suppressing `typescript/no-explicit-any`. The directive also triggers `swarmready/require-suppression-reason` because it has no inline reason.

1. Before enabling the preset in CI, inventory the existing directives in tracked source files:

   ```sh
   git grep -n -E 'eslint-disable(-next-line|-line)?([[:space:]]|\*/|$)' -- '*.js' '*.jsx' '*.mjs' '*.cjs' '*.ts' '*.tsx' '*.mts' '*.cts'
   ```

2. Fix the underlying code and remove the directive where possible. For a necessary exception, narrow it to the rule and line and use `// oxlint-disable-next-line <plugin/rule> -- <reason>`. For example:

   ```ts
   // oxlint-disable-next-line typescript/no-explicit-any -- The legacy plugin API passes untyped option objects.
   ```

3. Run the preset and clean up unused directives before enabling the CI gate. Remove inline disables of protected policy rules and fix each underlying violation. See the catalog entries on [suppression reasons](../rules/swarmready/require-suppression-reason.md) and [policy protection](../rules/swarmready/no-policy-suppression.md).

## Keep the lint toolchain together

In `.github/dependabot.yml`, group Oxlint and its plugins together, give swarmready its own group, and apply the same cooldown to all three packages. A separate swarmready group avoids a half-grouped PR when a peer-range raise arrives before its compatible Oxlint update. Use a cooldown at least as long as your package manager's release-age gate, so version update pull requests propose only versions that the gate accepts. [Dependabot security updates ignore cooldown](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference#cooldown-), so they can propose a newer version; wait for the release-age gate or explicitly exempt it. The preset's Oxlint peer range is `~1.97.0`. When a swarmready release raises that range, check that the proposed Oxlint versions satisfy it before merging. Grouping does not guarantee that compatible releases appear together.

```yaml
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    cooldown:
      default-days: 7
    groups:
      oxlint:
        patterns:
          - oxlint
          - "@oxlint/plugins"
      swarmready:
        patterns:
          - "@swarm-ax/swarmready"
```

## Migrating from @osnoser1/swarmready

1. Replace the old dev dependency with `@swarm-ax/swarmready@0.8.0` and update your lockfile.
2. Update each Oxlint `extends` path to point to `node_modules/@swarm-ax/swarmready/presets/*.json`. The `swarmready/...` rule IDs stay the same.
3. Replace the old package name in pnpm's `minimumReleaseAgeExclude`, Bun's `minimumReleaseAgeExcludes`, or Dependabot's `cooldown.exclude` where configured. Update any Dependabot group patterns that name the package.

The old npm package will be deprecated with a message pointing to `@swarm-ax/swarmready`.

## Recover selected CI failures

Use the [CI failure classifier and opt-in recovery workflow](ci-recovery.md) to retry recognized transient failures in selected GitHub Actions workflows.

## Report a false positive or propose a rule

Open a [swarmready issue](https://github.com/swarm-ax/swarmready/issues/new) with the rule ID, preset, tool versions, minimal configuration and source file, exact command, and expected and actual diagnostics. For a new rule, describe the failure it prevents, its scope, the diagnostic and suggested repair, and measured violation count or runtime cost. Use the [catalog entry template](../rules/_template.md) to organize the evidence.
