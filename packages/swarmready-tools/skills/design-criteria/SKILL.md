---
name: design-criteria
description: Apply design acceptance criteria when drafting or reviewing a design, tool, workflow, or process change.
---

# Design acceptance criteria

Run from the project checkout so the CLI loads its criteria, including for designs stored outside the checkout. Use `--repo-dir DIR` when working elsewhere.

1. Run `swarmready design-criteria show` before drafting or reviewing. Use the effective IDs it prints.
2. Draft or update one Markdown row per active ID. Run `swarmready design-criteria scaffold` for a new matrix. Give each row its own evidence or reason.

   | Status | Detail                                                                        |
   | ------ | ----------------------------------------------------------------------------- |
   | `met`  | Point to the design decision, measurement, or check that meets the criterion. |
   | `gap`  | State what is missing and why.                                                |
   | `na`   | Explain why the criterion does not apply to this change.                      |

3. Run `swarmready design-criteria check "$design"`, with `design` set to the document path. Fix the reported rows.
4. For missing rows, run `swarmready design-criteria scaffold --missing "$design"`. Fill the returned rows and add them to the existing matrix. If no matrix exists, insert the entire scaffold. Rerun `check` until it exits 0.

When reviewing, verify that each claim follows from the design and its evidence. Report justified gaps alongside the review outcome. Use `check --full` to see all findings when the default output is capped.

For project configuration, edit hooks, or CI, read the [adoption guide](https://github.com/swarm-ax/swarmready/blob/main/docs/design-criteria.md).
