#!/bin/bash
# Use the same archive and manifest for release builds and local smoke builds.
set -euo pipefail
native=$(cd "$(dirname "$0")" && pwd)
dest=$1
target=${2:-}
mkdir -p "$dest"
cc=("${CC:-cc}")
ar=("${AR:-ar}")
flags=(-std=c11 -O2 -Wall -Wextra -Werror)
if [[ -n $target ]]; then
  cc=("${ZIG:-zig}" cc -target "$target")
  ar=("${ZIG:-zig}" ar)
fi
if [[ $target != *-macos && $(uname -s) != Darwin ]]; then
  flags+=(-ffunction-sections -fdata-sections)
fi
"${cc[@]}" "${flags[@]}" -c "$native"/posix-proc.c -o "$dest"/posix-proc.o
"${ar[@]}" rcs "$dest"/libswarmready-posix.a "$dest"/posix-proc.o
node --input-type=module - "$native"/ffi.coverage.json "$dest"/ffi.json <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const manifest = JSON.parse(readFileSync(process.argv[2], "utf8"));
manifest.libraries = ["./libswarmready-posix.a"];
writeFileSync(process.argv[3], JSON.stringify(manifest) + "\n");
JS
if [[ -n ${3:-} ]]; then
  "${cc[@]}" "${flags[@]}" -o "$3" "$native"/posix-proc-fixture.c
  if [[ $target == *-linux-gnu* ]]; then
    "${cc[@]}" "${flags[@]}" -shared -fPIC -o "$3.mountinfo.so" "$native"/mountinfo-fixture.c -ldl
  fi
fi
