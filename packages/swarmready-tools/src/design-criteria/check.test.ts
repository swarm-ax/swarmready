import assert from "node:assert/strict";
import { test } from "node:test";

import { builtinCriteria } from "./builtin.generated.ts";
import { checkDesignMarkdown, renderCriteriaMarkdown, renderScaffold } from "./check.ts";
import { matrixMarker, unwrapCell } from "./parse.ts";

const criteria = builtinCriteria.slice(0, 3);
const config = {
  criteria,
  disabled: [{ id: "quality-holds", source: ".swarmready/design-criteria.d/quality.json" }],
  minReasonLength: 12,
};
const header = "| Criterio | Estado | Evidencia |\n| :--- | ---: | :---: |\n";
const a = "| **agent-friendly** | `met` | El diagnóstico incluye el comando ``a | b``. |";
const b = "| `no-friction` | gap | A follow-up removes manual approval. |";
const c = "| __low-token-cost__ | na | No se agrega contexto a la sesión \\| de revisión. |";
const matrix = (...rows: string[]) => header + rows.join("\n") + "\n";
const document = matrix(a, b, c);
const check = (markdown: string, options?: { failOnGap: boolean }) =>
  checkDesignMarkdown(markdown, config, options);

void test("uses localized headers, Markdown wrappers, escaped pipes and inline code spans", () => {
  const result = check(document.replaceAll("\n", "\r\n"));
  assert.equal(result.ok, true);
  assert.deepEqual(result.counts, { met: 1, gap: 1, na: 1 });
  assert.equal(result.gaps[0]?.id, "no-friction");
  assert.equal(result.gaps[0].line, 4);
  const english = "| # | Criterion | Status | Evidence / Reason |\n| --- | --- | --- | --- |\n";
  assert.equal(
    check(english + [a, b, c].map((row, i) => "| " + (i + 1) + " " + row).join("\n")).ok,
    true,
  );
  assert.equal(
    check(english + "| 0 " + a).diagnostics[0]?.message,
    "Malformed row for agent-friendly.",
  );
});

void test("preserves physical lines and masks fences and HTML comments", () => {
  const hidden = [" ```` md\n```\n", "~~~markdown\n", "<!--\n"];
  const close = ["````\n", "~~~~\n", "-->\n"];
  for (const [i, open] of hidden.entries()) {
    const marker = open.startsWith("<!--") ? "" : matrixMarker + "\n";
    const input = open + marker + document + close[i];
    assert.match(check(input).diagnostics[0]?.action ?? "", /^action: .*agent-friendly/u);
    assert.equal(check(input + "\n" + document).ok, true);
  }
  assert.equal(check(matrixMarker + "\n~~~\n~~~\n" + document).ok, false);
  const inList = "- ~~~markdown\n" + document.trimEnd().replace(/^/gmu, "  ") + "\n  ~~~\n";
  assert.equal(check(inList).ok, false);
  assert.equal(check(inList + document).ok, true);
  const comment = check(
    matrix(a, b, "| low-token-cost | met | <!-- hidden evidence\nbehind a comment --> |"),
  );
  assert.equal(comment.ok, false);
  assert.match(comment.diagnostics[0]?.action ?? "", /low-token-cost/u);
});

void test("requires one authoritative table and honors an explicit marker", () => {
  assert.equal(check(matrix("| 42 | bytes | example |") + "\n" + document).ok, true);
  assert.match(check(document + "\n" + document).diagnostics[0]?.message ?? "", /lines 1, 7/u);
  assert.equal(check(document + "\n" + matrixMarker + "\n\n" + document).ok, true);
  assert.equal(check(matrixMarker + "\nA heading interrupts the marker.\n" + document).ok, false);
  assert.equal(check(document + "\n" + matrixMarker + "\n" + matrix(a)).ok, false);
});

