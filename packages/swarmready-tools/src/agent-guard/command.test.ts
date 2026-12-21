import assert from "node:assert/strict";
import { test } from "node:test";

import { guard } from "./command.ts";

const cases = {
  process: [
    "if true; then for p in $(pgrep node); do kill $p; done; fi",
    "{ for p in $(pgrep node); do kill $p; done; }",
    "for p in $(pgrep -P $$); do for q in $(pgrep node); do kill $q; done; done",
    "pgrep node | { while read p; do kill $p; done; }",
    "for p in $(pgrep node); do kill $p; done",
    "for pid in $(pidof node); do kill $pid; done",
    "for p in $(ps aux); do kill $p; done",
    "pgrep node | while read p; do kill $p; done",
    'pgrep node | while IFS= read -r p; do kill -9 "$p"; done',
    "setsid pkill node",
    "stdbuf -oL -e0 -i0 killall node",
    "ionice -c3 -n7 pkill node",
    "doas -u root pkill node",
    "busybox killall node",
    "busybox pkill node",
    "busybox kill -9 -1",
    "pkill -KILL -x sleep",
    "> log pkill node",
    "sudo /usr/bin/killall node",
    "killall5",
    "skill node",
    "fuser -k 3000/tcp",
    "kill -1",
    "kill -TERM -- -1",
    "kill $(pgrep node)",
    'pid=$(pidof node); kill "$pid"',
    "ps aux | xargs kill",
    "pgrep -P 1 | xargs kill -9",
    "bash -lc 'pkill node'",
    "trap 'pkill node' EXIT",
    "ssh host 'pkill node'",
    "bash <<'EOF'\npkill node\nEOF",
    "eval 'pkill node'",
    'echo "$(pkill node)"',
  ],
  poll: [
    "while gh pr checks 12; do sleep 3; done",
    "while true; do gh run view 12; done",
    "until gh api repos/org/repo; do sleep 1; done",
    'for pr in 1 2; do gh pr checks "$pr"; sleep 5; done',
    'select pr in 1 2; do sleep 1m; gh pr checks "$pr"; done',
    "gh run watch 12",
    "timeout 0 gh run watch 12",
    "gh pr checks 12 --watch",
    "watch -n 5 'gh run view 12'",
    "while true; do export SWARMREADY_GITHUB_POLL=user-requested; gh pr checks; done",
  ],
  allow: [
    "if true; then for p in $(pgrep -P $$); do kill $p; done; fi",
    "setsid node server.js",
    "stdbuf -oL pnpm test",
    "for p in $(pgrep -P $$); do kill $p; done",
    "pgrep -P $$ | while read p; do kill $p; done",
    "pgrep -P $$ | xargs kill -9",
    "pgrep -P $$ | xargs kill -TERM",
    "pgrep -P $$ | xargs kill -s TERM",
    "pgrep -P $$ | xargs kill --",
    "kill $(pgrep -P $$)",
    "kill -- $(pgrep -P $$)",
    "kill -s TERM $(pgrep -P $$)",
    "kill 1234",
    "ps aux | kill 1234",
    "> pkill",
    "kill -- -1234",
    "kill -0 1234",
    "kill -s 0 1234",
    "kill -TERM 1",
    'kill "$!"',
    'kill "$(cat pidfile)"',
    "command -v pkill",
    "pkill --help",
    "fuser 3000/tcp",
    "printf '%s\\n' 'pkill node; gh run watch'",
    "cat <<'EOF'\npkill node\nEOF",
    "echo ok # pkill node",
    "gh run view 12",
    "while true; do gh api rate_limit; done",
    "while true; do gh api -X POST repos/org/repo/issues; done",
    'while read -r pr; do gh pr checks "$pr"; done < prs',
    'for pr in 1 2; do gh pr checks "$pr"; done',
    "timeout 2m gh run watch 12",
    "timeout --signal TERM --kill-after 5s 30s gh pr checks 12 --watch",
    "gh pr checks 12 --watch=false",
    "while true; do echo ok; done; gh pr checks 12",
    "bash -c 'while true; do echo ok; done'; gh pr checks 12",
  ],
} as const;

for (const [verdict, commands] of Object.entries(cases)) {
  for (const command of commands) {
    void test(`${verdict}: ${command}`, () => assert.equal(guard(command), verdict));
  }
}

void test("operator override affects polling only", () => {
  assert.equal(guard("gh run watch", true), "allow");
  assert.equal(guard("gh run watch; pkill node", true), "process");
});
