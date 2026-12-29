import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runCommand } from "../../../../tools/git.ts";
import { runTokenAudit } from "./run.ts";
import type { AuditReport } from "./types.ts";

const toolsSrcDir = join(import.meta.dirname, "..");

function cli(...args: string[]) {
  return runCommand(process.execPath, ["cli.ts", ...args], toolsSrcDir);
}

function aliasCli(...args: string[]) {
  return runCommand(process.execPath, ["aliases/token-audit.ts", ...args], toolsSrcDir);
}

function writeJsonl(filePath: string, lines: readonly unknown[]): void {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(
    filePath,
    lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n",
  );
}

void test("Claude deduplication, 24h cutoff, and default weights", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-claude-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const recent1 = new Date(now - 2 * 3_600_000).toISOString();
  const recent2 = new Date(now - 1 * 3_600_000).toISOString();
  const oldTs = new Date(now - 30 * 3_600_000).toISOString();

  // Session with duplicate message.id (streaming updates) + old record + malformed line.
  writeJsonl(join(dir, "proj-a", "sess1.jsonl"), [
    "{not valid json",
    {
      timestamp: oldTs,
      type: "assistant",
      message: {
        id: "msg-old",
        usage: {
          input_tokens: 9000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 500,
        },
      },
    },
    {
      timestamp: recent1,
      type: "assistant",
      message: {
        id: "msg-1",
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 10000,
          output_tokens: 50,
        },
      },
    },
    // Final row for msg-1 replaces the streamed partial row above.
    {
      timestamp: recent1,
      type: "assistant",
      message: {
        id: "msg-1",
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 10000,
          output_tokens: 200,
        },
      },
    },
    {
      timestamp: recent2,
      type: "assistant",
      message: {
        id: "msg-2",
        usage: {
          input_tokens: 50,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 19950,
          output_tokens: 100,
        },
      },
    },
  ]);

  // Old file skipped fast by mtime.
  const staleFile = join(dir, "proj-a", "stale.jsonl");
  writeJsonl(staleFile, [
    {
      timestamp: recent2,
      type: "assistant",
      message: {
        id: "msg-stale",
        usage: { input_tokens: 5000, output_tokens: 500 },
      },
    },
  ]);
  const staleSec = (now - 48 * 3_600_000) / 1000;
  utimesSync(staleFile, staleSec, staleSec);

  const result = runTokenAudit(["--provider", "claude", "--root", `claude=${dir}`], { nowMs: now });
  const report = result.data as AuditReport;
  const claude = report.providers.claude;
  assert.ok(claude !== undefined);
  assert.equal(claude.sessions, 1);
  assert.equal(claude.calls, 2);
  assert.equal(claude.inputTokens, 150);
  assert.equal(claude.cacheWriteTokens, 1000);
  assert.equal(claude.cacheReadTokens, 29950);
  assert.equal(claude.outputTokens, 300);
  // Contexts: call1 = 11100, call2 = 20000 -> avg 15550, median 15550, peak 20000.
  assert.equal(claude.avgContext, 15550);
  assert.equal(claude.medianContext, 15550);
  assert.equal(claude.peakContext, 20000);
  // Weighted: 150*1 + 1000*2 + 29950*0.1 + 300*5 = 150 + 2000 + 2995 + 1500 = 6645.
  assert.equal(claude.weightedCost, 6645);
  assert.equal(claude.rereadShare, 0.4507);
  assert.equal(claude.cacheHitRatio, 0.963);
  assert.equal(claude.topSessions.length, 1);
  assert.match(claude.topSessions[0]?.sessionId ?? "", /^[0-9a-f]{8}$/u);
});

void test("Antigravity context calculation and cache-read-weight sensitivity", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-ag-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const ts = new Date(now - 1_800_000).toISOString();
  writeJsonl(join(dir, "brain", "sess-a", "transcript.jsonl"), [
    { step_index: 1, type: "USER_INPUT", created_at: ts },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      created_at: ts,
      input_tokens: 2000,
      cache_read_tokens: 48000,
      output_tokens: 500,
    },
    { step_index: 3, type: "GENERIC", created_at: ts },
    {
      step_index: 4,
      type: "PLANNER_RESPONSE",
      created_at: ts,
      input_tokens: 1000,
      cache_read_tokens: 99000,
      output_tokens: 500,
    },
  ]);

  const base = runTokenAudit(["--provider", "antigravity", "--root", `antigravity=${dir}`], {
    nowMs: now,
  }).data as AuditReport;
  const ag01 = base.providers.antigravity;
  assert.ok(ag01 !== undefined);
  assert.equal(ag01.sessions, 1);
  assert.equal(ag01.calls, 2);
  // Contexts: 50000 and 100000 -> avg 75000, median 75000, peak 100000.
  assert.equal(ag01.avgContext, 75000);
  assert.equal(ag01.medianContext, 75000);
  assert.equal(ag01.peakContext, 100000);
  // Weighted @ 0.1: 3000*1 + 147000*0.1 + 1000*6 = 3000 + 14700 + 6000 = 23700.
  assert.equal(ag01.weightedCost, 23700);
  assert.equal(ag01.rereadShare, 0.6203);

  const sens = runTokenAudit(
    ["--provider", "antigravity", "--root", `antigravity=${dir}`, "--cache-read-weight", "0.25"],
    { nowMs: now },
  ).data as AuditReport;
  const ag025 = sens.providers.antigravity;
  assert.ok(ag025 !== undefined);
  // Weighted @ 0.25: 3000*1 + 147000*0.25 + 1000*6 = 3000 + 36750 + 6000 = 45750.
  assert.equal(ag025.weightedCost, 45750);
  assert.equal(ag025.rereadShare, 0.8033);
  assert.equal(sens.weights.antigravity?.cacheRead, 0.25);
});

