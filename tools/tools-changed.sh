#!/usr/bin/env bash

status=0
git diff --quiet --no-ext-diff --no-renames "$BASE_SHA" HEAD -- \
  .nvmrc pnpm-lock.yaml pnpm-workspace.yaml package.json \
  packages/swarmready-tools/ .github/workflows/tools-release.yml \
  .github/workflows/tools-build.yml .github/workflows/tools-matrix.yml \
  .github/workflows/tools-main.yml tools/tools-changed.sh tools/tools-matrix.ts \
  tools/tools-reuse.ts templates/workflows/ci-recovery.yml "$@" || status=$?
case "$status" in
  0) echo 'tools=false' >> "$GITHUB_OUTPUT" ;;
  1) echo 'tools=true' >> "$GITHUB_OUTPUT" ;;
  *) exit "$status" ;;
esac
