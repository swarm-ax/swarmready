# Design acceptance criteria

Use the matrix to record how a design meets each active criterion or why a gap remains. The CLI checks the matrix. The reviewer checks whether the evidence supports its claims.

## Draft and check

Use a release of `@swarm-ax/swarmready-tools` that provides `swarmready design-criteria`. Run from your project checkout or pass `--repo-dir DIR` so documents outside the checkout use the same project criteria.

```sh
design=docs/designs/proposal.md
swarmready design-criteria show
swarmready design-criteria scaffold
swarmready design-criteria check "$design"
swarmready design-criteria scaffold --missing "$design"
```

Insert the scaffold into the draft. For each criterion, use `met` with evidence, `gap` with the reason it remains unmet, or `na` with the reason it does not apply. Give each row a specific detail. Add the missing rows to the existing matrix and rerun `check`. Use `show --id ID` for a single criterion, `check --full` for all findings, and `check --fail-on-gap` to reject justified gaps too.

## Configure a project

Run `swarmready design-criteria init` to create `.swarmready/design-criteria.json`. Run `show` to inspect the effective criteria. The layers below are in increasing order of precedence.

1. Built-in criteria.
2. User config at `${XDG_CONFIG_HOME:-$HOME/.config}/swarmready/design-criteria.json` and fragments in the sibling `design-criteria.d/*.json`. Set `SWARMREADY_DESIGN_CRITERIA_CONFIG` to use a specific user config file.
3. Repository config at `.swarmready/design-criteria.json` and fragments in `.swarmready/design-criteria.d/*.json`.
4. An explicit file passed with `--config FILE`.

Each config and fragment uses `"schemaVersion": 1`. Fragments apply in lexical order after their layer's base file. Use one fragment per criterion to avoid edits to a shared list. Set `designPaths` in the base config for Git-based checks. The defaults cover Markdown under `docs/designs/` and `docs/adr/`.

Save this example as `.swarmready/design-criteria.d/offline-first.json`.

```json
{
  "schemaVersion": 1,
  "id": "offline-first",
  "action": "add",
  "category": "architecture",
  "title": "Offline first",
  "statement": "Core commands succeed without network access."
}
```

Use `override` to update an active criterion or `disable` to remove it from the required set. Supply a specific `reason` for either action. Use `--builtin-only` to inspect the shipped criteria, `--no-user-config` to omit the user layer, or `--no-repo-config` to omit the repository layer.

## Check on edits and in CI

For a harness that supplies `PostToolUse` JSON, invoke `swarmready design-criteria hook --advisory` with the event on stdin after `Write` or `Edit`. Set `hookPaths` to include extra paths, such as an external design directory. Use `swarmready design-criteria check --staged` from a pre-commit hook to check the staged Markdown.

Copy the [GitHub Actions template](../templates/workflows/design-criteria.yml) into `.github/workflows/design-criteria.yml`. Set the repository variable `SWARMREADY_TOOLS_VERSION` to an exact stable release that supports this command. On pull requests the check compares the merge commit with its first parent. On merge groups it compares the checkout with the event's base SHA. Both use the built-in and repository config layers.

To call it from an existing workflow for those events, keep only `workflow_call` in the copy's `on` block. In the caller, set `uses: ./.github/workflows/design-criteria.yml` at the job level and grant `contents: read`.

Set `BASE_SHA` to the base commit to run the same changed-file check locally.

```sh
swarmready design-criteria check --no-user-config --changed-from "$BASE_SHA"
```

## Built-in criteria

<!-- BEGIN GENERATED: design-criteria -->

### Agent friendly (`agent-friendly`)

Agents build and use the tooling: clear output, and every failure names the next command or edit.

### No friction (`no-friction`)

Fix the tool so the step disappears; a reminder to agents counts as friction.

### Low token cost (`low-token-cost`)

Low token cost on every provider in use, including re-read context and wake-ups that change nothing.

### Automatic and deterministic (`automatic-and-deterministic`)

What a program can decide, a program decides; agents keep the judgment.

### Independent of agent memory (`independent-of-agent-memory`)

Rules live in tooling, checks or files that load by themselves.

### Event driven (`event-driven`)

React to events; a timer is only a safety net, and polling loops are out.

### Multi-agent and scalable (`multi-agent-and-scalable`)

Many agents change, merge and deploy at the same time.

### No bottlenecks (`no-bottlenecks`)

CI and the merge queue stay fast, and work continues when the main branch moves.

### Very simple deployment (`very-simple-deployment`)

Fast, at any moment, with nothing to wait for.

### General purpose (`general-purpose`)

Shared tooling works for any project, harness, provider and subscription; personal choices go in configuration.

### Architecture over patches (`architecture-over-patches`)

Solve the class of problem with the whole system in view.

### Balanced machine use (`balanced-machine-use`)

Weigh CPU, RAM and NVMe wear together, on a host shared by many agents.

### Quality holds (`quality-holds`)

Removing friction keeps the guarantees that the removed step gave.

### Prudent removal (`prudent-removal`)

Before retiring something, find when and why it was added; low usage alone is no reason.

### Measurements run in parallel (`measurements-run-in-parallel`)

Measurements run in parallel with implementation, and only when a change merits them.

### Every improvement counts (`every-improvement-counts`)

Every improvement counts, even 15 %.

### Architects decide technical questions (`architects-decide-technical-questions`)

Give them the problem, the evidence and these criteria, without a suggested answer. The owner decides cost, accounts, permissions, and conflicts with an earlier owner decision.

<!-- END GENERATED: design-criteria -->
