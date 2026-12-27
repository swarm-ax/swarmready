"""Exercise retries without a registry or GitHub credentials."""
import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from pathlib import Path
import unittest
from unittest.mock import patch

from tools import npm_publish

import bootstrap
import release


class NativeBuild(unittest.TestCase):
    def test_conflicting_target_is_rejected_before_install(self):
        for target, linux_only, macos_only in (
            ("darwin-arm64", "true", "false"),
            ("linux-x64", "false", "true"),
            ("linux-arm64", "false", "true"),
        ):
            with self.subTest(target=target), TemporaryDirectory() as cwd:
                result = subprocess.run(
                    ["bash", str(release.root / "build.sh")], cwd=cwd,
                    env={key: value for key, value in os.environ.items() if key != "SHARED"} | {
                        "TOOLS_LINUX_ONLY": linux_only, "TOOLS_MACOS_ONLY": macos_only,
                        "TOOLS_BUILD_TARGET": target,
                    },
                    capture_output=True, text=True, timeout=5,
                )
                self.assertEqual(result.returncode, 1)
                self.assertIn(f"TOOLS_BUILD_TARGET={target} conflicts with", result.stderr)

    def test_parallel_builds_use_isolated_caches_and_wait_for_failures(self):
        cases = (
            ("", False, False, "", "2.34"),
            ("", True, False, "", "2.34"),
            ("", False, True, "", "2.34"),
            ("linux-x64", False, False, "", "2.34"),
            ("linux-arm64", True, False, "", "2.34"),
            ("darwin-arm64", False, False, "", "2.34"),
            ("linux-x64", True, False, "swarmready-tools-linux-x64-gnu", "2.34"),
            ("linux-arm64", False, False, "", "2.35"),
        )
        for target, linux_only, macos_only, failing, glibc in cases:
            with self.subTest(target=target, linux_only=linux_only, macos_only=macos_only,
                              failing=failing, glibc=glibc), \
                    TemporaryDirectory() as cwd:
                folder = Path(cwd)
                bin_dir = folder / "bin"
                bin_dir.mkdir()
                native = folder / "packages/swarmready-tools/native"
                shutil.copytree(release.root.parent / "native", native)
                expected = release.packages[1:]
                for package in expected:
                    abi = release.executable(package).removeprefix("swarmready-tools-")
                    runtime = folder / "engine/tooling/cross/node_modules/@scriptc" / f"runtime-{abi}"
                    runtime.mkdir(parents=True)
                    (runtime / "runtime-pack.json").touch()
                    for name in ("cache", "zig"):
                        directory = folder / "persistent-cache" / abi / name
                        directory.mkdir(parents=True)
                        directory.chmod(0o755)

                commands = {
                    "pnpm": """#!/usr/bin/env python3
import fcntl, json, os, sys, time
from pathlib import Path

if sys.argv[1:3] != ["exec", "scriptc"]:
    if sys.argv[-1] == "check:native":
        Path("coverage").touch()
    sys.exit(0)
output = Path(sys.argv[-1])
root = output.parent
ffi = Path(sys.argv[sys.argv.index("--ffi") + 1])
manifest = json.loads(ffi.read_text())
assert manifest["ffi_format"] == 6
assert manifest["libraries"] == ["./libswarmready-posix.a"]
assert (ffi.parent / manifest["libraries"][0]).read_text() == os.environ["SCRIPTC_TARGET"]
assert sys.argv[sys.argv.index("--optimization") + 1] == "release"
assert "--strip" in sys.argv
keys = ("SCRIPTC_STATE_DIR", "SCRIPTC_CACHE_DIR", "ZIG_LOCAL_CACHE_DIR",
        "SCRIPTC_CHECKER_SERVER", "SCRIPTC_CODEGEN_SERVER")
assert all(Path(os.environ[key]).stat().st_mode & 0o777 == 0o700 for key in keys[:3])
with (root / "lock").open("w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    active = root / (output.name + ".active")
    active.touch()
    assert len(list(root.glob("*.active"))) <= 2
    output.with_suffix(".env").write_text(json.dumps([os.environ.get(key) for key in keys]))
    fcntl.flock(lock, fcntl.LOCK_UN)
deadline = time.monotonic() + 2
while len(list(root.glob("*.env"))) < int(os.environ["CONCURRENT"]):
    if time.monotonic() >= deadline:
        sys.exit("Expected two concurrent scriptc builds")
    time.sleep(0.01)
active.unlink()
if os.environ["FAIL_TARGET"] == output.name:
    sys.exit(42)
output.touch()
""",
                    "zig": """#!/usr/bin/env python3
import os, shutil, sys
from pathlib import Path

if sys.argv[1] == "cc":
    target = sys.argv[sys.argv.index("-target") + 1]
    assert target == os.environ["SCRIPTC_TARGET"]
    assert Path(sys.argv[sys.argv.index("-c") + 1]).is_file()
    Path(sys.argv[sys.argv.index("-o") + 1]).write_text(target)
elif sys.argv[1:3] == ["ar", "rcs"]:
    shutil.copyfile(sys.argv[4], sys.argv[3])
else:
    sys.exit("Unexpected Zig command")
""",
                    "file": """#!/bin/bash
case "$1" in
  *linux-x64-gnu) echo 'ELF x86-64 ld-linux-x86-64' ;;
  *linux-arm64-gnu) echo 'ELF aarch64 ld-linux-aarch64' ;;
  *linux-x64-musl) echo 'ELF x86-64 statically linked' ;;
  *linux-arm64-musl) echo 'ELF aarch64 statically linked' ;;
  *darwin-arm64) echo 'Mach-O arm64' ;;
esac
""",
                    "readelf": '#!/bin/bash\ntest -f "$2" && echo "GLIBC_$GLIBC_VERSION"\n',
                }
                for name, script in commands.items():
                    command = bin_dir / name
                    command.write_text(script)
                    command.chmod(0o755)

                result = subprocess.run(["bash", str(release.root / "build.sh")], cwd=cwd,
                                        env={**os.environ, "SHARED": cwd,
                                             "PATH": f"{bin_dir}:{os.environ['PATH']}",
                                             "TOOLS_LINUX_ONLY": str(linux_only).lower(),
                                             "TOOLS_MACOS_ONLY": str(macos_only).lower(),
                                             "TOOLS_BUILD_TARGET": target,
                                             "TOOLS_TRANSPORT_FIXTURES": "false",
                                             "TOOLS_COMPILER_CACHE": str(folder / "persistent-cache"),
                                             "CONCURRENT": "1" if macos_only or target == "darwin-arm64" else "2",
                                             "FAIL_TARGET": failing, "GLIBC_VERSION": glibc},
                                        capture_output=True, text=True, timeout=15)
                self.assertFalse(list(folder.glob("*.active")))
                self.assertEqual((folder / "coverage").is_file(),
                                 not macos_only and target in ("", "linux-x64"))
                if failing:
                    self.assertEqual(result.returncode, 42, result.stderr)
                    self.assertTrue((folder / "swarmready-tools-linux-x64-musl").is_file())
                    continue
                if glibc == "2.35":
                    self.assertEqual(result.returncode, 1)
                    self.assertIn("linux-arm64-gnu requires GLIBC_2.35", result.stderr)
                    continue
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                if linux_only:
                    expected = [p for p in expected if p["os"] == ["linux"]]
                if macos_only:
                    expected = [p for p in expected if p["os"] == ["darwin"]]
                records = sorted(folder.glob("*.env"))
                if target:
                    expected = [p for p in expected if release.executable(p).startswith(f"swarmready-tools-{target}")]
                self.assertEqual({p.stem for p in records}, {release.executable(p) for p in expected})
                directories = set()
                for record in records:
                    state, cache, zig, checker, codegen = json.loads(record.read_text())
                    self.assertEqual((checker, codegen), ("0", "0"))
                    self.assertFalse(Path(state).exists())
                    self.assertTrue(all(Path(d).is_relative_to(folder / "persistent-cache") and
                                        Path(d).is_dir() for d in (cache, zig)))
                    self.assertEqual(Path(cache).stat().st_mode & 0o777, 0o700)
                    for directory in (state, cache, zig):
                        self.assertTrue(Path(directory).is_absolute())
                        self.assertNotIn(directory, directories)
                        directories.add(directory)


