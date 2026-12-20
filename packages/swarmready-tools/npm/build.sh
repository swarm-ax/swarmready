#!/bin/bash
# Build on Linux x64 using the runtime packs locked by the shared pipeline.
set -euo pipefail
linux_only=${TOOLS_LINUX_ONLY:-false}
macos_only=${TOOLS_MACOS_ONLY:-false}
if [[ $linux_only == true && $macos_only == true ]]; then
  echo "Set TOOLS_LINUX_ONLY or TOOLS_MACOS_ONLY, not both." >&2
  exit 1
fi
cross=$SHARED/engine/tooling/cross
pnpm --dir "$cross" install --frozen-lockfile
pnpm install --frozen-lockfile
pnpm --filter @swarm-ax/swarmready-tools build
# macOS-only builds follow a verified merge group that ran this check on the same commit.
if [[ $macos_only != true ]]; then
  pnpm --filter @swarm-ax/swarmready-tools check:native
fi
output=$PWD
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd packages/swarmready-tools
export SCRIPTC_CHECKER_SERVER=0 SCRIPTC_CODEGEN_SERVER=0
build() (
  name=swarmready-tools-$1
  export SCRIPTC_TARGET=$2
  export SCRIPTC_RUNTIME_PACK="$cross/node_modules/@scriptc/runtime-$1"
  export SCRIPTC_STATE_DIR="$scratch/$1/state"
  export SCRIPTC_CACHE_DIR="$scratch/$1/cache"
  export ZIG_LOCAL_CACHE_DIR="$scratch/$1/zig"
  mkdir -p "$SCRIPTC_STATE_DIR" "$SCRIPTC_CACHE_DIR" "$ZIG_LOCAL_CACHE_DIR"
  test -f "$SCRIPTC_RUNTIME_PACK/runtime-pack.json"
  pnpm exec scriptc build src/cli.ts --node-islands off --strip --no-keep-llvm -o "$output/$name"
  file "$output/$name" | grep -E "$3"
)
wait_for_builds() {
  local pid status=0
  for pid in "$@"; do
    wait "$pid" || status=$?
  done
  return "$status"
}

# Keep at most two compilers active on the build runner.
if [[ $macos_only == true ]]; then
  build darwin-arm64 aarch64-macos 'Mach-O .*arm64'
  exit 0
fi
build linux-x64-gnu x86_64-linux-gnu.2.34 'ELF .*x86-64.*ld-linux-x86-64' &
gnu=$!
build linux-x64-musl x86_64-linux-musl 'ELF .*x86-64.*(musl|statically linked|static-pie)' &
wait_for_builds "$gnu" "$!"
max=$(objdump -T "$output/swarmready-tools-linux-x64-gnu" | grep -oE 'GLIBC_[0-9.]+' | sort -V | tail -1)
if [[ $(printf '%s\n' "$max" GLIBC_2.34 | sort -V | tail -1) != GLIBC_2.34 ]]; then
  echo "linux-x64-gnu requires $max. Rebuild with x86_64-linux-gnu.2.34." >&2
  exit 1
fi
build linux-arm64-gnu aarch64-linux-gnu.2.34 'ELF .*aarch64.*ld-linux-aarch64' &
gnu=$!
build linux-arm64-musl aarch64-linux-musl 'ELF .*aarch64.*(musl|statically linked|static-pie)' &
wait_for_builds "$gnu" "$!"
if [[ $linux_only != true ]]; then
  build darwin-arm64 aarch64-macos 'Mach-O .*arm64'
fi