void test("Codex verified schema avoids double-counting and separates cached input", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-codex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const ts1 = new Date(now - 3_000_000).toISOString();
  const ts2 = new Date(now - 2_000_000).toISOString();

  // Session 1: dual-emission file (both token_usage_record AND event_msg/token_count).
  writeJsonl(join(dir, "2026", "12", "dual.jsonl"), [
    {
      timestamp: ts1,
      type: "token_usage_record",
      payload: {
        response_id: "resp_1",
        usage: {
          input_tokens: 20000,
          cached_input_tokens: 15000,
          cache_write_input_tokens: 0,
          output_tokens: 500,
          reasoning_output_tokens: 200,
          total_tokens: 20500,
        },
      },
    },
    // Same call echoed as event_msg token_count: must NOT be double-counted.
    {
      timestamp: ts1,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 20000,
            cached_input_tokens: 15000,
            output_tokens: 500,
            total_tokens: 20500,
          },
          last_token_usage: {
            input_tokens: 20000,
            cached_input_tokens: 15000,
            output_tokens: 500,
            total_tokens: 20500,
          },
        },
      },
    },
    // Duplicate response_id update: keeps latest, does not double-count.
    {
      timestamp: ts1,
      type: "token_usage_record",
      payload: {
        response_id: "resp_1",
        usage: {
          input_tokens: 20000,
          cached_input_tokens: 15000,
          cache_write_input_tokens: 0,
          output_tokens: 600,
          total_tokens: 20600,
        },
      },
    },
  ]);

  // Session 2: event_msg token_count only (older format) with duplicate rate-limit emission.
  writeJsonl(join(dir, "2026", "12", "events-only.jsonl"), [
    {
      timestamp: ts2,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 30000,
            cached_input_tokens: 25000,
            output_tokens: 400,
            total_tokens: 30400,
          },
          last_token_usage: {
            input_tokens: 30000,
            cached_input_tokens: 25000,
            output_tokens: 400,
            total_tokens: 30400,
          },
        },
      },
    },
    // Duplicate total_token_usage heartbeat: skipped.
    {
      timestamp: ts2,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 30000,
            cached_input_tokens: 25000,
            output_tokens: 400,
            total_tokens: 30400,
          },
          last_token_usage: {
            input_tokens: 30000,
            cached_input_tokens: 25000,
            output_tokens: 400,
            total_tokens: 30400,
          },
        },
      },
    },
  ]);

  const report = runTokenAudit(["--provider", "codex", "--root", `codex=${dir}`], {
    nowMs: now,
  }).data as AuditReport;
  const codex = report.providers.codex;
  assert.ok(codex !== undefined);
  assert.equal(codex.sessions, 2);
  assert.equal(codex.calls, 2);
  // Call 1: uncached=5000, cached=15000, out=600, ctx=20000.
  // Call 2: uncached=5000, cached=25000, out=400, ctx=30000.
  assert.equal(codex.inputTokens, 10000);
  assert.equal(codex.cacheReadTokens, 40000);
  assert.equal(codex.outputTokens, 1000);
  assert.equal(codex.avgContext, 25000);
  assert.equal(codex.medianContext, 25000);
  assert.equal(codex.peakContext, 30000);
  // Weighted: 10000*1 + 40000*0.1 + 1000*8 = 10000 + 4000 + 8000 = 22000.
  assert.equal(codex.weightedCost, 22000);
  assert.equal(codex.cacheHitRatio, 0.8);
});