class Rehearsal(unittest.TestCase):
    def test_one_platform_staging_keeps_the_release_manifest_complete(self):
        for variable, only in (("TOOLS_LINUX_ONLY", "linux"), ("TOOLS_MACOS_ONLY", "darwin")):
            with self.subTest(only=only), TemporaryDirectory() as cwd:
                folder = Path(cwd)
                npm_dir = folder / "npm"
                npm_dir.mkdir()
                for name in ("packages.json", "release.py"):
                    shutil.copyfile(release.root / name, npm_dir / name)
                (folder / "dist").mkdir()
                subset = [p for p in release.packages[1:] if p["os"] == [only]]
                names = {release.executable(p) for p in subset}
                for name in names:
                    (folder / name).write_text(name)

                env = {key: value for key, value in os.environ.items()
                       if key not in ("TOOLS_LINUX_ONLY", "TOOLS_MACOS_ONLY")}
                env[variable] = "true"
                result = subprocess.run(
                    [sys.executable, str(npm_dir / "release.py"), "stage", "999999.0.0"],
                    cwd=cwd, env=env,
                    capture_output=True, text=True,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                original = json.loads((release.root / "packages.json").read_text())
                self.assertEqual(json.loads((npm_dir / "packages.json").read_text()), original)
                selected = json.loads((npm_dir / f"packages-{only}.json").read_text())
                self.assertEqual(selected, {**original, "platforms": subset})
                self.assertEqual({p.name for p in (folder / "assets").iterdir()}, names)

    def test_both_platform_subsets_are_rejected(self):
        env = {**os.environ, "TOOLS_LINUX_ONLY": "true", "TOOLS_MACOS_ONLY": "true"}
        with TemporaryDirectory() as cwd:
            staged = subprocess.run(
                [sys.executable, str(release.root / "release.py"), "stage", "999999.0.0"],
                cwd=cwd, env=env, capture_output=True, text=True,
            )
            built = subprocess.run(["bash", str(release.root / "build.sh")], cwd=cwd,
                                   env={**env, "SHARED": cwd}, capture_output=True, text=True)
        for result in (staged, built):
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("TOOLS_LINUX_ONLY or TOOLS_MACOS_ONLY, not both", result.stderr)

    def select_version(self, event, ref, cwd, ref_type="tag"):
        output = Path(cwd) / "output"
        output.unlink(missing_ok=True)
        subprocess.run(
            ["bash", "-e", str(release.root / "version.sh")],
            cwd=cwd, env={**os.environ, "GITHUB_EVENT_NAME": event, "GITHUB_REF_TYPE": ref_type,
                          "GITHUB_REF_NAME": ref, "GITHUB_OUTPUT": str(output)},
            check=True, capture_output=True, text=True,
        )
        return output.read_text().removeprefix("version=").strip()

    def test_untagged_events(self):
        with TemporaryDirectory() as cwd:
            for event in ("pull_request", "merge_group", "workflow_dispatch"):
                with self.subTest(event=event):
                    self.assertEqual(self.select_version(event, "main", cwd), "999999.0.0")
            self.assertEqual(self.select_version("push", "main", cwd, ref_type="branch"), "999999.0.0")

    def test_real_tag_preserves_version_and_requires_main_ancestry(self):
        with TemporaryDirectory() as cwd:
            def git(*args):
                subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True)

            git("init", "--quiet")
            git("-c", "user.name=Test", "-c", "user.email=test",
                "commit", "--allow-empty", "--no-gpg-sign", "-m", "Test")
            with self.assertRaises(subprocess.CalledProcessError):
                self.select_version("push", "tools-v0.1.0", cwd)
            git("update-ref", "refs/remotes/origin/main", "HEAD")
            self.assertEqual(self.select_version("push", "tools-v0.1.0", cwd), "0.1.0")
            self.assertEqual(self.select_version("push", "tools-v999998.0.0", cwd), "999998.0.0")
            for tag in ("tools-v0.0.0", "tools-v0.1.0-preview", "tools-v999999.0.0",
                        "tools-v999999.1.0", "tools-v1000000.0.0", "tools-v18446744073709551616.0.0"):
                with self.subTest(tag=tag), self.assertRaises(subprocess.CalledProcessError):
                    self.select_version("push", tag, cwd)

    def test_dry_runs_with_published_versions(self):
        name = release.packages[0]["name"]
        published = {"0.0.0": True, "0.1.0": False,
                     "1000000.0.0": True, "1000000.0.0-rc.0": False}
        attempts = []

        def pack(_npm, _packages, _target, folder, _dry, _root, version, **_kwargs):
            path = folder / f"{name[1:].replace('/', '-')}-{version}.tgz"
            data = json.dumps({"name": name, "version": version}).encode()
            entry = tarfile.TarInfo("package/package.json")
            entry.size = len(data)
            with tarfile.open(path, "w:gz") as archive:
                archive.addfile(entry, io.BytesIO(data))
            return {name: (path, "sha512-test")}

        def registry(command, *, check=False):
            self.assertEqual(command[:2], ["npm", "publish"])
            self.assertIn("--dry-run", command)
            with tarfile.open(command[2]) as archive:
                version = json.load(archive.extractfile("package/package.json"))["version"]
            explicit_tag = "--tag" in command
            attempts.append((version, explicit_tag))
            stable = {tuple(map(int, v.split("."))) for v, deprecated in published.items()
                      if not deprecated and "-" not in v}
            candidate = tuple(map(int, version.split(".")))
            duplicate = candidate in stable
            implicit_latest = not explicit_tag and any(v >= candidate for v in stable)
            status = int(duplicate or implicit_latest)
            result = subprocess.CompletedProcess(command, status, "", "")
            if check:
                result.check_returncode()
            return result

        def shared_dry_run(version):
            with patch.dict(os.environ, GITHUB_REF=f"refs/tags/tools-v{version}"), \
                    patch.object(npm_publish, "pack", side_effect=pack), \
                    patch.object(npm_publish.NpmCommand, "read", side_effect=registry), \
                    contextlib.redirect_stdout(io.StringIO()) as output:
                status = npm_publish.main(["release", "--dry-run", "--manifest",
                                           str(release.root / "packages.json")])
            return status, output.getvalue()

        with TemporaryDirectory() as cwd:
            rehearsal = self.select_version("pull_request", "123/merge", cwd)
            with patch.object(release, "out", Path(cwd)), \
                    patch.object(release, "packages", release.packages[:1]), \
                    patch.object(release, "pack", side_effect=pack), \
                    patch.object(release.subprocess, "run", side_effect=registry):
                release.prepare(rehearsal)
                self.assertEqual(attempts[-1], (rehearsal, False))
                for version in ("0.0.0", "0.1.0"):
                    with self.subTest(version=version), self.assertRaises(subprocess.CalledProcessError):
                        release.prepare(version)

            status, output = shared_dry_run("0.0.0")
            self.assertEqual(status, 0)
            self.assertIn(f"dry-run: {name}@0.0.0", output)
            published["0.0.0"] = False
            for version in ("0.0.0", "0.1.0"):
                with self.subTest(version=version):
                    status, output = shared_dry_run(version)
                    self.assertEqual(status, 1)
                    self.assertIn("dry-run failed", output)
            status, output = shared_dry_run(rehearsal)
            self.assertEqual(status, 0)
            self.assertIn(f"dry-run: {name}@{rehearsal}", output)
            self.assertEqual(attempts[-1], (rehearsal, True))