void test("reports duplicates, absent and unknown IDs with specific repairs", () => {
  const result = check(
    matrix(
      a,
      a,
      b.replace("no-friction", "no-fricton"),
      c.replace("__low-token-cost__", "3"),
      "| quality-holds | na | unchanged |",
      "| unexpected | met | enough detail |",
    ),
  );
  for (const pattern of [
    /Combine .*agent-friendly/u,
    /Replace 'no-fricton' with 'no-friction'/u,
    /Replace '3' with 'low-token-cost'/u,
    /disabled by .*quality\.json/u,
    /Replace "unexpected"/u,
    /Add a row for no-friction/u,
    /Add a row for low-token-cost/u,
  ]) {
    assert.ok(
      result.diagnostics.some(
        ({ action }) => action.startsWith("action: ") && pattern.test(action),
      ),
      String(pattern),
    );
  }
});

void test("requires closed statuses and substantive explanations", () => {
  const status = check(matrix(a, b.replace("gap", "pass"), c));
  assert.match(status.diagnostics[0]?.action ?? "", /no-friction to met, gap, or na/u);
  for (const detail of [
    "",
    " <!-- hidden text --> ",
    "<insert evidence here>",
    "**PENDING**",
    "ab - cd - ef",
    "😀😀😀😀😀😀",
    "sí",
  ]) {
    const result = check(matrix(a, b, "| low-token-cost | na | " + detail + " |"));
    assert.equal(result.ok, false, detail);
    assert.match(result.diagnostics[0]?.action ?? "", /low-token-cost with at least 12/u);
  }
  assert.equal(check(document, { failOnGap: true }).ok, false);
  assert.match(
    check(document, { failOnGap: true }).diagnostics[0]?.action ?? "",
    /Resolve .*no-friction/u,
  );
});

void test("flags normalized evidence repeated across at least three distinct IDs", () => {
  const repeated = matrix(
    "| agent-friendly | met | **The checks run locally.** |",
    "| no-friction | gap | THE CHECKS    RUN LOCALLY. |",
    "| low-token-cost | na | The checks run<!-- private --> locally. |",
  );
  assert.match(
    check(repeated).diagnostics[0]?.action ?? "",
    /agent-friendly, no-friction, low-token-cost/u,
  );
  assert.equal(
    check(
      repeated.replace(
        "The checks run<!-- private --> locally.",
        "A unique explanation belongs here.",
      ),
    ).ok,
    true,
  );
});

