import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { evidenceSmoke } from "../packages/swarmready-tools/evidence-smoke.ts";
import { repositoryRoot, runCommand } from "./git.ts";
import { reusePack, swarmreadyToolsPack } from "./pack-cache.ts";

// pnpm installs bins as shell shims and npm as symlinks; the alias must work under both.
const installers = {
  npm: ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts"],
  pnpm: ["add", "--offline", "--ignore-scripts", "--store-dir", "store"],
};

void test(
  "packed tools expose schema and evidence alias",
  { skip: process.env.SWARMREADY_PACK_IT !== "1" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tools-pack-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    function run(command: string, args: string[], cwd: string, status = 0) {
      const result = runCommand(command, args, cwd);
      assert.equal(result.status, status, result.stdout + result.stderr);
      return result.stdout;
    }
    // Reuse a verified archive when no input byte changed; a miss runs the real `pnpm pack`.
    const root = repositoryRoot();
    const archive = await reusePack(
      root,
      dir,
      async () => {
        run(
          "pnpm",
          ["--filter", "@swarm-ax/swarmready-tools", "pack", "--pack-destination", dir],
          root,
        );
        const archives = readdirSync(dir).filter((file) => file.endsWith(".tgz"));
        assert.equal(archives.length, 1);
        return archives[0] ?? "";
      },
      swarmreadyToolsPack,
    );
    assert.ok(archive.endsWith(".tgz") && existsSync(join(dir, archive)));
    for (const [installer, args] of Object.entries(installers)) {
      await t.test(installer, () => {
        const project = join(dir, installer);
        mkdirSync(project);
        writeFileSync(join(project, "package.json"), "{}");
        run(installer, [...args, join(dir, archive)], project);
        const bin = join(project, "node_modules", ".bin", "swarmready");
        const schema = JSON.parse(run(bin, ["schema"], project)) as { tools: { name: string }[] };
        assert.ok(schema.tools.some((tool) => tool.name === "evidence"));
        assert.ok(schema.tools.some((tool) => tool.name === "agent-guard"));
        assert.ok(schema.tools.some((tool) => tool.name === "hotspots"));
        for (const tool of schema.tools) assert.ok(Buffer.byteLength(JSON.stringify(tool)) < 1024);
        // The built entry has no gate sources to index. It must not look for them.
        const contract = run(bin, ["worktree", "contract", "--json"], project);
        assert.equal((JSON.parse(contract) as { ok: boolean }).ok, true, contract);
        for (const tool of ["agent-guard", "evidence", "hotspots"]) {
          const alias = bin + "-" + tool;
          for (const flags of [["--help"], ["--help", "--json"]])
            assert.equal(run(alias, flags, project), run(bin, [tool, ...flags], project));
        }
        const embedded = run(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            'import { runEvidenceCli } from "@swarm-ax/swarmready-tools/evidence"; ' +
              'console.log(JSON.stringify(await runEvidenceCli(["schema"], { commandName: "sample evidence" })));',
          ],
          project,
        );
        const result = JSON.parse(embedded) as { envelope: { command: string }; exitCode: number };
        assert.equal(result.exitCode, 0);
        assert.equal(result.envelope.command, "sample evidence schema");
        const skill = join(
          project,
          "node_modules",
          "@swarm-ax",
          "swarmready-tools",
          "skills",
          "agent-evidence",
        );
        for (const path of ["SKILL.md", "references/maintenance.md", "references/recovery.md"])
          assert.ok(existsSync(join(skill, path)), path);
        evidenceSmoke(bin, project);
        // The launcher runs retire under this Node.js; project is not a Git repository.
        // Keep XDG_STATE_HOME outside /tmp so Linux stall-witness setup reaches discovery.
        const stateBase =
          process.env.XDG_STATE_HOME !== undefined &&
          process.env.XDG_STATE_HOME !== "" &&
          !process.env.XDG_STATE_HOME.startsWith("/tmp")
            ? process.env.XDG_STATE_HOME
            : join(homedir(), ".local", "state");
        mkdirSync(stateBase, { recursive: true, mode: 0o700 });
        const retireState = mkdtempSync(join(stateBase, "tools-pack-state-"));
        t.after(() => rmSync(retireState, { recursive: true, force: true }));
        const retire = JSON.parse(
          run(
            "env",
            ["XDG_STATE_HOME=" + retireState, bin, "worktree", "retire", "--json"],
            project,
            1,
          ),
        ) as {
          data: { reason: string }[];
        };
        assert.equal(
          retire.data[0]?.reason,
          process.platform === "linux" ? "discovery-failed" : "platform-unsupported",
        );
      });
    }
  },
);
