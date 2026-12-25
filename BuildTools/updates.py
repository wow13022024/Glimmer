"""在外部发布目录中签署 macOS 和 Windows 更新清单，不上传文件。"""
import argparse
from base64 import b64decode, b64encode
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from BuildTools.dependencies import _digest, dependency_paths

ACCOUNT = "local.mooebing.glimmer"
RELEASES = "https://github.com/wow13022024/Glimmer/releases"
SPARKLE = "http://www.andymatuschak.org/xml-namespaces/sparkle"


def release_info():
    info = json.loads((ROOT / "version.json").read_text(encoding="utf-8"))
    version, build = info["version"], str(info["build"])
    if (info["name"] != "Glimmer" or not isinstance(version, str)
            or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version)
            or not re.fullmatch(r"[1-9][0-9]*", build)
            or any(str(int(n)) != n or int(n) > 65535 for n in [*version.split("."), build])):
        raise ValueError("请先检查 version.json")
    latest = (ROOT / "版本更新.md").read_text(encoding="utf-8").split("\n## ", 2)
    title, _, lines = latest[1].partition("\n") if len(latest) > 1 else ("", "", "")
    if title != f"v{version}（构建 {build}）":
        raise ValueError("最新的版本更新记录与 version.json 不一致")
    entries = lines.strip().splitlines()
    if not entries or not all(line.startswith("- ") and line[2:].strip() for line in entries):
        raise ValueError("请检查本次更新条目")
    notes = "\n".join("• " + line[2:].strip() for line in entries)
    # Windows counts UTF-16 code units and caps the entire base64 envelope separately.
    if len(notes.encode("utf-16-le")) > 2 * 32768:
        raise ValueError("本次更新说明过长")
    return version, build, notes


def appcast(version, build, notes, dmg, signature):
    rss = ET.Element("rss", {"version": "2.0", "xmlns:sparkle": SPARKLE})
    channel = ET.SubElement(rss, "channel")
    ET.SubElement(channel, "title").text = "Glimmer"
    ET.SubElement(channel, "link").text = RELEASES
    ET.SubElement(channel, "description").text = "Glimmer 版本更新"
    ET.SubElement(channel, "language").text = "zh-CN"
    ET.SubElement(channel, "sparkle:bundleIdentifier").text = ACCOUNT
    item = ET.SubElement(channel, "item")
    ET.SubElement(item, "title").text = f"Glimmer {version}"
    ET.SubElement(item, "sparkle:version").text = build
    ET.SubElement(item, "sparkle:shortVersionString").text = version
    ET.SubElement(item, "sparkle:minimumSystemVersion").text = "14.0"
    ET.SubElement(item, "sparkle:hardwareRequirements").text = "arm64"
    ET.SubElement(item, "description", {"sparkle:format": "plain-text"}).text = notes
    ET.SubElement(item, "enclosure", {
        "url": f"{RELEASES}/download/v{version}/{dmg.name}",
        "type": "application/octet-stream", "length": str(dmg.stat().st_size),
        "sparkle:edSignature": signature,
    })
    ET.indent(rss)
    return ET.tostring(rss, encoding="utf-8", xml_declaration=True)


def verify_signatures(public_key, dmg, dmg_signature, payload, payload_signature):
    # Check the actual signatures against the key shipped to clients, independent of the signer.
    result = subprocess.run(["/usr/bin/swift", "-", public_key, dmg, dmg_signature, payload, payload_signature],
                            text=True, input="""
import Foundation
import CryptoKit
let args = CommandLine.arguments
guard let raw = Data(base64Encoded: args[1]),
      let key = try? Curve25519.Signing.PublicKey(rawRepresentation: raw) else { exit(1) }
for index in [2, 4] {
    let data = try Data(contentsOf: URL(fileURLWithPath: args[index]), options: .mappedIfSafe)
    guard let signature = Data(base64Encoded: args[index + 1]),
          key.isValidSignature(signature, for: data) else { exit(1) }
}
""")
    if result.returncode:
        raise ValueError("更新签名验证失败 请检查签名密钥与 Resources/UpdateKey.txt 是否匹配")


