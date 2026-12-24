#!/bin/bash
# The Finder background and layout are generated in staging, never in the repository.
set -euo pipefail
work="${1:?需要指定临时构建目录}"
root=$(cd "$(dirname "$0")/.." && pwd)
volume="/Volumes/Glimmer"
if [[ -e "$volume" ]]; then echo "请先推出已挂载的 Glimmer 磁盘映像" >&2; exit 1; fi
cd "$work"
mkdir -p DMG
cp "$root/macOS/DMG/Dawn.png" DMG/
swift "$root/macOS/DMG/Layout.swift"
# Include file-system overhead and the background without fixing the runtime size.
app_kib=$(du -sk Glimmer.app | cut -f1)
hdiutil create -size "$((app_kib / 1024 + 160))m" -fs HFS+ -volname Glimmer DMG/work.dmg
hdiutil attach -nobrowse -noautoopen DMG/work.dmg
trap 'if [[ -d "$volume" ]]; then hdiutil detach "$volume"; fi' EXIT
ditto Glimmer.app "$volume/Glimmer.app"
ln -s /Applications "$volume/应用程序"
mkdir "$volume/.background"
cp Halo.icns "$volume/.VolumeIcon.icns"
SetFile -a C "$volume"
tiffutil -cathidpicheck DMG/bg1.tiff DMG/bg2.tiff -out "$volume/.background/Light.tiff"
for attempt in 1 2 3; do
    osascript "$root/macOS/DMG/layout.applescript"
    sleep 4
    if python3 "$root/macOS/DMG/check.py" "$volume"; then
        cp "$volume/.DS_Store" DMG/layout.store
        break
    fi
    osascript -e 'tell application "Finder" to tell disk "Glimmer" to close'
    sleep 1
done
osascript -e 'tell application "Finder" to tell disk "Glimmer" to close'
sleep 3
test -s DMG/layout.store
# Finder may write its default view again on the first eject.
hdiutil detach "$volume"
hdiutil attach -nobrowse -noautoopen DMG/work.dmg
if ! cmp -s DMG/layout.store "$volume/.DS_Store"; then
    cp DMG/layout.store "$volume/.DS_Store"
fi
python3 "$root/macOS/DMG/check.py" "$volume"
hdiutil detach "$volume"
hdiutil convert DMG/work.dmg -format UDZO -imagekey zlib-level=9 -o installer.dmg
hdiutil verify installer.dmg
hdiutil attach -readonly -noautoopen installer.dmg
python3 "$root/macOS/DMG/check.py" "$volume"
test "$(readlink "$volume/应用程序")" = /Applications
codesign --verify --deep --strict "$volume/Glimmer.app"
swift "$root/Tests/Language.swift" "$volume/Glimmer.app"
open "$volume"
sleep 2
win=$(osascript -e 'tell application "Finder" to tell disk "Glimmer" to return id of container window')
screencapture -x -o -l "$win" DMG/window.png
sips -Z 480 DMG/window.png --out DMG/preview.png
test "$(sips -g pixelHeight DMG/preview.png | awk '/pixelHeight/ {print $2}')" = 360
osascript -e 'tell application "Finder" to tell disk "Glimmer" to close'
hdiutil detach "$volume"
trap - EXIT
