import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import path from "node:path";

import { checkAuditDrift } from "./ci-plan.ts";
import { checkDesignCriteriaDoc } from "./design-criteria-doc.ts";
import { parseOptions, printReport, reportCliError, singleLine } from "./diagnostic.ts";
import { readMarkdown, resolveDocLink } from "./docs/markdown.ts";
import {
  checkWorktreeCaseProse,
  inspectWorktreeCases,
  isWorktreeCaseFragment,
  worktreeCaseCatalogPath,
  worktreeCaseLinkFix,
  worktreeCaseProblem,
} from "./docs/worktree-cases.ts";
import { gitFiles, repositoryRoot } from "./git.ts";
import { checkPrBody } from "./pr-body.ts";
import { syncPolicyData, syncPresets } from "./presets.ts";
import { checkPrivacyFiles, termsFromEnvironment } from "./privacy.ts";
import { readCatalog } from "./schema.ts";
import { checkPolicyCatalog } from "./schema/policy.ts";
import { checkTrackedPaths } from "./schema/privacy-paths.ts";

const usage = "node tools/check.ts [--full] [--json] [--pr-body <file>] [--pr-sections <file>]";
const categoryLimit = 10;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const { values } = parseOptions(
    {
      args,
      options: {
        full: { type: "boolean" },
        json: { type: "boolean" },
        "pr-body": { type: "string" },
        "pr-sections": { type: "string" },
      },
    },
    usage,
  );
  const bodyPath = values["pr-body"];
  const sectionsPath = values["pr-sections"];
  const body = bodyPath === undefined ? undefined : await readBody("pr-body", bodyPath);
  if (sectionsPath !== undefined) {
    const sections =
      sectionsPath === bodyPath && body !== undefined
        ? body
        : await readBody("pr-sections", sectionsPath);
    for (const advisory of checkPrBody(sections.pathname, sections.contents.toString("utf8"))) {
      console.error(singleLine(advisory));
    }
  }
  const root = repositoryRoot();
  const { errors, presets } = await readCatalog(root);
  const presetErrors =
    errors.length === 0
      ? [
          ...(await syncPresets(root, presets, false)),
          ...(await syncPolicyData(root, presets, false)),
        ]
      : [];
  const { errors: privacyErrors, skipped } = await checkRepositoryPrivacy(
    root,
    body === undefined ? [] : [body],
  );
  if (skipped)
    console.error("swarmready-check(privacy): private-term scan skipped (no terms file found).");
  const manifest = JSON.parse(
    await readFile(path.join(root, "packages/swarmready/package.json"), "utf8"),
  ) as { version: string };
  const documentationErrors = await checkDocumentation(root, manifest.version);
  const policyErrors = await checkPolicyCatalog(root);
  const auditErrors = checkAuditDrift(root);
  const categories = [
    errors,
    presetErrors,
    privacyErrors,
    documentationErrors,
    policyErrors,
    auditErrors,
  ];
  const count = categories.reduce((total, category) => total + category.length, 0);
  if (count === 0) {
    if (values.json === true) console.log(JSON.stringify({ check: "repository", severity: "ok" }));
    return;
  }

  const singleError = errors[0] ?? presetErrors[0] ?? documentationErrors[0] ?? auditErrors[0];
  if (count === 1 && singleError !== undefined && values.json !== true) {
    console.error(singleLine(singleError));
    process.exitCode = 1;
    return;
  }

  const details = categories.flatMap((category) =>
    (values.full === true ? category : category.slice(0, categoryLimit)).map(singleLine),
  );
  const truncated = count - details.length;
  const next = nextAction(truncated, count === presetErrors.length, bodyPath);
  printReport(
    {
      check: "repository",
      severity: "error",
      problem: `${count} problem(s)`,
      details,
      truncated,
      ...(next === undefined ? {} : { next }),
    },
    values.json === true,
  );
  process.exitCode = 1;
}