def generate(directory, *, key_file=None):
    directory = directory.resolve(strict=True)
    if not directory.is_dir() or directory == ROOT or ROOT in directory.parents:
        raise ValueError("请选择项目外的发布目录")
    version, build, notes = release_info()
    dmg = directory / f"Glimmer-v{version}-macOS-arm64.dmg"
    exe = directory / f"Glimmer-v{version}-Windows-x64.exe"
    for file in (dmg, exe):
        if file.is_symlink() or not file.is_file() or not file.stat().st_size:
            raise ValueError(f"无效安装包 {file}")
    if exe.stat().st_size > 1024**3:
        raise ValueError("Windows 安装包超过更新大小上限")
    public_key = (ROOT / "Resources/UpdateKey.txt").read_text(encoding="ascii").strip()
    raw_key = b64decode(public_key, validate=True)
    if len(raw_key) != 32 or b64encode(raw_key).decode("ascii") != public_key:
        raise ValueError("更新公钥无效")
    archive = dependency_paths("macos")["sparkle"]
    with tempfile.TemporaryDirectory() as temp, tempfile.TemporaryDirectory(dir=directory) as stage:
        subprocess.run(["/usr/bin/tar", "-xf", archive, "-C", temp, "./bin/sign_update"], check=True)
        options = ["--account", ACCOUNT] if key_file is None else ["--ed-key-file", key_file]
        signer = [Path(temp) / "bin/sign_update", *options]

        def sign(path):
            return subprocess.check_output([*signer, "-p", path], text=True).strip()

        payload = Path(temp) / "payload.bin"
        payload.write_text(json.dumps({
            "version": version, "build": int(build), "notes": notes,
            "sha256": _digest(exe).hex(), "size": exe.stat().st_size,
        }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        dmg_signature, payload_signature = sign(dmg), sign(payload)
        verify_signatures(public_key, dmg, dmg_signature, payload, payload_signature)
        feed = Path(stage) / "appcast.xml"
        feed.write_bytes(appcast(version, build, notes, dmg, dmg_signature))
        sign(feed)
        subprocess.run([*signer, "--verify", feed], check=True)
        manifest = Path(stage) / "glimmer-windows.json"
        manifest.write_text(json.dumps({
            "payload": b64encode(payload.read_bytes()).decode("ascii"), "signature": payload_signature,
        }) + "\n", encoding="ascii")
        if manifest.stat().st_size > 128 * 1024:
            raise ValueError("Windows 更新清单过大 请缩短本次更新说明")
        if any((directory / file.name).is_dir() for file in (feed, manifest)):
            raise ValueError("发布目录中存在与更新清单同名的文件夹")
        for file in (feed, manifest):
            file.replace(directory / file.name)


def prepare(directory, *, key_file=None):
    """Prepare only the public assets in a new directory once both installers pass."""
    directory = directory.resolve()
    if directory.exists() or directory == ROOT or ROOT in directory.parents:
        raise ValueError("请指定项目外尚不存在的发布目录")
    version, _, _ = release_info()
    with tempfile.TemporaryDirectory(dir=directory.parent) as temp:
        output = Path(temp) / "assets"
        output.mkdir()
        checksums = []
        for platform, ext in (("macOS-arm64", "dmg"), ("Windows-x64", "exe")):
            package = ROOT / f"Glimmer v{version}.{ext}"
            dest = output / f"Glimmer-v{version}-{platform}.{ext}"
            if not package.is_file() or package.is_symlink():
                raise ValueError(f"缺少正式安装包 {package.name}")
            shutil.copyfile(package, dest)
            checksums.append(f"{_digest(dest).hex()}  {dest.name}\n")
        (output / "SHA256SUMS.txt").write_text("".join(checksums), encoding="ascii")
        shutil.copyfile(ROOT / "LICENSE", output / "LICENSE.txt")
        shutil.copyfile(ROOT / "THIRD_PARTY_NOTICES.md", output / "THIRD_PARTY_NOTICES.md")
        generate(output, key_file=key_file)
        output.rename(directory)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="项目外尚不存在的 GitHub 发布目录")
    try:
        destination = parser.parse_args().directory
        prepare(destination)
        print(f"已生成安装包副本、校验和、许可文件和签名更新清单 {destination}")
    except (KeyError, OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.error(str(error))
