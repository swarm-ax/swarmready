#!/bin/bash
# Build on Linux x64 using the runtime packs locked by the shared pipeline.
set -euo pipefail
cross=$SHARED/engine/tooling/cross
pnpm --dir "$cross" install --frozen-lockfile
pnpm install --frozen-lockfile
pnpm --filter @swarm-ax/swarmready-tools build
pnpm --filter @swarm-ax/swarmready-tools check:native
output=$PWD
cd packages/swarmready-tools
export SCRIPTC_CHECKER_SERVER=0 SCRIPTC_CODEGEN_SERVER=0
build() (
  name=swarmready-tools-$1
  export SCRIPTC_TARGET=$2
  export SCRIPTC_RUNTIME_PACK="$cross/node_modules/@scriptc/runtime-$1"
  test -f "$SCRIPTC_RUNTIME_PACK/runtime-pack.json"
  pnpm exec scriptc build src/cli.ts --node-islands off --strip --no-keep-llvm -o "$output/$name"
  file "$output/$name" | grep -E "$3"
)
build linux-x64-gnu x86_64-linux-gnu.2.34 'ELF .*x86-64.*ld-linux-x86-64'
max=$(objdump -T "$output/swarmready-tools-linux-x64-gnu" | grep -oE 'GLIBC_[0-9.]+' | sort -V | tail -1)
if [[ $(printf '%s\n' "$max" GLIBC_2.34 | sort -V | tail -1) != GLIBC_2.34 ]]; then
  echo "linux-x64-gnu requires $max. Rebuild with x86_64-linux-gnu.2.34." >&2
  exit 1
fi
build linux-x64-musl x86_64-linux-musl 'ELF .*x86-64.*(musl|statically linked|static-pie)'
build linux-arm64-gnu aarch64-linux-gnu.2.34 'ELF .*aarch64.*ld-linux-aarch64'
build linux-arm64-musl aarch64-linux-musl 'ELF .*aarch64.*(musl|statically linked|static-pie)'
build darwin-arm64 aarch64-macos 'Mach-O .*arm64'
