import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { boundedAuditPins } from "./ci-plan.ts";
import { runCommand } from "./git.ts";
import { syncPolicyData, syncPresets } from "./presets.ts";

await test("CLI resolves the repository root from its own location", async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "swarmready-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("./check.ts", import.meta.url));
  const terms = path.join(cwd, "terms.txt");
  await writeFile(terms, "");
  const result = spawnSync(process.execPath, [cli], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, SWARMREADY_PRIVATE_TERMS_FILE: terms },
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.stdout + result.stderr, "");

  const absent = spawnSync(process.execPath, [cli], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd, SWARMREADY_PRIVATE_TERMS_FILE: "" },
  });
  assert.equal(absent.status, 0);
  assert.equal(absent.stdout, "");
  assert.equal(
    absent.stderr,
    "swarmready-check(privacy): private-term scan skipped (no terms file found).\n",
  );
});

await test("CLI caps findings and supports full and JSON output", async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "swarmready-pr-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("./check.ts", import.meta.url));
  const body = path.join(cwd, "a 'quoted' draft.md");
  const terms = path.join(cwd, "terms.txt");
  await writeFile(terms, "");
  const options = {
    encoding: "utf8",
    env: { ...process.env, SWARMREADY_PRIVATE_TERMS_FILE: terms },
  } as const;
  await writeFile(body, "Issue body with no PR sections.\n");
  const issue = spawnSync(process.execPath, [cli, "--pr-body", body], options);
  assert.equal(issue.status, 0, issue.stderr);
  assert.equal(issue.stdout + issue.stderr, "");

  const advisory = spawnSync(
    process.execPath,
    [cli, "--pr-body", body, "--pr-sections", body],
    options,
  );
  assert.equal(advisory.status, 0, advisory.stderr);
  assert.equal(advisory.stdout, "");
  assert.equal(advisory.stderr.trimEnd().split("\n").length, 5);
  assert.match(advisory.stderr, /Missing or empty "## Summary"/u);

  const fixture = [192, 168, 1, 12].join(".");
  await writeFile(body, `${fixture}\n`.repeat(13));
  const compact = spawnSync(process.execPath, [cli, "--pr-body", body], options);
  assert.equal(compact.status, 1);
  assert.equal(compact.stdout, "");
  assert.equal(compact.stderr.match(/private IPv4 address/gu)?.length, 10);
  assert.match(compact.stderr, /… 3 more \(rerun with --full\)/u);
  assert.match(
    compact.stderr.trimEnd().split("\n").at(-1) ?? "",
    /^Next: node tools\/check.ts --full/u,
  );
  const json = spawnSync(process.execPath, [cli, "--pr-body", body, "--json"], options);
  assert.equal(json.status, 1);
  const capped: unknown = JSON.parse(json.stdout);
  assert.ok(capped !== null && typeof capped === "object" && "details" in capped);
  assert.ok(Array.isArray(capped.details));
  assert.equal(capped.details.length, 10);
  assert.ok("truncated" in capped);
  assert.equal(capped.truncated, 3);
  const full = spawnSync(process.execPath, [cli, "--pr-body", body, "--full", "--json"], options);
  assert.equal(full.status, 1);
  assert.equal(full.stderr, "");
  const report: unknown = JSON.parse(full.stdout);
  assert.ok(report !== null && typeof report === "object" && "details" in report);
  assert.ok(Array.isArray(report.details));
  assert.equal(report.details.length, 13);
  assert.ok("truncated" in report);
  assert.equal(report.truncated, 0);
  assert.ok(!("next" in report));

  for (const args of [["--invalid"], ["--pr-body", "missing.md"]]) {
    const invalid = spawnSync(process.execPath, [cli, ...args], options);
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stderr.trim().split("\n").length, 1);
    assert.ok(invalid.stderr.includes(args.at(-1) ?? ""));
    assert.match(invalid.stderr, /Usage: node tools\/check.ts/u);
    assert.doesNotMatch(invalid.stderr, /TypeError/u);
  }
});