void test("renders criteria, a complete scaffold, and just the absent rows", () => {
  assert.match(renderCriteriaMarkdown(criteria), /### Agent friendly \(`agent-friendly`\)/u);
  const scaffold = renderScaffold(config);
  assert.ok(scaffold.startsWith(matrixMarker));
  assert.equal(check(scaffold).ok, false);
  assert.match(scaffold, /`low-token-cost`/u);
  assert.equal(renderScaffold(config, document), "");
  assert.equal(
    renderScaffold(config, matrix(a, c)),
    "| `no-friction` | <met, gap, or na> | <evidence or reason> |\n",
  );
  assert.equal(renderScaffold(config, "No matrix"), scaffold);
  assert.throws(() => renderScaffold(config, document + "\n" + document), /Ambiguous matrices/u);
});

void test("unwraps balanced delimiters without merging adjacent spans", () => {
  for (const value of [
    "**a** and **b**",
    "__a__ and __b__",
    "*a* and *b*",
    "_a_ and _b_",
    "`a` and `b`",
    "``a`",
  ]) {
    assert.equal(unwrapCell(value), value);
  }
  assert.equal(unwrapCell(" **_`agent-friendly`_** "), "agent-friendly");
  assert.equal(unwrapCell("``a ` b``"), "a ` b");
  const unmatched = "`".repeat(5000) + "a";
  assert.equal(unwrapCell(unmatched), unmatched);
});

void test("counts significant characters without rescanning long punctuation", () => {
  const row = "| low-token-cost | na | a" + "!".repeat(50_000) + "b |";
  assert.equal(check(matrix(a, b, row)).ok, false);
  const shortReason = { ...config, minReasonLength: 2 };
  assert.equal(checkDesignMarkdown(matrix(a, b, row), shortReason).ok, true);
  assert.equal(
    checkDesignMarkdown(matrix(a, b, "| low-token-cost | na | !todo... |"), shortReason).ok,
    false,
  );
});

void test("ignores invisible formatting, tag attributes and bracketed placeholders", () => {
  const invalid = [
    '<span data-x="<>" id="padding123456"></span>',
    '<a title="a<b>padding123456"></a>',
    "<img title='a<b>padding123456' />",
    '<a id="padding12345"></a>',
    '<span aria-hidden="true"></span>',
    "<placeholder></placeholder>",
    "*<evidence or reason>*",
    "_<evidence or reason>_",
    "<evidence or reason>.",
    "<<evidence or reason>>",
    "<evidence, or reason>.",
    "<evidence, <>, or reason>",
    "\u200B**<evidence or reason>**\u200B",
  ];
  for (const detail of invalid) {
    const result = check(matrix(a, b, "| low-token-cost | na | " + detail + " |"));
    assert.match(result.diagnostics[0]?.action ?? "", /low-token-cost with at least 12/u, detail);
  }
  const repeated = matrix(
    "| agent-friendly | met | \u200B**The checks run locally.**\u200B |",
    "| no-friction | gap | **The checks run locally.** |",
    "| low-token-cost | na | The checks run locally. |",
  );
  assert.match(check(repeated).diagnostics[0]?.message ?? "", /Repeated evidence/u);
});

void test("uses statuses to recognize standalone numbers in markerless matrices", () => {
  const steps =
    "| Step | Action | Expected |\n| --- | --- | --- |\n| 1 | Start the service | The logs appear |\n";
  assert.equal(check(steps + "\n" + document).ok, true);
  const numbered = check(matrix(a.replace("**agent-friendly**", "1")));
  assert.match(numbered.diagnostics[0]?.action ?? "", /Replace '1' with 'agent-friendly'/u);
});

void test("scans distinct unmatched backtick runs without swallowing table separators", () => {
  const runs = Array.from({ length: 150 }, (_, index) => "`".repeat(index + 1)).join(" x ");
  const result = check(
    matrix(a, b, "| low-token-cost | na | Evidence remains visible " + runs + " |"),
  );
  assert.equal(result.ok, true);
});

void test("preserves comparisons, autolinks and generic types as evidence", () => {
  const threshold = "Keeps RAM < 1 GiB when cores > 4.";
  const address = ["team", "example.com"].join("@");
  for (const detail of [
    threshold,
    "See <https://example.com/design-doc>",
    "<https://example.com/design-doc>",
    "<mailto:" + address + ">",
    "<" + address + ">",
    "<repository:design/validation>",
    "Uses Result<CheckResult, ToolError>",
  ]) {
    assert.equal(check(matrix(a, b, "| low-token-cost | na | " + detail + " |")).ok, true, detail);
  }
  const row = (id: string, detail: string) => "| " + id + " | met | " + detail + " |";
  assert.equal(
    check(
      matrix(
        row("agent-friendly", threshold),
        row("no-friction", "Keeps RAM < 2 GiB when cores > 8."),
        row("low-token-cost", "Keeps RAM < 3 GiB when cores > 16."),
      ),
    ).ok,
    true,
  );
});

void test("keeps long malformed tag sequences as visible text", () => {
  const malformed = '<tag "aaa '.repeat(5000);
  assert.equal(check(matrix(a, b, "| low-token-cost | na | " + malformed + " |")).ok, true);
  const unclosed = '<tag data-value="' + malformed.replaceAll('"', "a");
  assert.equal(check(matrix(a, b, "| low-token-cost | na | " + unclosed + " |")).ok, true);
});
