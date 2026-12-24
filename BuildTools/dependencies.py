"""Offline integrity checks for the shared build cache. Never writes to it."""
import hashlib
import json
import os
from pathlib import Path

LOCK = Path(__file__).with_name("lock.json")


def _digest(path):
    if not path.exists() or path.is_symlink():
        raise ValueError(f"依赖缺失或为符号链接 {path}")
    result = hashlib.sha256()
    if path.is_dir():
        # Each record is a NUL-terminated POSIX path plus exactly 32 digest bytes.
        for item in sorted(path.rglob("*")):
            if item.is_symlink():
                raise ValueError(f"依赖目录包含符号链接 {item}")
            if item.is_file():
                result.update(item.relative_to(path).as_posix().encode() + b"\0")
                result.update(_digest(item))
    else:
        with path.open("rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                result.update(chunk)
    return result.digest()


def cache_root():
    cache = (os.environ.get("BUILD_DEPENDENCY_DIR") or os.environ.get("WG_DEPENDENCY_DIR")
             or Path.home() / "Library/Application Support/BuildDependencies")
    return Path(cache).expanduser().resolve()


def verify(platform="all"):
    if platform not in ("macos", "windows", "all"):
        raise ValueError("平台须为 macos、windows 或 all")
    root = cache_root()
    lock = json.loads(LOCK.read_text(encoding="utf-8"))
    groups = ("shared", "macos", "windows") if platform == "all" else ("shared", platform)
    for group in groups:
        for name, sha in lock[group].items():
            if _digest(root / name).hex() != sha:
                raise ValueError(f"依赖 SHA256 不匹配 {root / name}")
    return root


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", nargs="?", default="all", choices=["macos", "windows", "all"])
    try:
        print(verify(parser.parse_args().platform))
    except (OSError, ValueError) as error:
        parser.error(str(error))