void test("normalization, repeatable roots, path-match, atomic 0600 out, compare, and symlink skipping", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-full-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const ts = new Date(now - 600_000).toISOString();
  const rootA = join(dir, "root-a");
  const rootB = join(dir, "root-b");
  const outside = join(dir, "outside");

  writeJsonl(join(rootA, "match-me", "s1.jsonl"), [
    {
      timestamp: ts,
      type: "assistant",
      message: {
        id: "m1",
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 99000,
          output_tokens: 200,
        },
      },
    },
  ]);
  writeJsonl(join(rootB, "other-proj", "s2.jsonl"), [
    {
      timestamp: ts,
      type: "assistant",
      message: {
        id: "m2",
        usage: {
          input_tokens: 2000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 18000,
          output_tokens: 100,
        },
      },
    },
  ]);
  // Symlinked file and symlinked dir inside rootA must be skipped cleanly.
  writeJsonl(join(outside, "secret.jsonl"), [
    {
      timestamp: ts,
      type: "assistant",
      message: { id: "m-sym", usage: { input_tokens: 99999, output_tokens: 99999 } },
    },
  ]);
  symlinkSync(join(outside, "secret.jsonl"), join(rootA, "match-me", "linked.jsonl"));
  symlinkSync(outside, join(rootA, "linked-dir"));

  const beforePath = join(dir, "before.json");
  const beforeRes = runTokenAudit(
    [
      "--provider",
      "claude",
      "--root",
      `claude=${rootA}`,
      "--root",
      `claude=${rootB}`,
      "--prs",
      "4",
      "--subagents",
      "10",
      "--top",
      "1",
      "--out",
      beforePath,
    ],
    { nowMs: now },
  );
  const before = beforeRes.data as AuditReport;
  const beforeClaude = before.providers.claude;
  assert.ok(beforeClaude !== undefined);
  assert.equal(beforeClaude.sessions, 2);
  assert.equal(beforeClaude.topSessions.length, 1);
  // s1: 1000 + 9900 + 1000 = 11900; s2: 2000 + 1800 + 500 = 4300; total = 16200.
  assert.equal(beforeClaude.weightedCost, 16200);
  assert.equal(beforeClaude.weightedCostPerPr, 4050);
  assert.equal(beforeClaude.weightedCostPerSubagent, 1620);
  assert.equal(statSync(beforePath).mode & 0o777, 0o600);

  // Verify --path-match filters cleanly without leaking the filter string.
  const filtered = runTokenAudit(
    [
      "--provider",
      "claude",
      "--root",
      `claude=${rootA}`,
      "--root",
      `claude=${rootB}`,
      "--path-match",
      "match-me",
    ],
    { nowMs: now },
  ).data as AuditReport;
  assert.equal(filtered.pathFiltered, true);
  const filteredClaude = filtered.providers.claude;
  assert.ok(filteredClaude !== undefined);
  assert.equal(filteredClaude.sessions, 1);
  assert.equal(filteredClaude.weightedCost, 11900);

  // Compare unfiltered rootA (weighted 11900) against unfiltered beforePath (weighted 16200).
  const afterRes = runTokenAudit(
    ["--provider", "claude", "--root", `claude=${rootA}`, "--prs", "4", "--compare", beforePath],
    { nowMs: now },
  );
  const after = afterRes.data as AuditReport;
  assert.equal(after.pathFiltered, false);
  assert.equal(after.providers.claude?.sessions, 1);
  const cmp = after.comparison?.claude;
  assert.ok(cmp !== undefined);
  assert.equal(cmp.weightedCost.before, 16200);
  assert.equal(cmp.weightedCost.after, 11900);
  assert.equal(cmp.weightedCost.delta, -4300);
  assert.ok(cmp.weightedCostPerPr !== undefined);
  assert.equal(cmp.weightedCostPerPr.before, 4050);
  assert.equal(cmp.weightedCostPerPr.after, 2975);
  assert.equal(cmp.callsPerSession.before, 1);
  assert.equal(cmp.callsPerSession.after, 1);
  assert.match(afterRes.human ?? "", /delta\(claude\):/u);

  // Also verify --compare accepts a full --json CLI envelope file.
  const envelopePath = join(dir, "envelope.json");
  const jsonRun = cli(
    "token-audit",
    "--provider",
    "claude",
    "--root",
    `claude=${rootA}`,
    "--prs",
    "2",
    "--json",
  );
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  writeFileSync(envelopePath, jsonRun.stdout);
  const cmpEnvelope = runTokenAudit(
    ["--provider", "claude", "--root", `claude=${rootB}`, "--prs", "2", "--compare", envelopePath],
    { nowMs: now },
  ).data as AuditReport;
  const envCmp = cmpEnvelope.comparison?.claude;
  assert.ok(envCmp !== undefined);
  assert.equal(envCmp.weightedCost.before, 11900);
  assert.equal(envCmp.weightedCost.after, 4300);
});

