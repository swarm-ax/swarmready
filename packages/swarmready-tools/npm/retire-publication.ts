import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

import { runCommand } from "../../../tools/git.ts";

const slug = "example/project";
const claimRepo = "github.com/" + slug;

// Preview a repository whose claimed checkouts and unpublished branch drive the
// ownership and publication gates. retire-smoke.ts runs this in strict mode,
// against compiled binaries too, where a narrowing fault aborts instead of
// returning a row.
export function checkUnpublishedHeadPreview(command: readonly string[]): void {
  const root = mkdtempSync(join(realpathSync("/var/tmp"), "retire-publication-"));
  try {
    const repo = join(root, "repo");
    const bin = join(root, "bin");
    const preferences = join(root, "preferences");
    const ownership = join(root, "ownership.json");
    const snapshot = join(root, "snapshot.json");
    mkdirSync(repo);
    mkdirSync(bin);
    const git = runCommand("/bin/sh", ["-c", "command -v git"], root).stdout.trim();
    assert.ok(isAbsolute(git), "git");
    symlinkSync(git, join(bin, "git"));
    const env = [
      "-i",
      "PATH=" + bin,
      "HOME=" + root,
      "XDG_STATE_HOME=" + join(root, "state"),
      "GIT_CONFIG_GLOBAL=/dev/null",
      "GIT_CONFIG_NOSYSTEM=1",
      "LC_ALL=C",
    ];
    function run(args: string[], at = repo): string {
      const result = runCommand(
        "/usr/bin/env",
        [...env, git, "-c", "user.name=T", "-c", "user.email=t@localhost", "-C", at, ...args],
        root,
      );
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    }
    run(["init", "-q", "-b", "main"]);
    run(["commit", "-qm", "init", "--allow-empty"]);
    // No fetch refspec: trusted-remote publication stays offline.
    run(["config", "remote.origin.url", "https://github.com/" + slug]);
    run(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    function worktree(name: string, branch?: string) {
      const target = join(root, name);
      run([
        "worktree",
        "add",
        "-q",
        ...(branch === undefined ? ["--detach"] : ["-b", branch]),
        target,
      ]);
      run(["commit", "-qm", name, "--allow-empty"], target);
      return { target, head: run(["rev-parse", "HEAD"], target) };
    }
    const unpublished = worktree("unpublished", "topic-unpublished");
    const branch = worktree("claimed-branch", "topic-branch");
    const pinned = worktree("claimed-pin", "topic-pin");
    const resolved = worktree("claimed-lookup");

    const response = JSON.stringify({
      data: {
        repository: {
          p7: {
            number: 7,
            headRefName: "topic-elsewhere",
            headRefOid: resolved.head,
            isCrossRepository: false,
            state: "CLOSED",
          },
        },
      },
    });
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/bin/sh",
        'case "$1" in',
        "  api)",
        '    case " $* " in',
        '      *" -f b0="*)',
        '        printf \'{"data":{"repository":{\'',
        '        sep=""',
        '        prev=""',
        "        for arg do",
        '          if [ "$prev" = "-f" ]; then',
        '            case "$arg" in',
        "              b[0-9]=*|b[0-9][0-9]=*)",
        "                key=${arg%%=*}",
        '                printf \'%s"%s":{"pageInfo":{"hasNextPage":false},"nodes":[]}\' "$sep" "$key"',
        '                sep=","',
        "                ;;",
        "            esac",
        "          fi",
        "          prev=$arg",
        "        done",
        "        printf '}}}\\n'",
        "        ;;",
        `      *) printf '%s\\n' '${response}' ;;`,
        "    esac",
        "    ;;",
        "  pr) printf '[]\\n' ;;",
        "  *) exit 1 ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    writeFileSync(preferences, JSON.stringify({ containers: "none" }), { mode: 0o600 });
    writeFileSync(
      ownership,
      JSON.stringify({
        repo: claimRepo,
        requiredSources: ["plans"],
        maxAgeMs: 600_000,
        file: snapshot,
      }),
    );
    const claim = (locator: object) => ({ owner_ref: "task", state: "active", ...locator });
    function writeSnapshot(claims: object[], unclaimed?: "unknown") {
      const now = Date.now();
      writeFileSync(
        snapshot,
        JSON.stringify({
          repo: claimRepo,
          observed_at: new Date(now).toISOString(),
          valid_until: new Date(now + 600_000).toISOString(),
          complete: true,
          sources: [{ id: "plans", status: "ok" }],
          claims,
          unclaimed,
        }),
      );
    }
    function preview(reachability: string) {
      const result = runCommand(
        "/usr/bin/env",
        [
          ...env,
          ...command,
          "worktree",
          "retire",
          "--repo-dir",
          repo,
          "--default-branch",
          "main",
          "--ownership",
          ownership,
          "--github-repo",
          slug,
          "--branch-publication",
          "remote-reachable",
          "--remote-reachability",
          reachability,
          ...(reachability === "trusted-remote"
            ? ["--trusted-remote", "origin=https://github.com/" + slug]
            : []),
          "--min-idle-hours",
          "0",
          "--user-config",
          preferences,
          "--json",
        ],
        root,
      );
      const detail = reachability + " " + result.stdout + result.stderr;
      assert.equal(result.status, 0, detail);
      const data = (
        JSON.parse(result.stdout) as {
          data: { path: string; reason: string; next: string; ownership: string }[];
        }
      ).data;
      return { rows: new Map(data.map((row) => [row.path, row])), detail };
    }
    writeSnapshot([
      claim({ branch: "refs/heads/topic-branch" }),
      claim({ path: join(root, "claimed-branch") }),
      claim({ pr: { forge: "github.com", repo: claimRepo, id: "8", head_sha: pinned.head } }),
      // No head_sha: resolved through one GitHub batch lookup.
      claim({ pr: { forge: "github.com", repo: claimRepo, id: "7" } }),
    ]);

    const expected = [
      [unpublished.target, "unpublished-head"],
      [branch.target, "active-orchestration-owner"],
      [pinned.target, "active-orchestration-owner"],
      [resolved.target, "active-orchestration-owner"],
    ];
    // Both reachability modes reach a different negative publication result.
    for (const reachability of ["trusted-remote", "local-tracking"]) {
      const { rows, detail } = preview(reachability);
      assert.deepEqual(
        expected.map(([target = ""]) => [target, rows.get(target)?.reason]),
        expected,
        detail,
      );
    }

    // Open world: an exact clear claim passes the ownership gate, an unclaimed
    // checkout and a disagreement are kept.
    writeSnapshot(
      [
        claim({ state: "clear", path: unpublished.target }),
        claim({ path: branch.target }),
        claim({ state: "clear", path: branch.target }),
      ],
      "unknown",
    );
    const { rows, detail } = preview("local-tracking");
    assert.equal(rows.get(unpublished.target)?.reason, "unpublished-head", detail);
    for (const target of [branch.target, pinned.target]) {
      assert.equal(rows.get(target)?.reason, "unknown-orchestration-owner", detail);
      assert.equal(rows.get(target)?.ownership, "snapshot", detail);
    }
    assert.match(rows.get(pinned.target)?.next ?? "", / # unclaimed=unknown; /u, detail);
    assert.doesNotMatch(rows.get(branch.target)?.next ?? "", / # unclaimed/u, detail);

    // Generation pins: retire a checkout with a matching pinned clear claim and
    // retain a checkout recreated at the same path against a stale generation pin.
    const statPin = (targetPath: string) => {
      const st = lstatSync(targetPath, { bigint: true });
      return {
        dev: String(st.dev),
        ino: String(st.ino),
        birthtime_ns: String(st.birthtimeNs),
      };
    };
    const checkoutPin = (targetPath: string) => ({
      target: statPin(targetPath),
      git_file: statPin(join(targetPath, ".git")),
    });
    const pinMatched = join(root, "pin-matched");
    const pinRecreated = join(root, "pin-recreated");
    run(["worktree", "add", "-q", "--detach", pinMatched, "HEAD"]);
    run(["worktree", "add", "-q", "--detach", pinRecreated, "HEAD"]);
    const matchedPin = checkoutPin(pinMatched);
    const stalePin = checkoutPin(pinRecreated);
    run(["worktree", "remove", "--force", pinRecreated]);
    run(["worktree", "add", "-q", "--detach", pinRecreated, "HEAD"]);
    const applyOwnership = join(root, "ownership-apply.json");
    const applyClaims = join(root, "claims-apply.json");
    writeFileSync(
      applyClaims,
      JSON.stringify([
        claim({ state: "clear", path: pinMatched, checkout_pin: matchedPin }),
        claim({ state: "clear", path: pinRecreated, checkout_pin: stalePin }),
      ]),
    );
    writeFileSync(
      applyOwnership,
      JSON.stringify({
        repo: claimRepo,
        requiredSources: ["plans"],
        maxAgeMs: 600_000,
        timeoutMs: 5_000,
        // Step 5 revalidation requires observed_at >= releasedAt; emit a fresh
        // observation on each pass (Step 3 and Step 5), matching a real producer.
        command: [
          process.execPath,
          "-e",
          "const now=Date.now(),claims=JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8'));process.stdout.write(JSON.stringify({repo:process.argv[2],observed_at:new Date(now).toISOString(),valid_until:new Date(now+600000).toISOString(),complete:true,sources:[{id:'plans',status:'ok'}],unclaimed:'unknown',require_clear_pin:true,claims}))",
          applyClaims,
          claimRepo,
        ],
      }),
    );
    const applyResult = runCommand(
      "/usr/bin/env",
      [
        ...env,
        ...command,
        "worktree",
        "retire",
        "--repo-dir",
        repo,
        "--default-branch",
        "main",
        "--ownership",
        applyOwnership,
        "--github-repo",
        slug,
        "--branch-publication",
        "remote-reachable",
        "--remote-reachability",
        "local-tracking",
        "--min-idle-hours",
        "0",
        "--user-config",
        preferences,
        "--apply",
        "--path",
        pinMatched,
        "--path",
        pinRecreated,
        "--json",
      ],
      root,
    );
    const applyDetail = "checkout_pin " + applyResult.stdout + applyResult.stderr;
    assert.equal(applyResult.status, 0, applyDetail);
    const applyRows = new Map(
      (
        JSON.parse(applyResult.stdout) as {
          data: { path: string; reason: string; next: string; ownership: string }[];
        }
      ).data.map((row) => [row.path, row]),
    );
    assert.equal(applyRows.get(pinMatched)?.ownership, "snapshot", applyDetail);
    assert.equal(applyRows.get(pinMatched)?.reason, "retired", applyDetail);
    assert.equal(existsSync(pinMatched), false, applyDetail);
    assert.equal(applyRows.get(pinRecreated)?.ownership, "snapshot", applyDetail);
    assert.equal(applyRows.get(pinRecreated)?.reason, "unknown-orchestration-owner", applyDetail);
    assert.match(
      applyRows.get(pinRecreated)?.next ?? "",
      / # checkout_pin mismatch; attribute live checkout generation/u,
      applyDetail,
    );
    assert.ok(existsSync(pinRecreated), applyDetail);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
