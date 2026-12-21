import { runHotspots } from "../hotspots/hotspots.ts";

export const schema = {
  name: "hotspots",
  description:
    "Report files edited repeatedly on the first-parent history of a local ref within a sliding window.",
  commands: [] as string[],
  flags: [
    "--ref REF",
    "--limit N",
    "--interval-hours H",
    "--min-touches N",
    "--blocking",
    "-h",
    "--help",
    "--json",
  ],
};

export const codes: ReadonlyMap<string, string> = new Map<string, string>();

export function run(args: string[]): Promise<unknown> {
  return Promise.resolve(runHotspots(args));
}
