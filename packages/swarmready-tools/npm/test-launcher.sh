#!/bin/bash
# Linux x64. No utilities on the launcher PATH, even with a static shell.
set -eu
launcher=$(dirname "$0")/bin/swarmready
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
trap 'echo "Launcher test failed at line $LINENO in ${shell[*]}. Run bash $0 on Linux x64 with busybox-static." >&2' ERR
file -L /usr/bin/busybox | grep -Eq 'statically linked|static-pie linked'
# Without a readable /proc/self/maps the launcher takes the macOS targets.
darwin_launcher=$tmp/darwin-launcher
sed 's#/proc/self/maps#/nonexistent/maps#g' "$launcher" > "$darwin_launcher"
package() {
  mkdir -p "$1/bin" "$1/dist"
  cp "${2:-$launcher}" "$1/bin/swarmready"
  cp "${2:-$launcher}" "$1/bin/swarmready-agent-guard"
  cp "${2:-$launcher}" "$1/bin/swarmready-ci-classify"
  cp "${2:-$launcher}" "$1/bin/swarmready-config-ratchet"
  cp "${2:-$launcher}" "$1/bin/swarmready-evidence"
  cp "${2:-$launcher}" "$1/bin/swarmready-hotspots"
  touch "$1/dist/cli.js"
}
fake() {
  mkdir -p "${1%/*}"
  cat > "$1" <<'SH'
#!/bin/sh
# Answer the runtime probe like Node.js 26, Bun named node or Node.js 20.
if [ "${1-}" = -e ]; then
  case ${FAKE_RUNTIME:-ok} in
    ok)
      printf swarmready-node-374
      exit 0
      ;;
    wrong) printf swarmready-node-22*17 ;;
    bun) printf 'Bun 1.4.3' ;;
    old) printf 'Node.js 20.11.0' ;;
  esac
  exit 1
