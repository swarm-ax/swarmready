const quote = 34;
const asterisk = 42;
const comma = 44;
const slash = 47;
const colon = 58;
const openBracket = 91;
const backslash = 92;
const closeBracket = 93;
const openBrace = 123;
const closeBrace = 125;

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

// A comma can trail only a value. After one of these (or at the start) it is an error,
// so it stays in the output for JSON.parse to reject.
function precedesValue(code: number): boolean {
  return (
    code === 0 || code === comma || code === colon || code === openBracket || code === openBrace
  );
}

function stringEnd(source: string, start: number): number {
  let index = start + 1;
  while (index < source.length) {
    const code = source.charCodeAt(index);
    if (code === quote) return index + 1;
    index += code === backslash ? 2 : 1;
  }
  return source.length;
}

function lineEnd(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    const code = source.charCodeAt(index);
    if (code === 10 || code === 13) break;
    index += 1;
  }
  return index;
}

/**
 * Replace comments with a space and drop trailing commas in one linear pass.
 * JSON.parse validates everything else. Throws SyntaxError on an unterminated comment.
 */
export function stripJsonc(source: string): string {
  const parts: string[] = [];
  let copied = 0;
  let index = 0;
  let previous = 0;
  // Index in parts of a comma that is trailing if the next token closes a container.
  let pendingComma = -1;
  while (index < source.length) {
    const code = source.charCodeAt(index);
    if (isWhitespace(code)) {
      index += 1;
      continue;
    }
    if (code === slash) {
      const next = source.charCodeAt(index + 1);
      if (next === slash || next === asterisk) {
        parts.push(source.slice(copied, index), " ");
        if (next === slash) index = lineEnd(source, index + 2);
        else {
          const end = source.indexOf("*/", index + 2);
          if (end === -1) throw new SyntaxError("Unterminated block comment.");
          index = end + 2;
        }
        copied = index;
        continue;
      }
    }
    if (pendingComma !== -1) {
      if (code === closeBracket || code === closeBrace) parts[pendingComma] = "";
      pendingComma = -1;
    }
    if (code === comma && !precedesValue(previous)) {
      parts.push(source.slice(copied, index));
      pendingComma = parts.length;
      parts.push(",");
      copied = index + 1;
    }
    previous = code;
    index = code === quote ? stringEnd(source, index) : index + 1;
  }
  parts.push(source.slice(copied));
  return parts.join("");
}

/** Parse JSON with comments and trailing commas. Throws SyntaxError on any other syntax. */
export function parseJsonc(source: string): unknown {
  return JSON.parse(stripJsonc(source.startsWith("\uFEFF") ? source.slice(1) : source)) as unknown;
}