void test("strict privacy: zero prompt, message, tool arg, path, or secret leaks in stdout, stderr, or --out", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-privacy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ts = new Date(Date.now() - 300_000).toISOString();
  const canaries = [
    "CANARY_PATH_SEGMENT_4411",
    "CANARY_PROMPT_BODY_9911",
    "CANARY_TOOL_ARG_8822",
    "CANARY_USER_TEXT_7733",
    "CANARY_SESSION_TITLE_6644",
    "CANARY_BEARER_SECRET_5555",
  ];

  const claudeRoot = join(dir, "claude", canaries[0] ?? "");
  const agRoot = join(dir, "antigravity", canaries[0] ?? "");
  const codexRoot = join(dir, "codex", canaries[0] ?? "");

  writeJsonl(join(claudeRoot, "CANARY_SESSION_TITLE_6644.jsonl"), [
    {
      timestamp: ts,
      type: "assistant",
      sessionTitle: canaries[4],
      message: {
        id: "msg-priv-1",
        content: [
          { type: "text", text: canaries[1] },
          { type: "tool_use", name: "bash", input: { cmd: canaries[2], token: canaries[5] } },
        ],
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 3000,
          output_tokens: 50,
        },
      },
    },
  ]);

  writeJsonl(join(agRoot, "transcript.jsonl"), [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: ts,
      prompt: canaries[3],
      tool_args: canaries[2],
      secret: canaries[5],
      input_tokens: 200,
      cache_read_tokens: 4000,
      output_tokens: 80,
    },
  ]);

  writeJsonl(join(codexRoot, "session.jsonl"), [
    {
      timestamp: ts,
      type: "token_usage_record",
      payload: {
        response_id: "resp-priv-1",
        title: canaries[4],
        prompt: canaries[1],
        usage: {
          input_tokens: 5000,
          cached_input_tokens: 4500,
          output_tokens: 90,
          total_tokens: 5090,
        },
      },
    },
  ]);

  const outFile = join(dir, "snapshot.json");
  const baseArgs = [
    "token-audit",
    "--root",
    `claude=${claudeRoot}`,
    "--root",
    `antigravity=${agRoot}`,
    "--root",
    `codex=${codexRoot}`,
    "--path-match",
    canaries[0] ?? "",
    "--out",
    outFile,
  ];

  const human = cli(...baseArgs);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stderr, "");

  const json = cli(...baseArgs, "--json");
  assert.equal(json.status, 0, json.stderr);
  assert.equal(json.stderr, "");

  const snapshot = readFileSync(outFile, "utf8");
  const surfaces = [human.stdout, human.stderr, json.stdout, json.stderr, snapshot];
  for (const surface of surfaces) {
    for (const canary of canaries) {
      assert.equal(surface.includes(canary), false, `Privacy leak detected for ${canary}`);
    }
  }

  const parsed = JSON.parse(json.stdout) as { ok: boolean; data: AuditReport };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.providers.claude?.calls, 1);
  assert.equal(parsed.data.providers.antigravity?.calls, 1);
  assert.equal(parsed.data.providers.codex?.calls, 1);
});

void test("CLI help, alias parity, and usage/config error codes", () => {
  for (const flags of [["--help"], ["-h"], ["--help", "--json"]]) {
    const viaMain = cli("token-audit", ...flags);
    const viaAlias = aliasCli(...flags);
    assert.equal(viaMain.status, 0, viaMain.stderr);
    assert.deepEqual(
      [viaAlias.status, viaAlias.stdout, viaAlias.stderr],
      [viaMain.status, viaMain.stdout, viaMain.stderr],
    );
  }

  const badWindow = cli("token-audit", "--since-hours", "0", "--json");
  assert.equal(badWindow.status, 2);
  const badWindowJson = JSON.parse(badWindow.stdout) as {
    error: { code: string; nextAction: string };
  };
  assert.equal(badWindowJson.error.code, "TOKEN_AUDIT_USAGE");
  assert.match(
    badWindowJson.error.nextAction,
    /^action: swarmready token-audit --since-hours 24$/u,
  );

  const badWindowHuman = cli("token-audit", "--since-hours", "0");
  assert.equal(badWindowHuman.status, 2);
  assert.equal(badWindowHuman.stdout, "");
  assert.match(badWindowHuman.stderr, /^action: swarmready token-audit --since-hours 24$/mu);

  const badProvider = cli("token-audit", "--provider", "invalid", "--json");
  assert.equal(badProvider.status, 2);
  assert.equal(
    (JSON.parse(badProvider.stdout) as { error: { code: string } }).error.code,
    "TOKEN_AUDIT_USAGE",
  );

  const badRoot = cli("token-audit", "--root", "noequals", "--json");
  assert.equal(badRoot.status, 2);
  assert.equal(
    (JSON.parse(badRoot.stdout) as { error: { code: string } }).error.code,
    "TOKEN_AUDIT_USAGE",
  );

  const missingCompare = cli(
    "token-audit",
    "--compare",
    join(tmpdir(), "definitely-missing-token-audit-snapshot.json"),
    "--json",
  );
  assert.equal(missingCompare.status, 2);
  const missingJson = JSON.parse(missingCompare.stdout) as {
    error: { code: string; nextAction: string };
  };
  assert.equal(missingJson.error.code, "TOKEN_AUDIT_CONFIG");
  assert.match(missingJson.error.nextAction, /^action: swarmready token-audit --out /u);
});