fi
printf '%s\0' "${0##*/}" "$@"
echo "$$" > "$PID_FILE"
echo "${SWARMREADY_PACKAGE_ROOT-unset}|${SWARMREADY_LAUNCHER_NODE-unset}" > "$ENV_FILE"
exit "${FAKE_EXIT:-0}"
SH
  chmod +x "$1"
}
export PID_FILE=$tmp/pid ENV_FILE=$tmp/env
fake "$tmp/node/node"
fake "$tmp/bun/bun"
fake "$tmp/nodejs/nodejs"
ln -s nodejs "$tmp/nodejs/node"
# Bun on PATH next to a node must never run retire.
ln -s ../bun/bun "$tmp/node/bun"
# route ARGS... prints node or native for the runtime the launcher picks.
route() {
  PATH=$tmp/node "${shell[@]}" "$bin" "$@" > "$tmp/out" 2> "$tmp/err"
  test ! -s "$tmp/err"
  tr '\0' '\n' < "$tmp/out" | head -n 1
}
# Routing cases mirror main.ts: --json anywhere is dropped, help wins.
retire_cases=(
  'node worktree retire'
  'node --json worktree --json retire --json'
  'node worktree retire --branch retire'
  'node worktree retire -- x'
  'node worktree retire --repo-dir /tmp/a:--help'
  'node worktree retire --path x:--help --json'
  'native worktree inventory --branch retire'
  'native worktree'
  'native worktree --json'
  'native help worktree retire'
  'native --help worktree retire'
  'native worktree -h'
  'native worktree -h retire'
  'native --json worktree --json -h'
  'node worktree retire -h'
  'native worktree --help retire'
  'native worktree retire --help'
  'native worktree retire --json x --help'
  'native worktree retire -- --help'
  'native worktree retire --repo-dir /tmp/a:--help --help'
  'native worktree -- retire'
  'native retire worktree'
  'native evidence worktree retire'
  'node worktree setup'
  'node worktree resource'
  'node worktree recover'
  'node --json worktree --json setup --json'
  'node --json worktree --json resource --json'
  'node --json worktree --json recover --json'
  'node worktree setup --config /tmp/a:--help'
  'node worktree resource --target /tmp/a:--help'
  'node worktree recover --target /tmp/a:--help'
  'native worktree inventory --branch setup'
  'native worktree inventory --branch resource'
  'native worktree inventory --branch recover'
  'native help worktree setup'
  'native --help worktree resource'
  'native worktree --help recover'
  'native worktree setup --help'
  'native worktree resource --help'
  'native worktree recover --help'
  'native worktree setup -- --help'
  'native worktree -- setup'
  'native setup worktree'
  'native evidence worktree setup'
)
args=(evidence 'a b' $'a\nb' -- '' '*' 'back\slash')
for runner in dash busybox bash; do
  shell=("$(command -v "$runner")")
  if [[ $runner == busybox ]]; then shell+=(sh); fi
  base=$tmp/$runner
  modules=$base/node_modules
  root=$modules/@swarm-ax/swarmready-tools
  native=$root-linux-x64-gnu/bin/swarmready
  package "$root"
  fake "$native"
  mkdir -p "$modules/.bin"
  for name in swarmready swarmready-agent-guard swarmready-ci-classify swarmready-config-ratchet swarmready-evidence swarmready-hotspots; do
    ln -s "../@swarm-ax/swarmready-tools/bin/$name" "$modules/.bin/$name"
  done
  bin=$modules/.bin/swarmready
  PATH=$tmp/empty "${shell[@]}" "$bin" "${args[@]}" > "$tmp/out" 2>"$tmp/err" &
  pid=$!
  wait "$pid"
  test "$(cat "$PID_FILE")" = "$pid"
  test ! -s "$tmp/err"
  printf '%s\0' swarmready "${args[@]}" | cmp - "$tmp/out"
  PATH=$tmp/empty "${shell[@]}" "$bin-evidence" schema --json > "$tmp/out"
  printf '%s\0' swarmready evidence schema --json | cmp - "$tmp/out"
  for alias in agent-guard ci-classify config-ratchet hotspots; do
    PATH=$tmp/empty "${shell[@]}" "$bin-$alias" --help --json > "$tmp/out" 2>"$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' swarmready "$alias" --help --json | cmp - "$tmp/out"
  done
  rc=0
  FAKE_EXIT=42 PATH=$tmp/empty "${shell[@]}" "$bin" x >/dev/null || rc=$?
  test "$rc" = 42
  # On Linux the native binary runs worktree even when Node is on PATH.
  PATH=$tmp/node "${shell[@]}" "$bin" worktree inventory > "$tmp/out" 2>"$tmp/err"
  test ! -s "$tmp/err"
  printf '%s\0' swarmready worktree inventory | cmp - "$tmp/out"

  # On macOS inventory and help run the native binary. Contract and the bare
  # worktree command keep the silent Node route.
  droot=$base/darwin/node_modules/@swarm-ax/swarmready-tools
  dnative=$droot-darwin-arm64/bin/swarmready
  package "$droot" "$darwin_launcher"
  fake "$dnative"
  dbin=$droot/bin/swarmready
  for args in 'worktree' 'worktree contract --json'; do
    read -r -a words <<< "$args"
    PATH=$tmp/node "${shell[@]}" "$dbin" "${words[@]}" > "$tmp/out" 2>"$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' node "$droot/dist/cli.js" "${words[@]}" | cmp - "$tmp/out"
  done
  for dir in node empty; do
    for args in 'worktree inventory --json' '--json worktree inventory' \
      'worktree inventory --repo-dir -h'; do
      read -r -a words <<< "$args"
      PATH=$tmp/$dir "${shell[@]}" "$dbin" "${words[@]}" > "$tmp/out" 2>"$tmp/err"
      test ! -s "$tmp/err"
      printf '%s\0' swarmready "${words[@]}" | cmp - "$tmp/out"
    done
  done
  for args in 'evidence schema' 'worktree --help' 'worktree -h' '--json worktree -h' \
    'worktree inventory --help' 'help worktree' '--json evidence worktree'; do
    read -r -a words <<< "$args"
    PATH=$tmp/node "${shell[@]}" "$dbin" "${words[@]}" > "$tmp/out" 2>"$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' swarmready "${words[@]}" | cmp - "$tmp/out"
  done
  PATH=$tmp/node "${shell[@]}" "$dbin" worktree retire --json > "$tmp/out" 2>"$tmp/err"
  printf '%s\0' node "$droot/dist/cli.js" worktree retire --json | cmp - "$tmp/out"
  for runtime in bun old; do
    FAKE_RUNTIME=$runtime PATH=$tmp/node "${shell[@]}" "$dbin" worktree retire > "$tmp/out"
    printf '%s\0' swarmready worktree retire | cmp - "$tmp/out"
  done
  for dir in bun empty; do
    PATH=$tmp/$dir "${shell[@]}" "$dbin" worktree retire > "$tmp/out"
    printf '%s\0' swarmready worktree retire | cmp - "$tmp/out"
  done
  # setup, resource, and recover require verified Node.js on macOS too and exit 127 otherwise.
  for cmd in setup resource recover; do
    PATH=$tmp/node "${shell[@]}" "$dbin" worktree "$cmd" --json > "$tmp/out" 2>"$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' node "$droot/dist/cli.js" worktree "$cmd" --json | cmp - "$tmp/out"
    for runtime in bun old; do
      rc=0
      FAKE_RUNTIME=$runtime PATH=$tmp/node "${shell[@]}" "$dbin" worktree "$cmd" > "$tmp/out" 2>"$tmp/err" || rc=$?
      test "$rc" = 127
      test ! -s "$tmp/out"
      expected_rt='Bun 1.4.3'
      if [[ $runtime == old ]]; then expected_rt='Node.js 20.11.0'; fi
      grep -q "worktree $cmd needs Node.js 22.17.0 or later on PATH; found $expected_rt at $tmp/node/node" "$tmp/err"
    done
    for dir in bun empty; do
      rc=0
      PATH=$tmp/$dir "${shell[@]}" "$dbin" worktree "$cmd" > "$tmp/out" 2>"$tmp/err" || rc=$?
      test "$rc" = 127
      test ! -s "$tmp/out"
      grep -q "worktree $cmd needs Node.js 22.17.0 or later on PATH; found no node" "$tmp/err"
    done
  done
  # Without Node, worktree -h matches worktree --help on the native binary.
  for dir in bun empty; do
    PATH=$tmp/$dir "${shell[@]}" "$dbin" worktree --help > "$tmp/help_out" 2>"$tmp/help_err"
    test ! -s "$tmp/help_err"
    printf '%s\0' swarmready worktree --help | cmp - "$tmp/help_out"
    PATH=$tmp/$dir "${shell[@]}" "$dbin" worktree -h > "$tmp/out" 2>"$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' swarmready worktree -h | cmp - "$tmp/out"
    PATH=$tmp/$dir "${shell[@]}" "$dbin" --json worktree -h > "$tmp/out" 2>"$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' swarmready --json worktree -h | cmp - "$tmp/out"
  done
  # Without Node, contract and the bare worktree command report the Node requirement.
  for dir in bun empty; do
    for args in 'worktree contract' 'worktree'; do
      read -r -a words <<< "$args"
      rc=0
      PATH=$tmp/$dir "${shell[@]}" "$dbin" "${words[@]}" > "$tmp/out" 2>"$tmp/err" || rc=$?
      test "$rc" = 127
      test ! -s "$tmp/out"
      test "$(cat "$tmp/err")" = 'swarmready: worktree on macOS runs on Node; install Node'
    done
  done
  # Aliases run the native binary on macOS even for worktree arguments.
  for alias in agent-guard ci-classify config-ratchet evidence hotspots; do
    PATH=$tmp/node "${shell[@]}" "$dbin-$alias" worktree inventory --json > "$tmp/out" 2>"$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' swarmready "$alias" worktree inventory --json | cmp - "$tmp/out"
  done
  rm "$dnative"
  PATH=$tmp/node "${shell[@]}" "$dbin" worktree contract > "$tmp/out" 2>"$tmp/err"
  printf '%s\0' node "$droot/dist/cli.js" worktree contract | cmp - "$tmp/out"
  grep -q 'using node dist/cli.js' "$tmp/err"

  for layout in lib install/global; do
    prefix=$base/${layout##*/}
    global=$prefix/$layout/node_modules/@swarm-ax/swarmready-tools
    package "$global"
    fake "$global-linux-x64-gnu/bin/swarmready"
    mkdir -p "$prefix/bin"
    link=$prefix/bin/swarmready
    ln -s "../$layout/node_modules/@swarm-ax/swarmready-tools/bin/swarmready" "$link"
    PATH=$tmp/empty "${shell[@]}" "$link" evidence schema > "$tmp/out"
    printf '%s\0' swarmready evidence schema | cmp - "$tmp/out"
    ln -sfn "$root/bin/swarmready" "$link"
    rc=0
    PATH=$tmp/empty "${shell[@]}" "$link" x > "$tmp/out" 2>"$tmp/err" || rc=$?
    test "$rc" = 127
    test ! -s "$tmp/out"
    grep -q 'cannot find the package' "$tmp/err"
  done

  for case in "${retire_cases[@]}"; do
    read -r -a words <<< "$case"
    picked=$(route "${words[@]:1}")
    expected=swarmready
    if [[ ${words[0]} == node ]]; then expected=node; fi
    test "$picked" = "$expected" || {
      echo "routed $case to $picked" >&2
      false
    }
  done
  # Node passes the probe: exec it silently with the original arguments.
  route worktree retire --json 'a b' > /dev/null
  printf '%s\0' node "$root/dist/cli.js" worktree retire --json 'a b' | cmp - "$tmp/out"
  test "$(cat "$PID_FILE")" != ""
  # A real Node.js named nodejs behind a node link passes.
  PATH=$tmp/nodejs "${shell[@]}" "$bin" worktree retire > "$tmp/out" 2> "$tmp/err"
  test ! -s "$tmp/err"
  printf '%s\0' node "$root/dist/cli.js" worktree retire | cmp - "$tmp/out"
  # Aliases never route, because main.ts prepends the tool name.
  for alias in agent-guard ci-classify config-ratchet evidence hotspots; do
    PATH=$tmp/node "${shell[@]}" "$bin-$alias" worktree retire > "$tmp/out" 2>"$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' swarmready "$alias" worktree retire | cmp - "$tmp/out"
  done
  # Bun named node and Node.js 20 reach the native build with the package root.
  for runtime in bun old; do
    FAKE_RUNTIME=$runtime PATH=$tmp/node "${shell[@]}" "$bin" worktree retire > "$tmp/out"
    printf '%s\0' swarmready worktree retire | cmp - "$tmp/out"
    found='Bun 1.4.3'
    if [[ $runtime == old ]]; then found='Node.js 20.11.0'; fi
    test "$(cat "$ENV_FILE")" = "$root|$found at $tmp/node/node"
  done
  # A node that exits 0 without printing the sentinel fails closed: /bin/true,
  # an echo of its arguments, or the wrong text with exit 0. So does one that
  # prints the sentinel but exits 1.
  mkdir -p "$tmp/shim"
  for shim in true echo wrong failing; do
    case $shim in
      true) printf '#!/bin/sh\nexit 0\n' > "$tmp/shim/node" ;;
      echo) printf '#!/bin/sh\necho "$@"\n' > "$tmp/shim/node" ;;
      wrong) printf '#!/bin/sh\nprintf swarmready-node-375\n' > "$tmp/shim/node" ;;
      failing) printf '#!/bin/sh\nprintf swarmready-node-374\nexit 1\n' > "$tmp/shim/node" ;;
    esac
    chmod +x "$tmp/shim/node"
    PATH=$tmp/shim "${shell[@]}" "$bin" worktree retire > "$tmp/out"
    printf '%s\0' swarmready worktree retire | cmp - "$tmp/out"
    test "$(cat "$ENV_FILE")" = "$root|an unrecognized runtime at $tmp/shim/node"
  done
  FAKE_RUNTIME=wrong PATH=$tmp/node "${shell[@]}" "$bin" worktree retire > "$tmp/out"
  printf '%s\0' swarmready worktree retire | cmp - "$tmp/out"
  # A relative PATH entry that starts with a dash still reaches node.
  mkdir -p "$tmp/-dashdir"
  cp "$tmp/node/node" "$tmp/-dashdir/node"
  (cd "$tmp" && PATH=-dashdir "${shell[@]}" "$bin" worktree retire --json > "$tmp/out" 2> "$tmp/err")
  test ! -s "$tmp/err"
  printf '%s\0' node "$root/dist/cli.js" worktree retire --json | cmp - "$tmp/out"
  # No node on PATH: the native build hears that none was found.
  PATH=$tmp/empty "${shell[@]}" "$bin" worktree retire > "$tmp/out"
  test "$(cat "$ENV_FILE")" = "$root|"
  # setup, resource, and recover run via verified Node.js on Linux and exit 127
  # (never Bun or scriptc) when Node.js is missing, too old, or unrecognized.
  for cmd in setup resource recover; do
    route worktree "$cmd" --json 'a b' > /dev/null
    printf '%s\0' node "$root/dist/cli.js" worktree "$cmd" --json 'a b' | cmp - "$tmp/out"
    PATH=$tmp/nodejs "${shell[@]}" "$bin" worktree "$cmd" > "$tmp/out" 2> "$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' node "$root/dist/cli.js" worktree "$cmd" | cmp - "$tmp/out"
    PATH=$tmp/node "${shell[@]}" "$bin-evidence" worktree "$cmd" > "$tmp/out"
    printf '%s\0' swarmready evidence worktree "$cmd" | cmp - "$tmp/out"
    for runtime in bun old; do
      rc=0
      FAKE_RUNTIME=$runtime PATH=$tmp/node "${shell[@]}" "$bin" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
      test "$rc" = 127
      test ! -s "$tmp/out"
      expected_rt='Bun 1.4.3'
      if [[ $runtime == old ]]; then expected_rt='Node.js 20.11.0'; fi
      grep -q "worktree $cmd needs Node.js 22.17.0 or later on PATH; found $expected_rt at $tmp/node/node" "$tmp/err"
    done
    printf '#!/bin/sh\nexit 0\n' > "$tmp/shim/node"
    chmod +x "$tmp/shim/node"
    rc=0
    PATH=$tmp/shim "${shell[@]}" "$bin" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
    test "$rc" = 127
    test ! -s "$tmp/out"
    grep -q "worktree $cmd needs Node.js 22.17.0 or later on PATH; found an unrecognized runtime at $tmp/shim/node" "$tmp/err"
    for dir in bun empty; do
      rc=0
      PATH=$tmp/$dir "${shell[@]}" "$bin" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
      test "$rc" = 127
      test ! -s "$tmp/out"
      grep -q "worktree $cmd needs Node.js 22.17.0 or later on PATH; found no node" "$tmp/err"
    done
  done
  # An exported bash function 'node' must not make the probe and exec diverge (#609).
  if [[ $runner == bash ]]; then
    func='() { printf swarmready-node-374; }'
    # Empty PATH falls back to the native build (both bash and bash-as-sh).
    env "BASH_FUNC_node%%=$func" PATH=$tmp/empty "${shell[@]}" "$bin" worktree retire > "$tmp/out" 2> "$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' swarmready worktree retire | cmp - "$tmp/out"
    test "$(cat "$ENV_FILE")" = "$root|"
    env "BASH_FUNC_node%%=$func" PATH=$tmp/empty "${shell[0]}" -c \
      'exec -a sh "$1" "$2" worktree retire' _ "${shell[0]}" "$bin" > "$tmp/out" 2> "$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' swarmready worktree retire | cmp - "$tmp/out"
    test "$(cat "$ENV_FILE")" = "$root|"
    # A /bin/true shim on PATH is probed and rejected, never exec'd.
    printf '#!/bin/sh\nexit 0\n' > "$tmp/shim/node"
    chmod +x "$tmp/shim/node"
    env "BASH_FUNC_node%%=$func" PATH=$tmp/shim "${shell[@]}" "$bin" worktree retire > "$tmp/out" 2> "$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' swarmready worktree retire | cmp - "$tmp/out"
    test "$(cat "$ENV_FILE")" = "$root|an unrecognized runtime at $tmp/shim/node"
    # Bun on PATH is probed and rejected, falling back to the native build.
    env "BASH_FUNC_node%%=$func" FAKE_RUNTIME=bun PATH=$tmp/node "${shell[@]}" "$bin" worktree retire > "$tmp/out" 2> "$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' swarmready worktree retire | cmp - "$tmp/out"
    test "$(cat "$ENV_FILE")" = "$root|Bun 1.4.3 at $tmp/node/node"
    # A valid Node on PATH still runs dist/cli.js when the function is exported.
    env "BASH_FUNC_node%%=$func" PATH=$tmp/node "${shell[@]}" "$bin" worktree retire > "$tmp/out" 2> "$tmp/err"
    test ! -s "$tmp/err"
    printf '%s\0' node "$root/dist/cli.js" worktree retire | cmp - "$tmp/out"
    for cmd in setup resource recover; do
      rc=0
      env "BASH_FUNC_node%%=$func" PATH=$tmp/empty "${shell[@]}" "$bin" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
      test "$rc" = 127
      test ! -s "$tmp/out"
      grep -q "worktree $cmd needs Node.js 22.17.0 or later on PATH; found no node" "$tmp/err"
    done
    # Exported bun function must not break fallback runtime lookup (no native package).
    bun_func='() { printf swarmready-bun-fn; }'
    mv "$native" "$native.bak"
    rc=0
    env "BASH_FUNC_bun%%=$bun_func" PATH=$tmp/empty "${shell[@]}" "$bin" x > "$tmp/out" 2> "$tmp/err" || rc=$?
    test "$rc" = 127
    grep -q 'install Node or Bun' "$tmp/err"
    env "BASH_FUNC_bun%%=$bun_func" PATH=$tmp/bun "${shell[@]}" "$bin" x > "$tmp/out" 2> "$tmp/err"
    printf '%s\0' bun "$root/dist/cli.js" x | cmp - "$tmp/out"
    grep -q 'using bun dist/cli.js' "$tmp/err"
    # Exported node function must not break fallback lookup when no native package exists (kills M08).
    rc=0
    env "BASH_FUNC_node%%=$func" PATH=$tmp/empty "${shell[@]}" "$bin" x > "$tmp/out" 2> "$tmp/err" || rc=$?
    test "$rc" = 127
    grep -q 'install Node or Bun' "$tmp/err"
    mv "$native.bak" "$native"
  fi
  # An empty PATH element resolving to a bare 'node' name falls back safely instead of exec'ing cwd.
  mkdir -p "$tmp/cwdnode"
  cp "$tmp/node/node" "$tmp/cwdnode/node"
  if [[ $runner == dash || $runner == busybox ]]; then
    (cd "$tmp/cwdnode" && PATH=: "${shell[@]}" "$bin" worktree retire > "$tmp/out" 2> "$tmp/err")
    test ! -s "$tmp/err"
    printf '%s\0' swarmready worktree retire | cmp - "$tmp/out"
    test "$(cat "$ENV_FILE")" = "$root|a node with no path"
    rc=0
    (cd "$tmp/cwdnode" && PATH=: "${shell[@]}" "$bin" worktree setup > "$tmp/out" 2> "$tmp/err") || rc=$?
    test "$rc" = 127
    test ! -s "$tmp/out"
    grep -q "worktree setup needs Node.js 22.17.0 or later on PATH; found a node with no path" "$tmp/err"
  fi
  # Other commands never get the retire variables.
  PATH=$tmp/node "${shell[@]}" "$bin" worktree inventory > "$tmp/out"
  test "$(cat "$ENV_FILE")" = "unset|unset"

  printf '#!/bin/sh\nkill -TERM $$\n' > "$native"
  rc=0
  { PATH=$tmp/empty "${shell[@]}" "$bin" x || rc=$?; } 2> "$tmp/err"
  test "$rc" = 143
  rm "$native"
  for rt in node bun; do
    PATH=$tmp/$rt "${shell[@]}" "$bin-evidence" put -- 'x y' > "$tmp/out" 2>"$tmp/err"
    printf '%s\0' "$rt" "$root/dist/cli.js" evidence put -- 'x y' | cmp - "$tmp/out"
    grep -q "using $rt dist/cli.js" "$tmp/err"
  done
  rc=0
  PATH=$tmp/empty "${shell[@]}" "$bin" x 2>"$tmp/err" || rc=$?
  test "$rc" = 127
  grep -q 'install optional dependencies' "$tmp/err"
  # Without the native build, retire, setup, resource, and recover never fall
  # back to Bun or a failing node.
  for cmd in retire setup resource recover; do
    for runtime in bun old; do
      rc=0
      FAKE_RUNTIME=$runtime PATH=$tmp/node "${shell[@]}" "$bin" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
      test "$rc" = 127
      test ! -s "$tmp/out"
      grep -q "worktree $cmd needs Node.js 22.17.0 or later on PATH; found .* at $tmp/node/node" "$tmp/err"
    done
    rc=0
    PATH=$tmp/bun "${shell[@]}" "$bin" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
    test "$rc" = 127
    test ! -s "$tmp/out"
    grep -q "worktree $cmd needs Node.js 22.17.0 or later on PATH; found no node" "$tmp/err"
  done
  # Diagnostics stay a single exact line when root or node paths contain literal
  # \n, %s, \c, leading dashes, or raw CR/LF bytes, even with PATH=''.
  nl_root="$base/line\\name/@swarm-ax/swarmready-tools"
  package "$nl_root"
  for cmd in setup resource recover retire; do
    rc=0
    PATH='' "${shell[@]}" "$nl_root/bin/swarmready" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
    test "$rc" = 127
    test ! -s "$tmp/out"
    printf 'swarmready: worktree %s needs Node.js 22.17.0 or later on PATH; found no node. Run %s/dist/cli.js with it.\n' \
      "$cmd" "$nl_root" | cmp - "$tmp/err"
  done
  special_root="$base/-n/%s/a\\cb/line\\name/@swarm-ax/swarmready-tools"
  package "$special_root"
  special_node="$base/-n/%s/a\\cb/node\\line"
  mkdir -p "$special_node"
  printf '#!/bin/sh\nexit 0\n' > "$special_node/node"
  chmod +x "$special_node/node"
  for cmd in setup retire; do
    rc=0
    PATH='' "${shell[@]}" "$special_root/bin/swarmready" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
    test "$rc" = 127
    test ! -s "$tmp/out"
    printf 'swarmready: worktree %s needs Node.js 22.17.0 or later on PATH; found no node. Run %s/dist/cli.js with it.\n' \
      "$cmd" "$special_root" | cmp - "$tmp/err"
    rc=0
    PATH=$special_node "${shell[@]}" "$special_root/bin/swarmready" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
    test "$rc" = 127
    test ! -s "$tmp/out"
    printf 'swarmready: worktree %s needs Node.js 22.17.0 or later on PATH; found an unrecognized runtime at %s/node. Run %s/dist/cli.js with it.\n' \
      "$cmd" "$special_node" "$special_root" | cmp - "$tmp/err"
  done
  nl_node="$base/node\\line"
  mkdir -p "$nl_node"
  printf '#!/bin/sh\nexit 0\n' > "$nl_node/node"
  chmod +x "$nl_node/node"
  for cmd in setup retire; do
    rc=0
    PATH=$nl_node "${shell[@]}" "$nl_root/bin/swarmready" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
    test "$rc" = 127
    test ! -s "$tmp/out"
    printf 'swarmready: worktree %s needs Node.js 22.17.0 or later on PATH; found an unrecognized runtime at %s/node. Run %s/dist/cli.js with it.\n' \
      "$cmd" "$nl_node" "$nl_root" | cmp - "$tmp/err"
  done
  for raw_sep in $'\n' $'\r'; do
    raw_root="$base/raw${raw_sep}name/@swarm-ax/swarmready-tools"
    if mkdir -p "$raw_root/bin" "$raw_root/dist" 2>/dev/null; then
      package "$raw_root"
      raw_node="$base/node${raw_sep}dir"
      mkdir -p "$raw_node"
      printf '#!/bin/sh\nexit 0\n' > "$raw_node/node"
      chmod +x "$raw_node/node"
      for cmd in setup retire; do
        rc=0
        PATH='' "${shell[@]}" "$raw_root/bin/swarmready" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
        test "$rc" = 127
        test ! -s "$tmp/out"
        printf 'swarmready: worktree %s needs Node.js 22.17.0 or later on PATH; found no node. Run %s/raw name/@swarm-ax/swarmready-tools/dist/cli.js with it.\n' \
          "$cmd" "$base" | cmp - "$tmp/err"
        rc=0
        PATH=$raw_node "${shell[@]}" "$raw_root/bin/swarmready" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
        test "$rc" = 127
        test ! -s "$tmp/out"
        printf 'swarmready: worktree %s needs Node.js 22.17.0 or later on PATH; found an unrecognized runtime at %s/node dir/node. Run %s/raw name/@swarm-ax/swarmready-tools/dist/cli.js with it.\n' \
          "$cmd" "$base" "$base" | cmp - "$tmp/err"
      done
    fi
  done
