# Release swarmready-tools

Run **Tools release** with `mode=dry-run` on main before setup. It builds
five executables, rehearses six packages and tests both commands with
and without the native dependency. Pull requests touching the tools package
or workflow run the build and Linux tests. Each matrix runs the transport
fixtures once per built target. Transport and toolchain changes also run
macOS arm64 on pull requests, including drafts. Main tests macOS after each
merge and daily.
Neither path can publish.

A passing **Tools release** pull request from this repository can supply
Linux validation to the merge queue and to a push on main. The tools gate
uploads a small marker after the build and all Linux tests pass. Consumers
verify the run, the marker's two-hour freshness window, and an exact match
of the tools subtree, workflow inputs, and runner platform. Changes to
marker-producing files or unavailable verification trigger a fresh build
and matrix. **Tools on main** always builds and tests macOS, and its daily
and manual runs cover all targets. Tag releases always build and verify
every target before publishing and attesting the release artifacts.

On Intel Macs, the npm wrapper runs `dist/cli.js` with an installed
JavaScript runtime.

## One-time owner setup

1. Before bootstrap, extend the active **release tags** ruleset to protect
   both tag families. As repository administrator, update only its conditions.
   Verify that the result prints `true` for active creation, update and
   deletion restrictions with both patterns and no exclusions.

   ```sh
   ruleset=repos/swarm-ax/swarmready/rulesets/29432030
   gh api "$ruleset" | jq '{conditions} | .conditions.ref_name.include |= (. + ["refs/tags/tools-v*"] | unique)' |
     gh api --method PUT "$ruleset" --input -
   gh api "$ruleset" | jq -e '
     .name == "release tags" and .target == "tag" and .enforcement == "active"
     and .conditions.ref_name.exclude == []
     and (.conditions.ref_name.include | index("refs/tags/v*") != null and index("refs/tags/tools-v*") != null)
     and ([.rules[].type] | contains(["creation","update","deletion"]))'
   ```

   Enable immutable releases in the repository settings before pushing a
   tools tag. In the existing `npm-release` environment keep the `v*` tag
   policy for the original package. Add the `tools-v*` tag and `main`
   branch policies. Keep these three policies and any approval protections.
   Leave the repository variable `TOOLS_NPM_PUBLISH` unset during setup.

2. From this checkout on merged main, authenticate gh and npm with access
   to the repository and scope. Fetch the same shared pipeline as CI into
   a fresh directory outside this pnpm workspace. Keep the Git metadata
   for the reservation lock. The local adapter checks the three policies because
   the upstream environment creator only accepts a dedicated environment.
   It calls the [shared bootstrap](https://github.com/swarm-ax/agent-orchestration/blob/78e0fcbce7d73762805ec82eba0cc37b3fc59207/docs/npm-bootstrap.md)
   for reservation, deprecation and trust.

   ```sh
   pin=$(awk '/^  SHARED_SHA:/{print $2}' .github/workflows/tools-release.yml)
   shared=$(mktemp -d)
   git clone --no-checkout https://github.com/swarm-ax/agent-orchestration.git "$shared"
   git -C "$shared" checkout --detach "$pin"
   test "$(git -C "$shared" rev-parse HEAD)" = "$pin" || exit 1
   tools=packages/swarmready-tools/npm
   bootstrap() {
     PYTHONPATH="$shared" python3 "$tools/bootstrap.py" --manifest "$PWD/$tools/packages.json" "$@"
   }
   bootstrap
   bootstrap --apply
   ```

3. Approve each npm 2FA link or terminal OTP, including trust reads.
   Resume with the same adapter command after an expired prompt. Check
   all six deprecated `0.0.0` placeholders and publisher entries for
   `swarm-ax/swarmready`, `tools-release.yml`, environment `npm-release`.
   If the 36-hour placeholder guard trips before validation, rerun
   `bootstrap --apply --renew-trust`. Unvalidated trust expires after two
   days even when it still appears in the list.
4. After the dry run and setup succeed, enable writes and validate trust
   within 36 hours of reservation. The reserved job runs npm from the
   verified Git checkout under the runner temporary directory. Approve any environment deployments.

   ```sh
   gh variable set TOOLS_NPM_PUBLISH --body 1
   gh workflow run tools-release.yml --ref main -f mode=reserved
   ```

   Require six verified `0.0.1-reserved.0` markers with provenance under
   `reserved`. Rerun failed jobs to resume. Then enable “Require two-factor
   authentication and disallow tokens” on each package.

## Release or resume

Tag the reviewed main commit after validation. The tag supplies the npm
version for all six packages.

```sh
git fetch origin main
git tag tools-v0.1.0 origin/main
git push origin refs/tags/tools-v0.1.0
```

The workflow attests the files and publishes an immutable GitHub Release
with executables, tarballs and `SHA256SUMS`. Only `TOOLS_NPM_PUBLISH=1`
allows the npm job. Unset it to disable both OIDC paths. The release
adapter supplies the attested tools tarballs to the shared publisher. It
publishes platforms before the wrapper, then runs `npm audit signatures`
against registry installs.

The publisher waits up to ten minutes per package for registry readback.
If the wait times out, run the `gh run rerun ... --failed` command in the
diagnostic to resume the same tag. The job downloads the immutable files
again and skips versions whose integrity, provenance and tag match.
On an integrity, provenance or latest mismatch, inspect the reported
package and the release checksums before issuing a corrected version.
