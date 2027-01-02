---
package: swarmready-tools
bump: patch
section: Changed
---

- Add a strict allowlist `parseGitIndex` fast-path to Gate 61 (`gates/index-state.ts`) for clean v2/v3/v4 indexes containing only known optional extensions (`TREE`, `REUC`, `UNTR`, `FSMN`, `EOIE`, `IEOT`), v3/v4 extended flags within `0x6000` (`CE_INTENT_TO_ADD | CE_SKIP_WORKTREE`), and regular or gitlink modes without `skipWorktree` or `assumeValid`, falling back to `git ls-files -v --stage -z` on anything else (Part of #889).
