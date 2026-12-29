#!/bin/sh
# Run inside the installed package fixture with the native launcher on macOS 15.
set -eu
base=$(pwd -P)
cd "$base"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export XDG_STATE_HOME="$base/state" XDG_CONFIG_HOME="$base/config"
mkdir -m 700 state config
git -C repo update-ref refs/remotes/origin/main HEAD
git -C repo worktree add -q --detach "$base/peer" HEAD
git -C repo worktree add -q --detach "$base/topic" HEAD
admin=$(git -C topic rev-parse --absolute-git-dir)
find topic "$admin" peer "$(git -C peer rev-parse --absolute-git-dir)" -exec touch -t 202001010000 {} +
(umask 077; printf '%s\n' '{}' > disabled.json)
run_retire() {
  target=$1
  shift
  status=0
  PATH=/usr/bin:/bin node_modules/.bin/swarmready worktree retire --repo-dir "$base/repo" \
    --path "$target" --default-branch main --ownership none --min-idle-hours 1 \
    --remote-reachability local-tracking --unknown-ignored-bytes 1024 \
    --classify-command 'echo classify' --export-command 'echo export' \
    --json "$@" >result.json 2>messages || status=$?
  test ! -s messages || { cat messages >&2; exit 1; }
}
expect() {
  EXPECT=$1 STATUS=$status node -e '
    const r = require("./result.json"), row = r.data?.[0];
    const reason = process.env.EXPECT, ok = reason !== "platform-unsupported";
    if (r.ok !== ok || row?.reason !== reason || row.verdict !== (reason === "retired" ? "retired" : "keep") ||
        (process.env.STATUS !== (ok ? "0" : "1")) ||
        (reason === "checkout-process" && !row.process_evidence.some(e => e.processStatus === "active")) ||
        (reason !== "platform-unsupported" && (row.process_visibility !== "same-uid-visible" ||
         !row.exclusions.includes("SIP/TCC") || !row.process_evidence.length ||
         (reason === "retired" && !row.process_evidence.every(e => e.mount === "sample" && e.sameUid > 0))))) {
      console.error(JSON.stringify(r)); process.exit(1);
    }'
}
run_retire "$base/topic" --apply --user-config "$base/owner.json"
expect platform-unsupported
run_retire "$base/topic" --apply --user-config "$base/disabled.json" --process-visibility same-uid-visible
expect platform-unsupported
scoped() {
  run_retire "$base/topic" --user-config "$base/owner.json" --process-visibility same-uid-visible "$@"
}
# Shared runners start and exit same-UID processes between process samples, so
# retirement safely keeps the checkout. Retry only that result (#809).
transient_keep() {
  ATTEMPT=$1 STATUS=$status node -e '
    let r;
    try { r = require("./result.json"); } catch { process.exit(1); }
    const row = r?.data?.[0], evidence = row?.process_evidence;
    const expectedEnvelope =
      row?.reason === "unknown-checkout-process"
        ? process.env.STATUS === "0" && r.ok === true && r.error === null
        : row?.reason === "remove-failed" && process.env.STATUS === "1" && r.ok === false;
    if (!(expectedEnvelope && Array.isArray(r.data) && r.data.length === 1 &&
        row.verdict === "keep" && row.mutated === false &&
        row.process_visibility === "same-uid-visible" &&
        typeof row.exclusions === "string" && row.exclusions.includes("SIP/TCC") &&
        Array.isArray(evidence) && evidence.at(-1)?.processStatus === "changed" &&
        !evidence.some(e => e.processStatus === "active"))) process.exit(1);
    console.error("darwin-retire-smoke: retrying after attempt " + process.env.ATTEMPT + "/4, reason=" +
      row.reason + " process_evidence=" + JSON.stringify(evidence));'
}
scoped_stable() {
  attempt=1
  while :; do
    scoped --apply
    if [ "$attempt" -ge 4 ] || ! transient_keep "$attempt"; then return; fi
    attempt=$((attempt + 1))
  done
}
cat >project.json <<'JSON'
{"version":1,"projectId":"demo","exclude":[],"steps":[],
 "profile":{"allocate":"on-demand","projectId":"demo","slotCount":32,"ports":[{"name":"api","base":45301}],"cachePath":".worktree/profile.json"},
 "retire":{"requiresStoppedServices":true,"releaseHook":{"command":["/usr/bin/false"],"timeoutMs":5000,"outputFormat":"json"},"onFailure":"keep-worktree","removeCheckoutAfter":"recheck"},
 "commands":{"setup":"setup","allocateRetry":"allocate","inspectResource":"inspect","applyProfileAfterStop":"apply","releaseRetry":"retry"}}
JSON
chmod 0600 project.json
scoped --apply --config "$base/project.json"
expect platform-unsupported
node -e '
  const row = require("./result.json").data[0];
  require("node:assert/strict").deepEqual(row, {
    verdict: "keep", reason: "platform-unsupported",
    message: "Native macOS retirement cannot run project release hooks. Keep the checkout and inspect its resources.",
    next: "git -C " + process.cwd() + "/repo" + " worktree list --porcelain"
  })'
# A selector alone never authorizes native removal.
cp -p "$admin/index" index.before
scoped
expect platform-unsupported
test -f topic/.git
cmp index.before "$admin/index"
test ! "$admin/index" -nt index.before
scoped --apply --path "$base/peer"
expect platform-unsupported
scoped --apply --discard-evidence foo=invalid
expect platform-unsupported
# The parent shell keeps a descriptor open throughout the observer scan.
exec 8<topic/.git
scoped_stable
exec 8<&-
expect checkout-process
test -d topic
test -d "$admin"
scoped_stable
expect retired
test ! -e topic
test ! -e "$admin"
scoped --apply
expect platform-unsupported
git -C repo worktree list --porcelain >registered
test "$(grep -c '^worktree ' registered)" = 2
grep -Fxq "worktree $base/peer" registered
test -f peer/.git
git -C repo rev-parse --verify refs/heads/main >/dev/null
# A single linked peer exercises the observation that a primary Keep must skip.
run_retire "$base/repo" --apply --user-config "$base/owner.json" --process-visibility same-uid-visible
STATUS=$status node -e '
  const assert = require("node:assert/strict"), r = require("./result.json");
  assert.equal(process.env.STATUS, "0");
  assert.equal(r.ok, true);
  assert.equal(r.data.length, 1);
  const row = r.data[0];
  assert.equal(row.path, process.cwd() + "/repo");
  assert.equal(row.verdict, "keep");
  assert.equal(row.reason, "primary-checkout");
  assert.deepEqual(row.process_evidence, []);
'
