import fcntl
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import zipfile


# A distinct extension ID gets its own SecretStorage, so a working-tree build never sees saved production passwords.
DEV_NAME = "vscode-sql-workbench-dev"


def run(*command, timeout=30):
    try:
        result = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout)
    except subprocess.TimeoutExpired as error:
        raise RuntimeError(f"{command[0]} timed out after {timeout} seconds.") from error
    if result.returncode:
        output = os.fsdecode(result.stdout).strip().splitlines()
        detail = "\n".join(output[-6:])[-1500:]
        raise RuntimeError(f"{command[0]} exited with status {result.returncode}. {detail}".strip())
    return result.stdout


def fingerprint():
    digest = hashlib.sha256()
    paths = run("git", "ls-files", "--cached", "--others", "--exclude-standard", "-z")
    for name in sorted(set(paths.split(b"\0")) - {b""}):
        path = Path(os.fsdecode(name))
        try:
            mode = path.lstat().st_mode
            if stat.S_ISLNK(mode):
                content = hashlib.sha256(os.fsencode(os.readlink(path))).digest()
            elif stat.S_ISREG(mode):
                with path.open("rb") as file:
                    content = hashlib.file_digest(file, "sha256").digest()
            else:
                content = b""
        except FileNotFoundError:
            continue
        digest.update(name + b"\0" + str(mode).encode() + b"\0" + content)
    return digest.hexdigest()


