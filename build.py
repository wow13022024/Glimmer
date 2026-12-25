"""Build the chosen platforms outside the project and publish verified installers."""
import argparse
import filecmp
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
from BuildTools.dependencies import cache_root, dependency_paths
from BuildTools.icons import icons

ROOT = Path(__file__).resolve().parent
INFO = json.loads((ROOT / "version.json").read_text())
NAME, VERSION = INFO["name"], INFO["version"]


def run(*args):
    subprocess.run(args, cwd=ROOT, check=True)


def verify_windows(work, sevenzip):
    archive = work / "installer.exe"
    payload = work / "payload"
    with tempfile.TemporaryDirectory(dir=work) as out:
        run(sevenzip, "x", "-y", "-o" + out, archive)
        for file in payload.rglob("*"):
            if file.is_file():
                other = Path(out) / file.relative_to(payload)
                if not filecmp.cmp(file, other, shallow=False):
                    raise ValueError(f"安装包文件不匹配 {file.name}")
        if not (Path(out) / "Uninstall.exe").is_file():
            raise ValueError("安装包缺少卸载程序")
    metadata = json.loads((payload / "resources/app/package.json").read_text())
    if (metadata["version"], metadata["build"]) != (VERSION, INFO["build"]):
        raise ValueError("Windows 版本与 version.json 不一致")


def publish(files):
    if not re.fullmatch(r"\d+\.\d+\.\d+", VERSION) or NAME != "Glimmer":
        raise ValueError("请先检查 version.json")
    destinations = {}
    for ext, source in files.items():
        if ext not in {"dmg", "exe"} or not source.is_file() or not source.stat().st_size:
            raise ValueError(f"无效安装包 {source}")
        destinations[ext] = ROOT / f"{NAME} v{VERSION}.{ext}"
    # Copy everything before replacing the last known-good files. A temporary
    # directory on the same volume keeps each final rename atomic.
    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".publish-") as temp:
        for ext, dest in destinations.items():
            staged = Path(temp) / dest.name
            shutil.copyfile(files[ext], staged)
            if not filecmp.cmp(files[ext], staged, shallow=False):
                raise IOError(f"复制失败 {dest}")
        for dest in destinations.values():
            (Path(temp) / dest.name).replace(dest)
            print(dest)
    for ext, dest in destinations.items():
        pattern = re.compile(r"(?:Glimmer|微光智能) v(\d+\.\d+\.\d+)\." + ext)
        for old in ROOT.iterdir():
            matched = pattern.fullmatch(old.name)
            if matched and old.is_file() and not old.is_symlink():
                if old != dest and tuple(map(int, matched[1].split("."))) <= tuple(map(int, VERSION.split("."))):
                    old.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", nargs="?", choices=("macos", "windows", "all"), default="all")
    choice = parser.parse_args().platform
    dependencies = dependency_paths(choice)
    os.environ["BUILD_DEPENDENCY_DIR"] = str(cache_root())
    with tempfile.TemporaryDirectory(prefix="glimmer-") as folder:
        work = Path(folder)
        icons(work)
        installers = {}
        if choice != "windows":
            run("bash", "macOS/build.sh", work)
            run("bash", "macOS/package.sh", work)
            installers["dmg"] = work / "installer.dmg"
        if choice != "macos":
            run(sys.executable, "Windows/package.py", work)
            verify_windows(work, dependencies["sevenzip"])
            installers["exe"] = work / "installer.exe"
        publish(installers)


if __name__ == "__main__":
    main()
