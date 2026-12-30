// Keep fenced blocks opaque to table discovery, including after an explicit marker.
const fenceBoundary = "\0";

export const matrixMarker = "<!-- swarmready:design-criteria -->";

type TableRow = { line: number; cells: string[] };
type Table = { line: number; columns: number; rows: TableRow[] };
type Matrix =
  | { table: Table }
  | { kind: "missing" | "ambiguous"; line: number; problem: string; edit: string };

// Each cursor visits a run once. An escaped opening backtick can leave a
// shorter run, while closing backticks inside a code span have no escapes.
function backtickEnds(line: string) {
  const runs = new Map<number, { starts: number[]; cursor: number }>();
  const pattern = /`+/gu;
  for (let run = pattern.exec(line); run !== null; run = pattern.exec(line)) {
    const length = run[0].length;
    const group = runs.get(length) ?? { starts: [], cursor: 0 };
    group.starts.push(run.index);
    runs.set(length, group);
  }
  return (openingEnd: number, length: number): number => {
    const group = runs.get(length);
    if (group === undefined) return openingEnd;
    let start = group.starts[group.cursor];
    while (start !== undefined && start < openingEnd) {
      group.cursor++;
      start = group.starts[group.cursor];
    }
    return start === undefined ? openingEnd : start + length;
  };
}

function source(markdown: string): { lines: string[]; markers: number[] } {
  const lines = markdown.split(/\r\n?|\n/u);
  const markers: number[] = [];
  let fence = "";
  let listIndent = 0;
  let comment = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (listIndent > 0 && line.trim() !== "" && !line.startsWith(" ".repeat(listIndent))) {
      fence = "";
      listIndent = 0;
    }
    const list = fence === "" ? /^ {0,3}(?:[-+*]|[0-9]{1,9}[.)]) {1,4}/u.exec(line) : null;
    const indent = list?.[0].length ?? listIndent;
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line.slice(indent));
    const delimiter = opening?.[1] ?? "";
    if (fence.length > 0) {
      if (
        opening &&
        delimiter[0] === fence[0] &&
        delimiter.length >= fence.length &&
        opening[2]?.trim() === ""
      ) {
        fence = "";
        listIndent = 0;
      }
      lines[index] = fenceBoundary;
      continue;
    }
    if (!comment && opening && (delimiter[0] === "~" || opening[2]?.includes("`") === false)) {
      fence = delimiter;
      listIndent = indent;
      lines[index] = fenceBoundary;
      continue;
    }
    if (!comment && line.trim() === matrixMarker && /^ {0,3}<!--/u.test(line)) {
      markers.push(index + 1);
      lines[index] = "";
      continue;
    }
    let visible = "";
    let codeEnd: ReturnType<typeof backtickEnds> | undefined;
    const tokens = /\\.|<!--|`+/gu;
    let cursor = 0;
    while (cursor < line.length) {
      if (comment) {
        const end = line.indexOf("-->", cursor);
        if (end === -1) break;
        comment = false;
        cursor = end + 3;
      }
      tokens.lastIndex = cursor;
      const token = tokens.exec(line);
      if (!token) {
        visible += line.slice(cursor);
        break;
      }
      visible += line.slice(cursor, token.index);
      cursor = tokens.lastIndex;
      if (token[0] === "<!--") comment = true;
      else {
        if (token[0].startsWith("`")) {
          codeEnd ??= backtickEnds(line);
          cursor = codeEnd(cursor, token[0].length);
        }
        visible += line.slice(token.index, cursor);
      }
    }
    lines[index] = visible;
  }
  return { lines, markers };
}

