# Worktree lifecycle cases

This inventory and proposed fixture catalog cover [#409](https://github.com/swarm-ax/swarmready/issues/409). The shared tool owns checkout creation, setup dispatch, inventory, and retirement. Projects supply setup and resource policy. The evidence store in [#400](https://github.com/swarm-ax/swarmready/issues/400) supplies export proof.

## Existing tooling

### agent-orchestration

The harness creates the checkout. The setup script installs from the pinned lockfile in the engine workspace, tries the offline store first, retries with cache preference, and prints installer output. `orch.py worktrees` reads NUL-delimited Git registrations and reports a verdict per checkout. Its display ID is the basename, with a path-hash suffix when basenames collide. Unfiltered inventory caches the count of eligible detached checkouts for `board` and `tick`. The caller's checkout is excluded from the advisory. Filtered runs leave the full summary intact.

`--retire` re-inspects the selected paths and branches, derives eligibility again, and calls unforced Git removal. It leaves other registrations alone. Landing can advise or auto-retire through the GitHub adapter. See the [source](https://github.com/swarm-ax/agent-orchestration/blob/3eb246725bb80b537a41cf663eb9f4c80b2ba658/skills/agent-orchestration/scripts/orch_worktrees.py), [fixtures](https://github.com/swarm-ax/agent-orchestration/blob/3eb246725bb80b537a41cf663eb9f4c80b2ba658/tests/test_worktrees.py), and [setup script](https://github.com/swarm-ax/agent-orchestration/blob/3eb246725bb80b537a41cf663eb9f4c80b2ba658/scripts/worktree-setup.sh). [Issue #1026](https://github.com/swarm-ax/agent-orchestration/issues/1026) proposed adapter-free branch retirement and Git pruning. [PR #1028](https://github.com/swarm-ax/agent-orchestration/pull/1028) shipped the Git and forge guards. [PR #1044](https://github.com/swarm-ax/agent-orchestration/pull/1044) corrected the advisory cache and caller exclusion.

### Sibling A

Setup installs dependencies and copies required environment files from the primary checkout, overwriting destinations and failing on a failed required copy. Runtime tooling separately selects or reuses a profile by checkout path, allocates named service ports, and records ownership in a local profile and a locked registry. The allocator accounts for reserved slots and checks ports on new allocations.

The retire command selects a Git registration by path. It refuses primary, invoking, locked, and dirty checkouts. It checks provider identity, owners, and occupied services, releases the stopped profile and verified owned resources, and preserves volumes. It repeats the cleanliness check before unforced Git removal. The command has no publication, PR, or idle-age gate.

### Sibling B

Harness setup installs from the lockfile, resolves the configuration source through the harness or Git, preserves existing private files, reports missing sources, and skips checkout-owned records. Resource acquisition runs separately. The Git inventory reads paths, branches, HEADs, locks, and prunable flags. A separate inventory reads resource state and owner records.

The retire command requires a canonical, reachable, registered, unlocked linked checkout. It protects the primary checkout and checks the invoking cwd as described in [WL-protected-checkout](#wl-protected-checkout). It checks tracked files, untracked files, and submodule status. It holds admission through owner-scoped release and repeated Git checks, removes without force, and verifies deregistration. Uncertain ownership or incomplete closure blocks release. The separate branch reconciler uses terminal PR state and revision ancestry to qualify resource release. Checkout removal has no publication, PR, or idle-age gate.

### T3 Code

T3 Code creates a linked worktree for a thread under a configurable root. Create actions can block startup until setup finishes. Automatic cleanup is opt-in, with inactivity, settlement, and merge triggers, including squash and rebase merges. Active sessions and shared worktrees are protected. The default policy protects tracked edits and untracked files. Projects can change how ignored and untracked files are handled. The cleanup UI reports removed, kept, and orphaned directories. Orphans stay outside automatic deletion. [Project settings](https://t3.codes/docs/project-settings#storage-cleanup), [project actions](https://t3.codes/docs/t3-json#project-actions-scripts).

### Codex desktop

Codex creates a detached linked checkout from the selected commit, by default under `$CODEX_HOME/worktrees`, and associates it with a chat. A local environment script can install dependencies. Managed local worktrees can copy selected ignored files through `.worktreeinclude` and carry source edits into the new checkout. Archive and retention cleanup protect pinned and in-progress chats. Codex snapshots work before deleting a managed checkout and offers restoration on reopening the chat. [Codex worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees).

The harness descriptions cover their managed checkouts. Swarmready's rules cover [setup](../rules/process/silent-worktree-setup.md), [dependency sync](../rules/process/worktree-dependency-sync.md), [retirement](../rules/process/worktree-retire-command.md), [owned resources](../rules/process/worktree-owned-resources.md), and [external evidence](../rules/process/evidence-outside-worktree.md). The [observations](../research/worktree-lifecycle-agent-evidence.md) recorded four missing-admin failures in 58 retirements and 14 orphaned database projects after direct harness removal. Those counts describe the existing workflow. The proposed tool has yet to be measured.

Use the `WL-<case-slug>` identifiers in test names. Give each new case a descriptive slug and its own block. Keep its ID and lowercase explicit anchor when changing the title. The `validate` job runs `node tools/check.ts`, which rejects duplicate IDs, missing case anchors, and links to unknown case anchors. **Differs** marks different outcomes or a check present in only some inspected tools.

## Setup cases

Use a temporary repository with a primary checkout, a linked target and trusted project configuration. Unless a case overrides them, explicitly configure `preserve` and `fail` in the fixture. Record hook calls and compare resulting files, readiness and durable owner records. On failure leave setup incomplete, report completed steps and print the exact configured repair command.

<a name="wl-setup-dispatch"></a>

### WL-setup-dispatch One setup path for create and attach

Create a checkout with the tool and attach an equivalent harness registration. Assert identical dispatch, preserved local edits, excluded owner records and the same readiness result. Replay from identical initial state with fixed identities and clock. Compare resulting project files and owner records byte for byte.

<a name="wl-setup-legacy-revision"></a>

### WL-setup-legacy-revision Revision predates setup

Check out a commit without the repository hook or wrapper. Assert the trusted setup entry point still runs before use.

<a name="wl-setup-source"></a>

### WL-setup-source Primary and target paths

Pass both canonical paths, then omit the source. Verify the parent of the Git common directory is the primary checkout before using it as the fallback. Omit the source again with a bare common repository and separately with `git init --separate-git-dir` outside the primary tree. Assert the unverified parent fails before any copy and prints the repair command.

<a name="wl-setup-primary"></a>

### WL-setup-primary Primary checkout as target

Pass the primary path as the target. Assert setup stops after install with no copies or resource acquisition.

<a name="wl-setup-readiness"></a>

### WL-setup-readiness Readiness and retry

Skip the harness action and assert the readiness query exits nonzero with the exact setup command. Fail a setup step, check the repair command, then retry twice for the same identity. Assert quiet success, one allocation at most and readiness on request.

<a name="wl-setup-install-retry"></a>

### WL-setup-install-retry Configured install fallback

Configure a set of retryable errors. Inject a member, then a nonmember. Assert one fallback attempt for the member and immediate failure for the nonmember. Separately configure any nonzero exit to trigger fallback and test both errors. Require an explicit trigger for retries. A failed fallback stops setup before copying.

<a name="wl-setup-fingerprint"></a>

### WL-setup-fingerprint Checkout-local install fingerprint

Enable dependency sync. Change the lockfile, a workspace manifest and the toolchain version separately. Fail installation or change inputs during install and assert no fingerprint update. Retry with stable inputs and assert success updates only this checkout’s fingerprint. Unchanged inputs skip reinstall only while the installed tree exists. Delete it and assert reinstall. Install different inputs in a second checkout and verify independent fingerprints.

<a name="wl-setup-file-policy"></a>

### WL-setup-file-policy Explicit per-file decisions

Omit the destination policy (`preserve` or `overwrite`) or missing-source policy (`fail` or `skip`). Reject each configuration before copying. Neither field has a default.

<a name="wl-setup-required-files"></a>

### WL-setup-required-files Required sources and partial copies

Omit the last required source and assert zero copies. Restore it and fail the second write. Assert the report identifies the completed copy, failed path and pending work without file contents.

<a name="wl-setup-preserve"></a>

### WL-setup-preserve Copy only if missing

With `preserve`, keep an existing file or dangling symlink. For an absent destination and a source symlink to a verified regular file in the primary tree, copy its contents into a regular file. With a source symlink outside the primary tree, assert failure before any copying, including with an existing destination. Swap a destination parent for an outside symlink after traversal and assert no outside write. With a symlinked destination parent, assert failure and no file outside the checkout. With `skip`, report a missing source and continue.

<a name="wl-setup-overwrite"></a>

### WL-setup-overwrite Replace local configuration

With `overwrite`, replace a regular file by same-directory temporary file and rename. Never follow destination links. Repeat with a destination symlink to an outside file, then a symlinked parent. Assert the outside file is byte-identical, the link unchanged and readiness blocked with the repair command. Repeat with a directory or FIFO and assert it survives the failed copy.

<a name="wl-setup-merge"></a>

### WL-setup-merge Merge a directory without overwriting

Merge missing files (`0600`) and directories (`0700`), copying source symlinks as links. Preserve existing entries. Skip a symlink or non-directory target and never traverse destination links, including nested links. Assert no external files change or appear. Remove the source directory and test required `fail` before any copy and reported `skip` separately. Reject an unset missing-source policy.

<a name="wl-setup-exclusions"></a>

### WL-setup-exclusions Checkout-owned record directories

Put an excluded record directory inside a merge source and under an overwrite rule. Assert neither setup path copies any of its entries.

## Resource acquisition and inventory cases

<a name="wl-resource-lazy"></a>

### WL-resource-lazy On-demand allocation

Enable lazy setup and assert no lease until first use. Request a runtime profile and verify the reported profile and ports against the durable checkout owner record.

<a name="wl-resource-copied-config"></a>

### WL-resource-copied-config Copied settings confer no ownership

Copy configuration naming another checkout’s profile. Assert the target cannot claim or release that allocation and gets its own on demand.

<a name="wl-resource-reuse"></a>

### WL-resource-reuse Reuse and cache repair

Remove the local profile cache and rerun setup. Assert the same allocation repairs the cache. Change configuration with a listener on the assigned port or a running owned container. Assert replacement is deferred and the report names the exact command to apply it after shutdown.

<a name="wl-resource-slots"></a>

### WL-resource-slots Locked slot selection

Stub port probes and the preferred slot function. Verify it receives project and canonical path and returns the last slot. Hold the allocation lock in the first request while starting a second. Assert serialized wraparound past leases, shared reservations and busy ports to distinct free slots. Test exhaustion and a live holder past the deadline for the retry command. Kill the holder separately and assert automatic lock recovery and a fresh lease check.

<a name="wl-resource-explicit-slot"></a>

### WL-resource-explicit-slot Explicit slot

Request a free slot explicitly and assert allocation. Repeat with a shared reservation and a lease held by another checkout. Assert one attempt, no fallback and the exact inspection command on failure.

<a name="wl-resource-orphan"></a>

### WL-resource-orphan Missing checkout with live resources

Join Git registrations, runtime leases, container ownership and evidence by checkout identity. Remove the checkout and registration while resources remain live. Assert inventory reports the orphan and its inspection command without releasing anything.

## Retirement cases

**Keep** preserves the checkout and reports a reason and the exact configured retry, repair, export, classification, or inspection command. **Retire** means eligible for explicit retirement after live revalidation. For each eligible candidate print the exact configured explicit retire command in the preview. Inventory is report-only. Discover checkouts from Git registrations across all paths for the selected repository. A configured harness root can help find repositories. An unregistered directory requires a separate recorded-ownership recovery path.

Use a temporary repository and a clean linked checkout. Configure a positive idle age and forge freshness window, a verified protected-branch policy that allows the topic branch, and explicit ignored-path classes, a byte threshold, and their diagnostic commands. Configure `ownership: none` as the default for these fixtures and use a fresh, complete snapshot in ownership adapter cases. Enable retirement. The attached baseline uses a configured forge adapter with one fresh, complete same-repository merged PR at exact HEAD, a present upstream ref, and a complete empty label list. The detached baseline uses a verified allowlisted remote and a local remote-tracking ref containing exact HEAD whose tip still matches the server. Start with no other checkout processes, unexported evidence, or resources to release. Age files and Git metadata past the idle threshold after setup, except when testing activity.

<a name="wl-clean-idle"></a>

### WL-clean-idle Clean, idle, verified checkout

**Retire.** Use the aged baseline with stale index stat data. Watch the worktree-specific Git admin directory for writes, including `index` and `index.lock`, and assert both inspection passes leave index contents and mtime unchanged without taking `index.lock`; alternatively use a Git runner stub that asserts `GIT_OPTIONAL_LOCKS=0` and permits only `status`, `diff-files`, `diff-index` and `ls-files` for index and working-tree checks, rejecting porcelain `diff`, which rewrites the index with stale stat data even when `GIT_OPTIONAL_LOCKS=0`. Assert the selected registration disappears and the local branch and other registrations remain.

<a name="wl-tracked-edits"></a>

### WL-tracked-edits Tracked edits

**Keep.** Modify a tracked file. Repeat with the edit staged. Repeat with a primed fsmonitor hook that reports no changes. Assert the edit survives, the index stays intact and the diagnostic prints the [inspection command](#retirement-protocol). Inject an unstaged edit after final inspection under the same hook and assert Git refuses removal.

<a name="wl-untracked-files"></a>

### WL-untracked-files Untracked files

**Keep.** Create a non-ignored untracked file. Repeat with `status.showUntrackedFiles=no` in repository config and separately in `config.worktree` with `extensions.worktreeConfig` enabled. Also prime `core.untrackedCache=true` with a stub fsmonitor hook that reports no changes. Assert the file stays intact and print the [inspection command](#retirement-protocol). Repeat each configuration, including both scopes of `status.showUntrackedFiles=no`, with the file created after final inspection. Assert Git refuses removal and the file survives. **Differs.** [T3 Code](#t3-code) can allow removal under its tracked-edits-only policy.

<a name="wl-disposable-ignored"></a>

### WL-disposable-ignored Disposable ignored files

**Retire.** Create and age a cache file under a disposable project pattern. **Differs.** Agent-orchestration already retires aged ignored-only checkouts. It applies no classification or size limit, and unforced Git removal deletes ignored files. [T3 Code](#t3-code) can protect them under a broader policy.

<a name="wl-hidden-index-edits"></a>

### WL-hidden-index-edits Hidden index edits

**Keep.** Modify a present tracked file after setting `assume-unchanged`. Repeat with a present `skip-worktree` file and sparse checkout disabled. **Differs.** Agent-orchestration checks index flags. The sibling retire commands rely on status and Git removal.

<a name="wl-local-only-commit"></a>

### WL-local-only-commit Local-only HEAD or worktree-local ref

**Keep.** Create an attached HEAD ahead of the published PR head. Repeat with a detached HEAD reachable only from a local branch, then with an otherwise eligible HEAD and a local-only commit reachable from `refs/worktree/`. **Differs.** The sibling checkout commands have no publication gate. [Sibling A](#sibling-a), [Sibling B](#sibling-b).

<a name="wl-deleted-upstream-merged-pr"></a>

### WL-deleted-upstream-merged-pr Upstream branch deleted, terminal PR at HEAD

**Retire.** Create the forge's retained PR head ref, delete the upstream topic branch, and fetch with pruning. Return the merged PR with exact HEAD and resolve the retained ref on the forge. Repeat with the ref absent, unreadable, or pointing at a different commit and expect **Keep**. Assert the matching retained ref still resolves after successful retirement. **Differs.** Agent-orchestration accepts the matching terminal PR. The sibling checkout commands can remove the checkout independently of upstream state.

<a name="wl-deleted-upstream-unknown"></a>

### WL-deleted-upstream-unknown Upstream branch deleted, publication unknown

**Keep.** Delete the upstream topic branch, fetch with pruning, and return no PR. **Differs.** The sibling checkout commands have no PR gate. [Sibling A](#sibling-a), [Sibling B](#sibling-b).

<a name="wl-open-pr"></a>

### WL-open-pr Open PR

**Keep.** Return an open PR and a merged PR for the same head repository and branch. Assert the open PR prevents removal. **Differs.** The sibling checkout commands have no PR gate. [Sibling A](#sibling-a), [Sibling B](#sibling-b).

<a name="wl-merged-pr-exact-head"></a>

### WL-merged-pr-exact-head Merged PR at exact HEAD

**Retire.** Squash the topic onto the target branch and return the original commit ID as the merged PR head. Assert eligibility even though the target branch has a different commit. **Differs.** Agent-orchestration accepts the exact PR head and [T3 Code](#t3-code) has a merge trigger. The sibling checkout commands have no PR gate.

<a name="wl-closed-pr-exact-head"></a>

### WL-closed-pr-exact-head Closed PR at exact HEAD

**Retire.** Close the PR without merging. Create the forge's retained PR head ref, delete the topic branch, and return the closed PR with exact HEAD. Assert retirement requires a lookup that resolves the retained ref to that commit. Repeat with the lookup missing or resolving to a different commit and expect **Keep**. Assert the ref still resolves after successful retirement. **Differs.** Agent-orchestration accepts the exact closed head. [Sibling B](#sibling-b) recognizes closed PRs in its separate resource reconciler.

<a name="wl-terminal-pr-different-head"></a>

### WL-terminal-pr-different-head Terminal PR at a different HEAD

**Keep.** Advance and push the checkout by one commit, then return the older terminal PR head. **Differs.** The sibling checkout commands have no exact-HEAD gate. [Sibling A](#sibling-a), [Sibling B](#sibling-b).

<a name="wl-ambiguous-pr"></a>

### WL-ambiguous-pr Unknown or ambiguous PR

**Keep** with `unknown-pr`. Publish the HEAD and return no PR, two terminal matches, or a matching head branch only from a fork. Repeat with a local branch name different from the forge head branch. **Differs.** The sibling checkout commands have no PR gate. [Sibling A](#sibling-a), [Sibling B](#sibling-b).

<a name="wl-incomplete-forge-response"></a>

### WL-incomplete-forge-response Forge response unavailable or incomplete

**Keep** with `unknown-pr`. Return a timeout, authorization failure, stale observation, malformed result, or an incomplete response. Include the agent-orchestration GitHub limit fixture with 100 and more than 100 results, including an apparently eligible PR. **Differs.** The sibling checkout commands can run without a checkout PR lookup.

<a name="wl-detached-trusted-remote"></a>

### WL-detached-trusted-remote Detached HEAD reachable from a trusted remote

**Retire.** Detach at the target tip and give the fixture a trusted local remote-tracking ref containing the commit. Confirm the tip with `git ls-remote`. Make fetch and the forge adapter fail if called. Delete the branch on the server after the last fetch, leaving the local ref intact. Expect **Keep** with the exact `git ls-remote` command. Repeat with an unavailable server, a replacement tip of unknown ancestry and a stalled Git stub exceeding an injected deadline. Expect **Keep** with the same command for each, including an attached checkout whose `refs/worktree/` commit lost its sole server branch. Use a Git runner stub that asserts `GIT_TERMINAL_PROMPT=0`, disabled `GIT_ASKPASS`, `SSH_ASKPASS` and `core.askPass`, and SSH `BatchMode=yes`; simulate a credential failure and assert **Keep** without a prompt. For multiple detached candidates assert one lookup per remote per pass with the needed full refs as patterns. **Differs.** Agent-orchestration uses `git branch -r --contains HEAD` over all local remote-tracking refs without fetching. [Codex desktop](#codex-desktop) uses chat retention and snapshots.

<a name="wl-detached-equivalent-patch"></a>

### WL-detached-equivalent-patch Detached HEAD with equivalent patch only

**Keep.** Cherry-pick the detached commit onto the target with a different commit ID, remove remote refs containing the original, and verify the patch IDs match. **Differs.** The sibling checkout commands have no exact reachability gate.

<a name="wl-nested-repository"></a>

### WL-nested-repository Nested repository or submodule

**Keep.** Create an unrelated registered child worktree, ignored clone, bare repository, or gitlink in separate fixtures. Include an initialized submodule with a commit in its worktree-specific Git administration. Removing that administration can delete the submodule's local repository under the checkout admin directory's `modules/`. **Differs.** Agent-orchestration guards registered descendants, nested Git metadata, and gitlinks. [Sibling B](#sibling-b) checks submodule status.

<a name="wl-protected-checkout"></a>

### WL-protected-checkout Protected checkout or branch

**Keep.** Target the primary checkout. Separately invoke from the candidate root and from a candidate subdirectory, move the default branch to a linked checkout, and add a topic branch to protected-branch policy. **Differs.** Agent-orchestration checks whether the candidate contains the cwd. Sibling A uses the invoking checkout's root. Sibling B compares the canonical candidate with the exact canonical cwd, so a cwd in a candidate subdirectory bypasses its invoking-checkout guard.

<a name="wl-worktree-lock"></a>

### WL-worktree-lock Worktree lock

**Keep.** Lock the candidate with `git worktree lock`, verify the lock remains and print `git worktree list --porcelain`.

<a name="wl-recent-activity"></a>

### WL-recent-activity Recent activity

**Keep.** After aging the fixture, touch an ignored file or update the worktree `admin/index`, including a real `git add` with aged checkout mtimes. Keep `admin/index` enforced because stateless inspection cannot prove a recent index rewrite was only a stat-cache refresh. Assert `next` preserves the retry command and names the triggering path; when `admin/index` triggered the keep, direct callers to `git --no-optional-locks status` (see [retirement protocol](#retirement-protocol)). **Differs.** The external orchestration check uses tree and Git metadata mtimes. [T3 Code](#t3-code) uses harness activity.

<a name="wl-recent-activity-reflog"></a>

### WL-recent-activity-reflog Git reflog expiry

**Eligible.** Age the checkout and admin tree, then run `git reflog expire` with idle entries retained. Refresh the mtimes of `admin/` and `admin/logs/` as well. Gate 64 requires a fresh HEAD reflog mtime and a bounded read of a stable, regular `admin/logs/HEAD` that shows every entry is at or before the idle cutoff.

**Keep.** Refresh either admin directory while the HEAD reflog stays aged, give an entry a timestamp after the cutoff, or refresh another checkout or admin path. Keep `recent-activity` also when the reflog is unreadable, empty, invalid, replaced during inspection, over 16 MiB, or reached through a symlink. Expire the walk budget during the reflog read and keep `inspection-incomplete`.

<a name="wl-unreadable-git-identity"></a>

### WL-unreadable-git-identity Unreadable or inconsistent Git identity

**Keep.** Make the `.git` pointer unreadable, replace it with a symlink or directory, return a Git command timeout, or give the registration a different HEAD or admin identity in separate runs. In other runs, point two registrations at one admin directory through a symlink, a CRLF- or NUL-terminated pointer, a relative path through a symlink, or a mount alias, or deny lookup of a checkout, its `.git` or a parent directory. Remove a checkout's `.git` below a copy of another registration's pointer, and below a bind mount of another checkout, locked and unlocked; with nothing above the checkout, assert its peers keep their own verdicts. Below such a copy, replace the `.git` with a link to the checkout's own admin directory, then break its `HEAD`, remove its `commondir`, or point `commondir` at a directory without objects, locked and unlocked: Git resolves the other registration's admin, and the peers must be kept. With a healthy link, assert the peer keeps its own verdict. Drop one NUL from the `git worktree list --porcelain -z` listing: assert discovery fails before classification. Assert the selected directory and every registration that might share its admin directory survive, with `next` naming the checkout to inspect. After a proven collision, assert an unrelated registration keeps its own verdict. Agent-orchestration reports unreadable Git state as `unreadable` and uses a 2 s Git command timeout.

<a name="wl-unregistered-directory"></a>

### WL-unregistered-directory Unregistered directory under a harness root

**Keep.** Put an unrelated directory under the discovery root. Assert inventory grants no eligibility and the directory survives. **Differs.** Agent-orchestration inventories Git registrations. [T3 Code](#t3-code) also reports orphan folders.

<a name="wl-active-orchestration-owner"></a>

### WL-active-orchestration-owner Active orchestration owner

**Keep.** Return an active claim keyed by canonical path, admin directory, branch, or PR. Include non-terminal plan items in progress, pending, and blocked, plus active threads and delegates. Assert branch and PR claims cover every matching checkout. Test a detached checkout with an active `path` claim, then an `admin_dir` claim and a PR claim at exact published HEAD separately. Report the ownership query below. **Differs.** Agent-orchestration's current retirement checks have no live ownership adapter. The harnesses protect their own active sessions.

<a name="wl-unknown-orchestration-owner"></a>

### WL-unknown-orchestration-owner Unknown orchestration ownership

**Keep.** Test a detached checkout whose harness source failed to report its delegate. Return an incomplete envelope with exit 0 and assert `unknown` with the exact ownership query. Repeat with a nonzero exit and an otherwise clear envelope. Parameterize adapter timeout, error, malformed output, missing or invalid timestamps, future observation, elapsed validity, excessive age, wrong repository, and an explicit unknown claim. Include `complete: true` with empty sources, a missing required source, and duplicate source IDs. Include `complete: false` with all required sources `ok`, with and without a matching clear claim. Test a `pr` selector with abbreviated or malformed `head_sha` and assert incomplete coverage even for an unrelated PR. Add an invalid state, missing or multiple selectors, and a noncanonical path in separate claims that do not match the candidate. Assert an unmatched candidate with a fresh, complete snapshot passes without an explicit clear claim. Assert explicit `ownership: none` reports the mode and neither mode bypasses an independent keep.

<a name="wl-pr-claim-without-head-sha"></a>

### WL-pr-claim-without-head-sha Resolve active PR claims during retirement

Omit `head_sha` from an active GitHub PR claim and set `--github-repo`. Assert one batch lookup in eligibility. **Keep** a detached checkout at the exact fork PR head and an attached checkout sharing the fork's branch name. **Keep** every candidate in the pass if the lookup fails or the ownership snapshot expires during lookup. Assert `next` names the PR, its `owner_ref`, and the recovery action. **Keep** with `inspection-timeout` if the lookup consumes the eligibility pass budget.

Allow an unrelated checkout through eligibility and refresh the ownership snapshot after release. Assert final revalidation issues a second lookup. **Retire** with a fresh nonmatching PR observation. **Keep** with `unknown-orchestration-owner` if the second lookup returns a pre-release observation within its normal freshness window.

<a name="wl-gate-agreement"></a>

### WL-gate-agreement Inventory and retirement agree on Keep

For each registered gate, let earlier gates pass and return a failure at this gate. Compare the shared retirement decision with the inventory row. Both keep the checkout with the same reason and next command. Repeat with an exception and expect `inspection-incomplete`.

<a name="wl-checkout-process"></a>

### WL-checkout-process Another process in the checkout

**Keep.** Start another process with a cwd in the candidate's subdirectory, then invoke retirement from the primary checkout. With all processes readable, mount an external directory at an ignored checkout path and expect **Keep** with `nested-mount`, preserving the external file. Repeat with a user FUSE mount, a tmpfs, and a mount inside the worktree-specific Git admin directory. Remove `/proc` and expect **Keep** with the retry command. Restore `/proc`, make mountinfo unavailable and expect **Keep** with the retry command, separately with visible processes and with an unreadable other-user process and private path. A visible other-user process with cwd inside the checkout also gives **Keep**. Apply the process visibility and container mount checks in the [retirement protocol](#retirement-protocol). **Differs.** Agent-orchestration checks its caller's cwd. [Sibling A](#sibling-a) checks known services and listeners.

<a name="wl-process-linux-same-uid-visible"></a>

### WL-process-linux-same-uid-visible Linux same-UID process visibility

Linux retirement defaults to `strict`. For a preview, `--apply`, or automatic retirement, pass `--process-visibility same-uid-visible` and set `"linuxProcessVisibility": "same-uid-visible"` in the trusted user config (`~/.config/swarmready/worktree.json` or `--user-config`). Bulk apply and configured release hooks use the same scope. Automatic retirement (`--mode auto` or `--apply --branch`) also requires `"autoRetireEnabled": true` in that config. Without the flag, retirement uses `strict`. A scoped branch preview prints `--apply --branch` with the scoped flag.

Expect the scoped flag in generated apply and retry commands. Each scoped row reports `process_visibility`, aggregate `process_evidence` for the checkout (`null` when unavailable), and `exclusions`. The scope excludes other UIDs and pre-pivot inherited FDs in mount-disjoint child PID namespaces. Same-UID host processes, host mounts, NFS/SMB exports, and configured container runtime mounts remain enforced.

An active same-UID process keeps the checkout during eligibility, revalidation, or the final process scan. Removing trusted consent before apply yields a usage error. Steps 4.1 and 6.1 recheck consent during apply. A scan that rereads mount exceptions uses `strict` when the read no longer confirms consent.

<a name="wl-process-same-user-unreadable"></a>

### WL-process-same-user-unreadable Unreadable same-user process

Stub an unreadable same-user process named `ssh-agent-evil` or `evil-ssh-agent`, private checkout path modes and an unreachable runtime socket; expect **Keep** naming the process in each case, even when `ssh-agent` is allowlisted.

<a name="wl-process-other-user-private-checkout"></a>

### WL-process-other-user-private-checkout Unreadable other-user process with private path

Stub an unreadable other-user process with a non-allowlisted name, an owner-owned `0700` directory on the canonical path, no extended ACL and no re-exposure. Expect **Retire** for each directory position as the private directory. Unrelated sibling mounts proceed; modes `0710` and `0701` keep. A symlink stored in a private lexical directory pointing to a canonical path without a private component keeps; reverse the modes and expect **Retire**. Apply the [mount re-exposure fixtures](#wl-mount-reexposure-fixtures).

<a name="wl-process-other-user-shared-checkout"></a>

### WL-process-other-user-shared-checkout Unreadable other-user process with accessible path

Stub an unreadable other-user process, all path directories `0755`, no alternate bind mount, and an unreachable runtime socket; expect **Keep**. Separately set the sole restricted directory to `0710`, `0701`, `0750` and `0705` and expect **Keep** for each; `0700` proceeds. Name the other-user process `ssh-agent`, then `systemd` with `--user`, and expect **Keep** for each despite the allowlist.

<a name="wl-process-container-mount"></a>

### WL-process-container-mount Container mount inside checkout

Stub fully visible processes, path modes and a reachable runtime socket returning a running container bind mount whose canonical source is inside, equal to, or an ancestor of the canonical checkout; expect **Keep** for each. Repeat with a source symlink to the checkout, a symlink in the checkout path, and an uncanonicalizable bind source. With both runtimes reachable, return an overlapping mount only from the second and expect **Keep**.

Repeat with a read-only bind from `/` to `/host`. Expect **Keep** and a single line identifying the container, image, canonical source, destination and mode. A second overlapping mount still blocks retirement when the first matches a trusted exception.

<a name="wl-process-container-query-failed"></a>

### WL-process-container-query-failed Container mount query fails

Stub fully visible processes, path modes and reachable runtime sockets; make either runtime's mount query fail or exceed its deadline and expect **Keep**. Repeat with a socket whose connect stalls, including a full listen backlog, or a daemon that accepts but never replies; expect **Keep**.

<a name="wl-process-no-container-runtime"></a>

### WL-process-no-container-runtime No reachable container runtime

Stub fully visible processes and absent Docker and Podman sockets. Expect this gate to pass. Repeat with one present socket refusing connection, two refusing sockets, `EACCES`, `EPERM`, `ETIMEDOUT` and `ENOTDIR`. Expect **Keep** in each failure case.

<a name="wl-process-allowlisted-unreadable"></a>

### WL-process-allowlisted-unreadable Allowlisted unreadable same-user process

Stub unreadable same-user processes, path modes and unreachable runtime sockets; test each default name and expect **Retire** with `container mounts not inspected`. Distinguish `systemd --user` from non-user `systemd` using stubbed `cmdline`: the former proceeds and the latter gives **Keep**. An absent or unreadable `cmdline` also gives **Keep**. Add a custom user-configured entry and expect it to proceed; an entry from repository configuration or the environment cannot extend the allowlist; remove a default entry and expect **Keep** naming it. With a custom name longer than 15 characters, expect **Retire** when its configured entry exactly matches the truncated `comm` and **Keep** when only the untruncated name is configured. After initial inspection introduce an unreadable non-allowlisted same-user process and expect **Keep** at revalidation.

<a name="wl-process-unknown-owner"></a>

### WL-process-unknown-owner Process owner unavailable

Stub a process whose owner cannot be determined, a private checkout path, and unreachable runtime sockets; expect **Keep**.

<a name="wl-process-vanished"></a>

### WL-process-vanished Process exits during inspection

Stub a process that vanishes between listing and reading, path modes, and unreachable runtime sockets; expect **Retire**; replace the vanished result with an unreadable non-allowlisted same-user process and expect **Keep**.

<a name="wl-process-privacy-owner"></a>

### WL-process-privacy-owner Private directory owned by another user

Stub an unreadable other-user process, a `0700` path directory owned by another user with all others `0755`, no alternate bind mount, and unreachable runtime sockets; expect **Keep**.

<a name="wl-process-privacy-acl"></a>

### WL-process-privacy-acl Extended or unknown ACL

Stub an unreadable other-user process, an owner-owned `0700` path directory with an extended ACL, a failed ACL query (`ENOTSUP`), or a non-POSIX ACL in separate runs, no alternate bind mount, and unreachable runtime sockets; expect **Keep** for each.

<a name="wl-process-privacy-bind-mount"></a>

### WL-process-privacy-bind-mount Alternate bind mount

Stub an unreadable other-user process with a private canonical path and a same-device mount whose root overlaps the checkout's in-device path. Expect **Keep** for checkout, ancestor and descendant roots, idmapped mounts, and a covered entry at the checkout mountpoint; unrelated sibling roots proceed. Exercise stacked mount identity, btrfs, escaped mountinfo and non-bind re-exposure using [mount re-exposure fixtures](#wl-mount-reexposure-fixtures).

<a name="wl-process-privacy-revalidation"></a>

### WL-process-privacy-revalidation Private path changes before removal

Stub an unreadable other-user process, an owner-owned `0700` path directory without extended ACL, no alternate bind mount, and unreachable runtime sockets; before final revalidation separately change its mode to `0755`, change its owner, add an extended ACL, or add an overlapping bind mount; expect **Keep** for each.

<a name="wl-process-container-outside"></a>

### WL-process-container-outside Unrelated container mount

Stub fully visible processes, path modes and a reachable runtime socket returning only running container bind mount sources outside and not containing the checkout, including a sibling with a shared string prefix; expect **Retire** without `container mounts not inspected`.

<a name="wl-process-container-revalidation"></a>

### WL-process-container-revalidation Container appears before removal

Stub fully visible processes, path modes and a reachable runtime socket with no overlapping mount at inspection; add a running container with an overlapping mount before final revalidation and expect **Keep**.

<a name="wl-process-container-volume"></a>

### WL-process-container-volume Runtime-managed volumes

Stub fully visible processes and a reachable runtime returning a plain named volume with an unreadable source under its data root; expect **Retire** for an unrelated checkout, then **Keep** for a checkout overlapping the data root or when the data root is unknown. Return a `local` volume with `device` equal to, inside, and an ancestor of the checkout; test `o=bind`, `o=rbind`, `o=bind,ro` and `o=ro,bind` and expect **Keep** for each overlapping source. A missing `device` with `o=bind` reports `unknown` and **Keep**; a sibling `device` gives **Retire**. Give the data root as a symlink to a directory containing the checkout, then as a directory inside the checkout, and expect **Keep** for each. Unreadable volume options also give **Keep**.

<a name="wl-process-other-mount-namespace"></a>

### WL-process-other-mount-namespace Process in another mount namespace

Stub a readable process in another mount namespace and translate its references with that namespace's mountinfo. A cwd in a sibling bind yields **Retire**; a cwd, root, executable, fd or map in the checkout or its subdirectory yields **Keep**, even without a runtime socket. Repeat for an inherited fd, an overlay layer, NFS and a detached mount. Runtime inspection adds keeps.

<a name="wl-process-unknown-mount-namespace"></a>

### WL-process-unknown-mount-namespace Unreadable cwd and mount namespace

Deny access to `/proc/PID/ns/mnt` and to the namespace's mountinfo in separate runs. Expect **Keep** with `unknown-checkout-process` on both private and shared paths, including for an allowlisted process and after a successful container query.

For foreign tables, use the inspector's checkout identity and no runtime socket. A directory container binding the checkout elsewhere, an LXD container on another device with a checkout bind, a btrfs subvolume container binding the checkout and an NFS mount of the checkout each give **Keep**. Use Y01, Y02, Y04–Y07 and Y12–Y74 in the [fixture inputs](worktree-lifecycle-mount-fixtures.md).

Expect **Keep** for a foreign copy of the checkout device's root with a different mount ID, even on a verified private path (Y05, Y38). A checkout bind at its own path on tmpfs, a subdirectory bind, a bind of the private directory and a bind of any checkout ancestor also give **Keep**. Y04 passes with an unrelated overlay root. Y16 passes with a disjoint sibling alone. Y43 keeps because it also has a root copy. Identical tables pass for the checkout mount alone (Y26, Y27) and keep for a second checkout alias (Y45).

<a name="wl-process-partial-view"></a>

### WL-process-partial-view Partial process view

Stub otherwise eligible inspection with `/proc` using `hidepid=1`, `hidepid=2`, `hidepid=invisible`, `hidepid=noaccess`, `hidepid=ptraceable`, and a `gid` exception in separate runs, then `subset=pid`, then an inspector in a non-initial PID namespace; expect **Keep** with the retry command for each. With no visibility restriction and the initial PID namespace, expect **Retire**.

<a name="wl-process-container-opt-out"></a>

### WL-process-container-opt-out Configured container inspection opt-out

Stub an inaccessible runtime socket returning `EACCES` regardless of owner or mode, with `containers` unset; expect **Keep** with a one-line reason naming the socket path and both access and configuration remedies. Repeat with a root-owned `0660` socket and an invoking-user-owned `0600` socket, each with a private checkout path; expect **Keep**. Set `containers: none` in user or host configuration and assert **Retire** when other checks pass, with `container_inspection: skipped-by-config` in both verdict and JSON. With a reachable runtime reporting an overlapping mount, assert the opt-out proceeds without connecting. Reject an unknown value with **Keep**, and assert repository configuration or environment cannot enable the opt-out.

<a name="wl-process-runtime-sockets"></a>

### WL-process-runtime-sockets Runtime socket discovery

Stub an overlapping container mount reachable only through each configured socket in separate runs: `$DOCKER_HOST`, `/var/run/docker.sock`, `$XDG_RUNTIME_DIR/podman/podman.sock`, and `/run/podman/podman.sock`; expect **Keep** and assert the socket was queried. Test Unix and non-Unix `$DOCKER_HOST` and `$CONTAINER_HOST` separately: query the Unix endpoints and **Keep** on non-Unix endpoints. With `$XDG_RUNTIME_DIR` unset, assert the rootless default is absent and the other configured sockets are still checked. With `$DOCKER_HOST` pointing first to a clean socket and then an absent socket, return an overlapping mount only from `/var/run/docker.sock` and expect **Keep** in both runs.

<a name="wl-mount-reexposure-fixtures"></a>

### WL-mount-reexposure-fixtures Mount and process re-exposure matrix

Use the [synthetic fixture inputs](worktree-lifecycle-mount-fixtures.md), with stubbed mountinfo, path resolution, process references and runtime inputs; preserve the mount IDs, parent relations, devices, roots and escape forms described in each row. **Pass** means this gate adds no keep; all other retirement checks still apply. For the NFS cases, compare same-server parent and child exports in both directions, and exercise unresolved server aliases as an accepted risk. For local re-exports, independently stub readable NFS and SMB tables with overlapping and unrelated paths, and an unavailable table. For path-source FUSE, repeat overlap and non-overlap with and without `allow_other`; an `allow_other` mount with a `/dev/fuse` source gives **Keep**. For a vanished layer or path source, re-read it once and expect **Keep**, including when it reappears.

Replay the foreign overlay and stacking sources in Y51–Y58 and the kernel table in Y61. In Y61 the foreign mount maps `/root/work` to `/work` on the checkout device. Its lower layer translates to `/work/users/u/repos`, an ancestor of the checkout. Y59 and Y60 keep for the ancestor bind even though the layers themselves appear disjoint. Y62–Y65 exercise individual path options. Y66 and Y67 keep for missing or ambiguous coverage.

In Y68–Y74, an overlay can retain a layer resolved before a bind was covered, moved or detached, or through a symlink. The current table cannot establish the original resolution order. Expect **Keep** for the overlapping same-device root in every sequence, including a covered entry. In Y68, reverse the order of the overlay and the covering mount and still expect **Keep**.

The fixture file is the source of truth for each input and expected result; add cases there without copying a second list here.

For the translated process scan, also stub a mapped file without an fd, a chroot root inside the checkout, a live thread after its leader exits, an fd inherited from another namespace, a disconnected mount after `umount -l`, a mountinfo table that changes twice, and unreadable `maps`; expect **Keep**. An unchanged readable sibling reference and a vanished process return **Pass**.

Replay all `process_fixtures` rows with the fd holder still alive and the target path missing on both reads.

<a name="wl-stalled-fuse"></a>

### WL-stalled-fuse Inspection encounters an unresponsive mount

Stub a FUSE server that, once stalled, reads each request and never answers it. Mount it outside the checkout without `allow_other`. Use a readable directory path disjoint from the checkout as its source. In separate runs put a visible process's cwd, an fd and a mapped file on the mount. Repeat for a process visible only through a readable foreign mount namespace. Separately put an overlay layer, a FUSE path source, a container bind source, a foreign task root and the runtime socket path on it, one per run.

Keep the checkout and Git common directory on a responsive local mount. In one run, name a directory on the stalled mount in the common directory's `objects/info/alternates`. In another, include a configuration file on the stalled mount from the repository configuration.

Expect **Keep** with the timeout reason within one pass deadline, also with 20 references on the mount, and at most one blocked helper. Separately mount it at an ignored path inside the checkout and expect **Keep** with `nested-mount` within the deadline. Assert that neither the tree walk nor the ignored-file gate ran for that checkout. In every run the inspector exits, its stdout and stderr reach EOF, and admission is free even while a helper still blocks.

<a name="wl-evidence-export-proof"></a>

### WL-evidence-export-proof Required evidence lacks a verified export

**Keep.** Write a classified ignored artifact smaller than the unknown-file threshold. Without discard confirmation, test missing, wrong-path, wrong-digest, expired, and checkout-local receipts. Repeat with matching durable export proof and expect **Retire**. **Differs.** Agent-orchestration can retire aged ignored-only checkouts regardless of evidence class ([WL-disposable-ignored](#wl-disposable-ignored)).

The internal set policy requires one complete, pinned run from this checkout. Repeat with an extra checkout file, a missing member, a damaged sibling blob or a revoked pin and expect **Keep**. Only `allowMultipleRuns: true` permits complete, disjoint runs covering every member. Repeat verification under admission, at seal and during missing-admin recovery. The recorded `set:v1:<digest>:<runId>` binds each member to the checkout digest. Manual `--discard-evidence` removes one member and invalidates a proof covering it. Export the remaining set again or explicitly discard the remaining files.

<a name="wl-unknown-ignored-limit"></a>

### WL-unknown-ignored-limit Unknown ignored files above the threshold

**Keep** above the limit and emit the configured classification or export command. **Retire** at the exact limit when all other checks pass. Test one file a byte over the limit and several individually small files whose combined size is a byte over. Unset the threshold and verify that even an empty unknown ignored file yields **Keep** with the classification command. **Differs.** Agent-orchestration applies no size threshold ([WL-disposable-ignored](#wl-disposable-ignored)).

<a name="wl-owned-resource-release"></a>

### WL-owned-resource-release Stopped, verified resources or eligible port reservations

**Retire** after verified release. Register a stopped owned container, volume, and port reservation. Assert release of all three by default. Repeat with explicit volume preservation and assert the volume and its owner record survive. **Differs.** Sibling A preserves volumes. Sibling B checks resource closure. Agent-orchestration's retire operation calls Git alone.

<a name="wl-incomplete-resource-release"></a>

### WL-incomplete-resource-release Busy, shared, unknown, or partly released resources

**Keep.** Mark the resource active, shared, or owner-unknown in separate runs. Have release fail after releasing one of two resources. Assert preservation of ownership records and release receipts, then retry from live state and release only the outstanding resource. **Differs.** The sibling commands have project resource guards. Agent-orchestration's retire operation calls Git alone.

<a name="wl-revalidation-race"></a>

### WL-revalidation-race State changes before final revalidation

**Keep.** After project release and before final revalidation, swap the registration, change HEAD, add a lock, start a process in the checkout, or add tracked, untracked, ignored, or evidence writes in separate runs. Also reopen the PR and return a new owner claim in separate runs. Repeat with a file adapter that serves an otherwise fresh clear snapshot observed before release. Assert no Git removal call and preservation of the cleanup record and release receipts. **Differs.** The shared tool pins the candidate identity and HEAD across revalidation. [agent-orchestration](#agent-orchestration), [Sibling A](#sibling-a), [Sibling B](#sibling-b).

<a name="wl-clean-sparse-checkout"></a>

### WL-clean-sparse-checkout Clean sparse checkout

**Retire** when excluded paths and `skip-worktree` flags match the effective sparse configuration and the path checks pass. Run `git sparse-checkout set` in a clean checkout. Repeat with an unexpected flag on an included file or unverifiable patterns and expect **Keep**. **Differs.** Agent-orchestration treats skip-worktree entries as `dirty`, including clean sparse exclusions.

<a name="wl-shared-stash"></a>

### WL-shared-stash Stash entries shared across worktrees

**Retire with the shared stash intact.** Stash an edit in the candidate and assert that the original stash commit still resolves through `refs/stash` after retirement. Keep the stash outside checkout-specific cleanup and omit it from retirement diagnostics.

<a name="wl-incomplete-tree-inspection"></a>

### WL-incomplete-tree-inspection Incomplete tree inspection

**Keep** with `inspection-incomplete`. Use a configurable tree-walk time budget. Stub a monotonic clock to exceed it, and separately deny reads in an ignored subdirectory or inject a read error. Assert a partial scan grants no eligibility. **Differs.** Agent-orchestration uses a 1 s walk budget and reports either case as `nested`.

<a name="wl-git-operation"></a>

### WL-git-operation Git operation in progress

**Keep** even with otherwise clean status. Parameterize over `rebase-merge`, `rebase-apply` (rebase or `git am`), `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `sequencer`, `BISECT_LOG`, and `BISECT_START`. Include a rebase paused at `edit` and a real `git bisect start` with a clean, aged detached checkout whose HEAD a trusted ref contains. **Differs.** Agent-orchestration checks these Git markers. The sibling commands rely on status and Git removal.

<a name="wl-missing-git-admin"></a>

### WL-missing-git-admin Missing worktree admin directory

**Retire or Keep according to the available checkout proof.** Set up a durable owner record and a registered resource. Exercise both [recorded ownership recovery](#recorded-ownership-recovery) paths.

- Delete the Git admin directory externally after setup, as in the four observed failures. Assert release of the verified resource, a kept directory, durable receipts, and the configured repair command. With a mismatched owner, replaced directory, or missing record, assert zero release and removal calls.
- Start retirement and let its final inspection persist the clean checkout record, including the tracked-tree manifest and the inspected ignored entries. In the isolated fixture, pause immediately before Git removal and delete only the admin directory while admission remains held. Assert live filesystem verification against the manifest and ignored entries, scoped removal, and exactly one resource release. After recording, separately add an ignored file, add a non-ignored untracked file, modify or delete a tracked file, toggle its executable bit, or replace it with a symlink. Also retry under a new admission with unchanged files. Expect **Keep** with the directory intact and the configured repair command in every variant.

**Differs.** Agent-orchestration keeps the unreadable checkout. Sibling A can fail its Git checks. Sibling B requires a reachable, verified registration.

<a name="wl-prunable-registration"></a>

### WL-prunable-registration Prunable registration

**Keep** with a protection reason for this checkout operation. A registration with an absent checkout is a candidate for separate resource reconciliation. Move the checkout aside and then remove it in separate runs. Assert no checkout removal or repository-wide pruning. Test resource reconciliation inside and outside the configured grace period, with known and unknown owners, and assert report-only mode never releases anything. **Differs.** Agent-orchestration reports prunable registrations as `protected`. [T3 Code](#t3-code) lists orphan folders separately from Git registrations.

<a name="wl-concurrent-retirement"></a>

### WL-concurrent-retirement Concurrent retirement

**Retire** once. Start the landing-triggered and explicit retire concurrently for the same recorded checkout identity. Assert one release and one removal. Let the second invocation acquire admission before its deadline and confirm that durable completion makes it a no-op. Reuse the path with a different checkout and assert the stale invocation leaves it untouched. Kill the admission holder after a partial release and assert the retry acquires admission without intervention, checks live state, and releases only the outstanding resources. Keep the holder alive past the wait limit in a separate run and assert **Keep** with `admission-timeout`, the exact configured retry command, and zero release or removal calls from the waiter.

<a name="wl-automatic-retirement-opt-out"></a>

### WL-automatic-retirement-opt-out Per-PR or global automatic-retirement opt-out

**Keep.** Apply the configured per-PR opt-out label, then disable automatic retirement globally in a separate run. Include an unresolved PR ownership claim in the globally disabled run and assert zero forge calls. Repeat with missing, unreadable, incomplete, or stale labels. Assert zero release or removal calls for failed initial checks. Add the opt-out label after release in a separate run and assert no Git removal. Report the exact explicit retire command for the checkout, subject to all retirement checks and preferences. Test both merge and terminal-PR reconciliation triggers.

<a name="wl-checkouts-on-pr-branch"></a>

### WL-checkouts-on-pr-branch Several checkouts for the same PR branch

**Retire** the eligible checkouts only. Feed multiple registered candidates on the exact PR head branch through the discovery fixture. Give one an independent keep reason and assert all candidates are checked and only eligible ones are sent through retire. Assert one repository ownership query per inspection pass. Verify that the batch's final ownership observation follows the release phase for all candidates using it. Advance the clock past expiry before a later removal and assert **Keep** for that checkout. Assert no direct directory deletion.

<a name="wl-copied-ignored-config"></a>

### WL-copied-ignored-config Copied ignored configuration

**Retire.** Copy and age a project-classified local config file such as an `.env` file. Assert it is removed with the checkout and its values are absent from diagnostics and receipts. **Differs.** Agent-orchestration can retire these as aged ignored files without a configuration class ([WL-disposable-ignored](#wl-disposable-ignored)).

<a name="wl-detached-untrusted-remote"></a>

### WL-detached-untrusted-remote Detached HEAD reachable only from an untrusted remote

**Keep.** Point a fork or other untrusted remote-tracking ref at the exact detached commit. Assert the commit is unavailable from trusted refs. **Differs.** Agent-orchestration uses all local remote-tracking refs ([WL-detached-trusted-remote](#wl-detached-trusted-remote)).

Strict mode remains the default, while `--remote-reachability local-tracking` lets a commit reachable only from a local `refs/remotes/*` ref, such as a fork's, pass the reachability check offline.

<a name="wl-ignored-external-symlink"></a>

### WL-ignored-external-symlink Ignored symlink pointing outside the checkout

**Retire** when project policy classifies the link itself as disposable and the remaining checks pass. Create an ignored link to an external directory. Set the link's own modification time without following it. Inspect the link with `lstat` and assert the destination and its contents survive removal.

<a name="wl-registered-path-symlink"></a>

### WL-registered-path-symlink Symlink in the registered checkout path

**Keep** when the canonical target is protected or the registration fails identity validation. Route the registered path through a symlink to the invoking checkout and invoke from a subdirectory. Assert the invoking guard compares canonical paths and prevents deletion. For a valid alias to an otherwise eligible checkout, assert both spellings use one admission key and one verified target.

<a name="wl-non-utf8-registration"></a>

### WL-non-utf8-registration Non-UTF-8 worktree path or branch

**Keep.** Feed NUL-delimited registrations with a non-UTF-8 path and, separately, a non-UTF-8 branch. A non-UTF-8 path keeps every registration, whether or not its checkout is present, because inspection reads no path it cannot report: run it with the checkout absent and as a symlink to a valid checkout, locked and unlocked. Assert the other entries are kept with `unreadable-git-identity` unless an earlier gate keeps them, with `next` naming the byte listing (`worktree list --porcelain -z | od -An -tx1`). A non-UTF-8 branch keeps only the affected entry: assert the other entries retain their verdicts. Assert no removal uses a replacement-character path.

<a name="wl-git-removal-failed"></a>

### WL-git-removal-failed Git removal fails after revalidation

**Keep** with `remove-failed` and exit 1. Stub failure after final revalidation of an advisory-eligible detached checkout. Assert the checkout remains in the advisory summary and ownership records and release receipts remain available for retry.

<a name="wl-user-retirement-disabled"></a>

### WL-user-retirement-disabled Retirement disabled by user preference

**Keep.** Disable retirement in user preferences and enable it in repository policy. Assert user preference wins, including for an explicit retire invocation, and report the exact configured command to inspect or change the preference.

<a name="wl-invalid-advisory-cache"></a>

### WL-invalid-advisory-cache Invalid advisory cache

Ignore the cache and issue no advice from it. Parameterize over a FIFO, symlink, another owner, mode other than `0600`, oversized data, expired TTL, and mismatched idle threshold. Include a valid cache as a positive advisory control.

<a name="wl-live-retirement"></a>

### WL-live-retirement Inventory cache at retirement

**Keep** when live inspection finds a keep reason, even with a valid cache showing eligibility. Repeat with current eligibility and a cached keep. Assert that retirement derives both verdicts from live state and never reads inventory or advisory caches as input.

<a name="wl-lfs-storage-in-checkout"></a>

### WL-lfs-storage-in-checkout Git LFS storage inside the removal scope

**Keep** with `git lfs env` if effective `lfs.storage` resolves inside the checkout or its worktree-specific Git admin directory. Test both overrides. **Retire** with the default common store and assert its objects survive. Relative paths resolve from the common Git directory. Upload state is outside this catalog. [Git LFS storage resolution](https://github.com/git-lfs/git-lfs/blob/v3.8.1/fs/fs.go).

<a name="wl-validation-children"></a>

### WL-validation-children Nested validation checkouts

**Retire** two recorded validation children under parent admission, then reinspect and retire the parent. Dirty one child or give the parent an independent keep reason such as a lock or active owner. Expect **Keep** for all three with the blocking inspection command and zero releases or removals. Repeat with a clone, bare repository or child from another common directory listed as a validation child; expect **Keep** with the configured nested-repository inspection command and zero removals.

<a name="wl-unsafe-record-entry"></a>

### WL-unsafe-record-entry Special entry in an owner record directory

**Keep** with the configured record inspection command. Insert a FIFO or symlink in a checkout-owned record directory. Assert no override permits release or removal, even with discard confirmation.

<a name="wl-evidence-discard"></a>

### WL-evidence-discard Explicit discard of unexported evidence

**Keep** with the configured export command for a wrong checkout identity, relative path or SHA-256 digest. Change the bytes after confirmation and assert the artifact survives. Pass the confirmation through every input each automatic entry point accepts and assert no discard or retirement. Test symlinked path components and a non-regular artifact; expect **Keep** with the export command and assert no outside file changes. After confirmation, move the artifact to quarantine on the same filesystem, change its bytes between the move and hash, and assert a digest mismatch restores it. Return `EXDEV` or provide no quarantine location on the same filesystem and expect **Keep** with the artifact intact. Occupy the original path or fail restoration after the move, and separately interrupt the operation; expect **Keep**, preserving and reporting the quarantined file without overwriting the original. Assert bulk apply carries no discard. In a manual invocation confirm the exact artifact and digest, discard only that file, then **Retire** only after fresh inspection finds no unexported evidence and all other checks pass.

<a name="wl-bulk-preview"></a>

### WL-bulk-preview Bulk retirement

Preview two eligible checkouts by default. Repeat with one or more `--path` selectors and with `--branch`. Return only matching rows and preserve the advisory file for filtered previews. Apply the branch with `--apply --branch` under automatic policy. Assert zero mutations including unchanged index mtimes. Print the exact configured command with `--apply` scoped to the previewed identities. Make a third checkout eligible. **Retire** only previewed candidates that pass live checks on explicit apply and leave the third untouched. Lock one after preview and expect **Keep** with `git worktree list --porcelain` for that checkout.

<a name="wl-release-plan"></a>

### WL-release-plan Recorded close plan

**Keep** with the configured retry command when a release hook fails. Remove the plan, deny reads or edit it after acquisition to name another owner’s resource. Assert zero release calls and the repair command. With a valid plan run the recorded steps in order, inject failure at each step separately and assert no later step or checkout removal runs.

<a name="wl-release-progress"></a>

### WL-release-progress Resumable resource release

**Keep** with the configured retry command after partial failure. Persist and report each resource as completed, blocked or “preserved by policy”. Mark a volume “preserved by policy” only on explicit preserve request. For other resources require an explicit request or a declared per-resource preservation policy. Never default to preservation. Retry under admission, verify live ownership and resume only outstanding steps. **Retire** once all steps succeed or have documented preservation with retained ownership.

## Retirement protocol

Take admission for the verified checkout identity before live inspection. For [validation children](#wl-validation-children), require registered linked worktrees sharing the parent’s Git common directory. Acquire admissions parent first, then in stable sibling order. Before releasing anything check every child and all independent parent gates, excluding only verified child subtrees from the parent scan. Any initial keep blocks the group. Otherwise retire children individually under admission, stop on failure and repeat all parent checks after child deregistration. Other nested repositories still block retirement.

Inspection makes zero mutations to the checkout or its Git administration; admission creates its external lock and final inspection persists the recovery record outside the checkout and its Git administration. Use plumbing such as `diff-files`, `diff-index` and `ls-files` for other index checks: porcelain `git diff` can refresh the index even with optional locks disabled. Set `GIT_OPTIONAL_LOCKS=0` for every inspection Git command so status cannot refresh the index on disk, take `index.lock` or reset idle age. Run `git --no-optional-locks -c status.showUntrackedFiles=normal -c core.fsmonitor=false status --porcelain --untracked-files=all`. Pin untracked visibility and disable fsmonitor during inspection and removal because stale monitor responses can hide edits and cached untracked files.

Inspection never blocks on I/O outside the checkout's own mount: the mount selected for the checkout and the mount of its Git common directory. A nested mount is outside it. Treat every path Git may read on behalf of the checkout as outside that mount and subject to the same pass deadline. This includes transitive object alternates and paths from `include`, `includeIf`, `core.hooksPath`, `core.attributesFile` and `core.excludesFile`. Every such operation is bounded: non-blocking, or done in a time-limited helper that is killed at the deadline, is never waited on, and inherits no descriptor except its result pipe. One deadline bounds the pass: after an operation on a mount times out, later operations on that mount time out without a new helper. If a helper from an earlier pass is still alive on a mount, treat that mount as timed out without starting another helper. EAGAIN from a non-blocking call is not an answer: repeat the operation in the helper and apply the catalog's rule to its result, including the `EACCES` lexical fallback. A timeout means keep.

When a pass keeps a checkout with `inspection-timeout`, the reason stays `inspection-timeout` (`contract().reasons` is unchanged) and rows may carry a sanitized optional `diagnostic` formatted as `timeout: <stage> (<elapsed>ms/<budget>ms)` (appended as `# timeout: <stage> (<elapsed>ms/<budget>ms)` in human output). The closed stage catalog is `discovery`, `repo-config`, `identity-batch`, `ownership-adapter`, `ownership-pr-lookup`, `process-scan`, `gate-40-git-identity`, `gate-64-tree-walk`, `gate-80-ignored`, `gate-200-publication`, `gate-210-trusted-remote`, `step5-peer-git-snapshot`, `step6.0-seal`, and `step6.3-peer-drift`. Non-timeout inspection failures omit timeout diagnostics (including when a row is overridden to `recovery-required` or `retirement-in-progress`), while pre-existing witness diagnostics on `admission-unavailable` and admission or release diagnostics remain unchanged.

For every host or container bind mount check, `overlap(source, checkout)` compares canonical paths by directory components: it is true when the source equals, is inside, or contains the checkout. Paths that only share an ancestor do not overlap: `/work/other` does not overlap `/work/wt/x`, nor does `/srv/data`; `/` does overlap it.

Where `/proc` is unavailable, including macOS, process inspection is unavailable: keep with the exact retry command. Where mountinfo is unavailable, mount inspection is unavailable: keep with the exact retry command. Keep if the process view may be partial: `/proc` mounted with `hidepid` or `subset=pid`, or the inspector in a non-initial PID namespace. Compare each process mount namespace via `/proc/PID/ns/mnt` against the inspector. A readable different mount namespace is inspected with the translated process scan described below; the container-mount check only adds keeps. Keep if a task's mount namespace or its mount table cannot be read. Read each distinct namespace's table once, even when the task's cwd is unreadable.

Use the checkout mount selected from the inspector's mountinfo for every foreign table. Exclude only that mount ID from the foreign root comparison. An identical table adds no keep for the checkout mount itself. For every other entry with the checkout mount's `major:minor`, keep if its root overlaps the in-device checkout path by components. This includes a copy of `/` with a different mount ID, even when an owner-only directory protects the checkout. Keep on any unparseable entry. Always apply the independent overlay, stacking, FUSE and NFS checks.

In every foreign table, [translate foreign paths](#mount-re-exposure) before comparing them.

Apply the same-user allowlist or other-UID private-path rule only after namespace and mount inspection succeeds. A successful runtime inspection cannot clear an unknown process result. Inspect every visible process, including processes owned by other UIDs, in every readable mount namespace. A translated process reference inside the checkout keeps it. Read the same-user allowlist only from trusted user or host configuration, never repository-controlled configuration or environment. For an unreadable same-user process, read its name from `/proc/PID/status` or `comm` and proceed only if it exactly matches a name in a configurable allowlist of daemons known to change away from their launch directory; otherwise keep and name the process in the verdict. The default allowlist is `ssh-agent` and `gpg-agent` (session agents detach from their launch directory), `sshd-session` (the session daemon changes directory during setup), `systemd` only for the `--user` instance (the user service manager changes away from its launch directory), and `(sd-pam)` (the user service manager's PAM helper and child). Read `cmdline` to distinguish the `systemd --user` instance; keep if it cannot be verified. Match the name reported by the process source, including its truncation. The verdict names unlisted processes so users can extend the configured list; host-specific tunnel or VPN daemons are not defaults. Keep if the owner or required name cannot be determined. A process that vanishes between listing and reading (`ENOENT` or `ESRCH`) is ignored; treat other read failures as unreadable.

Keep with `nested-mount` if any mountpoint in the inspector's mountinfo, including `nsfs`, is strictly inside the checkout or its worktree-specific Git admin directory, regardless of the process view. Repeat before final removal and before path-scoped recovery removal.

For unreadable processes of other UIDs, proceed only if an owner-owned directory on the canonical checkout path denies group and other search and has no extended ACL, and the following mount inspection finds no re-exposure. Keep on an unknown or non-POSIX ACL or failed inspection. Repeat both checks at final revalidation.

#### Mount re-exposure

Parse every `/proc/self/mountinfo` line: mount ID, parent ID, `major:minor`, root, mountpoint, mount options, optional fields through the first `-`, then exactly type, source and superblock options. Decode octal escapes in root, mountpoint, type and source; split superblock options on raw commas before decoding values. Keep on any unparseable field or line.

Select the checkout mount among entries whose mountpoint is the longest component-wise prefix of the canonical checkout. Among equally long candidates select the entry whose mount ID is not another candidate's parent ID; keep if none or more than one qualifies. Mountinfo line order is not stack order. Use the selected mount's `major:minor`, never `st_dev`. Its in-device checkout path is its root without a trailing `//deleted`, followed by the checkout components below its mountpoint.

Keep if the checkout mount is `nsfs`, has a non-absolute root, or is a stacking filesystem. Ignore other `nsfs` entries after the unconditional nested-mount check. For all other entries, an unresolvable root means syntactically that its root, after removing a trailing `//deleted`, is not an absolute path; keep on such a root. Do not infer unresolvability from the absence of another mount covering it.

Compare every other mount by mount ID, not mountpoint. Keep when its `major:minor` matches the checkout mount and its root overlaps the in-device checkout path by components, including a covered entry at the checkout mountpoint. This deliberately keeps aliases that still pass through the private directory, including snapshot and system-image layouts; narrowing that over-keep is a follow-up. An unrelated non-stacking mount on another device does not keep merely because its mountpoint is an ancestor.

For overlay, split superblock options on raw commas before decoding values. Parse `lowerdir` into layers at unescaped colons, remove overlay backslash escapes after splitting, and skip the empty separator in `::`; each `lowerdir+` and `datadir+` value is one layer without colon splitting. Also inspect `upperdir` and `workdir`; keep on malformed options or no lower layer. Treat `overlay`, `fuse`, `fuse.*`, `fuseblk`, `ecryptfs`, `shiftfs` and `aufs` as stacking filesystems. For non-overlay stacking entries with a path source, inspect that source regardless of `allow_other`. A FUSE source that resolves to a non-directory, such as `/dev/fuse`, is treated as non-path; a block device source for `fuseblk` is an exception. Keep if the source type cannot be determined. This takes priority over the `EACCES` lexical fallback even when the source path is disjoint from the checkout (Y50). Skip a FUSE entry without `allow_other` only when its source is not a path. Keep on another stacking entry with an unknown or non-path source.

Translate every foreign overlay layer (`lowerdir`, `lowerdir+`, `datadir+`, `upperdir`, `workdir`), every stacking or FUSE path source and every other path-valued mount option through the foreign table. For each path, select the entry with the longest mountpoint that contains it by components. Resolve ties by the same mount ID and parent ID rule as for the checkout mount. Append the path components below that mountpoint to the selected entry's root after removing a trailing `//deleted`. Keep if no single entry qualifies or the path cannot be translated. Keep if the selected entry has the checkout mount's `major:minor` and the translated path overlaps the in-device checkout path by components.

Also canonicalize every absolute layer or path source in the inspector's namespace and keep if it overlaps the canonical checkout. Keep if a path is relative, missing, or otherwise cannot be resolved, except `EACCES`: when a component cannot be traversed, canonicalize the longest traversable prefix, append the remaining components and compare the normalized result lexically; keep if it overlaps; keep on unresolved `.` or `..` components. If a path vanishes during the scan, re-read it once and then keep.

If the checkout mount is `nfs` or `nfs4`, keep for every other mount sharing its superblock: the same `major:minor`, or the same server with component-wise overlapping exports; parse bracketed IPv6 server addresses separately from the export path. There is no mountpoint exception. Name the shared mount in a one-line keep reason. Server aliases that cannot be resolved are an accepted risk.

For a local checkout, check unprivileged active NFS or SMB export tables (`/var/lib/nfs/etab` or `exportfs -v` for NFS, and `testparm -s` or `net usershare info` for SMB, when readable or runnable without privilege); keep if an export overlaps the checkout. Never use a root-only probe. An unreadable export table is an accepted risk, recorded with its detection method below.

#### Translated process scan

Use a stubbed process source in fixtures; no real daemons or privileged mounts are required. For every readable mount namespace, translate checkout paths through that namespace's mountinfo using the same mount IDs, in-device path, layer parsing and canonical overlap rules. Use the inspector's table for its namespace and a live task rooted at `/` for each other namespace; if only chrooted tasks are available, account for their roots and mark the table partial; keep when coverage of a relevant path cannot be established. Read each table before and after its tasks; on change rescan once and keep if unstable or unavailable. Match references against the union of prefixes across all readable namespaces, including the inspector's, so inherited descriptors from another namespace remain visible. For `nfs`, `nfs4` or a non-absolute mount root, compare mount-root identity with the checkout and its ancestors; when it cannot be proven, treat the mountpoint as possibly covering the checkout and keep on a reference beneath it.

Read each task's cwd and `/proc/PID/root`, each process's executable, file descriptors and `/proc/PID/maps`, including a live thread when its leader has exited. A matching cwd, root, executable, fd or mapped file keeps. An unreadable maps file follows the unreadable-process rule. Ignore non-path references such as pipes and sockets. For each non-deleted path reference verify the proc magic link identity against the resolved path in the inspector or task root; re-read once if it vanishes or does not match; then keep on a vanished path or unresolved identity unless the proc magic link identity lies on a qualifying pseudo-filesystem. Take the device number and mount ID from the magic link's own identity, never from resolving its path. Read the mount ID with `statx` (`STATX_MNT_ID`) or from `mnt_id` in `fdinfo`. Find that mount ID with the same device number in a readable mount table of that process's mount namespace. Its filesystem type must match `proc`, `sysfs`, `cgroup2`, `devpts` or `mqueue` exactly. No `fuse.*` or other subtype qualifies. Keep if the identity or mount ID is unreadable, the matching mount is missing or no such table is readable. This catches detached mounts after `umount -l`; a deleted reference still matches its translated path. Compare path components without lossy decoding. Revalidate the complete process and mount scan before removal.

Unless `containers: none` is configured, query the configurable socket set: Docker at `/var/run/docker.sock` always, `$DOCKER_HOST` when set, and `$XDG_RUNTIME_DIR/docker.sock` when the directory is set; Podman rootless at `$XDG_RUNTIME_DIR/podman/podman.sock`, and Podman rootful at `/run/podman/podman.sock`. Honor `CONTAINER_HOST` when configured as a Unix socket; query it as well as the other configured endpoints. If `$XDG_RUNTIME_DIR` is unset, the rootless default is absent and the other sockets remain in scope. A non-Unix `$DOCKER_HOST` or `CONTAINER_HOST` keeps the checkout. Only a missing path counts as absent. Keep on a refused connection or any other error from a present socket. The supervised process scan shares one two-second deadline across mount checks, connections and queries. An inaccessible socket keeps even on a private path, regardless of socket ownership: a root-owned socket returning `EACCES` gives **Keep**; print one line such as `keep: container runtime socket <path> not accessible (EACCES); grant access or set containers: none to declare no container runtime`. Query every reachable runtime for running containers' mounts; a failure or timeout in any query keeps the checkout. Except for read-only binds matching the trusted exceptions below, compare canonical source and checkout paths using the same overlap test for `bind` mounts only; keep on overlap or failed canonicalization. Read volume driver and options: a `local` volume whose `o` includes `bind` or `rbind` uses its `device` path as a bind source and must pass the same canonical overlap check. Keep if volume options or the required device cannot be read or canonicalized. For other named and anonymous volumes, obtain the runtime data root from the runtime and keep if it overlaps the canonical checkout or cannot be established; do not canonicalize individual volume sources. An unreadable ordinary volume source alone does not keep an unrelated checkout. If every socket is absent, proceed subject to the process checks above. Repeat process and mount checks at final revalidation. A shared Linux host sample found 775 of 982 processes unreadable, including 15 belonging to the invoking user ([#435 comment](https://github.com/swarm-ax/swarmready/issues/435#issuecomment-7791620396)).

After successful inspection release verified project resources as needed. Immediately before `git -c status.showUntrackedFiles=normal -c core.fsmonitor=false worktree remove <path>` without force, revalidate canonical path, Git admin identity, branch or detached state, and HEAD against the initial inspection. Repeat tree inspection and recheck publication, forge, activity, process, evidence, policy, and ownership signals. Hold admission through removal and verification of deregistration. `git worktree remove` reads the same configuration as inspection and would hold admission if that read stalled. Preserve other registrations and branch refs.

Admission serializes cooperating setup, retirement, and resource acquisition with a process-held lock outside the checkout. Admission expires automatically when the last lock holder exits or dies. Keep the lock held by the processes that can still mutate the checkout or its resources. Never take admission from a live holder based on age alone. Bound acquisition with a configurable monotonic deadline of 5 s by default. On expiry, keep the checkout with `admission-timeout` and print the exact configured explicit retire command for its canonical path. A batch takes its candidate admissions in a consistent order to avoid deadlock with other batches.

Keep a durable completion record keyed by checkout identity for concurrent retries. Retain ownership records and release receipts following a failed check or partial release, and retry from live state after acquiring admission.

### Bypass

Use `containerMountAllowlist` in the trusted user or host file (`--user-config`) only when the container tolerates files disappearing during a read. For example, to exempt one monitoring bind, use

```json
{
  "containerMountAllowlist": [
    {
      "source": "/",
      "destination": "/host",
      "readOnly": true,
      "image": "prom/node-exporter:v1",
      "name": "exporter"
    }
  ]
}
```

Require a canonical absolute host source, an absolute destination and at least one exact selector. Match every supplied selector against the runtime list, including any tag or digest, ignoring one leading slash on names. Missing image, names, destination or read-only evidence keeps the bind in scope. Reject unknown entry keys, wildcards and writable exceptions. Repeat inspection through removal. Verify that a changed mode or selector blocks retirement and that repository files and environment variables cannot add exceptions. Volumes remain in scope.

`containers: none` is an explicit declaration that no container runtime on this host can see the checkout. Read it only from trusted user or host configuration, never repository-controlled configuration or environment. It defaults to unset, which requires container inspection; any other value gives **Keep** with a configuration error. Setting it skips socket discovery and container mount inspection, so processes whose mountinfo is readable are judged without the container check, accepting the risk that an active container can access the checkout. An unreadable process mountinfo still requires a successful runtime fallback and therefore keeps when inspection is skipped. Report `container_inspection: skipped-by-config` in the verdict and JSON. Detect this bypass by searching configuration for `containers: none` and audit output for `container_inspection: skipped-by-config`.

### Recorded ownership recovery

When the Git admin directory is missing, use the recorded owner ID, repository identity, canonical checkout path, and durable directory identity recorded at setup. Verify the current directory matches those records. Reject path substitution or uncertain resource ownership. Under admission, release only verified, stopped or otherwise eligible resources belonging to that owner. Recheck current ownership and activity before release.

Recovery requires the persisted clean final inspection from the same, still-held admission plus live verification against it. Before Git removal, record checkout identity, branch or detached state, exact HEAD, the tracked manifest of expected on-disk paths, types, modes and contents, and inspected ignored entries. Record the checks for staged and hidden changes, locks, operation markers and local-only refs. Reject a missing record or interrupted admission.

Compare the entire live tree without following symlinks. Verify the recorded Git pointer separately. Any other entry outside the tracked manifest and recorded ignored entries invalidates the record, as does any tracked entry that is missing, changed or of a different type. Require ignored entries to match the record and current policy. Writers outside admission fall under [accepted risks](#accepted-risks).

A setup-time ownership receipt establishes resource scope only. Recheck publication for that exact HEAD, protected paths and branches, idle state, processes, ownership, nested repositories, and export proof. If the project cannot substantiate any check, keep the directory and print its configured repair command. With complete proof, use a path-scoped recovery operation under the same admission and verify the target is gone. The normal Git removal path remains mandatory for registered checkouts with intact administration.

### Cost

The proposed scan has not yet been implemented in this catalog. In paired scan-only measurements over 20 checkouts and 1,043–1,097 processes, the baseline was 31.9 ms with privileges and 14.3 ms without. The recommended scan with `maps` measured 188.9 ms and 62.9 ms respectively: deltas of +157.0 ms and +48.5 ms. These are measured prototype costs, not timings of the future implementation; remeasure its CLI when implemented. A separate review measured 746 unreadable processes across 33 distinct mount tables: reading alone took a median 83.6 ms over seven runs, about 84 ms; applying the gate with path resolution added a median 120 ms in a Python model. Measure the complete gate in #490.

In a sample of 33 distinct readable foreign tables, the model kept 22/33. Twenty contained a copy of the same-device root at `/` and two had other overlaps. Processing the tables after reading took 97 ms. [#509](https://github.com/swarm-ax/swarmready/issues/509) tracks a design check and an adversarial mount-sequence generator for any proposed exception.

### Accepted risks

- Inspection can block on the checkout's own mount or on the mount of its Git common directory. The pass then stops at that checkout and holds its admission until the mount answers or its FUSE connection is aborted. Detect an inspector in state `D` with `ps -o pid,stat,wchan`.
- A stalled mount can block the current standalone inventory during `git worktree list`, working-directory access, Git discovery, identity verification or other reads of an unlocked checkout. The inventory's two-second deadline covers its shared-admin lookup batch. A lookup child stuck in uninterruptible I/O can remain until the mount responds.
- A checkout or `.git` that is missing or disconnected (`ENOTCONN`) during inspection can reach a shared Git admin directory when it returns. Any other checkout, pointer or admin path that inspection cannot read keeps every registration.
- Unless server-side branch protection forbids deletion and force-push of the branch, the server can delete or rewrite the last branch containing a detached HEAD or worktree-local commit after verification. After retirement, pruning tracking refs, reflog expiry and garbage collection can then lose that commit.
- Removing a checkout drops its HEAD reflog. A commit reachable only through that reflog can become unreachable and be pruned, as with commits superseded by amend or rebase. [agent-orchestration #1028](https://github.com/swarm-ax/agent-orchestration/pull/1028).
- A writer or a new nested mount outside admission can race the final check. With `status.showUntrackedFiles=normal` and `core.fsmonitor=false` pinned, unforced Git removal rejects visible tracked changes, non-ignored untracked files and a Git lock. Recovery without Git administration lacks that last Git check. A new ignored file written after the final check can be deleted, including a newly written ignored artifact. [agent-orchestration #1028](https://github.com/swarm-ax/agent-orchestration/pull/1028).
- A checkout kept after project release may have lost its released volumes or ports. The release hook rechecks process activity and ownership immediately before destroying a volume. Final revalidation and Git removal can still fail after release. Durable receipts record which resources were released.
- An untraversable layer can hide a symlink into the checkout: lexical fallback cannot resolve it. Detect by inspecting such layers with an authorized account that can traverse them.
- An unreadable export table can hide a local NFS or SMB re-export. Detect with an authorized account reading the active export tables and comparing export paths to the checkout.
- A checkout on another network filesystem can be accessed from another client or the server without a local reference; detect by checking the server and client mount inventories.
- Unresolved NFS server aliases can hide a shared export. Detect by comparing server identities and overlapping export paths using trusted administrative inventory.
- An inotify or fanotify watch can be the only reference, because a watch does not pin checkout files. Detect via `/proc/*/fdinfo/*` watch inode and device fields compared with the checkout.
- An interpreter can close its script file while it runs, leaving no path reference. Detect candidate processes by searching `/proc/*/cmdline` for the checkout path.
- An idle mount can expose the checkout without any task referencing it. In the inspector namespace the unreadable-other-UID re-exposure rule still applies. Detect with `findmnt -N <pid> -o TARGET,MAJ:MIN,FSROOT` for each readable mount namespace and compare its roots to the checkout.
- A stale layer string can point at a replacement directory, and detached mounts seen only by unreadable processes or a chrooted inspector can hide exposure. Detect with authorized mount-namespace and inode inspection.
- An isolated service running as root or a non-root service with effective DAC capabilities (`CAP_DAC_READ_SEARCH` or `CAP_DAC_OVERRIDE`) can traverse the private directory despite its mode bits. Check the process UID and decode `CapEff` in `/proc/PID/status` to detect these services. Same-UID services remain covered by the translated process scan.
- Other users' unreadable process references can escape detection when the namespace is readable and the path meets the privacy checks. Non-bind re-exposures whose sources are absent from mountinfo can also escape detection. A renamed binary can spoof an allowlisted `comm` and pass the same-user process check.
- Unpublished edits can remain in the repository-wide `refs/stash` without a checkout-level diagnostic. Retirement leaves those entries in the shared stash, subject to the repository's normal stash retention.
- Local ancestry checks assume the Git object store is intact. Inspection ignores grafts, replacement objects and the commit graph, but a corrupted or falsified commit object can still misrepresent its parents.

## Interfaces

### Setup and project resources

Create or attach supplies the canonical checkout path, Git admin and repository identities, common directory, selected revision and branch or detached state, verified source checkout, and trusted project configuration. Use the same dispatch for tool-created and harness-registered checkouts. Resolve the hook even for revisions that predate the repository wrapper. T3 Code may skip create actions for worktrees initiated by agents below Full access. Check setup readiness before using the checkout. [T3 Code project actions](https://t3.codes/docs/t3-json#project-actions-scripts).

Setup is retryable for the same identity. Report readiness and any project state, including port and profile assignments, when requested. Keep successful setup quiet. Failures name the repair command. Where dependency sync is enabled, record the successful install fingerprint per checkout. Projects define ordered setup steps, [per-file policies](#wl-setup-file-policy), directory merges and excluded record paths. Require a missing-source policy for each directory merge too. Preflight every required source before copying anything. For `preserve`, reject a source symlink resolving outside the primary tree before copying, including when the destination exists.

For every copy or merge, walk from the verified checkout root without following destination symlinks, including parent components. Verify the canonical parent is inside the checkout and anchor writes to that directory using directory descriptors and descriptor-relative operations. An `lstat` walk alone does not satisfy this requirement; use an implementation with the necessary primitives when the host language lacks them. Publish files by creating an exclusive temporary file there and renaming it within the directory. Preserve existing destinations on merge or `preserve` with a no-replace rename. Overwrite only regular files. Leave links, directories and special files intact on an overwrite attempt and report a failed copy. A failed required copy blocks readiness and prints the repair command. Support lazy resource allocation. Copied config conveys no ownership.

Serialize slot selection through lease commit with a process-held lock shared by the allocation pool. Use the [admission](#retirement-protocol) deadline and holder lifetime rules. Never steal a live lock based on age. Report the exact acquisition retry command on timeout or exhaustion.

At acquisition the project allocator records the stable owner, resource handles and ordered close plan together outside the checkout. Bind the plan digest to the durable owner record. Before any release verify the entire plan against that record and validate ownership of every named resource. Keep with the configured repair command on a missing, unreadable, altered or foreign plan. Recheck live ownership and eligibility immediately before each outstanding step. Abort on any failure. The release hook receives that identity and any explicit preservation request. It returns verified release, intentional preservation with a retained owner record, or a retryable failure with remaining resources. Keep secret values out of receipts and diagnostics.

### Orchestration ownership snapshot

Query once per repository at the start of each inspection pass and match the result against checkouts locally. For retirement, take the first snapshot before initial eligibility checks and before any release. Finish the batch's release phase for all initially eligible candidates. Keep candidates whose release failed, and query again at the start of final revalidation for the remaining candidates. Require that final snapshot's `observed_at` to be at or after the end of the release phase. Use the same sequence for a single checkout. Check freshness again immediately before each removal and keep candidates whose snapshot expires before use. A configured command reads the repository identity, writes JSON to stdout, and runs with a configured timeout. A configured file may supply the same envelope and must satisfy the same observation requirements.

The proposed producer `orch.py worktrees ownership --repo-dir DIR --json` writes exactly one envelope to stdout. It exits 0 for a valid envelope, even if incomplete. Any other exit yields `unknown`. It makes no forge or per-checkout Git calls.

The envelope is `{repo, observed_at, valid_until, complete, sources[], claims[], unclaimed?, require_clear_pin?}`. The envelope and each `pr` selector reject unknown fields. Each source reports its identifier and status. Each claim carries one selector (`path`, `admin_dir`, `branch`, or `pr`), a state (`active`, `clear`, or `unknown`), an opaque `owner_ref`, and an optional `checkout_pin` on `path` or `admin_dir` claims. Paths and admin directories are canonical. Branches are full refs. Each `pr` selector includes the forge, repository, PR identifier and required `head_sha`, the full hexadecimal published commit ID in the repository’s object format. Missing or invalid `head_sha` invalidates the claim. A selector matches every applicable checkout in the named repository. Active claims include every non-terminal plan item, including pending and blocked ones, and active threads and delegates. An invalid individual claim makes the snapshot incomplete even if its selector would not match the candidate.

Emit a `path` claim for every checkout a harness adapter reports for an active delegate or thread, plus a separate `admin_dir` claim when known. Also emit a `pr` claim with the published head commit for each PR-backed non-terminal item. Match that commit locally against exact detached HEAD in the same repository. Always collect harness claims independently of PR claims. If the harness cannot account for a detached delegate (neither a reported path nor a verifiable PR), mark that source failed and set `complete: false`. Ownership is then `unknown` and retirement keeps the checkout.

A fresh snapshot satisfies `observed_at <= now < valid_until` and `now - observed_at <= max_age`, where the consumer configures a positive maximum age. Missing, malformed, future-dated, expired, too-old, or pre-release final observations yield `unknown`, as do adapter failure, timeout, and a mismatched repository. The consumer configures a nonempty required source set. A snapshot is complete only if `complete` is `true`, `sources` is nonempty, every required source appears, reported source IDs are unique, all reported sources are `ok`, the snapshot covers the repository, and every claim is valid. Incomplete snapshots cannot grant clearance. A matching active or unknown claim or conflicting claims keep the checkout. With a fresh, complete snapshot, a matching clear claim passes the ownership check. A checkout with no matching claim takes `unclaimed`: `clear` (default) passes, `unknown` keeps it. A producer whose sources cannot see every checkout, such as one created from a shell, sets `unclaimed: "unknown"` and emits a clear claim for each checkout it has verified as closed; that claim must select by `path` or `admin_dir`. A clear `path` claim matches only the exact checkout root. Before emitting `unclaimed`, require `worktree contract --json` to list the value in `ownership.unclaimed`: releases up to 0.19.x ignore the field. A `checkout_pin` pins `target` and `git_file` (required for `path`) and `admin` (required for `admin_dir`) using `{dev, ino, birthtime_ns}` with strictly positive `birthtime_ns`, rejects `branch` and `pr` selectors, and matches only the exact checkout root. Missing live pins, zero `birthtimeNs`, or any mismatched `active` or `unknown` pin keep the checkout as `unknown`; a mismatched `clear` pin keeps it as `unknown` unless another `clear` claim matches the live pin with no conflicts and no unpinned `clear` claims. Setting `require_clear_pin: true` rejects any snapshot containing a `clear` claim without `checkout_pin`. Before emitting `checkout_pin` or `require_clear_pin`, check `worktree contract --json` for `ownership.checkoutPin: true`.

Set `ownership: none` explicitly for a standalone repository and include that mode in output. Unset or failed configuration yields `unknown`. Ownership only adds keeps. A clear or disabled ownership check leaves the Git, forge, idle, and other checks in effect.

### Forge and trusted remotes

For an attached checkout, query the configured forge adapter with the repository identity and exact head branch. The response carries PR identity, head repository and branch, state (`open`, `merged`, `closed`, or `unknown`), exact published head commit, `labels`, label completeness, observation and expiry timestamps, and pagination completeness. Use a fresh observation within the configured maximum age, with a complete result set. The same freshness window covers labels. A complete empty list means the PR has no labels. When applying the automatic opt-out, keep on missing, unreadable, incomplete, or stale labels. The current capped GitHub lookup treats results of 100 or more as incomplete. Any same-repository open PR for the branch blocks retirement. Otherwise require one unambiguous same-repository terminal PR at exact HEAD. Keep on incomplete, stale, unknown, or conflicting publication evidence.

The adapter also reports the upstream head ref state (`present`, `deleted`, or `unknown`) from a read-only lookup on the verified head repository. For `deleted`, it resolves the forge's retained PR head ref on that repository and returns the resulting `retained_head_sha` in the same fresh observation. For example, the GitHub adapter can query `refs/pull/<number>/head` with `git ls-remote` against the verified forge repository. Require that SHA to equal both the published PR head and the checkout's exact HEAD. Keep on an unknown upstream ref state or a required retained-head lookup that is missing, unreadable, or mismatched. [GitHub retained PR refs](https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/checking-out-pull-requests-locally).

For detached HEAD and independently for each commit X under `refs/worktree/` (even on attached checkouts), find a local remote-tracking ref containing X. Require an allowlisted remote whose current repository identity matches configuration. Resolve the corresponding full server ref through the fetch refspec. Run read-only `git ls-remote --refs <remote> <full-ref>...` once per verified remote per inspection pass, passing the needed full refs as patterns, and match full ref names locally. Bound every lookup by a configurable timeout. Set `GIT_TERMINAL_PROMPT=0`, disable `GIT_ASKPASS`, `SSH_ASKPASS` and `core.askPass` helpers and use SSH `BatchMode=yes`. On timeout or credential failure keep affected checkouts and print the exact lookup command. Require the advertised tip to equal the tracking tip or prove locally that the advertised commit contains X. Keep on unavailable, missing, ambiguous or moved refs without that proof and print the exact lookup command. Never fetch or query the forge adapter for detached HEAD.

### Protected branches and switches

Read the default branch and the repository's additional exact protected refs or patterns from trusted configuration. Keep if this policy cannot be verified. The primary and canonical invoking checkouts are always protected. Inspect the configured per-PR label and global switch on automatic triggers and revalidate them before removal. Apply the user retirement preference to all triggers.

### Ignored paths and export receipts

The project supplies repository-relative patterns for evidence, disposable paths, and local configuration copied from the primary checkout. Evidence matches take precedence. Ambiguous rules keep the checkout pending classification. Unmatched paths are unknown. Sum the logical sizes of unknown ignored entries across the whole checkout and keep when the total exceeds the configured byte threshold. The default policy keeps any unknown ignored entry, including zero-byte files, until the project sets a threshold or classifies the entry. Count a symlink using its own metadata and leave its target uninspected. Use the configured export and classification commands in diagnostics.

[Worktree retirement](../rules/process/worktree-retire-command.md) says “evidence globs require export before retirement”. [Owned resources](../rules/process/worktree-owned-resources.md) says “Retire only a worktree that is clean, pushed, not in use, and holds no unexported evidence”. A [manual discard](#wl-evidence-discard) is a separate action before retirement eligibility is evaluated. Only an explicit manual retire invocation may request it under admission. Verify checkout identity and walk the relative path without following links, accepting only a regular file. Move it into quarantine outside the checkout on the same filesystem, hash the quarantined file, and unlink it only if its SHA-256 matches the confirmed digest; restore it on mismatch without overwriting an existing path. Preserve and report a quarantined file for recovery if restoration fails or the operation is interrupted. Never persist or reuse confirmation. Automatic triggers never pass or honor it, and bulk apply never carries discards. Discard grants no export credit and cannot bypass a keep reason.

For each remaining evidence artifact verify a receipt from the configured evidence-store adapter. Bind the receipt to the repository and checkout identity, relative artifact path, SHA-256 digest of the current bytes, and a durable object reference outside the checkout. The adapter verifies that the object is available under its retention policy and has the same digest. Missing, unavailable, mismatched, or expired proof keeps the checkout. Revalidate proof after release, before removal.

<a name="wl-repo-worktree-config"></a>

### WL-repo-worktree-config Repository worktree policy from Git

Commit `.swarmready/worktree.json` with `{"version":1}` and optional `ignored`
or `branchPublication` fields on the default branch. Inventory and retire read
the file from the selected remote-tracking ref, or from the named local branch
in a repository without remotes. Refresh the tracking ref with `git fetch`.

CLI overrides replace individual values. `ignored.evidence` combines both
sources. Repository `remote-reachable` uses the publication gates and falls
back to `exact-pr` with a warning under CLI `local-tracking`.

Missing policy emits one warning when a row hits `unknown-ignored-limit`.
Invalid policy yields `WORKTREE_CONFIG` before admission. During admission it
keeps the checkout and releases the locks. Step 5 permits the same ref and
blob at a newer commit and keeps the checkout when either pinned value changes.
