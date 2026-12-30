import { ToolError } from "../shared/output.ts";
import { builtinCriteria } from "./builtin.generated.ts";
import { matrixMarker, parseMatrix, rowId, unwrapCell } from "./parse.ts";
import type { BuiltinCriterion, CheckDiagnostic, CheckResult, MatrixRow } from "./types.ts";

type CheckConfig = {
  criteria: readonly BuiltinCriterion[];
  disabled: readonly { id: string; source: string }[];
  minReasonLength: number;
};

function matrix(markdown: string, config: CheckConfig) {
  const ids = new Set(config.criteria.map(({ id }) => id));
  for (const { id } of config.disabled) ids.add(id);
  const numbers = new Set(builtinCriteria.map(({ order }) => String(order)));
  return parseMatrix(markdown, (id, statusCell) => {
    if (ids.has(id)) return true;
    if (!numbers.has(id)) return false;
    const status = unwrapCell(statusCell);
    return status === "met" || status === "gap" || status === "na";
  });
}

function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 0; i < a.length; i++) {
    const current = [i + 1];
    for (let j = 0; j < b.length; j++) {
      current.push(
        Math.min(
          (current[j] ?? 0) + 1,
          (previous[j + 1] ?? 0) + 1,
          (previous[j] ?? 0) + (a[i] === b[j] ? 0 : 1),
        ),
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

function unknownEdit(id: string, config: CheckConfig): string {
  const disabled = config.disabled.find((criterion) => criterion.id === id);
  if (disabled) return "Remove the row for " + id + ", disabled by " + disabled.source + ".";
  let suggestion = builtinCriteria.find((criterion) => String(criterion.order) === id)?.id;
  let best = 4;
  if (suggestion === undefined) {
    for (const criterion of config.criteria) {
      if (Math.abs(id.length - criterion.id.length) >= best) continue;
      const score = distance(id, criterion.id);
      if (score >= best) continue;
      suggestion = criterion.id;
      best = score;
    }
  }
  return suggestion === undefined
    ? "Replace " +
        JSON.stringify(id) +
        " with an active criterion ID from swarmready design-criteria show."
    : "Replace '" + id + "' with '" + suggestion + "'.";
}

function htmlTag(value: string, start: number): { next: number; tag: boolean } {
  let cursor = start + 1;
  const closing = value[cursor] === "/";
  if (closing) cursor++;
  if (!/[a-z]/iu.test(value.charAt(cursor))) return { next: cursor, tag: false };
  while (/[a-z0-9-]/iu.test(value.charAt(cursor))) cursor++;
  const space = () => {
    while (/[ \t\r\n]/u.test(value.charAt(cursor))) cursor++;
  };
  for (;;) {
    const previous = cursor;
    space();
    if (value[cursor] === ">") return { next: cursor + 1, tag: true };
    if (!closing && value.startsWith("/>", cursor)) return { next: cursor + 2, tag: true };
    if (closing || cursor === previous || !/[a-z_:]/iu.test(value.charAt(cursor))) break;
    while (/[a-z0-9_.:-]/iu.test(value.charAt(cursor))) cursor++;
    const nameEnd = cursor;
    space();
    if (value[cursor] !== "=") {
      cursor = nameEnd;
      continue;
    }
    cursor++;
    space();
    const quote = value[cursor];
    if (quote === '"' || quote === "'") {
      const end = value.indexOf(quote, cursor + 1);
      if (end === -1) return { next: value.length, tag: false };
      cursor = end + 1;
    } else {
      const attributeStart = cursor;
      while (cursor < value.length && !/[ \t\r\n"'\x60=<>]/u.test(value.charAt(cursor))) cursor++;
      if (cursor === attributeStart) break;
    }
  }
  return { next: cursor, tag: false };
}

function stripHtmlTags(value: string): string {
  const chunks: string[] = [];
  let pending = 0;
  let cursor = 0;
  for (;;) {
    const start = value.indexOf("<", cursor);
    if (start === -1) break;
    const parsed = htmlTag(value, start);
    // Keep malformed candidates verbatim and resume at the first unconsumed
    // character. Quoted values and malformed prefixes are scanned only once.
    cursor = parsed.next;
    if (!parsed.tag) continue;
    chunks.push(value.slice(pending, start));
    pending = cursor;
  }
  chunks.push(value.slice(pending));
  return chunks.join("");
}

function anglePlaceholder(value: string): boolean {
  let start = 0;
  let end = value.length;
  const outer = /[\p{P}\p{S}\s]/u;
  while (start < end && value[start] !== "<" && outer.test(value.charAt(start))) start++;
  while (end > start && value[end - 1] !== ">" && outer.test(value.charAt(end - 1))) end--;
  if (value[start] !== "<" || value[end - 1] !== ">") return false;
  const cell = value.slice(start, end);
  const uri = /^<[a-z][a-z0-9+.-]{1,31}:[^<>]*>$/iu;
  const email =
    /^<[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*>$/iu;
  if (email.test(cell)) return false;
  if (uri.test(cell)) {
    let index = 0;
    while (index < cell.length && cell.charCodeAt(index) > 32) index++;
    if (index === cell.length) return false;
  }
  let depth = 0;
  for (let index = start; index < end; index++) {
    if (value[index] === "<") depth++;
    if (value[index] === ">" && --depth === 0) return index === end - 1;
  }
  return false;
}

function normalizeDetail(detail: string): string {
  const visible = detail
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/<!--.*?(?:-->|$)/gu, "");
  return stripHtmlTags(unwrapCell(visible)).toLowerCase().replace(/\s+/gu, " ").trim();
}

function validDetail(normalized: string, minimum: number): boolean {
  const significant = /[\p{L}\p{N}]/gu;
  let count = 0;
  let start = 0;
  let end = 0;
  for (
    let match = significant.exec(normalized);
    match !== null;
    match = significant.exec(normalized)
  ) {
    if (count === 0) start = match.index;
    count++;
    end = significant.lastIndex;
  }
  if (count < minimum || anglePlaceholder(normalized)) return false;
  return !/^(?:todo|tbd|fixme|wip|pending|none|n\/?a|ok|yes|no|done|met|gap|pass|cumple|sí)$/u.test(
    normalized.slice(start, end),
  );
}

export function checkDesignMarkdown(
  markdown: string,
  config: CheckConfig,
  options: { file?: string; failOnGap?: boolean } = {},
): CheckResult {
  const diagnostics: CheckDiagnostic[] = [];
  const counts = { met: 0, gap: 0, na: 0 };
  const gaps: MatrixRow[] = [];
  const seen = new Set<string>();
  const active = new Set(config.criteria.map(({ id }) => id));
  const details = new Map<string, MatrixRow[]>();
  const parsed = matrix(markdown, config);
  const report = (line: number, message: string, edit: string) =>
    diagnostics.push({ line, message, action: "action: " + edit });
  if ("problem" in parsed) {
    report(
      parsed.line,
      parsed.problem,
      parsed.edit + " Required IDs: " + config.criteria.map(({ id }) => id).join(", ") + ".",
    );
  } else {
    const { table } = parsed;
    const offset = table.columns - 3;
    for (const { line, cells } of table.rows) {
      const id = rowId(cells, table.columns);
      const label = id || "(empty ID)";
      if (
        cells.length !== table.columns ||
        (offset === 1 && !/^[1-9][0-9]*$/u.test(cells[0] ?? ""))
      ) {
        report(
          line,
          "Malformed row for " + label + ".",
          "Use " +
            (offset === 1 ? "number | " : "") +
            "criterion ID | status | evidence for " +
            label +
            ".",
        );
        continue;
      }
      if (!active.has(id)) {
        report(line, "Unknown criterion " + label + ".", unknownEdit(id, config));
        continue;
      }
      if (seen.has(id)) {
        report(
          line,
          "Duplicate criterion " + id + ".",
          "Combine the evidence for " + id + " in one row.",
        );
        continue;
      }
      seen.add(id);
      const status = unwrapCell(cells[offset + 1] ?? "");
      if (status !== "met" && status !== "gap" && status !== "na") {
        report(
          line,
          "Invalid status for " + id + ".",
          "Set the status for " + id + " to met, gap, or na.",
        );
        continue;
      }
      const detail = (cells[offset + 2] ?? "").replace(/\\([\\|])/gu, "$1");
      const normalized = normalizeDetail(detail);
      const row: MatrixRow = { id, line, status, detail };
      counts[status]++;
      if (status === "gap") {
        gaps.push(row);
        if (options.failOnGap === true)
          report(
            line,
            "Gap for " + id + ".",
            "Resolve the gap for " + id + " and record how the design meets it.",
          );
      }
      if (!validDetail(normalized, config.minReasonLength)) {
        report(
          line,
          "Missing substantive evidence or reason for " + id + ".",
          "Write evidence or a reason for " +
            id +
            " with at least " +
            config.minReasonLength +
            " letters or digits.",
        );
        continue;
      }
      const same = details.get(normalized) ?? [];
      same.push(row);
      details.set(normalized, same);
    }
    for (const criterion of config.criteria) {
      if (!seen.has(criterion.id))
        report(
          table.line,
          "Missing criterion " + criterion.id + ".",
          "Add a row for " + criterion.id + " with met, gap, or na and its evidence or reason.",
        );
    }
    details.forEach((rows) => {
      const first = rows[0];
      if (!first || rows.length < 3) return;
      const ids = rows.map(({ id }) => id).join(", ");
      report(
        first.line,
        "Repeated evidence or reason for " + ids + ".",
        "Write criterion-specific evidence or reasons for " + ids + ".",
      );
    });
  }
  return {
    ok: diagnostics.length === 0,
    file: options.file ?? "<stdin>",
    counts,
    gaps,
    diagnostics,
  };
}

export function renderCriteriaMarkdown(criteria: readonly BuiltinCriterion[]): string {
  return criteria
    .map(
      ({ id, title, statement }) =>
        "### " + title.replace(/\s+/gu, " ") + " (`" + id + "`)\n\n" + statement.trim() + "\n",
    )
    .join("\n");
}

export function renderScaffold(config: CheckConfig, markdown?: string): string {
  let criteria = config.criteria;
  let columns = 0;
  if (markdown !== undefined) {
    const parsed = matrix(markdown, config);
    if ("table" in parsed) {
      const { table } = parsed;
      const present = new Set(table.rows.map((row) => rowId(row.cells, table.columns)));
      criteria = criteria.filter(({ id }) => !present.has(id));
      columns = table.columns;
    } else if (parsed.kind === "ambiguous") {
      throw new ToolError("DESIGN_CRITERIA_INCOMPLETE", parsed.problem, parsed.edit);
    }
  }
  const rows = criteria
    .map(
      ({ id, order }) =>
        "| " +
        (columns === 4 ? order + " | " : "") +
        "`" +
        id +
        "` | <met, gap, or na> | <evidence or reason> |\n",
    )
    .join("");
  return columns === 0
    ? matrixMarker + "\n| Criterion | Status | Evidence / Reason |\n| --- | --- | --- |\n" + rows
    : rows;
}