void test("streaming handles multi-chunk (>64 KiB) transcripts, mtime pre-filter, and 0 B default disk writes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-stream-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const ts = new Date(now - 600_000).toISOString();
  const padding = "x".repeat(40_000);
  // 4 records > 160 KiB total, forcing lines to straddle 64 KiB read chunk boundaries.
  writeJsonl(join(dir, "multi-chunk.jsonl"), [
    {
      timestamp: ts,
      type: "assistant",
      note: padding,
      message: {
        id: "chunk-1",
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 900,
          output_tokens: 10,
        },
      },
    },
    {
      timestamp: ts,
      type: "assistant",
      note: padding,
      message: {
        id: "chunk-2",
        usage: {
          input_tokens: 200,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 1800,
          output_tokens: 20,
        },
      },
    },
    {
      timestamp: ts,
      type: "assistant",
      note: padding,
      message: {
        id: "chunk-3",
        usage: {
          input_tokens: 300,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 2700,
          output_tokens: 30,
        },
      },
    },
    {
      timestamp: ts,
      type: "assistant",
      note: padding,
      message: {
        id: "chunk-4",
        usage: {
          input_tokens: 400,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 3600,
          output_tokens: 40,
        },
      },
    },
  ]);

  // Unreadable stale file is filtered by mtime before open() and causes no error.
  const oldUnreadable = join(dir, "old-unreadable.jsonl");
  writeJsonl(oldUnreadable, [
    { timestamp: ts, type: "assistant", message: { id: "x", usage: { input_tokens: 999 } } },
  ]);
  const staleSec = (now - 72 * 3_600_000) / 1000;
  utimesSync(oldUnreadable, staleSec, staleSec);
  chmodSync(oldUnreadable, 0o000);

  const beforeFiles = readdirSync(dir).sort();
  let res;
  try {
    res = runTokenAudit(["--provider", "claude", "--root", `claude=${dir}`], { nowMs: now });
  } finally {
    chmodSync(oldUnreadable, 0o600);
  }
  assert.equal(res.error, null);
  const report = res.data as AuditReport;
  const claude = report.providers.claude;
  assert.ok(claude !== undefined);
  assert.equal(claude.sessions, 1);
  assert.equal(claude.calls, 4);
  assert.equal(claude.inputTokens, 1000);
  assert.equal(claude.cacheReadTokens, 9000);
  assert.equal(claude.outputTokens, 100);
  // Zero files created on disk when --out is omitted.
  assert.deepEqual(readdirSync(dir).sort(), beforeFiles);
});

void test("F1: cross-file Claude message.id dedup and overlapping --root path dedup", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-f1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const ts1 = new Date(now - 3_600_000).toISOString();
  const ts2 = new Date(now - 1_800_000).toISOString();
  const sub = join(dir, "claude", "sub");

  // Two Claude files share message.id "shared-msg"; second has higher output_tokens.
  writeJsonl(join(dir, "claude", "a-first.jsonl"), [
    {
      timestamp: ts1,
      type: "assistant",
      message: {
        id: "shared-msg",
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 1000,
          output_tokens: 20,
        },
      },
    },
  ]);
  writeJsonl(join(sub, "b-second.jsonl"), [
    {
      timestamp: ts2,
      type: "assistant",
      message: {
        id: "shared-msg",
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 1000,
          output_tokens: 80,
        },
      },
    },
  ]);

  // Also test overlapping roots for Antigravity and Codex.
  const agSub = join(dir, "ag", "nested");
  writeJsonl(join(agSub, "transcript.jsonl"), [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: ts2,
      input_tokens: 100,
      cache_read_tokens: 900,
      output_tokens: 10,
    },
  ]);
  const codexSub = join(dir, "codex", "nested");
  writeJsonl(join(codexSub, "sess.jsonl"), [
    {
      timestamp: ts2,
      type: "token_usage_record",
      payload: {
        response_id: "r-1",
        usage: {
          input_tokens: 1000,
          cached_input_tokens: 900,
          output_tokens: 10,
          total_tokens: 1010,
        },
      },
    },
  ]);

  const report = runTokenAudit(
    [
      "--root",
      `claude=${join(dir, "claude")}`,
      "--root",
      `claude=${sub}`,
      "--root",
      `claude=${join(dir, "claude")}`,
      "--root",
      `antigravity=${join(dir, "ag")}`,
      "--root",
      `antigravity=${agSub}`,
      "--root",
      `codex=${join(dir, "codex")}`,
      "--root",
      `codex=${codexSub}`,
    ],
    { nowMs: now },
  ).data as AuditReport;

  const claude = report.providers.claude;
  assert.ok(claude !== undefined);
  assert.equal(claude.sessions, 1);
  assert.equal(claude.calls, 1);
  // Keeps highest-token update (output=80): 100 + 100 + 400 = 600.
  assert.equal(claude.outputTokens, 80);
  assert.equal(claude.weightedCost, 600);
  assert.equal(report.providers.antigravity?.calls, 1);
  assert.equal(report.providers.codex?.calls, 1);
});

