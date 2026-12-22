import { hasUserinfo } from "../shared/evidence-set.ts";

// posix.normalize turns https://user:password@host into https:/user:password@host,
// so accept any number of slashes after the scheme.
const schemePrefix = /(?<![a-z0-9+.-])([a-z0-9+.-]*):[\t\n\r]*[\\/]+/giu;
const authority = /[^/?#]*/uy;
const tokenRest = /\S*/uy;
const hostAndPort = /^(?:\[[^\]]*\]|[^:]*)(?::\d*)?$/u;
const jsonString = /"[^"\\]*(?:\\.[^"\\]*)*"/gu;

export const redactedUrl = "<redacted-url>";

/** Replace each URL that carries credentials, with the same test as hasUserinfo. */
export function redactUrls(text: string): string {
  if (!text.includes("@")) return text;
  let result = "";
  let copied = 0;
  for (const match of text.matchAll(schemePrefix)) {
    if (match.index < copied) continue;
    const start = match.index + match[0].length;
    authority.lastIndex = start;
    let host = authority.exec(text)?.[0] ?? "";
    // A space after a host and port starts prose. Anywhere else it can be part of a password.
    const space = host.indexOf(" ");
    if (space !== -1 && hostAndPort.test(host.slice(0, space))) host = host.slice(0, space);
    const at = host.lastIndexOf("@");
    if (at === -1) continue;
    if (!host.slice(0, at).includes(":") && !/(?:https?|ftps?)$/iu.test(match[1] ?? "")) continue;
    tokenRest.lastIndex = start + at + 1;
    tokenRest.exec(text);
    result += text.slice(copied, match.index) + redactedUrl;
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