class TagProtection(unittest.TestCase):
    def test_apply_requires_protection_before_npm(self):
        policy = {"name": "release tags", "target": "tag", "enforcement": "active",
                  "conditions": {"ref_name": {"exclude": [], "include": ["refs/tags/v*"]}},
                  "rules": [{"type": t} for t in ("creation", "deletion", "update")]}
        with patch.object(bootstrap.subprocess, "check_output", side_effect=lambda _: json.dumps(policy)), \
                patch.object(bootstrap, "run_shared") as run:
            args = SimpleNamespace(apply=True)
            with self.assertRaises(bootstrap.shared.Hold) as raised:
                bootstrap.bootstrap(args, ["python3", "shared.py", "--apply"])
            self.assertIn(bootstrap.fix, raised.exception.command)
            policy["conditions"]["ref_name"]["include"].append("refs/tags/tools-v*")
            for changes in ({"rules": []}, {"target": "branch"}, {"enforcement": "disabled"}):
                with patch.dict(policy, changes), self.assertRaises(bootstrap.shared.Hold):
                    bootstrap.bootstrap(args, [])
            run.assert_not_called()
            retry = ["python3", "shared.py", "--apply"]
            bootstrap.bootstrap(args, retry)
            run.assert_called_once_with(args, retry)
            self.assertEqual(retry[-2:], [str(Path(bootstrap.__file__).resolve()), "--apply"])


