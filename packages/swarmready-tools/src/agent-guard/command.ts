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

import { basename } from "node:path";

import { loopDiscovery, loopVariables, type Loop } from "./loop-discovery.ts";
import { commands, type Command } from "./shell.ts";

type Verdict = "allow" | "process" | "poll";
const wrappers = new Set([
  "command",
  "builtin",
  "env",
  "sudo",
  "exec",
  "xargs",
  "nohup",
  "nice",
  "timeout",
  "setsid",
  "stdbuf",
  "ionice",
  "doas",
  "busybox",
]);

const wrapperValueOptions = new Map([
  ["timeout", new Set(["-s", "--signal", "-k", "--kill-after"])],
  ["sudo", new Set(["-u", "--user", "-g", "--group", "-C", "-D", "-R"])],
  ["env", new Set(["-u", "--unset", "-C", "--chdir"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["xargs", new Set(["-I", "-P", "-L", "-n", "-d", "-s", "-a", "--arg-file"])],
  ["stdbuf", new Set(["-i", "-o", "-e", "--input", "--output", "--error"])],
  [
    "ionice",
    new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"]),
  ],
  ["doas", new Set(["-u", "-C"])],
]);

function isCommandPrefix(word: string): boolean {
  return (
    /^[a-zA-Z_]\w*=/u.test(word) || ["if", "then", "elif", "else", "!", "{", "time"].includes(word)
  );
}

function executable(words: string[]) {
  let index = 0;
  let bounded = false;
  let fromStdin = false;
  while (index < words.length) {
    const name = basename(words[index] ?? "");
    if (isCommandPrefix(words[index] ?? "")) {
      index++;
      continue;
    }
    if (!wrappers.has(name)) break;
    fromStdin = name === "xargs" || fromStdin;
    index++;
    while (words[index]?.startsWith("-") === true) {
      const option = words[index++] ?? "";
      if (option === "--") break;
      if (name === "command" && /^-p*[vV]/u.test(option))
        return { name: "", args: [], bounded, fromStdin };
      if (wrapperValueOptions.get(name)?.has(option) === true) index++;
    }
    if (name === "timeout") {
      const duration = durationSeconds(words[index++] ?? "");
      bounded = isPositiveDuration(duration) || bounded;
    }
  }
  return { name: basename(words[index] ?? ""), args: words.slice(index + 1), bounded, fromStdin };
}

function githubApi(args: string[]) {
  if (args.some((a) => /^\/?rate_limit\/?$/u.test(a))) return "other";
  const method = args.join(" ").match(/(?:^| )(?:-X ?|--method[= ])(\w+)/u)?.[1];
  if (method !== undefined && method !== "")
    return /^(GET|HEAD)$/iu.test(method) ? "read" : "other";
  if (args.includes("graphql")) return args.some((a) => /\bmutation\b/u.test(a)) ? "other" : "read";
  return args.some((a) => /^(?:-[fF]|--(?:raw-field|field|input)(?:=|$))/u.test(a))
    ? "other"
    : "read";
}

function github(args: string[]) {
  let i = 0;
  while (args[i]?.startsWith("-") === true)
    i += ["-R", "--repo", "--hostname"].includes(args[i] ?? "") ? 2 : 1;
  const [group, action, ...flags] = args.slice(i);
  if (
    (group === "run" && action === "watch") ||
    (group === "pr" && action === "checks" && flags.some((f) => /^--watch(?:=true)?$/u.test(f)))
  )
    return "watch";
  if (group === "api") return githubApi(args);
  return ["view", "list", "checks", "status", "diff"].includes(action ?? "") ||
    ["search", "status"].includes(group ?? "")
    ? "read"
    : "other";
}

function watchCommand(args: string[]) {
  let i = 0;
  while (args[i]?.startsWith("-") === true) {
    const option = args[i++];
    if (option === "--") break;
    if (option === "-n" || option === "--interval") i++;
  }
  return args.slice(i).join(" ");
}

function isPositiveDuration(seconds: number): boolean {
  return Number.isFinite(seconds) && seconds > 0;
}

function durationSeconds(value: string) {
  const match = /^((?:\d+(?:\.\d*)?|\.\d+))([smhd]?)$/u.exec(value);
  const factor = match?.[2];
  return (
    Number(match?.[1]) * (factor === "d" ? 86400 : factor === "h" ? 3600 : factor === "m" ? 60 : 1)
  );
}

function ownChildren(args: string[]): boolean {
  return args.length === 2 && ["-P", "--parent"].includes(args[0] ?? "") && args[1] === "$$";
}

function ownGroup(args: string[], nested: string[]): boolean {
  const operands = [...args];
  if (operands[0] === "-s" || operands[0] === "-n") operands.splice(0, 2);
  else if (/^-(?:[A-Za-z]+|[0-9]+)$/u.test(operands[0] ?? "")) operands.shift();
  if (operands[0] === "--") operands.shift();
  if (operands.length !== 1) return false;
  if (operands[0] === "0" || operands[0] === "-$$") return nested.length === 0;
  return (
    operands[0] === "-$()" &&
    nested.length === 1 &&
    /^ps\s+-o\s+pgid=\s+(?:-p\s+)?\$[A-Za-z_]\w*$/u.test(nested[0]?.trim() ?? "")
  );
}

function scopedSignal(name: string, args: string[], nested: string[], safeInput: boolean): boolean {
  if (name === "pkill") return ownChildren(args);
  if (name !== "kill") return false;
  const operands = [...args];
  if (operands[0] === "-s" || operands[0] === "-n") {
    if (!/^(?:[A-Za-z]+|[0-9]+)$/u.test(operands[1] ?? "")) return false;
    operands.splice(0, 2);
  } else if (/^-(?:[A-Za-z]+|[0-9]+)$/u.test(operands[0] ?? "")) operands.shift();
  if (operands[0] === "--") operands.shift();
  return (
    ownGroup(args, nested) ||
    (safeInput && operands.length === 0 && nested.length === 0) ||
    (operands.length === 1 &&
      operands[0] === "$()" &&
      nested.length === 1 &&
      /^pgrep\s+(?:-P|--parent)\s+\$\$$/u.test(nested[0]?.trim() ?? ""))
  );
}

function boundedReadLoop(script: string): boolean {
  return /^\s*while\s+\[\s*\$([A-Za-z_]\w*)\s+-lt\s+(?:0|[1-9]\d{0,2})\s*\]\s*;\s*do\s+gh\s+pr\s+view\s+\d+\s*;\s*\1=\$\(\(\s*\1\s*\+\s*1\s*\)\)\s*;\s*done\s*;?\s*$/u.test(
    script,
  );
}

function isProcess(
  name: string,
  args: string[],
  expanded: boolean,
  context: { pipeline: boolean; discovered: Set<string> },
) {
  if (
    ["pkill", "killall", "killall5", "skill"].includes(name) &&
    !["--help", "--version"].includes(args[0] ?? "")
  )
    return true;
  if (name === "fuser" && args.some((a) => a === "--kill" || /^-[^-]*k/u.test(a))) return true;
  if (
    name !== "kill" ||
    args[0] === "-0" ||
    args[0] === "-l" ||
    ((args[0] === "-s" || args[0] === "-n") && args[1] === "0")
  )
    return false;
  return (
    context.pipeline ||
    expanded ||
    args.some((arg, i) => {
      if (arg === "0" || arg === "-1") {
        if (args[i - 1] === "-s" || args[i - 1] === "-n") return false;
        return i !== 0 || args.length === 1 || arg === "0";
      }
      const variable = /^\$\{?(\w+)/u.exec(arg)?.[1];
      return variable !== undefined && context.discovered.has(variable);
    })
  );
}

function updateDiscovery(
  words: string[],
  name: string,
  expanded: boolean,
  discovered: Set<string>,
): boolean {
  const assigned = /^([a-zA-Z_]\w*)=/u.exec(words[0] ?? "")?.[1];
  if (assigned !== undefined && name === "") {
    if (expanded) discovered.add(assigned);
    else discovered.delete(assigned);
  }
  return ["pgrep", "ps", "lsof", "pidof", "fuser"].includes(name);
}

function prepare(words: string[], loops: Loop[], inherited: Loop[]): void {
  if (words[0] === "done" && loops.length > inherited.length) loops.pop();
  while (["do", "then", "else", "{"].includes(words[0] ?? "")) words.shift();
  if (["while", "until", "for", "select"].includes(words[0] ?? "")) {
    const kind = words.shift() ?? "";
    const { name } = executable(words);
    loops.push({
      kind: name === "read" ? "input" : kind === "select" ? "for" : kind,
      read: false,
      delay: false,
    });
    if (kind === "for" || kind === "select") words.length = 0;
  }
}

function sshCommand(args: string[]): string {
  let index = 0;
  while (args[index]?.startsWith("-") === true) {
    const option = args[index++];
    if (option === "--") break;
    if (/^-[BbCcDEeFIiJLlmOoPpQRSWw]$/u.test(option ?? "")) index++;
  }
  return args.slice(index + 1).join(" ");
}

const shellNames = new Set(["sh", "bash", "dash", "zsh", "ksh"]);

function nestedCommand(name: string, args: string[], body: string): string {
  if (name === "eval") return args.join(" ");
  if (name === "trap") return args[0] === "--" ? (args[1] ?? "") : (args[0] ?? "");
  if (name === "ssh") return sshCommand(args);
  if (!shellNames.has(name)) return "";
  const option = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/u.test(arg));
  return option < 0 ? body : (args[option + 1] ?? "");
}

export function guardDetail(
  text: string,
  pollAllowed = false,
): { verdict: Verdict; segment: string } {
  if (boundedReadLoop(text)) return { verdict: "allow", segment: "" };
  let verdict: Verdict = "allow";
  let segment = "";
  function scan(
    script: string,
    state: { inherited: Loop[]; depth: number; piped?: boolean; bounded?: boolean },
  ): boolean {
    const { inherited, depth, piped = false, bounded: outerBound = false } = state;
    if (depth > 32) return false;
    const loops = [...inherited];
    const discovered = new Set<string>();

    let pipeline = piped;
    let discovery = false;
    let safeChildrenPipeline = false;
    function recurse(name: string, args: string[], body: string, bounded: boolean): boolean {
      const inner = name === "watch" ? watchCommand(args) : nestedCommand(name, args, body);
      if (inner === "") return false;
      return scan(inner, {
        inherited:
          name === "watch" ? [...loops, { kind: "watch", read: false, delay: false }] : loops,
        depth: depth + 1,
        piped: pipeline,
        bounded,
      });
    }
    function checkPolling(name: string, args: string[], bounded: boolean, original: string): void {
      const previous = verdict;
      if (pollAllowed || verdict === "process") return;
      const operation = name === "gh" ? github(args) : "other";
      if (operation === "watch" && !bounded) verdict = "poll";
      for (const loop of loops) {
        loop.read ||= operation === "read" || operation === "watch";
        loop.delay ||= name === "sleep" && durationSeconds(args[0] ?? "") >= 5;
        if (loop.read && loop.kind !== "input" && (loop.kind !== "for" || loop.delay))
          verdict = "poll";
      }
      if (previous === "allow" && verdict === "poll") segment = original;
    }
    function visit({ words, nested, pipe, body }: Command) {
      const loopWords = [...words];
      prepare(words, loops, inherited);
      const original = words.join(" ");
      let expanded = false;
      for (const inner of nested)
        expanded =
          scan(inner, { inherited: loops, depth: depth + 1, bounded: outerBound }) || expanded;
      loopDiscovery(loops.at(-1), loopWords, nested, { expanded, pipeline, safeChildrenPipeline });
      const { name, args, bounded, fromStdin } = executable(words);
      const found = updateDiscovery(words, name, expanded, discovered);
      discovery ||= found || expanded;
      if (
        !scopedSignal(name, args, nested, fromStdin && safeChildrenPipeline) &&
        isProcess(name, args, expanded && args.some((arg) => arg.includes("$()")), {
          pipeline: pipeline && fromStdin,
          discovered: loopVariables(discovered, loops),
        })
      ) {
        verdict = "process";
        segment = original;
        return false;
      }
      const nestedSource = recurse(name, args, body, bounded || outerBound);
      const source = found || expanded || nestedSource;
      discovery ||= nestedSource;
      safeChildrenPipeline = pipe && name === "pgrep" && ownChildren(args);
      pipeline = pipe && (pipeline || source);
      checkPolling(name, args, bounded || outerBound, original);
      return true;
    }
    for (const command of commands(script)) if (!visit(command)) return false;
    return discovery;
  }
  scan(text, { inherited: [], depth: 0 });
  return { verdict, segment };
}

export function guard(text: string, pollAllowed = false): Verdict {
  return guardDetail(text, pollAllowed).verdict;
}