function cells(line: string): string[] {
  if (/^(?: {4}| {0,3}\t| {0,3}(?:#{1,6}\s|>|(?:[-+*]|[0-9]{1,9}[.)])\s))/u.test(line)) return [];
  const row = line.trim();
  const parts: string[] = [];
  const tokens = /\\.|\||`+/gu;
  let start = 0;
  let hasPipe = false;
  let codeEnd: ReturnType<typeof backtickEnds> | undefined;
  for (let token = tokens.exec(row); token !== null; token = tokens.exec(row)) {
    if (token[0].startsWith("`")) {
      codeEnd ??= backtickEnds(row);
      tokens.lastIndex = codeEnd(tokens.lastIndex, token[0].length);
    }
    if (token[0] !== "|") continue;
    hasPipe = true;
    if (token.index !== 0) parts.push(row.slice(start, token.index).trim());
    start = tokens.lastIndex;
  }
  if (!hasPipe) return [];
  if (start < row.length) parts.push(row.slice(start).trim());
  return parts;
}

export function unwrapCell(value: string): string {
  let start = 0;
  let end = value.length;
  let codeEnd: ReturnType<typeof backtickEnds> | undefined;
  const emphasis = /\*+|_+/gu;
  while (start < end) {
    while (start < end && /\s/u.test(value.charAt(start))) start++;
    while (end > start && /\s/u.test(value.charAt(end - 1))) end--;
    const marker = value[start];
    if (marker !== "`" && marker !== "*" && marker !== "_") break;
    let inner = start + 1;
    while (inner < end && value[inner] === marker) inner++;
    const length = inner - start;
    const close = end - length;
    if (inner >= close || value[close - 1] === marker) break;
    if (marker === "`") {
      codeEnd ??= backtickEnds(value);
      if (codeEnd(inner, length) !== end) break;
    } else {
      if (length > 3) break;
      // Each successful layer excludes an interior run of its delimiter.
      // Only the three emphasis widths can trigger a scan for either marker.
      emphasis.lastIndex = inner;
      let run = emphasis.exec(value);
      while (
        run !== null &&
        run.index < close &&
        (run[0][0] !== marker || run[0].length !== length)
      )
        run = emphasis.exec(value);
      if (run?.index !== close || run[0][0] !== marker || run[0].length !== length) break;
    }
    start = inner;
    end = close;
  }
  return value.slice(start, end);
}

export function rowId(cells: readonly string[], columns: number): string {
  return unwrapCell(cells[columns === 4 ? 1 : 0] ?? "");
}

export function parseMatrix(
  markdown: string,
  isCriterion: (id: string, status: string) => boolean,
): Matrix {
  const { lines, markers } = source(markdown);
  const tables: Table[] = [];
  let anchor = markers[0] ?? 0;
  if (markers.length > 1)
    return {
      kind: "ambiguous",
      line: anchor,
      problem: "Multiple matrix markers on lines " + markers.join(", ") + ".",
      edit: "Keep one " + matrixMarker + " above the authoritative matrix.",
    };
  if (anchor > 0) while (lines[anchor]?.trim() === "") anchor++;
  for (let index = anchor; index + 1 < lines.length; index++) {
    const columns = cells(lines[index] ?? "").length;
    const separator = cells(lines[index + 1] ?? "");
    if (
      (columns === 3 || columns === 4) &&
      separator.length === columns &&
      separator.every((part) => /^:?-+:?$/u.test(part))
    ) {
      const table: Table = { line: index + 1, columns, rows: [] };
      for (let row = index + 2; row < lines.length; row++) {
        const parts = cells(lines[row] ?? "");
        if (parts.length === 0) break;
        table.rows.push({ line: row + 1, cells: parts });
      }
      if (anchor > 0) return { table };
      if (
        table.rows.some((row) =>
          isCriterion(rowId(row.cells, columns), row.cells[columns - 2] ?? ""),
        )
      )
        tables.push(table);
      index += table.rows.length + 1;
    }
    if (anchor > 0) break;
  }
  const first = tables[0];
  if (tables.length > 1)
    return {
      kind: "ambiguous",
      line: first?.line ?? 1,
      problem: "Ambiguous matrices on lines " + tables.map((table) => table.line).join(", ") + ".",
      edit: "Place " + matrixMarker + " above the authoritative matrix.",
    };
  if (first) return { table: first };
  return {
    kind: "missing",
    line: markers[0] ?? 1,
    problem: "Missing design criteria matrix.",
    edit: "Insert the scaffold beneath " + matrixMarker + " and fill each row.",
  };
}
