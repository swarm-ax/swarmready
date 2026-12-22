import { hasUserinfo } from "../shared/evidence-set.ts";

const tokenRest = /\S*/uy;
const jsonString = /"[^"\\]*(?:\\.[^"\\]*)*"/gu;

export const redactedUrl = "<redacted-url>";

function isSchemeChar(char: string): boolean {
  return (
    (char >= "a" && char <= "z") ||
    (char >= "A" && char <= "Z") ||
    (char >= "0" && char <= "9") ||
    // U+017F (long s) matches "s" when case is ignored, as in hasUserinfo.
    char === "\u017f" ||
    char === "+" ||
    char === "." ||
    char === "-"
  );
}

function isWebScheme(text: string, start: number, colon: number): boolean {
  return /(?:https?|ftps?)$/iu.test(text.slice(Math.max(start, colon - 5), colon));
}

/**
 * Replace each URL that carries credentials, with the same test as hasUserinfo.
 *
 * One pass, linear in the input: URL starts only move forward, and URLs that
 * share an authority end (many "a:\" in a row) share one scan of it.
 */
export function redactUrls(text: string): string {
  if (!text.includes("@")) return text;
  let result = "";
  let copied = 0;
  // Authority end: the next "/", "?" or "#".
  let end = -1;
  // In that authority: the last "@" and the last ":" before it.
  let lastAt = -1;
  let lastColon = -1;

  for (let colon = text.indexOf(":"); colon !== -1; colon = text.indexOf(":", colon + 1)) {
    // posix.normalize turns https://user:password@host into https:/user:password@host,
    // so accept any number of slashes, after optional control characters.
    let start = colon + 1;
    while (start < text.length && text.charAt(start) < " ") start++;
    const slashes = start;
    while (text[start] === "/" || text[start] === "\\") start++;
    if (start === slashes) continue;
    let scheme = colon;
    while (scheme > 0 && isSchemeChar(text.charAt(scheme - 1))) scheme--;
    if (scheme < copied) continue;

    if (start > end) {
      lastAt = -1;
      lastColon = -1;
      let seenColon = -1;
      for (end = start; end < text.length; end++) {
        const char = text[end];
        if (char === "/" || char === "?" || char === "#") break;
        if (char === ":") seenColon = end;
        else if (char === "@") {
          lastAt = end;
          lastColon = seenColon;
        }
      }
    }
    if (lastAt < start) continue;

    // Fail closed on any ":" before "@": WHATWG URL parsing keeps spaces in userinfo,
    // so a port or a prose label cannot be told apart from part of a password.
    let at = lastAt;
    if (lastColon < start) {
      // A user name alone is secret only for HTTP and FTP, and only before any space.
      if (!isWebScheme(text, scheme, colon)) continue;
      // No later URL starts before this "@" (it would need a ":"), so this stays linear.
      at = -1;
      for (let index = start; index <= lastAt && text[index] !== " "; index++) {
        if (text[index] === "@") at = index;
      }
      if (at === -1) continue;
    }

    tokenRest.lastIndex = at + 1;
    tokenRest.exec(text);
    result += text.slice(copied, scheme) + redactedUrl;
    copied = tokenRest.lastIndex;
  }
  return result + text.slice(copied);
}

function redactLiteral(literal: string): string {
  let value: unknown;
  try {
    value = JSON.parse(literal);
  } catch {
    return redactUrls(literal);
  }
  if (typeof value !== "string") return literal;
  const redacted = redactUrls(value);
  return redacted === value ? literal : JSON.stringify(redacted);
}

/** Redact inside each JSON string, so an "@" in one value never affects another. */
export function redactJson(text: string): string {
  if (!text.includes("@")) return text;
  return text.replaceAll(jsonString, (literal: string) => redactLiteral(literal));
}

function escape(char: string): string {
  return "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0");
}

/**
 * Format text whose untrusted values are all JSON strings as one printable line.
 * JSON leaves DEL, C1 controls, U+2028 and U+2029 raw; the escapes keep it valid JSON.
 */
export function jsonLine(text: string): string {
  const line = redactJson(text).replaceAll(/[\p{Cc}\u2028\u2029]/gu, escape);
  // A URL in one string and an "@" in a later one look like userinfo to the line sanitizer.
  // Credentials are already gone, so hide the scheme with an equivalent JSON escape.
  return hasUserinfo(line) ? line.replaceAll("://", ":\\/\\/") : line;
}

/** Format an error message as one line. Whitespace collapses and other controls are escaped. */
export function errorLine(message: string): string {
  return redactJson(message)
    .replaceAll(/(?!\s)\p{Cc}/gu, escape)
    .replaceAll(/\s+/gu, " ");
}
