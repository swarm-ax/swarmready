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

/** Whether text[start, colon) is "[...]" with only hex digits and ":" inside. */
function isIpv6Literal(text: string, start: number, colon: number): boolean {
  if (text[start] !== "[" || colon <= start + 2 || text[colon - 1] !== "]") return false;
  for (let index = start + 1; index < colon - 1; index++) {
    if (!/[0-9a-f:]/iu.test(text.charAt(index))) return false;
  }
  return true;
}

function isDigits(text: string, from: number, to: number): boolean {
  for (let index = from; index < to; index++) {
    if (text.charAt(index) < "0" || text.charAt(index) > "9") return false;
  }
  return true;
}

function indexOrEnd(text: string, char: string, from: number): number {
  const index = text.indexOf(char, from);
  return index === -1 ? text.length : index;
}

/**
 * Replace each URL that carries credentials, with the same test as hasUserinfo.
 *
 * One pass, linear in the input: URL starts only move forward, and every cached
 * position below is searched again only after a URL start has passed it. URLs
 * that share an authority end (many "a:\" in a row) share one scan of it.
 */
export function redactUrls(text: string): string {
  if (!text.includes("@")) return text;
  let result = "";
  let copied = 0;
  // Authority end: the next "/", "?" or "#".
  let end = -1;
  // In that authority: the last "@", the last ":" before it, and the last "@" not after a space.
  let lastAt = -1;
  let lastColon = -1;
  let attachedAt = -1;
  // The next ":" and space.
  let nextColon = -1;
  let space = -1;
  // The last "@" and ":" before that space or the authority end, whichever is first.
  let headEnd = -1;
  let headAt = -1;
  let headColon = -1;
  // Whether only digits follow the ":" at portColon, up to that space.
  let portColon = -1;
  let digits = false;
  // Whether only spaces separate the space at spacedFrom from the "@" at spacedTo.
  let spacedFrom = -1;
  let spacedTo = -1;
  let spaced = false;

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
      attachedAt = -1;
      let seenColon = -1;
      for (end = start; end < text.length; end++) {
        const char = text[end];
        if (char === "/" || char === "?" || char === "#") break;
        if (char === ":") seenColon = end;
        else if (char === "@") {
          lastAt = end;
          lastColon = seenColon;
          if (text[end - 1] !== " ") attachedAt = end;
        }
      }
    }
    if (lastAt < start) continue;
    if (nextColon < start) nextColon = indexOrEnd(text, ":", start);
    if (space < start) space = indexOrEnd(text, " ", start);
    if (headEnd !== Math.min(space, end)) {
      headEnd = Math.min(space, end);
      headAt = -1;
      headColon = -1;
      for (let index = start; index < headEnd; index++) {
        if (text[index] === "@") headAt = index;
        else if (text[index] === ":") headColon = index;
      }
    }

    // A space can be part of a password, or start prose such as "for @scope/pkg".
    // Fail closed: a ":" with a later "@" attached to a word, with no path between,
    // reads as a credential even if it is really a port and an email address.
    let at = lastAt;
    if (space < lastAt) {
      let port = false;
      if (nextColon < space) {
        if (portColon !== headColon) {
          portColon = headColon;
          digits = isDigits(text, headColon + 1, space);
        }
        port = digits && (nextColon === headColon || isIpv6Literal(text, start, headColon));
      }
      if (lastColon <= space) {
        if (spacedFrom !== space || spacedTo !== lastAt) {
          spacedFrom = space;
          spacedTo = lastAt;
          let index = space;
          while (index < lastAt && text[index] === " ") index++;
          spaced = index === lastAt;
        }
        // Redact through lastAt when only spaces precede it, or when a "user:password@"
        // comes before the space, so the rest of a password with "@" never stays.
        if (!spaced && (headAt < start || nextColon >= headAt)) {
          at = headAt;
          if (nextColon < space) {
            // Without a port or an earlier "@", the text after ":" can only be a password.
            if (attachedAt > space) at = attachedAt;
            else if (!port && headAt < start) at = lastAt;
          }
        }
      } else if (headAt < start && text[lastColon + 1] === " " && (nextColon >= space || port)) {
        // A host or host and port, then a prose label such as "contact: ".
        continue;
      }
    }
    if (at < start) continue;
    // Without a space-spanning match, a user name alone is secret only for HTTP and FTP.
    if (nextColon >= at && !isWebScheme(text, scheme, colon)) continue;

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