void test("F2: explicit invalid roots fail with TOKEN_AUDIT_CONFIG and unreadable recent files warn with action:", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-f2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const ts = new Date(now - 300_000).toISOString();

  // Missing explicit root -> TOKEN_AUDIT_CONFIG + action:.
  const missing = runTokenAudit(["--provider", "claude", "--root", `claude=${join(dir, "nope")}`]);
  assert.equal(missing.error?.code, "TOKEN_AUDIT_CONFIG");
  assert.match(missing.error.nextAction, /^action: swarmready token-audit --root claude=/u);

  // File instead of directory -> TOKEN_AUDIT_CONFIG.
  const regularFile = join(dir, "not-a-dir.jsonl");
  writeFileSync(regularFile, "");
  const notDir = runTokenAudit(["--provider", "claude", "--root", `claude=${regularFile}`]);
  assert.equal(notDir.error?.code, "TOKEN_AUDIT_CONFIG");

  // Symlinked directory (with and without trailing slashes) -> TOKEN_AUDIT_CONFIG.
  const realDir = join(dir, "real");
  mkdirSync(realDir);
  const symDir = join(dir, "sym");
  symlinkSync(realDir, symDir);
  const symRes = runTokenAudit(["--provider", "claude", "--root", `claude=${symDir}`]);
  assert.equal(symRes.error?.code, "TOKEN_AUDIT_CONFIG");
  const symSlashRes = runTokenAudit(["--provider", "claude", "--root", `claude=${symDir}/`]);
  assert.equal(symSlashRes.error?.code, "TOKEN_AUDIT_CONFIG");
  const symMultiSlashRes = runTokenAudit(["--provider", "claude", "--root", `claude=${symDir}///`]);
  assert.equal(symMultiSlashRes.error?.code, "TOKEN_AUDIT_CONFIG");

  // Unreadable explicit root -> TOKEN_AUDIT_CONFIG.
  const lockedRoot = join(dir, "locked-root");
  mkdirSync(lockedRoot);
  chmodSync(lockedRoot, 0o000);
  try {
    const lockedRes = runTokenAudit(["--provider", "claude", "--root", `claude=${lockedRoot}`]);
    assert.equal(lockedRes.error?.code, "TOKEN_AUDIT_CONFIG");
  } finally {
    chmodSync(lockedRoot, 0o700);
  }

  // Unreadable recent file & unreadable subdir inside a valid root emit actionable warning without path leaks.
  const validRoot = join(dir, "valid");
  const readable = join(validRoot, "ok.jsonl");
  const unreadable = join(validRoot, "SECRET_PRIVATE_FILE.jsonl");
  const unreadableSub = join(validRoot, "SECRET_PRIVATE_DIR");
  writeJsonl(readable, [
    {
      timestamp: ts,
      type: "assistant",
      message: { id: "ok-1", usage: { input_tokens: 100, output_tokens: 10 } },
    },
  ]);
  writeJsonl(unreadable, [
    {
      timestamp: ts,
      type: "assistant",
      message: { id: "bad-1", usage: { input_tokens: 500, output_tokens: 50 } },
    },
  ]);
  mkdirSync(unreadableSub);
  chmodSync(unreadable, 0o000);
  chmodSync(unreadableSub, 0o000);
  try {
    const res = runTokenAudit(["--provider", "claude", "--root", `claude=${validRoot}`], {
      nowMs: now,
    });
    assert.equal(res.error, null);
    assert.equal((res.data as AuditReport).providers.claude?.calls, 1);
    assert.equal(res.warnings.length, 1);
    const warn = res.warnings[0];
    assert.ok(warn !== undefined);
    assert.equal(warn.code, "TOKEN_AUDIT_UNREADABLE");
    assert.match(warn.message, /1 unreadable recent file\(s\) and 1 unreadable dir\(s\)/u);
    assert.match(warn.message, /action: chmod -R u\+rX /u);
    assert.match(warn.message, /--root claude=/u);
    assert.equal(warn.message.includes("SECRET_PRIVATE"), false);
    assert.ok(res.stderr.some((line) => line.startsWith("action: chmod -R u+rX ")));
  } finally {
    chmodSync(unreadable, 0o600);
    chmodSync(unreadableSub, 0o700);
  }

  // Default discovery on an empty home succeeds with zero errors and zero warnings.
  const emptyHome = join(dir, "empty-home");
  mkdirSync(emptyHome);
  const defRes = runTokenAudit(["--provider", "all"], { nowMs: now, home: emptyHome });
  assert.equal(defRes.error, null);
  assert.equal(defRes.warnings.length, 0);
});

void test("F3: O(n) multi-chunk lines parse cleanly and oversized lines skip with warning", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-f3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const ts = new Date(now - 300_000).toISOString();
  // One line ~250 KiB (spans 4 chunks) + one oversized line skipped at custom maxLineBytes + one small line after it.
  writeJsonl(join(dir, "large.jsonl"), [
    {
      timestamp: ts,
      type: "assistant",
      blob: "a".repeat(250_000),
      message: { id: "big-ok", usage: { input_tokens: 100, output_tokens: 10 } },
    },
    {
      timestamp: ts,
      type: "assistant",
      blob: "b".repeat(400_000),
      message: { id: "too-big", usage: { input_tokens: 9999, output_tokens: 9999 } },
    },
    {
      timestamp: ts,
      type: "assistant",
      message: { id: "after-big", usage: { input_tokens: 200, output_tokens: 20 } },
    },
  ]);

  const res = runTokenAudit(["--provider", "claude", "--root", `claude=${dir}`], {
    nowMs: now,
    maxLineBytes: 300_000,
  });
  assert.equal(res.error, null);
  const claude = (res.data as AuditReport).providers.claude;
  assert.ok(claude !== undefined);
  assert.equal(claude.calls, 2);
  assert.equal(claude.inputTokens, 300);
  assert.equal(claude.outputTokens, 30);
  assert.equal(res.warnings.length, 1);
  const warn = res.warnings[0];
  assert.ok(warn !== undefined);
  assert.equal(warn.code, "TOKEN_AUDIT_OVERSIZED_LINE");
  assert.match(warn.message, /Skipped 1 oversized transcript line\(s\) \(>32 MiB\)/u);
  assert.match(warn.message, /counts are partial/u);
  assert.match(warn.message, /action: find .* -name '\*\.jsonl' -size \+32M -ls/u);
});

