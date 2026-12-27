#!/bin/bash
# Build on Linux x64 using the runtime packs locked by the shared pipeline.
set -euo pipefail
linux_only=${TOOLS_LINUX_ONLY:-false}
macos_only=${TOOLS_MACOS_ONLY:-false}
target=${TOOLS_BUILD_TARGET:-}
if [[ $linux_only == true && $macos_only == true ]]; then
  echo "Set TOOLS_LINUX_ONLY or TOOLS_MACOS_ONLY, not both." >&2
  exit 1
fi
case "$target" in
  ''|linux-x64|linux-arm64|darwin-arm64) ;;
  *) echo "Set TOOLS_BUILD_TARGET to linux-x64, linux-arm64, or darwin-arm64." >&2; exit 1 ;;
esac
if [[ ( $linux_only == true && $target == darwin-arm64 ) || ( $macos_only == true && $target == linux-* ) ]]; then
  echo "TOOLS_BUILD_TARGET=$target conflicts with TOOLS_LINUX_ONLY=$linux_only and TOOLS_MACOS_ONLY=$macos_only." >&2
  exit 1
fi
cross=$SHARED/engine/tooling/cross
pnpm --dir "$cross" install --frozen-lockfile
pnpm install --frozen-lockfile
if [[ -z $target ]]; then
  pnpm --filter @swarm-ax/swarmready-tools build
fi
# The package job requires every selected build leg. Linux x64 owns coverage;
# macOS-only runs require a verified merge group that already passed it.
if [[ $macos_only != true && ( -z $target || $target == linux-x64 ) ]]; then
  pnpm --filter @swarm-ax/swarmready-tools check:native
elif [[ -n $target ]]; then
  pnpm --filter @swarm-ax/swarmready-tools exec node registry.ts
fi
output=$PWD
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cache=${TOOLS_COMPILER_CACHE:-$scratch}
cd packages/swarmready-tools
export SCRIPTC_CHECKER_SERVER=0 SCRIPTC_CODEGEN_SERVER=0
build() (
  name=swarmready-tools-$1
  export SCRIPTC_TARGET=$2
  export SCRIPTC_RUNTIME_PACK="$cross/node_modules/@scriptc/runtime-$1"
  export SCRIPTC_STATE_DIR="$scratch/$1/state"
  export SCRIPTC_CACHE_DIR="$cache/$1/cache"
  export ZIG_LOCAL_CACHE_DIR="$cache/$1/zig"
  # scriptc bypasses its caches when the override directories are not private.
  (umask 077; mkdir -p "$SCRIPTC_STATE_DIR" "$SCRIPTC_CACHE_DIR" "$ZIG_LOCAL_CACHE_DIR")
  chmod 700 "$SCRIPTC_STATE_DIR" "$SCRIPTC_CACHE_DIR" "$ZIG_LOCAL_CACHE_DIR"
  test -f "$SCRIPTC_RUNTIME_PACK/runtime-pack.json"
  local dir="$scratch/$1" fixture=
  if [[ ${TOOLS_TRANSPORT_FIXTURES:-false} == true ]]; then
    mkdir -p "$output/transport"
    fixture="$output/transport/fixture-$1"
  fi
  bash native/build-ffi.sh "$dir" "$SCRIPTC_TARGET" "$fixture"
  local flags=(--ffi "$dir/ffi.json" --node-islands off --optimization release --strip --no-keep-llvm)
  pnpm exec scriptc build src/cli.ts "${flags[@]}" -o "$output/$name"
  if [[ -n $fixture ]]; then
    pnpm exec scriptc build native-posix-probe.ts "${flags[@]}" -o "$output/transport/probe-$1"
  fi
  file "$output/$name" | grep -E "$3"
)
wait_for_builds() {
  local pid status=0
  for pid in "$@"; do
    wait "$pid" || status=$?
  done
  return "$status"
}

build_linux() {
  local name=$1 triple=$2 elf=$3 loader=$4 gnu max
  build "$name-gnu" "$triple-linux-gnu.2.34" "ELF .*$elf.*$loader" &
  gnu=$!
  build "$name-musl" "$triple-linux-musl" "ELF .*$elf.*(musl|statically linked|static-pie)" &
  wait_for_builds "$gnu" "$!"
  max=$(readelf --version-info "$output/swarmready-tools-$name-gnu" | grep -oE 'GLIBC_[0-9.]+' | sort -V | tail -1)
  if [[ $(printf '%s\n' "$max" GLIBC_2.34 | sort -V | tail -1) != GLIBC_2.34 ]]; then
    echo "$name-gnu requires $max. Rebuild with $triple-linux-gnu.2.34." >&2
    exit 1
  fi
}

# Keep at most two compilers active on each runner.
if [[ $macos_only != true ]]; then
  if [[ -z $target || $target == linux-x64 ]]; then
    build_linux linux-x64 x86_64 x86-64 ld-linux-x86-64
  fi
  if [[ -z $target || $target == linux-arm64 ]]; then
    build_linux linux-arm64 aarch64 aarch64 ld-linux-aarch64
  fi
fi
if [[ $linux_only != true && ( -z $target || $target == darwin-arm64 ) ]]; then
  build darwin-arm64 aarch64-macos 'Mach-O .*arm64'
fi
