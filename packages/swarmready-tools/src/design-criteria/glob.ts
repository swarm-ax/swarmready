function matchesSegment(pattern: string[], segment: string[]): boolean {
  let token = 0;
  let offset = 0;
  let star = -1;
  let consumed = 0;
  while (offset < segment.length) {
    if (pattern[token] === "*") {
      star = token++;
      consumed = offset;
    } else if (pattern[token] === "?" || pattern[token] === segment[offset]) {
      token++;
      offset++;
    } else if (star >= 0) {
      token = star + 1;
      offset = ++consumed;
    } else {
      return false;
    }
  }
  while (pattern[token] === "*") token++;
  return token === pattern.length;
}

// A whole ** segment consumes zero or more segments. Updating one row of
// reachable prefixes avoids exponential backtracking across multiple **s.
export function matchesGlob(pattern: string, path: string): boolean {
  if (pattern.startsWith("/") !== path.startsWith("/")) return false;
  const segments = path.split("/").map((segment) => Array.from(segment));
  const reachable = Array<boolean>(segments.length + 1).fill(false);
  reachable[0] = true;
  for (const part of pattern.split("/")) {
    if (part === "**") {
      for (let i = 1; i <= segments.length; i++) reachable[i] ||= reachable[i - 1] === true;
    } else {
      const tokens = Array.from(part);
      for (let i = segments.length; i > 0; i--)
        reachable[i] = reachable[i - 1] === true && matchesSegment(tokens, segments[i - 1] ?? []);
      reachable[0] = false;
    }
  }
  return reachable[segments.length] === true;
}
