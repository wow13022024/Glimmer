"""使用一次性密钥和模拟安装包测试更新清单，不访问钥匙串。"""
from base64 import b64decode
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from BuildTools import updates


class UpdateTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.temp = Path(work.name)
        root = self.temp / "测试项目"
        (root / "Resources").mkdir(parents=True)
        self.folder = self.temp / "发布 1.0.7"
        self.folder.mkdir()
        info = {"name": "Glimmer", "version": "1.0.7", "build": "7"}
        (root / "version.json").write_text(json.dumps(info))
        self.changelog = root / "版本更新.md"
        self.changelog.write_text("# Glimmer 版本更新\n\n## v1.0.7（构建 7）\n\n"
                                  "- 改进 <本机> & 网络。\n- 支持自动更新。\n\n"
                                  "## v1.0.6（构建 6）\n\n- 旧内容。\n", encoding="utf-8")
        self.dmg = self.folder / "Glimmer-v1.0.7-macOS-arm64.dmg"
        self.exe = self.folder / "Glimmer-v1.0.7-Windows-x64.exe"
        self.dmg.write_bytes(b"macOS test data")
        self.exe.write_bytes(b"Windows test data")
        self.private = self.temp / "seed"
        self.public = root / "Resources/UpdateKey.txt"
        subprocess.run(["/usr/bin/swift", "-", self.private, self.public], check=True, text=True, input="""
import Foundation
import CryptoKit
let key = Curve25519.Signing.PrivateKey()
try key.rawRepresentation.base64EncodedData().write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
try key.publicKey.rawRepresentation.base64EncodedData().write(to: URL(fileURLWithPath: CommandLine.arguments[2]))
""")
        self.feed = self.folder / "appcast.xml"
        self.manifest = self.folder / "glimmer-windows.json"
        project = patch.object(updates, "ROOT", root)
        project.start()
        self.addCleanup(project.stop)

    def test_signed_release(self):
        temp, folder = self.temp, self.folder
        dmg, exe, feed, manifest = self.dmg, self.exe, self.feed, self.manifest
        updates.generate(folder, key_file=self.private)
        self.assertEqual(set(folder.iterdir()), {dmg, exe, feed, manifest})
        notes = "• 改进 <本机> & 网络。\n• 支持自动更新。"
        channel = ET.parse(feed).find("channel")
        ns = "{http://www.andymatuschak.org/xml-namespaces/sparkle}"
        self.assertEqual(channel.findtext(ns + "bundleIdentifier"), "local.mooebing.glimmer")
        item = channel.find("item")
        self.assertEqual(item.findtext(ns + "version"), "7")
        self.assertEqual(item.findtext(ns + "shortVersionString"), "1.0.7")
        self.assertEqual(item.findtext(ns + "minimumSystemVersion"), "14.0")
        self.assertEqual(item.find("description").get(ns + "format"), "plain-text")
        self.assertEqual(item.findtext("description"), notes)
        enclosure = item.find("enclosure")
        self.assertEqual(enclosure.get("url"), "https://github.com/wow13022024/Glimmer/"
                         "releases/download/v1.0.7/Glimmer-v1.0.7-macOS-arm64.dmg")
        self.assertEqual(int(enclosure.get("length")), dmg.stat().st_size)
        envelope = json.loads(manifest.read_bytes())
        payload = Path(temp) / "payload.bin"
        payload.write_bytes(b64decode(envelope["payload"], validate=True))
        self.assertEqual(json.loads(payload.read_bytes()), {
            "version": "1.0.7", "build": 7, "notes": notes,
            "sha256": sha256(exe.read_bytes()).hexdigest(), "size": exe.stat().st_size,
        })
        # Read the actual release envelope using the Windows client's verifier.
        subprocess.run(["node", "-e", """
const {releaseInfo}=require('./Windows/updater.cjs'), fs=require('node:fs');
const bytes=fs.readFileSync(process.argv[1]), key=fs.readFileSync(process.argv[2],'utf8');
const next=releaseInfo(bytes,key,{version:'1.0.6',build:'6'});
if(next?.version!=='1.0.7' || next.notes!==process.argv[3] ||
   releaseInfo(bytes,key,{version:'1.0.7',build:'7'})!==null)process.exit(1);
""", manifest, self.public, notes], check=True, cwd=Path(__file__).resolve().parents[1])
        archive = updates.dependency_paths("macos")["sparkle"]
        subprocess.run(["/usr/bin/tar", "-xf", archive, "-C", temp, "./bin/sign_update"], check=True)
        verify = [Path(temp) / "bin/sign_update", "--ed-key-file", self.private, "--verify"]
        for file, signature in ((feed, []), (dmg, [enclosure.get(ns + "edSignature")]),
                                (payload, [envelope["signature"]])):
            subprocess.run([*verify, file, *signature], check=True)
            original = file.read_bytes()
            file.write_bytes(original.replace(b"Glimmer", b"GLIMMER") if file == feed else original + b"x")
            self.assertNotEqual(subprocess.run([*verify, file, *signature], capture_output=True).returncode, 0)

    def test_staging_only_public_assets(self):
        root = updates.ROOT
        (root / "LICENSE").write_text("test")
        (root / "THIRD_PARTY_NOTICES.md").write_text("test")
        for file in (self.dmg, self.exe):
            (root / ("Glimmer v1.0.7" + file.suffix)).write_bytes(file.read_bytes())
        folder = self.temp / "public"
        updates.prepare(folder, key_file=self.private)
        self.assertEqual({f.name for f in folder.iterdir()}, {
            self.dmg.name, self.exe.name, "LICENSE.txt", "THIRD_PARTY_NOTICES.md",
            "SHA256SUMS.txt", "appcast.xml", "glimmer-windows.json"})
        self.assertEqual((folder / "SHA256SUMS.txt").read_text(),
                         "".join(f"{sha256(f.read_bytes()).hexdigest()}  {f.name}\n"
                                 for f in (self.dmg, self.exe)))
        with self.assertRaises(ValueError):
            updates.prepare(folder, key_file=self.private)

    def test_bad_release_keeps_manifests(self):
        self.feed.write_bytes(b"previous macOS feed")
        self.manifest.write_bytes(b"previous Windows manifest")
        self.public.write_text("A" * 43 + "=")
        with self.assertRaisesRegex(ValueError, "签名验证失败"):
            updates.generate(self.folder, key_file=self.private)
        self.exe.write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "无效安装包"):
            updates.generate(self.folder, key_file=self.private)
        self.changelog.write_text("# 版本更新\n\n## v1.0.7（构建 6）\n\n- 构建号不符。\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "不一致"):
            updates.generate(self.folder, key_file=self.private)
        self.assertEqual(self.feed.read_bytes(), b"previous macOS feed")
        self.assertEqual(self.manifest.read_bytes(), b"previous Windows manifest")


if __name__ == "__main__":
    unittest.main()
