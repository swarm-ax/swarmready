import { runTokenAudit } from "../token-audit/run.ts";

export const schema = {
  name: "token-audit",
  description:
    "Audit local Claude, Antigravity, and Codex token usage counts without reading prompts or credentials.",
  commands: [] as string[],
  flags: [
    "--since-hours N",
    "--provider NAME",
    "--root PROVIDER=DIR",
    "--path-match TEXT",
    "--cache-read-weight W",
    "--prs N",
    "--subagents N",
    "--compare FILE.json",
    "--out FILE.json",
    "--top N",
    "-h",
    "--help",
    "--json",
  ],
};

export const codes: ReadonlyMap<string, string> = new Map<string, string>();

export function run(args: string[]): Promise<unknown> {
  return Promise.resolve(runTokenAudit(args));
}
