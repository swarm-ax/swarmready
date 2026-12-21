export type Loop = { kind: string; read: boolean; delay: boolean; discovered?: string | undefined };

export function loopDiscovery(
  loop: Loop | undefined,
  words: string[],
  nested: string[],
  state: { expanded: boolean; pipeline: boolean; safeChildrenPipeline: boolean },
): void {
  if (loop === undefined) return;
  while (["do", "then", "else", "{"].includes(words[0] ?? "")) words.shift();
  if (["for", "select"].includes(words[0] ?? "") && state.expanded) {
    const safe =
      nested.length === 1 && /^pgrep\s+(?:-P|--parent)\s+\$\$$/u.test(nested[0]?.trim() ?? "");
    if (!safe) loop.discovered = words[1];
  }
  if (words[0] === "while" && state.pipeline && !state.safeChildrenPipeline) {
    const readIndex = words.indexOf("read");
    if (readIndex > 0)
      loop.discovered = words.slice(readIndex + 1).find((word) => /^[a-zA-Z_]\w*$/u.test(word));
  }
}

export function loopVariables(discovered: Set<string>, loops: Loop[]): Set<string> {
  return new Set([
    ...discovered,
    ...loops.flatMap((loop) => (loop.discovered === undefined ? [] : [loop.discovered])),
  ]);
}
