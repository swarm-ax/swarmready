# AGENTS.md

This repository is maintained by agents, for agents. It is public.

- **Privacy:** never name private repositories, customers, people, or internal hosts. Cite incidents from other projects anonymized ("a sibling repo"), with their numbers. Before every commit, run `grep -ci -f ~/.config/agent-orchestration/private-terms.txt` over the diff; the result must be 0.
- **One file per rule under `rules/`.** Never add a central list that every change must edit; indexes are generated.
- **Swarm compatibility:** every rule, check, template, and documented procedure must work while many agents change the repository concurrently. Avoid manual coordination steps, timing etiquette, and central lists. Prefer generated files, per-file fragments, CI checks, and automated updates. A suggestion that requires people or agents to coordinate by hand is `discourage` at most.
- **Agent experience (AX):** keep checks silent on success and use one line per failure (see Messages). Keep local checks fast (see Performance), and limit checks to changed files when measurements show a benefit, using `oxlint --debug timings` or equivalent and recording the numbers in the PR body and the rule’s Cost section. Keep results deterministic by eliminating flaky checks and unpinned network inputs. Changes that worsen any AX goal, including swarm compatibility, need measured evidence that the gain outweighs the cost.
- **Evidence:** catalog guidance must agree with the evidence it cites. Every `adopt` or `avoid` verdict cites evidence and a measured cost. Opinions without evidence are `discourage` at most. A rule whose failure is observed in agent work, without enough measured defects for `adopt`, may be `strict`: opt-in through the generated `strict` preset, with a `promote-when` criterion that names the measurement that would make it `adopt`. Moving detection of a measured defect class from CI, tests, or runtime to lint counts as `adopt` evidence when most of the rule's reports are true positives; report defects per report and the agent cost per report. A reproduced failure (a fixture or replay showing that the flagged code fails on a reachable input) or a documented public incident counts as a measured defect; the failure does not have to reach CI or production first.
- **Messages:** a rule's diagnostic must name the admissible alternative or the exact command, not just the failure; neither may be satisfied by deleting or weakening guarded code, and the catalog entry’s Bypass section must say how to detect a bypass.
- **No baselines by default.** Adopters fix violations outright when the codebase is small enough. A baseline, if unavoidable, is one fragment per source file, and on a merge conflict the lower value wins.
- **Performance:** report the lint-time delta of every rule or preset change, measured with `oxlint --debug timings` or the equivalent.
- **Workflow:** use the agent-orchestration skill for delegation, cross-family review, the review cap, and landing.
- **Agent-facing text:** use `.agents/skills/writing-for-agents/SKILL.md` for AGENTS.md, rule prose, templates, and diagnostics; use `.agents/skills/retro/SKILL.md` when the owner requests a retro.
- Before every commit, run `pnpm precommit`; before posting a PR or issue body, run `node tools/check.ts --pr-body <file>`.

## Orchestration

- Implement: Update the branch by rebasing onto the base or merging the base into the branch. Check with `node tools/commit-subject.ts --commit-range <base>..HEAD --allow-merge-commits` before handoff.
- PR: Update the branch by rebasing onto the base or merging the base into the branch. GitHub's Update branch can merge the base. Check with `node tools/commit-subject.ts --commit-range <base>..HEAD --allow-merge-commits` to enforce the [commit-subject policy](rules/process/commit-subject-policy.md).
- Merge-queue: on
- Land: Use `orch.py land-check` with the GitHub adapter to submit the PR head to the merge queue.
- High risk: class:auto-activating; AGENTS.md; .agents/**; .claude/**; skills-lock.json; CLAUDE.md; GEMINI.md; .mcp.json; .codex/**; .cursor/**; rules/**; LICENSE; .gitignore; .editorconfig; .gitattributes; .github/**; tools/**; templates/**; packages/**; changes/**; CHANGELOG.md; .swarmready/**; .oxlintrc.json; .oxfmtrc.json; .nvmrc; package.json; pnpm-lock.yaml; pnpm-workspace.yaml; tsconfig.json
- Review-options: {"cross_family_high_risk": true, "post_cap_fix_review": "once"}
- Review-signal: none
- Retro lanes: {"default": "reviewed-pr", "docs/**": "direct"}
- Retro land: required-checks
- Owner-language: es
