# Temporary bridge: remove once the shared agent-orchestration pipeline
# publishes real versions. Retirement tracked in
# https://github.com/swarm-ax/swarmready/issues/530
"""Adapt the pinned shared packer to the tools library and release assets."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory

from tools.npm_bootstrap import Hold, NpmCommand, load_npm_manifest
from tools.npm_publish import pack, publish_batch, report_hold

root = Path(__file__).resolve().parent
packages, trust, registry, _ = load_npm_manifest(root / "packages.json")
out = Path("assets").resolve()


class ToolsNpm(NpmCommand):
    def command(self, *args):
        # The shared manifest requires all bins to point at one launcher.
        # pnpm shims discard argv[0], so give each alias its own copy before
        # the shared packer inventories the files and computes integrity.
        if args[0] == "pack":
            source = Path(args[1])
            manifest = source / "package.json"
            data = json.loads(manifest.read_text())
            original = json.loads((root.parent / "package.json").read_text())
            data["license"] = original["license"]
            if "optionalDependencies" in data:
                for key in ("exports", "os", "engines", "description"):
                    data[key] = original[key]
                for name, path in data["bin"].items():
                    alias = "bin/" + name
                    if alias != path:
                        shutil.copy2(source / path, source / alias)
                        data["bin"][name] = alias
                shutil.copytree(root.parent / "skills", source / "skills")
                shutil.copy2(root.parent / "README.md", source)
                (source / "templates").mkdir()
                shutil.copy2(root.parents[2] / "templates/workflows/ci-recovery.yml",
                             source / "templates/ci-recovery.yml")
                shutil.copy2(root.parents[2] / "templates/workflows/design-criteria.yml",
                             source / "templates/design-criteria.yml")
            shutil.copy2(root.parents[2] / "LICENSE", source)
            manifest.write_text(json.dumps(data))
        return super().command(*args)


npm = ToolsNpm(["npm"], registry, packages)


def executable(package):
    return package["name"].split("/")[1]


def stage(only=None):
    selected = packages
    if only is not None:
        manifest = json.loads((root / "packages.json").read_text())
        manifest["platforms"] = [p for p in manifest["platforms"] if p["os"] == [only]]
        (root / f"packages-{only}.json").write_text(json.dumps(manifest))
        selected = [packages[0], *manifest["platforms"]]
    out.mkdir()
    shutil.copytree(root.parent / "dist", root / "dist")
    for package in selected[1:]:
        name = executable(package)
        binary = root / "platforms" / name / "bin/swarmready"
        binary.parent.mkdir(parents=True)
        shutil.copyfile(name, binary)
        binary.chmod(0o755)
        shutil.copy2(binary, out / name)


def prepare(version, selected=None):
    if selected is None:
        selected = packages
    with TemporaryDirectory() as folder:
        batch = pack(npm, selected, trust, Path(folder), False, root, version,
                     retry=rerun_command())
        for path, _ in batch.values():
            shutil.copy2(path, out)
    for path, _ in inspect(version, selected).values():
        subprocess.run(npm.command("publish", str(path), "--dry-run", "--ignore-scripts",
                                   "--access", "public", "--no-provenance"), check=True)


def inspect(version, selected=None):
    if selected is None:
        selected = packages
    result = {}
    # The shared publisher expects the wrapper first and publishes it last.
    for package in selected:
        name = package["name"]
        path = out / f"{name[1:].replace('/', '-')}-{version}.tgz"
        with tarfile.open(path) as archive:
            data = json.load(archive.extractfile("package/package.json"))
            if (data["name"], data["version"]) != (name, version):
                raise ValueError(f"Rebuild {path.name} for {name}@{version}")
            if package is not selected[0]:
                binary = archive.extractfile("package/bin/swarmready").read()
                expected = (out / executable(package)).read_bytes()
                if hashlib.sha256(binary).digest() != hashlib.sha256(expected).digest():
                    raise ValueError(f"Repack {name} from the release executable")
        digest = base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()
        result[name] = (path, "sha512-" + digest)
    return result


def rerun_command():
    command = ["gh", "run", "rerun"]
    if run_id := os.getenv("GITHUB_RUN_ID"):
        command.append(run_id)
    return [*command, "--failed", "--repo", trust["repository"]]


def publish(version):
    major = version.split(".", 1)[0]
    if version == "0.0.0" or major == "999999" or len(major) > 6:
        raise ValueError("Use a stable tools-vX.Y.Z tag above 0.0.0 and below 999999.0.0")
    if (os.environ.get(trust["enable_switch"]) != "1"
            or os.environ.get("GITHUB_EVENT_NAME") != "push"
            or os.environ.get("GITHUB_REPOSITORY") != trust["repository"]
            or os.environ.get("GITHUB_REF") != "refs/tags/tools-v" + version):
        raise ValueError("Enable tools publishing and push the matching tools-v tag")
    publish_batch(npm, inspect(version), version, rerun_command(), options=[],
                  timeout=trust["propagation_timeout_seconds"])


if __name__ == "__main__":
    try:
        mode, version = sys.argv[1:]
        if not re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", version):
            raise ValueError("Use a stable X.Y.Z version without leading zeros")
        linux_only = os.getenv("TOOLS_LINUX_ONLY") == "true"
        macos_only = os.getenv("TOOLS_MACOS_ONLY") == "true"
        if linux_only and macos_only:
            raise ValueError("Set TOOLS_LINUX_ONLY or TOOLS_MACOS_ONLY, not both")
        only = "linux" if linux_only else "darwin" if macos_only else None
        if mode == "stage":
            stage(only)
        else:
            # npm refuses to run inside the pnpm-only workspace (EBADDEVENGINES).
            with TemporaryDirectory() as cwd:
                os.chdir(cwd)
                if mode == "pack" and only is not None:
                    selected, _, _, _ = load_npm_manifest(root / f"packages-{only}.json")
                    prepare(version, selected)
                else:
                    {"pack": prepare, "verify": inspect, "publish": publish}[mode](version)
    except Hold as error:
        report_hold(error, mode, rerun_command())
        sys.exit(1)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"tools release: {error}")
