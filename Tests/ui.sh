#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
HALO_TEST_ENGINE=$(python3 -B BuildTools/dependencies.py macos --path engine)
export HALO_TEST_ENGINE
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
mkdir -p "$d/HaloTest.app/Contents/"{MacOS,Resources}
cp Resources/ModelRules.json Resources/Lucide/* Resources/{Share,Usage,UserAvatar}.svg Resources/Tea.png Resources/ChironGoRoundTCVF.ttf Resources/ChironGoRoundTC-LICENSE.md "$d/HaloTest.app/Contents/Resources/"
sips -z 128 128 Resources/Icon.png --out "$d/HaloTest.app/Contents/Resources/icon_128x128.png" >/dev/null
swiftc -DDEBUG -parse-as-library macOS/*.swift Tests/UI.swift -o "$d/HaloTest.app/Contents/MacOS/HaloTest"
"$d/HaloTest.app/Contents/MacOS/HaloTest" --ui-test
if [[ -z "${CHAT_TEST:-}" || "${CHAT_TEST:-}" == share ]]; then swift Tests/pixels.swift; fi