export async function checkRepositoryPrivacy(
  root: string,
  extraFiles: { pathname: string; contents: Buffer }[] = [],
): Promise<{ errors: string[]; skipped: boolean }> {
  const { terms, skipped } = await termsFromEnvironment();
  const trackedPaths = gitFiles(root);
  const files: { pathname: string; contents: Buffer }[] = [
    ...(await Promise.all(trackedPaths.map((pathname) => readTracked(root, pathname)))).filter(
      (file) => file !== undefined,
    ),
    ...extraFiles,
  ];
  return {
    errors: [...checkTrackedPaths(trackedPaths, terms), ...checkPrivacyFiles(files, terms)],
    skipped,
  };
}

async function readTracked(root: string, pathname: string) {
  const file = path.join(root, pathname);
  try {
    const contents = (await lstat(file)).isSymbolicLink()
      ? Buffer.from(await readlink(file))
      : await readFile(file);
    return { pathname, contents };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

async function checkDocumentation(root: string, version: string): Promise<string[]> {
  const docPaths = ((await readdir(path.join(root, "docs")).catch(ignoreMissing)) ?? [])
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`);
  docPaths.push("packages/swarmready/README.md");
  const files = await Promise.all(
    docPaths
      .sort()
      .map(async (pathname) => ({ pathname, contents: await readFile(path.join(root, pathname)) })),
  );
  const catalog = files.find(({ pathname }) => pathname === worktreeCaseCatalogPath);
  const source =
    catalog?.contents.toString("utf8") ??
    (await readFile(path.join(root, worktreeCaseCatalogPath), "utf8").catch(ignoreMissing));
  const errors = checkDocVersions(files, version);
  const criteriaSource = path.join(root, "packages/swarmready-tools/src/design-criteria/builtin");
  if (await lstat(criteriaSource).catch(ignoreMissing)) {
    errors.push(...(await checkDesignCriteriaDoc(root)));
  }
  const document = readMarkdown(source ?? "");
  const cases = inspectWorktreeCases(worktreeCaseCatalogPath, source ?? "", document);
  if (cases.anchors.size === 0) {
    const moved = await findMovedCatalogs(root);
    const problem = source === undefined ? "missing catalog" : "no WL- case blocks here";
    const fix =
      moved.length === 0
        ? "Restore a catalog with WL- case blocks here, or update worktreeCaseCatalogPath in tools/docs/worktree-cases.ts."
        : `Found WL- case blocks in ${moved.map((file) => JSON.stringify(file)).join(", ")}. Set worktreeCaseCatalogPath in tools/docs/worktree-cases.ts to the catalog's new path.`;
    const firstCaseError = cases.errors[0];
    if (moved.length === 0 && firstCaseError !== undefined) {
      errors.push(firstCaseError);
      return errors;
    }
    errors.push(worktreeCaseProblem(worktreeCaseCatalogPath, 1, `${problem}. ${fix}`));
    return errors;
  }
  return errors.concat(
    checkWorktreeCaseAnchors(worktreeCaseCatalogPath, source ?? "", document, cases),
  );
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

async function findMovedCatalogs(root: string): Promise<string[]> {
  const candidates = gitFiles(root, ["--cached", "--others", "--exclude-standard", "--deduplicate"])
    .filter((file) => /\.md$/iu.test(file) && file !== worktreeCaseCatalogPath)
    .sort();
  const moved: string[] = [];
  for (const file of candidates) {
    const source = (await readTracked(root, file))?.contents.toString("utf8");
    if (source?.includes('<a name="wl-') !== true || !source.includes(" WL-")) continue;
    if (inspectWorktreeCases(file, source, readMarkdown(source)).anchors.size !== 0)
      moved.push(file);
  }
  return moved;
}

export function checkWorktreeCaseAnchors(
  pathname: string,
  contents: string,
  document = readMarkdown(contents),
  cases = inspectWorktreeCases(pathname, contents, document),
): string[] {
  const linkErrors: string[] = [];
  const brokenCaseLinks = new Map<number, Set<string>>();
  for (const { value, line } of document.links) {
    const resolved = resolveDocLink(pathname, value);
    if (
      resolved?.target !== pathname ||
      resolved.fragment === undefined ||
      !isWorktreeCaseFragment(resolved.fragment)
    )
      continue;
    const fix = worktreeCaseLinkFix(resolved.fragment, cases.anchors);
    if (fix === undefined) continue;
    linkErrors.push(
      worktreeCaseProblem(pathname, line, `unknown anchor ${resolved.fragment}. ${fix}`),
    );
    const slugs = brokenCaseLinks.get(line) ?? new Set<string>();
    slugs.add(resolved.fragment.slice(3).toLowerCase());
    brokenCaseLinks.set(line, slugs);
  }
  return cases.errors.concat(
    checkWorktreeCaseProse(pathname, document, cases.ids, brokenCaseLinks),
    linkErrors,
  );
}

const semverPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

function parseVersion(version: string) {
  const match = semverPattern.exec(version);
  if (!match || (match[4]?.split(".").some((part) => /^0\d+$/u.test(part)) ?? false))
    return undefined;
  return {
    numbers: [BigInt(match[1] ?? "0"), BigInt(match[2] ?? "0"), BigInt(match[3] ?? "0")],
    pre: match[4]?.split("."),
  };
}

function compareVersions(
  a: NonNullable<ReturnType<typeof parseVersion>>,
  b: NonNullable<ReturnType<typeof parseVersion>>,
) {
  for (let i = 0; i < 3; i++) {
    if ((a.numbers[i] ?? 0n) !== (b.numbers[i] ?? 0n))
      return (a.numbers[i] ?? 0n) > (b.numbers[i] ?? 0n) ? 1 : -1;
  }
  return comparePrerelease(a.pre, b.pre);
}

function comparePrerelease(aPre: string[] | undefined, bPre: string[] | undefined) {
  if (!aPre || !bPre) return aPre ? -1 : bPre ? 1 : 0;
  for (let i = 0; i < Math.max(aPre.length, bPre.length); i++) {
    const left = aPre[i],
      right = bPre[i];
    if (left === undefined || right === undefined) return left === undefined ? -1 : 1;
    if (left === right) continue;
    const ln = /^\d+$/u.test(left),
      rn = /^\d+$/u.test(right);
    if (ln && rn) return BigInt(left) > BigInt(right) ? 1 : -1;
    if (ln !== rn) return ln ? -1 : 1;
    return left > right ? 1 : -1;
  }
  return 0;
}

export function checkDocVersions(
  files: { pathname: string; contents: Buffer }[],
  version: string,
): string[] {
  const current = parseVersion(version);
  if (!current)
    throw new Error(
      `Invalid package version ${version}; set a valid semantic version in packages/swarmready/package.json.`,
    );
  const errors: string[] = [];
  for (const { pathname, contents } of files) {
    if (!/^docs\/[^/]+\.md$/u.test(pathname) && pathname !== "packages/swarmready/README.md")
      continue;
    const lines = contents.toString("utf8").split(/\r?\n/u);
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(/@swarm-ax\/swarmready@([^\s`"'<>),;]+)/gu)) {
        const pin = match[1] ?? "";
        const parsed = parseVersion(pin);
        if (!parsed || compareVersions(parsed, current) > 0) {
          const problem = parsed
            ? `pin ${pin} exceeds package version ${version}`
            : `invalid pin ${pin}`;
          errors.push(
            `${pathname}:${index + 1}: swarmready-check(doc-version): ${problem}; use a valid version at or below ${version}.`,
          );
        }
      }
    }
  }
  return errors;
}

async function readBody(option: "pr-body" | "pr-sections", pathname: string) {
  if (pathname === "") throw new Error(`Empty path for --${option}. Usage: ${usage}`);
  try {
    return { pathname, contents: await readFile(pathname) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Missing file for --${option}: ${pathname}. Usage: ${usage}`);
    }
    throw error;
  }
}

function nextAction(truncated: number, onlyPresets: boolean, bodyPath: string | undefined) {
  if (truncated === 0) return onlyPresets ? "pnpm presets:generate" : undefined;
  if (bodyPath === undefined) return "node tools/check.ts --full";
  if (/[\r\n]/u.test(bodyPath)) return undefined;
  const quoted = bodyPath.replaceAll("'", "'\"'\"'");
  return `node tools/check.ts --full --pr-body='${quoted}'`;
}

if (import.meta.main) {
  await main().catch((error: unknown) => reportCliError("repository", error));
}
