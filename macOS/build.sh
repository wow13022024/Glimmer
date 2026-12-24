#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
cache="${BUILD_DEPENDENCY_DIR:-${WG_DEPENDENCY_DIR:-$HOME/Library/Application Support/BuildDependencies}}/ollama/0.40.25-mlx0.33.0-arm64"
work="${1:?请传入临时构建目录}"
app="$work/Glimmer.app"
d="$app/Contents"
mkdir -p "$d/MacOS" "$d/Resources"
swiftc -O -parse-as-library -swift-version 5 -target arm64-apple-macosx14.0 macOS/*.swift -o "$d/MacOS/Glimmer"
ditto "$cache/Engine" "$d/Resources/Engine"
python3 -B BuildTools/mlx_runtime.py --stage "$d/Resources/Engine/MLX"
cp "$work/Halo.icns" "$work/Halo.iconset/icon_128x128.png" "$cache/"*-LICENSE "$d/Resources/"
cp Resources/Lucide/* Resources/{Share,Usage}.svg Resources/ChironGoRoundTCVF.ttf Resources/ChironGoRoundTC-LICENSE.md "$d/Resources/"
cp -R macOS/zh-Hans.lproj "$d/Resources/"
python3 - "$d/Info.plist" <<'PY'
import json,sys,plistlib
from pathlib import Path
v=json.loads(Path("version.json").read_text())
with open(sys.argv[1],"wb") as f:
    plistlib.dump(dict(CFBundleIdentifier='local.mooebing.glimmer',CFBundleDevelopmentRegion='zh-Hans',
        CFBundleName=v['name'], CFBundleDisplayName=v['name'],CFBundleExecutable="Glimmer",
        CFBundleIconFile="Halo", CFBundleVersion=str(v['build']), CFBundleShortVersionString=v['version'],
        CFBundlePackageType='APPL',LSMinimumSystemVersion='14.0',NSHighResolutionCapable=True,
        NSLocalNetworkUsageDescription="开启局域网共享后，允许同一网络中持有访问密钥的设备使用当前模型。"),f)
PY
codesign -fs - --deep "$app"
mlx="$d/Resources/Engine/MLX"
"$mlx/bin/python3.12" -I -B Tests/mlx_smoke.py "$mlx/server.py"
codesign --verify --deep --strict "$app"
swift Tests/Language.swift "$app"
