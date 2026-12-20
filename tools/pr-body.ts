import { readFile } from "node:fs/promises";

import { parseOptions, reportCliError, singleLine } from "./diagnostic.ts";
import { checkPrivacyFiles, termsFromEnvironment } from "./privacy.ts";

const sections = ["Summary", "Verification", "Performance", "AX impact", "Not verified"];
const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/u;
const fenceMarker = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const comment = /<!--[\s\S]*?(?:-->|$)/gu;

function cleanLine(raw: string, inComment: boolean): { line: string; inComment: boolean } {
  const input = inComment ? "<!--" + raw : raw;
  const lastComment = [...input.matchAll(comment)].at(-1)?.[0];
  return { line: input.replaceAll(comment, ""), inComment: lastComment?.endsWith("-->") === false };
}

function answeredSections(source: string): Set<string> {
  const answered = new Set<string>();
  let current = "";
  let fence = "";
  let inComment = false;
  for (const raw of source.split(/\r?\n/u)) {
    let line = raw;
    if (fence === "") ({ line, inComment } = cleanLine(raw, inComment));
    const [, marker = "", rest = ""] = fenceMarker.exec(line) ?? [];
    if (fence !== "") {
      if (marker.startsWith(fence) && rest.trim() === "") fence = "";
      else if (current !== "" && line.trim() !== "") answered.add(current);
    } else if (marker !== "") {
      fence = marker;
    } else {
      const [, level, title] = heading.exec(line) ?? [];
      if (level !== undefined && level.length <= 2) current = title ?? "";
      else if (level === undefined && current !== "" && line.trim() !== "") answered.add(current);
    }
  }
  return answered;
}

export function checkPrBody(pathname: string, source: string): string[] {
  const answered = answeredSections(source);
  return sections
    .filter((section) => !answered.has(section))
    .map(
      (section) =>
        `${pathname}: swarmready-check(pr-sections): Advisory: Missing or empty "## ${section}". Copy it from .github/pull_request_template.md and fill it in or write n/a: <reason>.`,
    );
}

if (import.meta.main) {
  const usage = "node tools/pr-body.ts --file <file>";
  try {
    const { values } = parseOptions(
      { args: process.argv.slice(2), options: { file: { type: "string" } } },
      usage,
    );
    const pathname = values.file;
    if (pathname === undefined || pathname === "") throw new Error(usage);
    const contents = await readFile(pathname);
    for (const advisory of checkPrBody(pathname, contents.toString("utf8"))) {
      console.error(singleLine(advisory));
    }
    const { terms } = await termsFromEnvironment();
    const errors = checkPrivacyFiles([{ pathname, contents }], terms);
    for (const error of errors) console.error(singleLine(error));
    process.exitCode = errors.length === 0 ? 0 : 1;
  } catch (error) {
    reportCliError("pr-body", error);
  }
}