def dependency_tree_matches_lock(npm_command):
    try:
        if not Path("node_modules/.bin/vsce").is_file():
            return False
        manifest = json.loads(Path("package.json").read_text())
        lock = json.loads(Path("package-lock.json").read_text())
        installed = json.loads(Path("node_modules/.package-lock.json").read_text())
        expected_root = lock["packages"][""]
        for key in ("name", "version", "dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "engines"):
            if expected_root.get(key) != manifest.get(key):
                return False
        expected = lock["packages"]
        actual = installed["packages"]
        if any(expected.get(path) != record for path, record in actual.items()):
            return False
        if not all(path == "" or path in actual or record.get("optional") for path, record in expected.items()):
            return False
        # npm's hidden lock does not record manifest overrides. npm ls validates the
        # installed tree against the current manifest locally, without resolving or
        # downloading anything, so a changed override cannot reuse stale node_modules.
        result = subprocess.run(
            (*npm_command, "ls", "--all", "--include=dev", "--omit=optional", "--json",
             "--ignore-scripts", "--no-audit", "--no-fund", "--offline"),
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=5,
        )
        if result.returncode:
            return False
        report = json.loads(result.stdout)
        return not report.get("problems")
    except (OSError, TypeError, ValueError, KeyError, AttributeError):
        return False


def verify_vsix(vsix):
    try:
        with zipfile.ZipFile(vsix) as archive:
            names = set(archive.namelist())
            tracked_media = {
                "extension/" + os.fsdecode(path)
                for path in run("git", "ls-files", "media", "-z").split(b"\0")
                if path
            }
            expected = {
                "extension.vsixmanifest", "[Content_Types].xml", "extension/package.json",
                "extension/readme.md", "extension/dist/extension.js", "extension/dist/query-editor.js",
            } | tracked_media
            if names != expected:
                missing = sorted(expected - names)
                extra = sorted(names - expected)
                raise RuntimeError(f"VSIX file set differs from the declared package (missing={missing}, extra={extra}).")
            manifest = json.loads(archive.read("extension/package.json"))
            if manifest["name"] != DEV_NAME:
                raise RuntimeError(f"VSIX must use the dev extension name {DEV_NAME}, not {manifest['name']}.")
            main = str(manifest["main"]).lstrip("./")
            if "extension/" + main not in names:
                raise RuntimeError(f"VSIX manifest main file is missing: {manifest['main']}")
    except (OSError, KeyError, TypeError, ValueError, zipfile.BadZipFile) as error:
        raise RuntimeError(f"Could not validate VSIX contents: {error}") from error


def dev_manifest():
    manifest = json.loads(Path("package.json").read_text())
    manifest["name"] = DEV_NAME
    manifest["displayName"] += " (Dev)"
    return manifest


def stage_dev_extension():
    # F5 runs this folder so the Extension Development Host never gets the production ID's storage or secrets.
    # Symlinks keep breakpoints in dist/ binding and need no copy.
    folder = Path(".dev-extension")
    folder.mkdir(exist_ok=True)
    for name in ("dist", "media"):
        if not (folder / name).is_symlink():
            (folder / name).symlink_to(Path("..") / name, target_is_directory=True)
    (folder / "package.json").write_text(json.dumps(dev_manifest(), indent=2))


def package_dev_vsix(npm_command):
    manifest = dev_manifest()
    vsix = Path.cwd() / f"{DEV_NAME}-{manifest['version']}.vsix"
    # Stage outside the checkout: rewriting package.json in place would change the fingerprint and retrigger the hook.
    with tempfile.TemporaryDirectory(prefix="vsix-hook-") as staging:
        for name in ("README.md", ".vscodeignore"):
            shutil.copy2(name, staging)
        for name in ("dist", "media"):
            shutil.copytree(name, Path(staging) / name)
        (Path(staging) / "package.json").write_text(json.dumps(manifest, indent=2))
        # npm exec puts the checkout's node_modules/.bin and the selected Node on PATH, then vsce runs in the staging dir.
        package = (
            f"cd {shlex.quote(staging)} && vsce package --no-dependencies --allow-missing-repository "
            f"--skip-license --out {shlex.quote(str(vsix))}"
        )
        run(*npm_command, "exec", "--offline", "-c", package, timeout=25)
    return vsix


def rebuild():
    npm = shutil.which("npm")
    npm_command = ("npm",)
    if npm is None or Path(npm).resolve().is_relative_to("/mnt"):
        # Windows npm cannot package a checkout from WSL's Linux filesystem.
        npm_command = (
            "bash", "-c",
            'export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"; '
            '. "$NVM_DIR/nvm.sh" --no-use && nvm use --silent default && exec npm "$@"',
            "vsix-hook-npm",
        )
    # The package toolchain and .ts test entry points require Node 22.18+.
    # Read the Node selected by npm/nvm; npm exec could resolve/download a package named node.
    versions = json.loads(run(*npm_command, "version", "--json", timeout=5))
    node_version = tuple(int(part) for part in str(versions.get("node", "")).split(".")[:3])
    if len(node_version) != 3 or node_version < (22, 18, 0):
        raise RuntimeError("Node.js 22.18.0 or newer is required.")
    # npm's hidden lock is a subset of package-lock.json because it omits optional packages for other platforms.
    if not dependency_tree_matches_lock(npm_command):
        # Dependency install scripts never run: esbuild finds its optional platform package at runtime,
        # and vsce-sign's binary is only needed for signing.
        run(*npm_command, "ci", "--ignore-scripts", timeout=120)
    # Worst case with the four git calls and bounded local checks: 4 * 30 + 5 + 5 + 120 + 20 + 45 + 20 + 25 = 360 seconds.
    run(*npm_command, "run", "check", timeout=20)
    run(*npm_command, "run", "test", timeout=45)
    run(*npm_command, "run", "build", timeout=20)
    vsix = package_dev_vsix(npm_command)
    verify_vsix(vsix)
    # No install: from WSL, `code --install-extension` drops --profile and installs into the WSL server's
    # extensions, which every profile loads beside the production build with clashing command and view IDs.
    return vsix


def handle_event(event, state):
    checkout = str(Path.cwd())
    session = event["session_id"]
    identity = json.dumps([session, event.get("agent_id"), checkout])
    baseline = state / hashlib.sha256(identity.encode()).hexdigest()
    installed = state / "installed"
    previous_install = json.loads(installed.read_text()) if installed.exists() else {}

    if event["hook_event_name"] in ("UserPromptSubmit", "SubagentStart"):
        if baseline.exists() and json.loads(baseline.read_text()).get("retry"):
            return
        baseline.write_text(json.dumps({"files": fingerprint(), "installed": previous_install.get("time")}))
        return

    if not baseline.exists():
        return
    current = fingerprint()
    before = json.loads(baseline.read_text())
    installed_this_turn = (
        previous_install.get("time") != before["installed"]
        and previous_install.get("session") == session
        and previous_install.get("checkout") == checkout
    )
    # A failed attempt stays pending even if the fix touched no tracked files (e.g. installing Node.js).
    if current == before["files"] and not installed_this_turn and not before.get("retry"):
        baseline.unlink()
        return

    if before.get("retry") or not installed_this_turn or previous_install["files"] != current:
        try:
            vsix = rebuild()
        except Exception as error:
            # Block every time, including when stop_hook_active: the turn may only end after a successful rebuild.
            before["retry"] = True
            baseline.write_text(json.dumps(before))
            reason = (
                "VSIX rebuild failed. Do not end your turn: fix the cause, then stop again so the "
                f"Stop hook retries the rebuild. {error}"
            )
            print(json.dumps({"decision": "block", "reason": reason}))
            return
        installed.write_text(json.dumps({"session": session, "checkout": checkout, "files": current, "time": time.time_ns()}))
        print(json.dumps({"systemMessage": f"Dev VSIX built, not installed ({DEV_NAME}, separate from production): {vsix}"}))

    baseline.unlink()


def main():
    os.chdir(os.fsdecode(run("git", "rev-parse", "--show-toplevel").rstrip(b"\n")))
    if sys.argv[1:] == ["--stage-dev-extension"]:
        return stage_dev_extension()
    event = json.load(sys.stdin)
    common = run("git", "rev-parse", "--path-format=absolute", "--git-common-dir").rstrip(b"\n")
    repo_key = hashlib.sha256(common).hexdigest()[:16]
    state = Path(os.environ.get("XDG_RUNTIME_DIR") or tempfile.gettempdir()) / f"vsix-hook-{os.getuid()}-{repo_key}"
    state.mkdir(mode=0o700, exist_ok=True)
    info = state.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError(f"VSIX hook state directory must be private and owned by the current user: {state}")

    with (state / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        handle_event(event, state)


if __name__ == "__main__":
    main()
