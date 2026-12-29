#!/bin/sh
# Run from the directory containing assets/. Use only the local tarballs.
# Pass --inventory-parity with the optimized package artifacts.
set -eu
manager=$1
target=$2
runtime=$3
inventory_parity=${4-}
assets=$PWD/assets
script_dir=$(CDPATH='' cd "$(dirname "$0")" && pwd -P)
prefix=$(mktemp -d)
trap 'rm -rf "$prefix"' EXIT
# Run a worktree command in ./repo through the installed launcher, without the
# build checkout. It must exit 0 with an ok envelope, and stderr may hold only
# the fallback notice. On macOS the contract still uses the Node route.
check_worktree() {
  status=0
  worktree_path=$path
  if [ "$1" = contract ]; then worktree_path=$worktree_node$path; fi
  (cd repo && PATH=$worktree_path ../node_modules/.bin/swarmready worktree "$@" --json) \
    >result.json 2>messages || status=$?
  got=$(CMD=$1 node -e 'let r; try { r = require("./result.json") } catch {}
if (r?.ok === true) {
  if (process.env.CMD !== "inventory") console.log("ok");
  else if (Array.isArray(r.data) && r.data.length === 1 && r.data[0]?.verdict === "keep") console.log("ok");
  else console.log(`ok with ${Array.isArray(r.data) ? r.data.length : typeof r.data} row(s), verdict=${r.data?.[0]?.verdict}`);
} else console.log(typeof r?.error?.code === "string" ? r.error.code : "no JSON envelope")')
  notice=
  if [ "$mode" = fallback ]; then notice="swarmready: native package unavailable, using $runtime dist/cli.js"; fi
  if [ "$got" = ok ] && [ "$status" = 0 ] && [ "$(cat messages)" = "$notice" ]; then return; fi
  want="ok, exit 0"
  if [ "$1" = inventory ]; then want="ok, exit 0, 1 keep row"; fi
  echo "$mode worktree $1: expected $want and stderr \"$notice\"; got $got, exit $status. Output:" >&2
  cat result.json messages >&2
  exit 1
}
# No Git on PATH. Both Linux routes must reach discovery.
check_retire() {
  expected=$1
  shift
  status=0
  PATH=$PWD/runtime node_modules/.bin/swarmready worktree retire --repo-dir repo "$@" --json \
    >retire.json 2>messages || status=$?
  if [ "$mode" = fallback ] && [ "$runtime" = bun ]; then
    want_err='worktree retire needs Node.js'
    if [ "$status" = 127 ] && grep -q "$want_err" messages; then return; fi
    echo "$mode worktree retire ($runtime): expected exit 127 and stderr containing \"$want_err\"; got exit $status. Output:" >&2
    cat retire.json messages >&2
    exit 1
  fi
  want_status=1
  if [ "$expected" = WORKTREE_USAGE ]; then want_status=2; fi
  got=$(EXPECTED=$expected node -e 'let r; try { r = require("./retire.json") } catch {}
const code = r?.error?.code, row = Array.isArray(r?.data) ? r.data[0] : undefined;
const reason = row?.reason;
const expected = process.env.EXPECTED;
const ok = r?.ok === false && (expected === "WORKTREE_USAGE"
  ? code === expected && r.data === null
  : code === "WORKTREE_ACTION_REQUIRED" && r?.data?.length === 1 && row?.verdict === "keep" && reason === expected);
console.log(ok ? "ok" : JSON.stringify(r))')
  if [ "$status" = "$want_status" ] && [ "$got" = ok ] && [ ! -s messages ]; then return; fi
  echo "$mode worktree retire ($runtime): expected $expected for args [$*], exit $want_status and stderr \"\"; got $got, exit $status. Output:" >&2
  cat retire.json messages >&2
  exit 1
}
for mode in native fallback; do
  mkdir "$prefix/$mode"
  cd "$prefix/$mode"
  echo '{"name":"tools-smoke","private":true}' > package.json
  set -- "$assets"/swarm-ax-swarmready-tools-[0-9]*.tgz
  if [ "$mode" = native ]; then
    set -- "$@" "$assets"/swarm-ax-swarmready-tools-"$target"-*.tgz
  fi
  if [ "$manager" = npm ]; then
    npm install --offline --ignore-scripts --no-audit --no-fund --omit=optional "$@"
  else
    if [ "$mode" = native ]; then
      printf "overrides:\n  '@swarm-ax/swarmready-tools-%s': 'file:%s'\n" "$target" "$2" > pnpm-workspace.yaml
      pnpm add --offline --ignore-scripts "$1"
    else
      pnpm add --offline --ignore-scripts --no-optional "$@"
    fi
  fi
  # In fallback mode expose only the selected runtime to the launcher. Native
  # mode exposes none, so evidence and retire run the native build. On macOS
  # check_worktree contract also gets Node.
  mkdir runtime
  worktree_node=
  if [ "$mode" = native ]; then
    case $target in
      darwin-*)
        mkdir worktree-node
        ln -s "$(command -v node)" worktree-node/node
        worktree_node=$PWD/worktree-node:
        ;;
    esac
  else
    ln -s "$(command -v "$runtime")" "runtime/$runtime"
    "$runtime" -e 'import("@swarm-ax/swarmready-tools/evidence").then(m => {
      if (typeof m.createEvidenceStore !== "function") {
        console.error("fallback evidence export: expected createEvidenceStore function; got " + typeof m.createEvidenceStore);
        process.exit(1);
      }
    })'
  fi
  path=$PWD/runtime
  # pnpm generates shell shims that call dirname and sed.
  if [ "$manager" = pnpm ]; then path=$path:/usr/bin:/bin; fi
  for bin in swarmready swarmready-evidence; do
    set -- schema
    if [ "$bin" = swarmready ]; then set -- evidence schema; fi
    status=0
    PATH=$path "node_modules/.bin/$bin" "$@" >schema.json 2>messages || status=$?
    got=$(node -e 'let r; try { r = require("./schema.json") } catch {}
console.log(typeof r?.name === "string" ? r.name : "no JSON schema")')
    notice=
    if [ "$mode" = fallback ]; then notice="swarmready: native package unavailable, using $runtime dist/cli.js"; fi
    if [ "$status" != 0 ] || [ "$got" != evidence ] || [ "$(cat messages)" != "$notice" ]; then
      echo "$mode $bin $*: expected name=evidence, exit 0 and stderr \"$notice\"; got $got, exit $status. Output:" >&2
      cat schema.json messages >&2
      exit 1
    fi
  done
  for tool in agent-guard ci-classify config-ratchet hotspots token-audit; do
    status=0
    PATH=$path "node_modules/.bin/swarmready-$tool" --help --json >tool.json 2>messages || status=$?
    got=$(TOOL=$tool node -e 'let r; try { r = require("./tool.json") } catch {}
console.log(r?.ok === true && r?.data?.name === process.env.TOOL ? "ok" : "bad")')
    notice=
    if [ "$mode" = fallback ]; then notice="swarmready: native package unavailable, using $runtime dist/cli.js"; fi
    if [ "$status" != 0 ] || [ "$got" != ok ] || [ "$(cat messages)" != "$notice" ]; then
      echo "$mode swarmready-$tool --help --json: expected ok, exit 0 and stderr \"$notice\"; got $got, exit $status. Output:" >&2
      cat tool.json messages >&2
      exit 1
    fi
  done
  # Ignore the host's Git configuration: signing or hooks must not break the smoke.
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git init -q -b main repo
  check_worktree contract
  # Warm Git with the same PATH that inventory uses: a cold macOS /usr/bin/git
  # shim can exceed the fixed 2 s inspection timeout, also under Node.
  # Temporary until #618 lands.
  path=$PWD/runtime:/usr/bin:/bin
  PATH=$path GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    git -C repo -c user.name=T -c user.email=test@localhost commit -qm init --allow-empty
  if [ "$mode" = native ] && [ "$inventory_parity" = --inventory-parity ]; then
    node "$script_dir/inventory-smoke.ts" "$PWD/node_modules/.bin/swarmready" \
      "$PWD/node_modules/@swarm-ax/swarmready-tools/dist/cli.js"
  else
    check_worktree inventory --default-branch main --ownership none
  fi
  if [ "$manager" = npm ]; then
    case $target in
      darwin-*)
        check_retire platform-unsupported
        (umask 077
          printf '%s\n' '{"retire":"auto","autoRetireEnabled":true,"darwinProcessVisibility":"same-uid-visible"}' > owner.json)
        check_retire platform-unsupported --mode auto --process-visibility same-uid-visible --user-config "$PWD/owner.json"
        check_retire platform-unsupported --apply --branch main --process-visibility same-uid-visible --user-config "$PWD/owner.json"
        if [ "$mode" = native ] && [ "$inventory_parity" = --inventory-parity ] && [ "$(uname -s)" = Darwin ]; then
          sh "$script_dir/darwin-retire-smoke.sh"
        elif [ "$mode" = fallback ] && [ "$inventory_parity" = --inventory-parity ] && [ "$(uname -s)" = Darwin ]; then
          check_retire platform-unsupported --apply --path "$PWD/topic" --process-visibility same-uid-visible --user-config "$PWD/owner.json"
        fi
        ;;
      linux-*)
        check_retire discovery-failed
        check_retire discovery-failed --process-visibility strict
        check_retire WORKTREE_USAGE --process-visibility same-uid-visible
        ;;
    esac
  fi
done