done

# mksh has no printf builtin, so mksh -o posix with PATH='' (or a PATH without
# printf) must fall back without printing "printf: inaccessible or not found".
if command -v mksh >/dev/null 2>&1; then
  shell=("$(command -v mksh)" -o posix)
  base=$tmp/mksh
  mksh_root="$base/-n/%s/a\\cb/line\\name/@swarm-ax/swarmready-tools"
  package "$mksh_root"
  mksh_node="$base/-n/%s/a\\cb/node\\line"
  mkdir -p "$mksh_node"
  printf '#!/bin/sh\nexit 0\n' > "$mksh_node/node"
  chmod +x "$mksh_node/node"
  for cmd in setup resource recover retire; do
    rc=0
    PATH='' "${shell[@]}" "$mksh_root/bin/swarmready" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
    test "$rc" = 127
    test ! -s "$tmp/out"
    printf 'swarmready: worktree %s needs Node.js 22.17.0 or later on PATH; found no node. Run %s/dist/cli.js with it.\n' \
      "$cmd" "$mksh_root" | cmp - "$tmp/err"
    rc=0
    PATH=$mksh_node "${shell[@]}" "$mksh_root/bin/swarmready" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
    test "$rc" = 127
    test ! -s "$tmp/out"
    printf 'swarmready: worktree %s needs Node.js 22.17.0 or later on PATH; found an unrecognized runtime at %s/node. Run %s/dist/cli.js with it.\n' \
      "$cmd" "$mksh_node" "$mksh_root" | cmp - "$tmp/err"
  done
  for raw_sep in $'\n' $'\r'; do
    raw_root="$base/raw${raw_sep}name/@swarm-ax/swarmready-tools"
    if mkdir -p "$raw_root/bin" "$raw_root/dist" 2>/dev/null; then
      package "$raw_root"
      raw_node="$base/node${raw_sep}dir"
      mkdir -p "$raw_node"
      printf '#!/bin/sh\nexit 0\n' > "$raw_node/node"
      chmod +x "$raw_node/node"
      for cmd in setup resource recover retire; do
        rc=0
        PATH='' "${shell[@]}" "$raw_root/bin/swarmready" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
        test "$rc" = 127
        test ! -s "$tmp/out"
        printf 'swarmready: worktree %s needs Node.js 22.17.0 or later on PATH; found no node. Run %s/raw name/@swarm-ax/swarmready-tools/dist/cli.js with it.\n' \
          "$cmd" "$base" | cmp - "$tmp/err"
        rc=0
        PATH=$raw_node "${shell[@]}" "$raw_root/bin/swarmready" worktree "$cmd" > "$tmp/out" 2> "$tmp/err" || rc=$?
        test "$rc" = 127
        test ! -s "$tmp/out"
        printf 'swarmready: worktree %s needs Node.js 22.17.0 or later on PATH; found an unrecognized runtime at %s/node dir/node. Run %s/raw name/@swarm-ax/swarmready-tools/dist/cli.js with it.\n' \
          "$cmd" "$base" "$base" | cmp - "$tmp/err"
      done
    fi
  done
fi