await test("CLI reports duplicate case anchors, cross-document targets, and a moved catalog", async (t) => {
  const repo = await mkdtemp(path.join(os.tmpdir(), "swarmready-cases-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await cp(new URL(".", import.meta.url), path.join(repo, "tools"), { recursive: true });
  for (const file of boundedAuditPins.keys()) {
    if (file.startsWith("tools/")) continue;
    const destination = path.join(repo, file);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(new URL(`../${file}`, import.meta.url), destination);
  }
  await symlink(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    path.join(repo, "node_modules"),
    "junction",
  );
  for (const dir of ["docs", "rules", "research/nested", "packages/swarmready/src/policy"])
    await mkdir(path.join(repo, dir), { recursive: true });
  await writeFile(path.join(repo, "packages/swarmready/package.json"), '{"version":"1.0.0"}');
  await writeFile(path.join(repo, "packages/swarmready/README.md"), "");
  await writeFile(path.join(repo, "package.json"), '{"type":"module"}');
  const pluginSource = "packages/swarmready/src/rule-id.ts";
  await cp(new URL(`../${pluginSource}`, import.meta.url), path.join(repo, pluginSource));
  await syncPresets(repo, [], true);
  await syncPolicyData(repo, [], true);
  const terms = path.join(repo, "terms.txt");
  await writeFile(terms, "");
  const git = (...args: string[]) => {
    const result = runCommand("git", args, repo);
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  const catalog = "docs/worktree-lifecycle-cases.md";
  const caseBlock = '<a name="wl-example"></a>\n\n### WL-example Title\n\n';
  const check = () =>
    spawnSync(process.execPath, ["tools/check.ts"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, SWARMREADY_PRIVATE_TERMS_FILE: terms },
    });

  const lintLinks = () =>
    spawnSync(process.execPath, ["tools/lint-checks/docs-links.ts"], {
      cwd: repo,
      encoding: "utf8",
    });

  await t.test("rejects a stale audit pin through the repository check", async () => {
    const pinned = path.join(repo, "tools/schema/oxlint.ts");
    const original = await readFile(pinned, "utf8");
    await writeFile(path.join(repo, catalog), caseBlock);
    await writeFile(pinned, original + "\n// Change a pinned input.\n");
    try {
      const drift = check();
      assert.equal(drift.status, 1, drift.stderr + drift.stdout);
      assert.match(drift.stderr, /tools\/schema\/oxlint\.ts:1: swarmready-check\(audit-drift\)/u);
      assert.match(drift.stderr, /tools\/ci-plan\.ts/u);
    } finally {
      await writeFile(pinned, original);
    }
  });

  await t.test("rejects a duplicate anchor through the CLI", async () => {
    await writeFile(path.join(repo, catalog), caseBlock.repeat(2));
    git("add", catalog);
    const duplicate = check();
    assert.equal(duplicate.status, 1, duplicate.stderr + duplicate.stdout);
    assert.match(
      duplicate.stderr,
      /swarmready-check\(worktree-case\): duplicate anchor wl-example/u,
    );
    await writeFile(path.join(repo, catalog), caseBlock);
    const single = check();
    assert.equal(single.status, 0, single.stderr);
    assert.equal(single.stdout + single.stderr, "");
  });

  await t.test("reports a broken internal case link through check only", async () => {
    await writeFile(path.join(repo, catalog), caseBlock + "[broken](#wl-missing)\n");
    const repository = check();
    assert.equal(repository.status, 1, repository.stderr + repository.stdout);
    assert.match(repository.stderr, /unknown anchor wl-missing/u);
    assert.equal(repository.stderr.trim().split("\n").length, 1);
    const lint = lintLinks();
    assert.equal(lint.status, 0, lint.stderr + lint.stdout);
    assert.equal(lint.stderr + lint.stdout, "");
    await writeFile(path.join(repo, catalog), caseBlock);
  });

  await t.test(
    "reports cross-document fragments once and resolves them from the linking file",
    async () => {
      const catalogLink = "../../docs/worktree-lifecycle-cases.md";
      await mkdir(path.join(repo, "research/docs"));
      await writeFile(
        path.join(repo, "research/docs/worktree-lifecycle-cases.md"),
        '# Other page\n\n<a name="WL-example"></a>\n',
      );
      const guide = "research/nested/guide.md";
      await writeFile(
        path.join(repo, guide),
        [
          "[valid](<" + catalogLink + '#wl-example> "title")',
          "[wrong-case](<" + catalogLink + "#WL-example>)",
          "[broken]: " + catalogLink + "#wl-missing",
          "[same basename](../docs/worktree-lifecycle-cases.md#WL-example)",
          "",
        ].join("\n"),
      );
      git("add", "research");
      const regular = check();
      assert.equal(regular.status, 0, regular.stderr + regular.stdout);
      assert.equal(regular.stderr + regular.stdout, "");
      const links = lintLinks();
      assert.equal(links.status, 1, links.stderr + links.stdout);
      assert.deepEqual(
        (links.stderr + regular.stderr)
          .trim()
          .split("\n")
          .map((line) => line.split(":").slice(0, 2))
          .sort((left, right) => Number(left[1]) - Number(right[1])),
        [
          [guide, "2"],
          [guide, "3"],
        ],
      );
      assert.match(links.stderr, /use (?:the explicit anchor )?#wl-example\b/iu);
      const missing = links.stderr.split("\n").find((line) => line.startsWith(guide + ":3:"));
      assert.match(missing ?? "", /<a name="wl-missing"><\/a>/u);
    },
  );

  await t.test(
    "names moved case catalogs whether the configured path is missing, empty, or a stub",
    async () => {
      await rename(path.join(repo, catalog), path.join(repo, "docs/renamed.md"));
      await writeFile(path.join(repo, "docs/another.md"), caseBlock);
      for (const stub of [undefined, "", "# Catalog moved\n\n[New path](renamed.md).\n"]) {
        if (stub !== undefined) await writeFile(path.join(repo, catalog), stub);
        const missing = check();
        assert.equal(missing.status, 1, missing.stderr + missing.stdout);
        assert.equal(missing.stderr.trim().split("\n").length, 1);
        assert.match(
          missing.stderr,
          /^docs\/worktree-lifecycle-cases\.md:1: swarmready-check\(worktree-case\):/u,
        );
        assert.match(missing.stderr, /docs\/renamed\.md/u);
        assert.match(missing.stderr, /docs\/another\.md/u);
        assert.match(missing.stderr, /worktreeCaseCatalogPath/u);
      }
    },
  );
});
