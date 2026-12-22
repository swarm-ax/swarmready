import { runConfigRatchet } from "../config-ratchet/ratchet.ts";

export const schema = {
  name: "config-ratchet",
  description:
    "Report Oxlint policy that HEAD weakens relative to its merge base with --base, unless an added exception fragment approves the change.",
  commands: [] as string[],
  flags: ["--base REF", "--config REPO_RELATIVE_JSON", "-h", "--help", "--json"],
};

export const codes: ReadonlyMap<string, string> = new Map<string, string>();

export function run(args: string[]): Promise<unknown> {
  return Promise.resolve(runConfigRatchet(args));
}
