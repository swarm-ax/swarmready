#!/bin/sh
# Run inside the installed package fixture with the native launcher on macOS 15.
set -eu
base=$(pwd -P)
cd "$base"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export XDG_STATE_HOME="$base/state" XDG_CONFIG_HOME="$base/config"
mkdir -m 700 state config
git -C repo update-ref refs/remotes/origin/main HEAD
git -C repo worktree add -q --detach "$base/topic" HEAD
admin=$(git -C topic rev-parse --absolute-git-dir)
find topic "$admin" -exec touch -t 202001010000 {} +
(umask 077; printf '%s\n' '{}' > disabled.json)
run_retire() {
  status=0
  PATH=/usr/bin:/bin node_modules/.bin/swarmready worktree retire --repo-dir "$base/repo" \
    --path "$base/topic" --default-branch main --ownership none --min-idle-hours 1 \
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
        (ok && process.env.STATUS !== "0") ||
        (reason !== "platform-unsupported" && (row.process_visibility !== "same-uid-visible" ||
         !row.exclusions.includes("SIP/TCC") || !row.process_evidence.length ||
         (reason === "retired" && !row.process_evidence.every(e => e.mount === "sample" && e.sameUid > 0))))) {
      console.error(JSON.stringify(r)); process.exit(1);
    }'
}
run_retire --user-config "$base/owner.json"
expect platform-unsupported
run_retire --user-config "$base/disabled.json" --process-visibility same-uid-visible
expect platform-unsupported
scoped() {
  run_retire --user-config "$base/owner.json" --process-visibility same-uid-visible "$@"
}
scoped --discard-evidence foo=invalid
expect platform-unsupported
# The parent shell keeps a descriptor open throughout the observer scan.
exec 8<topic/.git
scoped
exec 8<&-
expect checkout-process
test -d topic
test -d "$admin"
scoped
expect retired
test ! -e topic
test ! -e "$admin"
git -C repo worktree list --porcelain >registered
test "$(grep -c '^worktree ' registered)" = 1
git -C repo rev-parse --verify refs/heads/main >/dev/null