void test("F4: Codex event_msg repeated from outside cutoff window is not counted as new", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-f4-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const oldTs = new Date(now - 30 * 3_600_000).toISOString();
  const recentTs = new Date(now - 1 * 3_600_000).toISOString();

  writeJsonl(join(dir, "codex-old-echo.jsonl"), [
    {
      timestamp: oldTs,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 10000,
            cached_input_tokens: 8000,
            output_tokens: 200,
            total_tokens: 10200,
          },
          last_token_usage: {
            input_tokens: 10000,
            cached_input_tokens: 8000,
            output_tokens: 200,
            total_tokens: 10200,
          },
        },
      },
    },
    // Same cumulative total echoed 1h ago: must NOT be counted as a new call.
    {
      timestamp: recentTs,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 10000,
            cached_input_tokens: 8000,
            output_tokens: 200,
            total_tokens: 10200,
          },
          last_token_usage: {
            input_tokens: 10000,
            cached_input_tokens: 8000,
            output_tokens: 200,
            total_tokens: 10200,
          },
        },
      },
    },
  ]);

  const report = runTokenAudit(["--provider", "codex", "--root", `codex=${dir}`], {
    nowMs: now,
  }).data as AuditReport;
  const codex = report.providers.codex;
  assert.ok(codex !== undefined);
  assert.equal(codex.sessions, 0);
  assert.equal(codex.calls, 0);
});

void test("F5 & F6: --compare validates alignment, non-empty overlap, and per-PR/subagent numeric types", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-f56-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const root = join(dir, "claude");
  writeJsonl(join(root, "s.jsonl"), [
    {
      timestamp: new Date(now - 300_000).toISOString(),
      type: "assistant",
      message: {
        id: "m1",
        usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 10 },
      },
    },
  ]);

  // Empty providers snapshot rejected.
  const emptySnap = join(dir, "empty.json");
  writeFileSync(emptySnap, JSON.stringify({ providers: {} }));
  const emptyRes = runTokenAudit([
    "--provider",
    "claude",
    "--root",
    `claude=${root}`,
    "--compare",
    emptySnap,
  ]);
  assert.equal(emptyRes.error?.code, "TOKEN_AUDIT_CONFIG");
  assert.match(emptyRes.error.nextAction, /^action: /u);

  // Save a valid 24h claude baseline with default weights.
  const basePath = join(dir, "base.json");
  const saved = runTokenAudit(
    ["--provider", "claude", "--root", `claude=${root}`, "--out", basePath],
    { nowMs: now },
  );
  assert.equal(saved.error, null);

  // Non-overlapping provider filter rejected.
  const codexRoot = join(dir, "codex");
  mkdirSync(codexRoot);
  const noOverlap = runTokenAudit(
    ["--provider", "codex", "--root", `codex=${codexRoot}`, "--compare", basePath],
    { nowMs: now },
  );
  assert.equal(noOverlap.error?.code, "TOKEN_AUDIT_CONFIG");
  assert.match(noOverlap.error.nextAction, /--provider claude/u);

  // Window mismatch rejected with aligning --since-hours action.
  const badHours = runTokenAudit(
    [
      "--provider",
      "claude",
      "--root",
      `claude=${root}`,
      "--since-hours",
      "48",
      "--compare",
      basePath,
    ],
    { nowMs: now },
  );
  assert.equal(badHours.error?.code, "TOKEN_AUDIT_CONFIG");
  assert.match(badHours.error.nextAction, /--since-hours 24/u);

  // Weight mismatch rejected with aligning --cache-read-weight action.
  const badWeight = runTokenAudit(
    [
      "--provider",
      "claude",
      "--root",
      `claude=${root}`,
      "--cache-read-weight",
      "0.25",
      "--compare",
      basePath,
    ],
    { nowMs: now },
  );
  assert.equal(badWeight.error?.code, "TOKEN_AUDIT_CONFIG");
  assert.match(badWeight.error.nextAction, /--cache-read-weight 0\.1/u);

  // pathFiltered mismatch rejected; single action preserves --provider, --root, and --compare.
  const badPath = runTokenAudit(
    [
      "--provider",
      "claude",
      "--root",
      `claude=${root}`,
      "--path-match",
      "s.jsonl",
      "--compare",
      basePath,
    ],
    { nowMs: now },
  );
  assert.equal(badPath.error?.code, "TOKEN_AUDIT_CONFIG");
  assert.match(
    badPath.error.nextAction,
    /^action: swarmready token-audit --provider claude --root /u,
  );
  assert.equal(badPath.error.nextAction.includes("--path-match"), false);

  // G3: combined sinceHours + cacheReadWeight mismatch emits one aligned retry command preserving --provider and --root.
  const multiMismatch = runTokenAudit(
    [
      "--provider",
      "claude",
      "--root",
      `claude=${root}`,
      "--since-hours",
      "48",
      "--cache-read-weight",
      "0.25",
      "--compare",
      basePath,
    ],
    { nowMs: now },
  );
  assert.equal(multiMismatch.error?.code, "TOKEN_AUDIT_CONFIG");
  assert.match(multiMismatch.error.nextAction, /--provider claude/u);
  assert.match(multiMismatch.error.nextAction, /--root claude=/u);
  assert.match(multiMismatch.error.nextAction, /--since-hours 24/u);
  assert.match(multiMismatch.error.nextAction, /--cache-read-weight 0\.1/u);
  assert.match(multiMismatch.error.nextAction, /--compare /u);

  // F6: string weightedCostPerPr rejected; null accepted cleanly.
  const badPerPr = join(dir, "bad-per-pr.json");
  const baseObj = JSON.parse(readFileSync(basePath, "utf8")) as {
    providers: { claude: Record<string, unknown> };
  };
  baseObj.providers.claude.weightedCostPerPr = "not-a-number";
  writeFileSync(badPerPr, JSON.stringify(baseObj));
  const badPerPrRes = runTokenAudit(
    ["--provider", "claude", "--root", `claude=${root}`, "--prs", "2", "--compare", badPerPr],
    { nowMs: now },
  );
  assert.equal(badPerPrRes.error?.code, "TOKEN_AUDIT_CONFIG");

  const nullPerPr = join(dir, "null-per-pr.json");
  baseObj.providers.claude.weightedCostPerPr = null;
  baseObj.providers.claude.weightedCostPerSubagent = null;
  writeFileSync(nullPerPr, JSON.stringify(baseObj));
  const nullPerPrRes = runTokenAudit(
    ["--provider", "claude", "--root", `claude=${root}`, "--prs", "2", "--compare", nullPerPr],
    { nowMs: now },
  );
  assert.equal(nullPerPrRes.error, null);
  assert.equal((nullPerPrRes.data as AuditReport).comparison?.claude?.weightedCostPerPr, undefined);
});

