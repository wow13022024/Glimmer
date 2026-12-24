"""Cache pinned, prebuilt arm64 dependencies. Only stage them for a requested Mac build."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from zipfile import ZipFile

from dependencies import cache_root, verify_mlx, mlx_files, _digest

ROOT = Path(__file__).resolve().parents[1]


def fetch(root):
    for file, source, digest in mlx_files(root):
        if file.is_file() and _digest(file).hex() == digest:
            continue
        file.parent.mkdir(parents=True, exist_ok=True)
        urls = [source] if file.name.endswith(".gz") else [
            "https://pypi.tuna.tsinghua.edu.cn/packages/" + source,
            "https://files.pythonhosted.org/packages/" + source,
        ]
        with tempfile.TemporaryDirectory(dir=file.parent) as folder:
            temp = Path(folder) / file.name
            for url in urls:
                result = subprocess.run(["curl", "-q", "--noproxy", "*", "--proto", "=https",
                                         "-fsSL", "--retry", "2", "--max-time", "300", "-o", temp, url])
                if not result.returncode and _digest(temp).hex() == digest:
                    temp.replace(file)
                    break
            else:
                raise ValueError(f"无法下载或校验 {file.name}")


def stage(root, target):
    verify_mlx(root)
    target.mkdir(parents=True, exist_ok=False)
    site = target / "lib/python3.12/site-packages"
    for file, _, _ in mlx_files(root):
        if file.name.endswith(".gz"):
            subprocess.run(["tar", "-xzf", file, "-C", target, "--strip-components=1",
                            "--exclude=*/site-packages/*", "--exclude=*/ensurepip/*",
                            "python/bin/python3.12", "python/lib"], check=True)
        else:
            # These locked wheels have no .data sections or required install hooks.
            with ZipFile(file) as wheel:
                if any(".data/" in name for name in wheel.namelist()):
                    raise ValueError(f"需处理额外安装路径 {file.name}")
                wheel.extractall(site)
    shutil.copyfile(ROOT / "macOS/mlx_server.py", target / "server.py")
    shutil.copyfile(ROOT / "BuildTools/mlx-lock.json", target / "mlx-lock.json")
    shutil.copyfile(ROOT / "THIRD_PARTY_NOTICES.md", target / "THIRD_PARTY_NOTICES.md")
    # These three Apache-2.0 wheels do not include a separate license file.
    shutil.copyfile(next(site.glob("packaging-*.dist-info/licenses/LICENSE.APACHE")), target / "Apache-2.0.txt")
    python = target / "bin/python3.12"
    for native in [python, *target.rglob("*.so"), *target.rglob("*.dylib")]:
        if not native.is_symlink():
            subprocess.run(["codesign", "-fs", "-", native], check=True)
    inventory = subprocess.check_output([python, "-I", "-B", target / "server.py", "--check"])
    if "llama" not in json.loads(inventory)["types"]:
        raise ValueError("内置 MLX 引擎自检失败")
    (target / "models.json").write_bytes(inventory)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    cmd = parser.add_mutually_exclusive_group(required=True)
    cmd.add_argument("--fetch", action="store_true")
    cmd.add_argument("--stage", type=Path)
    args = parser.parse_args()
    cache = cache_root()
    if args.fetch:
        fetch(cache)
        verify_mlx(cache)
    else:
        stage(cache, args.stage)
