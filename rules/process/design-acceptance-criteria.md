---
id: process/design-acceptance-criteria
kind: check
verdict: strict
applies-to: [any]
blocking: true
promote-when: Across at least 20 real designs in at least 2 repositories, measure a false positive rate below 5%, a drop in omitted criteria relative to the same review process without the check, and a paired runtime delta.
tracking-issue: https://github.com/swarm-ax/swarmready/issues/820
---

## Agent failure it prevents

An agent hands off a design with acceptance criteria missing, or a reviewer has to reconstruct which criteria were considered and where the evidence is.

## Configuration

Opt in using the [adoption guide](../../docs/design-criteria.md). Set `designPaths` to the Markdown designs the repository reviews. Run `swarmready design-criteria check --staged` for staged changes and `swarmready design-criteria check --no-user-config --changed-from "$BASE_SHA"` in CI. The workflow template resolves the base commit for pull requests and merge groups.

## Message contract

Successful checks are silent. A finding names the file and line and provides a repair. For missing rows, run `swarmready design-criteria scaffold --missing "$design"` and fill each row with specific evidence or a reason.

## Evidence

The [verifier fixtures in PR #834](https://github.com/swarm-ax/swarmready/pull/834) exercise omitted, hidden, placeholder, and repeated matrix entries. The [CLI fixtures in PR #836](https://github.com/swarm-ax/swarmready/pull/836) exercise path filtering and check exit status. [Issue #820](https://github.com/swarm-ax/swarmready/issues/820) tracks adoption evidence. Fixture results establish detection on those inputs. Promotion requires measurements on real designs.

## Cost

Slice 4 measured median times over 11 runs. The cold process took 203.05 ms for a valid design and 207.18 ms for a change outside `designPaths`. With the CLI loaded, the same cases took 3.44 ms and 2.31 ms respectively.

The catalog entry adds no Oxlint rule or preset setting. Seven paired repository runs with `oxlint --debug=timings` measured median lint times of 719 ms before and 736 ms after this slice (+17 ms, or +2.4%). The ranges overlap (667–846 ms before and 638–952 ms after).

## Exceptions

Use `gap` for an unmet criterion and `na` for an inapplicable one. Both require a specific reason. Use `--fail-on-gap` when repository policy requires all applicable criteria to be met. Reviewers assess whether the evidence supports the claimed status.

## Bypass

Run the check on the same diff and inspect changes to `designPaths` and criterion overrides or disables. The parser ignores rows and details hidden in HTML comments or code fences. It reports placeholders, including `<...>`, and identical normalized reasons reused by three or more criteria. The config loader rejects disabling without a valid `reason`. Verify that changed designs still match the configured paths and that any disable reason justifies the policy change.