void test("G1: --path-match matches traversed paths (symlinked parent dir and relative root)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-g1-parent-sentinel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const ts = new Date(now - 300_000).toISOString();
  const realRoot = join(dir, "real", "projects");
  writeJsonl(join(realRoot, "sess.jsonl"), [
    {
      timestamp: ts,
      type: "assistant",
      message: {
        id: "g1-msg",
        usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 10 },
      },
    },
  ]);

  // Symlinked parent directory: alias -> real; explicit --root points to real subdir alias/projects.
  const aliasParent = join(dir, "alias-link");
  symlinkSync(join(dir, "real"), aliasParent);
  const aliasProjects = join(aliasParent, "projects");

  const viaAlias = runTokenAudit(
    ["--provider", "claude", "--root", `claude=${aliasProjects}`, "--path-match", "alias-link"],
    { nowMs: now },
  );
  assert.equal(viaAlias.error, null);
  const aliasClaude = (viaAlias.data as AuditReport).providers.claude;
  assert.ok(aliasClaude !== undefined);
  assert.equal(aliasClaude.sessions, 1);
  assert.equal(aliasClaude.calls, 1);

  // Relative root: parent directory sentinel outside the relative path must NOT spuriously match.
  const relRun = runCommand(
    process.execPath,
    [
      join(toolsSrcDir, "cli.ts"),
      "token-audit",
      "--provider",
      "claude",
      "--root",
      "claude=real/projects",
      "--path-match",
      "g1-parent-sentinel",
      "--json",
    ],
    dir,
  );
  assert.equal(relRun.status, 0, relRun.stderr);
  const relReport = (JSON.parse(relRun.stdout) as { data: AuditReport }).data;
  const relClaude = relReport.providers.claude;
  assert.ok(relClaude !== undefined);
  assert.equal(relClaude.sessions, 0);
  assert.equal(relClaude.calls, 0);
});

void test("I2: maxLineBytes enforces raw UTF-8 byte length (not UTF-16 code units)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "token-audit-i2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const ts = new Date(now - 300_000).toISOString();
  // "€" is 1 UTF-16 code unit but 3 UTF-8 bytes: 4000 chars = ~4.1k UTF-16 units (< 8192)
  // but > 12000 UTF-8 bytes (> 8192), so it must be skipped by raw UTF-8 byte cap.
  writeJsonl(join(dir, "multibyte.jsonl"), [
    {
      timestamp: ts,
      type: "assistant",
      blob: "€".repeat(4000),
      message: { id: "utf8-oversized", usage: { input_tokens: 9999, output_tokens: 9999 } },
    },
    {
      timestamp: ts,
      type: "assistant",
      message: { id: "after-utf8", usage: { input_tokens: 250, output_tokens: 25 } },
    },
  ]);

  const res = runTokenAudit(["--provider", "claude", "--root", `claude=${dir}`], {
    nowMs: now,
    maxLineBytes: 8192,
  });
  assert.equal(res.error, null);
  const claude = (res.data as AuditReport).providers.claude;
  assert.ok(claude !== undefined);
  assert.equal(claude.calls, 1);
  assert.equal(claude.inputTokens, 250);
  assert.equal(claude.outputTokens, 25);
  assert.equal(res.warnings.length, 1);
  const warn = res.warnings[0];
  assert.ok(warn !== undefined);
  assert.equal(warn.code, "TOKEN_AUDIT_OVERSIZED_LINE");
});
