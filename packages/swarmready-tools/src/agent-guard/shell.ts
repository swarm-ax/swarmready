/*
Adapted from agent-orchestration.

MIT License

Copyright (c) 2026 agent-orchestration contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

export type Command = { words: string[]; nested: string[]; body: string; pipe: boolean };

function redirection(text: string) {
  const duplication = /^[<>]&[0-9-]+/u.exec(text);
  if (duplication !== null) return { length: duplication[0].length, needsTarget: false };
  const operator = /^(?:<<<|<>|>>|>\||[<>]&?)/u.exec(text);
  return { length: operator?.[0].length ?? 1, needsTarget: true };
}

function tokenizer(text: string) {
  const state = {
    words: [] as string[],
    nested: [] as string[],
    word: "",
    quote: "",
    delimiter: "",
    started: false,
    expandBody: false,
    redirectTarget: false,
  };
  function flush() {
    if (!state.started) return;
    if (!state.redirectTarget) state.words.push(state.word);
    state.redirectTarget = false;
    state.word = "";
    state.started = false;
  }
  function readPrefix(c: string, index: number): number | undefined {
    let i = index;
    if (!state.quote && c === "#" && !state.started) {
      const end = text.indexOf("\n", i);
      i = (end < 0 ? text.length : end) - 1;
      return i;
    }
    if (!state.quote && text[i - 1] !== "<" && text.startsWith("<<", i)) {
      const match = /^<<-?[ \t]*(\\?)(['"]?)([\w.-]+)\2/u.exec(text.slice(i));
      if (match) {
        state.delimiter = match[3] ?? "";
        state.expandBody =
          (match[1] === undefined || match[1] === "") &&
          (match[2] === undefined || match[2] === "");
        i += match[0].length - 1;
        return i;
      }
    }
    if (!state.quote && (c === ">" || c === "<") && !/[()]/u.test(text[i + 1] ?? "")) {
      if (/^\d+$/u.test(state.word)) {
        state.word = "";
        state.started = false;
      }
      flush();
      const { length, needsTarget } = redirection(text.slice(i));
      state.redirectTarget = needsTarget;
      return i + length - 1;
    }
    return undefined;
  }
  function readWord(c: string, index: number): number {
    let i = index;
    if (c === "\\" && state.quote !== "'") {
      const next = text[++i];
      if (next !== undefined && next !== "" && next !== "\n") {
        state.word += next;
        state.started = true;
      }
      return i;
    }
    state.started = true;
    if (c === state.quote) {
      state.quote = "";
      return i;
    }
    if (!state.quote && (c === "'" || c === '"')) {
      state.quote = c;
      return i;
    }
    if (state.quote !== "'" && (c === "`" || text.startsWith("$(", i))) {
      const start = i + (c === "`" ? 1 : 2);
      i = endOfExpansion(text, start, c === "`");
      state.nested.push(text.slice(start, i));
      state.word += "$()";
      return i;
    }
    state.word += c;
    return i;
  }
  return { state, readPrefix, readWord, flush };
}

export function* commands(text: string): Generator<Command> {
  const { state, readPrefix, readWord, flush } = tokenizer(text);
  for (let i = 0; i <= text.length; i++) {
    const c = text[i] ?? "\n";
    const prefix = readPrefix(c, i);
    if (prefix !== undefined) {
      i = prefix;
      continue;
    }
    if (!state.quote && /[\s;&|()]/u.test(c)) {
      flush();
      if (/[\n;&|()]/u.test(c)) {
        const double = (c === "|" || c === "&") && text[i + 1] === c;
        let body = "";
        if (double) i++;
        if (c === "\n" && state.delimiter) {
          const heredoc = readHeredoc(text, i, state.delimiter, state.expandBody);
          body = heredoc.body;
          i = heredoc.end;
          state.nested.push(...heredoc.nested);
          state.delimiter = "";
        }
        if (state.words.length || state.nested.length || body !== "")
          yield { words: state.words, nested: state.nested, body, pipe: c === "|" && !double };
        state.words = [];
        state.nested = [];
      }
      continue;
    }
    i = readWord(c, i);
  }
}

function endOfExpansion(text: string, start: number, tick: boolean) {
  let depth = 1,
    quote = "";
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && quote !== "'") {
      i++;
      continue;
    }
    if (tick) {
      if (c === "`") return i;
      continue;
    }
    if (c === quote) {
      quote = "";
      continue;
    }
    if (quote) continue;
    if (c === "'" || c === '"') quote = c;
    if (c === "(") depth++;
    if (c === ")" && --depth === 0) return i;
  }
  return text.length;
}

function readHeredoc(
  text: string,
  initialPosition: number,
  delimiter: string,
  expandBody: boolean,
) {
  let position = initialPosition;
  const start = position + 1;
  let end = position;
  let body = "";
  const nested: string[] = [];
  do {
    end = text.indexOf("\n", position + 1);
    if (end < 0) end = text.length;
    if (text.slice(position + 1, end).trimStart() === delimiter) {
      body = text.slice(start, position + 1);
      if (expandBody) nested.push(...bodyExpansions(body));
      position = end;
      break;
    }
    position = end;
  } while (end < text.length);
  return { body, end: position, nested };
}

function bodyExpansions(body: string) {
  const nested: string[] = [];
  for (let j = 0; j < body.length; j++) {
    if (body[j] === "\\") {
      j++;
      continue;
    }
    const tick = body[j] === "`";
    if (tick || body.startsWith("$(", j)) {
      const inner = j + (tick ? 1 : 2);
      j = endOfExpansion(body, inner, tick);
      nested.push(body.slice(inner, j));
    }
  }
  return nested;
}
