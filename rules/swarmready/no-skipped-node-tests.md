---
id: swarmready/no-skipped-node-tests
kind: lint
verdict: adopt
applies-to: [typescript, node, tests]
blocking: true
---

## Agent failure it prevents

An agent makes a noisy test suite pass by skipping or marking a test `todo` without leaving a release condition or responsible issue, or commits a focused `.only` test that silences the rest of the suite when run with `--test-only`.

## Configuration

```json oxlint
{
  "rule": "error",
  "files": ["**/*.{test,spec}.{js,cjs,mjs,jsx,ts,cts,mts,tsx}"]
}
```

Load the `@swarm-ax/swarmready` JS plugin and set `swarmready/no-skipped-node-tests` to `error` in test overrides, as in [the repository Oxlint configuration](../../.oxlintrc.json). Check `node:test` `skip`, `todo`, and `only` modifiers (`test.skip`, `test.todo`, `test.only`, `describe.*`, `it.*`, `suite.*`, including default-reexport aliases), `skip`/`todo`/`only` options (including non-literal values, spreads, and conditional option objects), and contextual `t.skip()` and `t.todo()` calls in inline test callbacks. A quarantine comment applies to the single call immediately below it.

## Message contract

Name the affected test and the admissible fix:

- For `skip` and `todo`: restore or implement and enable the test, or attach the issue and quarantine explanation using `// quarantine: #1234 <reason>`.
- For `only`: remove `.only` or the `only` option so the full suite runs.

## Evidence

[t3code's timeout and skip rule](https://github.com/pingdotgg/t3code/blob/247b72b71b8c1545c5d224f163bdf1718d831904/oxlint-plugin-t3code/rules/no-test-timeout-or-unreasoned-skip.ts) implements reasoned quarantines. [The engine timing plugin](https://github.com/swarm-ax/agent-orchestration/blob/92b121ae514b77c825a607b153b11e41a030df85/engine/tooling/test-timing/rules.mjs) covers Node test APIs.

The adopt verdict is for Node suites. The engine regression suite verifies detection of `test.skip()`, skip options, and contextual skips on real `node:test` bindings. This plugin tests reasoned quarantines, genuine capability checks, and accidental carryover to another test. [Engine regression fixtures](https://github.com/swarm-ax/agent-orchestration/blob/cc772276/engine/tooling/test-timing/rules.process.test.ts).

In `node:test`, `todo` tests exit `0` even when assertions throw, and `.only` / `{ only }` narrows the executed test set when run with `--test-only` or misleads local verification. This plugin also tests `todo` and `only` modifiers, literal, non-literal, spread, and conditional option objects, default-reexport aliases, inline contextual `t.todo()` calls, and unconditional rejection of `only`.

## Cost

Oxlint 1.97.0 reported 0 diagnostics in the agent-orchestration engine (`cc772276`, `src` and `tooling`) and 0 in a sibling repo. The t3code probe is outside this rule’s Node test-runner coverage because t3code uses Vitest. Median `pnpm lint` across five interleaved runs rose from 0.69 s on `5941a87` to 0.75 s with all eight rules enabled. The first scope-aware callback can absorb Oxlint’s shared scope construction, so use the whole-preset delta for comparison.

Adding `todo`, `only`, left-to-right spread/conditional option evaluation, and default-reexport alias normalization changed median `oxlint --debug timings .` across five interleaved runs on this repository (`53af8d3f`) from 807.6 ms to 889.7 ms (+82.1 ms) for `swarmready/no-skipped-node-tests`, with JS plugin total time moving from 2335.5 ms to 2594.1 ms (+258.5 ms; rule callbacks 1414.8 ms to 1474.3 ms, +59.4 ms; shared overhead 938.6 ms to 1118.0 ms, +179.4 ms; run-to-run variance on the shared host spanned 2115.2 ms to 2958.0 ms total).

## Exceptions

For `skip` and `todo`, use an explicit capability comparison for unsupported environments. For a custom capability predicate guarding `t.skip()` or `t.todo()`, place `// capability: <reason>` immediately above the guard. Run each capability test in at least one CI environment that supplies it. Focused `.only` and `only` options have no exemptions.

### Limits

The offline rule checks quarantine marker placement, issue-number syntax, and a reason. It cannot verify that the referenced issue exists or is open without a configured issue tracker and externally supplied state. Custom capability predicate semantics are left to review. Named module-local callback indirection (for `t.skip()` / `t.todo()` outside inline callbacks) and computed constant option keys are not covered yet (tracked in [#877](https://github.com/swarm-ax/swarmready/issues/877)).

## Bypass

Only `false`, global `undefined`, `void` expressions (such as `void 0`), and `const`-resolved constants or conditional expressions whose branches all evaluate to those values disable `skip`, `todo`, or `only` in an option object; non-literal values, conditional spreads, and conditional option objects are inspected left-to-right and reported unless an unconditional later property or spread disables the option or an exemption applies. A bare environment value in a `skip` or `todo` option does not qualify as capability evidence. An explicit platform, architecture, UID, or environment-value comparison qualifies. Every arm of an OR must carry a capability predicate. A documented negation of an environment key may guard a `skip` or `todo` option. Quarantine comments and capability checks never exempt `.only` or `only` options.
