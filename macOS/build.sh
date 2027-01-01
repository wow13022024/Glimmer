#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
engine=$(python3 -B BuildTools/dependencies.py macos --path engine)
sparkle=$(python3 -B BuildTools/dependencies.py macos --path sparkle)
work="${1:?请传入临时构建目录}"
app="$work/Glimmer.app"
d="$app/Contents"
mkdir -p "$d/MacOS" "$d/Resources" "$d/Frameworks" "$work/sparkle"
tar -xJf "$sparkle" -C "$work/sparkle" Sparkle.framework LICENSE
ditto "$work/sparkle/Sparkle.framework" "$d/Frameworks/Sparkle.framework"
cp "$work/sparkle/LICENSE" "$d/Resources/Sparkle-LICENSE"
swiftc -O -parse-as-library -swift-version 5 -target arm64-apple-macosx14.0 \
    -F "$d/Frameworks" -framework Sparkle -Xlinker -rpath -Xlinker @executable_path/../Frameworks \
    macOS/*.swift -o "$d/MacOS/Glimmer"
ditto "$engine" "$d/Resources/Engine"
cp "$work/Halo.icns" "$work/Halo.iconset/icon_128x128.png" "${engine%/*}/"*-LICENSE "$d/Resources/"
cp Resources/ImageEngine.py Resources/AgentHelper.txt Resources/ModelRules.json Resources/Lucide/* Resources/{Share,Usage,UserAvatar}.svg Resources/Tea.png Resources/ChironGoRoundTCVF.ttf Resources/ChironGoRoundTC-LICENSE.md "$d/Resources/"
cp -R macOS/zh-Hans.lproj "$d/Resources/"
# Finder may expose hidden background folders. Keep the artwork inside the signed bundle.
mkdir -p "$work/DMG"
cp macOS/DMG/Dawn.png "$work/DMG/"
layout="$PWD/macOS/DMG/Layout.swift"
(cd "$work" && swift "$layout")
tiffutil -cathidpicheck "$work/DMG/bg1.tiff" "$work/DMG/bg2.tiff" -out "$d/Resources/Installer.tiff"
python3 - "$d/Info.plist" <<'PY'
import base64,json,sys,plistlib
from pathlib import Path
v=json.loads(Path("version.json").read_text())
key=Path("Resources/UpdateKey.txt").read_text().strip()
if len(base64.b64decode(key,validate=True))!=32: raise ValueError("更新公钥无效")
with open(sys.argv[1],"wb") as f:
    plistlib.dump(dict(CFBundleIdentifier='local.mooebing.glimmer',CFBundleDevelopmentRegion='zh-Hans',
        CFBundleName=v['name'], CFBundleDisplayName=v['name'],CFBundleExecutable="Glimmer",
        CFBundleIconFile="Halo", CFBundleVersion=str(v['build']), CFBundleShortVersionString=v['version'],
        CFBundlePackageType='APPL',LSMinimumSystemVersion='14.0',NSHighResolutionCapable=True,
        SUFeedURL="https://github.com/wow13022024/Glimmer/releases/latest/download/appcast.xml",
        SUPublicEDKey=key,SURequireSignedFeed=True,SURequireFeedBundleIdentifier=True,
        SUVerifyUpdateBeforeExtraction=True,SUEnableAutomaticChecks=True,SUScheduledCheckInterval=43200,
        SUShowReleaseNotes=False,SUAllowsAutomaticUpdates=False,SUAutomaticallyUpdate=False,SUEnableSystemProfiling=False,
        NSLocalNetworkUsageDescription="开启局域网共享后，允许同一网络中持有访问密钥的设备使用当前模型。"),f)
PY
codesign -fs - --deep "$app"
codesign --verify --deep --strict "$app"
swift Tests/Language.swift "$app"
