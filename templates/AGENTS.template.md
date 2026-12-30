# AGENTS.md

## Checks

- Run `<check command>` before committing.
- Find lint, test, and format commands in `package.json` scripts.
- Keep checks silent on success; report each failure on one line naming the admissible alternative or exact command.

## Rules

- Apply the swarmready presets configured in `<lint config path>`; consult the [rule catalog](https://github.com/swarm-ax/swarmready/tree/main/rules) for guidance and exceptions.
- Store independently edited rules and exceptions in separate files; discover them by convention and generate indexes.
- Fix violations outright; if a baseline is unavoidable, keep one fragment per source file.

## Task references

| Task                     | Read                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `<task category>`        | `<link to the owning document section>`                                                                                                     |
| Draft or review a design | Run `swarmready design-criteria show` and use the [matrix guide](https://github.com/swarm-ax/swarmready/blob/main/docs/design-criteria.md). |

Keep repository-wide invariants here and task-specific procedures in their owning documents.

## Skills

- When editing agent-facing text, use [writing-for-agents](https://github.com/mattpocock/skills/tree/main/skills/productivity/writing-for-agents).
- For delegation, review, and landing, use [agent-orchestration](https://github.com/swarm-ax/agent-orchestration).
