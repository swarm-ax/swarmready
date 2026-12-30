#!/usr/bin/env bash

paths=(
  .nvmrc pnpm-lock.yaml pnpm-workspace.yaml package.json .gitattributes LICENSE tsconfig.json
  packages/swarmready-tools/ .github/workflows/tools-release.yml
  .github/workflows/tools-build.yml .github/workflows/tools-matrix.yml
  .github/workflows/tools-main.yml tools/tools-changed.sh tools/tools-matrix.ts
  tools/tools-reuse.ts tools/git.ts tools/package-assets.ts templates/workflows/ci-recovery.yml
  templates/workflows/design-criteria.yml
)

if [[ ${1:-} == --list ]]; then
  printf '%s\0' "${paths[@]}"
  exit 0
fi

status=0
git diff --quiet --no-ext-diff --no-renames "$BASE_SHA" HEAD -- "${paths[@]}" "$@" || status=$?
case "$status" in
  0) echo 'tools=false' >> "$GITHUB_OUTPUT" ;;
  1) echo 'tools=true' >> "$GITHUB_OUTPUT" ;;
  *) exit "$status" ;;
esac