class Publication(unittest.TestCase):
    def setUp(self):
        self.version = "0.1.0"
        self.batch = {p["name"]: (Path(str(i)), f"hash-{i}")
                      for i, p in enumerate(release.packages)}
        names = list(self.batch)
        self.order = names[1:] + names[:1]
        self.records = {}
        self.calls = []
        self.checks = {}
        self.hidden = {}
        self.view_error = {}
        self.conflict = None
        self.publish_error = None
        self.clock = 0
        for replacement in (
            patch.dict(os.environ, TOOLS_NPM_PUBLISH="1", GITHUB_EVENT_NAME="push",
                       GITHUB_REPOSITORY="swarm-ax/swarmready", GITHUB_REF="refs/tags/tools-v0.1.0",
                       GITHUB_RUN_ID="123"),
            patch.object(release, "inspect", return_value=self.batch),
            patch.object(release.npm, "read", side_effect=self.registry),
            patch.object(bootstrap.shared, "monotonic", side_effect=lambda: self.clock),
            patch.object(bootstrap.shared, "sleep", side_effect=self.advance_clock),
        ):
            replacement.start()
            self.addCleanup(replacement.stop)
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def advance_clock(self, seconds):
        self.clock += seconds

    def registry(self, command, *, timeout=None):
        self.assertEqual(command[0], "npm")
        if command[1:3] == ["dist-tag", "ls"]:
            return subprocess.CompletedProcess(command, 0, "", "")
        if command[1] == "view":
            name, version = command[2].rsplit("@", 1)
            self.assertEqual(version, self.version)
            self.checks[name] = self.checks.get(name, 0) + 1
            if error := self.view_error.get(name):
                if name in self.records:
                    return subprocess.CompletedProcess(command, 1, "", error)
            if self.hidden.get(name, 0):
                self.hidden[name] -= 1
            elif name in self.records:
                return subprocess.CompletedProcess(command, 0, json.dumps(self.records[name]), "")
            return subprocess.CompletedProcess(command, 1, "", "npm error code E404")
        self.assertEqual(command[:2], ["npm", "publish"])
        self.assertIn("--provenance", command)
        name = next(name for name, (path, _) in self.batch.items() if str(path) == command[2])
        self.calls.append(name)
        if self.publish_error is not None:
            return subprocess.CompletedProcess(command, 1, "", self.publish_error)
        if name in self.records:
            self.assertIn(self.conflict, ("E409", "E403"))
            stderr = f"npm error code {self.conflict}"
            if self.conflict == "E403":
                stderr += (
                    f"\nnpm error 403 403 Forbidden - PUT https://registry.npmjs.org/{name}"
                    f" - You cannot publish over the previously published versions: {self.version}."
                )
            return subprocess.CompletedProcess(command, 1, "", stderr)
        self.records[name] = {
            "version": self.version, "dist-tags": {"latest": self.version},
            "dist": {"integrity": self.batch[name][1], "attestations": {
                "provenance": {"predicateType": "https://slsa.dev/provenance/v1"}}},
        }
        return subprocess.CompletedProcess(command, 0, "", "")

    def test_resume_then_skip(self):
        release.publish(self.version)
        self.assertEqual(self.calls, self.order)
        self.calls.clear()
        self.records.pop(self.order[-1])
        release.publish(self.version)
        release.publish(self.version)
        self.assertEqual(self.calls, [self.order[-1]])

    def test_delayed_readback_succeeds_in_one_run(self):
        name = self.order[0]
        self.hidden[name] = 3
        release.publish(self.version)
        self.assertEqual(self.calls, self.order)
        self.assertEqual(self.checks[name], 4)

    def test_readback_timeout_names_exact_rerun(self):
        name = self.order[0]
        self.hidden[name] = 100
        with self.assertRaisesRegex(release.Hold, f"registry propagation timed out for {name}") as raised:
            release.publish(self.version)
        self.assertEqual(self.clock, release.trust["propagation_timeout_seconds"])
        self.assertEqual(raised.exception.command,
                         ["gh", "run", "rerun", "123", "--failed", "--repo", "swarm-ax/swarmready"])
        self.assertEqual(self.calls, [name])

    def test_readback_5xx_names_exact_rerun(self):
        name = self.order[0]
        self.view_error[name] = "npm error code E503"
        with self.assertRaisesRegex(release.Hold, "npm error code E503") as raised:
            release.publish(self.version)
        self.assertTrue(raised.exception.transient)
        self.assertEqual(raised.exception.command,
                         ["gh", "run", "rerun", "123", "--failed", "--repo", "swarm-ax/swarmready"])
        self.assertEqual(self.calls, [name])

    def test_authorization_403_fails_fast(self):
        name = self.order[0]
        self.publish_error = (
            "npm error code E403\n"
            f"npm error 403 403 Forbidden - PUT https://registry.npmjs.org/{name} - Forbidden"
        )
        with self.assertRaisesRegex(
            release.Hold,
            rf"publish failed for {name} \| npm error code E403 \| 403 Forbidden - PUT {name} - authorization or trusted publisher rejected",
        ) as raised:
            release.publish(self.version)
        self.assertEqual(self.clock, 0)
        self.assertEqual(raised.exception.command,
                         ["gh", "run", "rerun", "123", "--failed", "--repo", "swarm-ax/swarmready"])
        self.assertEqual(self.calls, [name])

    def test_conflicting_publish_reuses_matching_registry_version(self):
        release.publish(self.version)
        name = self.order[0]
        for code in ("E409", "E403"):
            with self.subTest(code=code):
                self.calls.clear()
                self.hidden[name] = 2
                self.conflict = code
                release.publish(self.version)
                release.publish(self.version)
                self.assertEqual(self.calls, [name])

    def test_conflicting_publish_rejects_mismatched_integrity(self):
        release.publish(self.version)
        name = self.order[0]
        self.calls.clear()
        self.hidden[name] = 1
        self.conflict = "E409"
        self.records[name]["dist"]["integrity"] = "different"
        with self.assertRaisesRegex(release.Hold, "integrity mismatch"):
            release.publish(self.version)
        self.assertEqual(self.calls, [name])

    def test_preflight_rejects_conflicts_before_writing(self):
        release.publish(self.version)
        self.calls.clear()
        self.records.pop(self.order[-1])
        last = self.records[self.order[-2]]
        for field in ("integrity", "attestations"):
            with patch.dict(last["dist"], {field: None}), self.assertRaises(release.Hold):
                release.publish(self.version)
        self.assertEqual(self.calls, [])

    def test_npm_12_singleton_list(self):
        release.publish(self.version)
        self.calls.clear()
        self.records = {spec: [record] for spec, record in self.records.items()}
        release.publish(self.version)
        self.records[self.order[0]] = [{}, {}]
        with self.assertRaises(release.Hold):
            release.publish(self.version)
        self.assertEqual(self.calls, [])

    def test_default_off(self):
        del os.environ["TOOLS_NPM_PUBLISH"]
        with self.assertRaises(ValueError):
            release.publish(self.version)
        self.assertEqual(self.calls, [])

    def test_reserved_versions_cannot_be_published(self):
        for version in ("0.0.0", "999999.0.0", "999999.1.0", "1000000.0.0", "18446744073709551616.0.0"):
            with self.subTest(version=version), \
                    patch.dict(os.environ, GITHUB_REF=f"refs/tags/tools-v{version}"), \
                    self.assertRaisesRegex(ValueError, "below 999999.0.0"):
                release.publish(version)
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()
