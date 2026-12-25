#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
HALO_TEST_ENGINE=$(python3 -B BuildTools/dependencies.py macos --path engine)
export HALO_TEST_ENGINE
d=$(mktemp -d)
trap 'rm -f "$d/Tiny.gguf" "$d/Core.swift" "$d/Services" "$d/Test"; rmdir "$d"' EXIT
cat macOS/Catalog.swift Tests/MLXCatalog.swift Tests/ModelLocations.swift | swift -
cat macOS/Catalog.swift macOS/Usage.swift Tests/UsageCheck.swift | swift -
python3 Tests/tiny.py "$d/Tiny.gguf"
sed '/^struct Panel/,$d' macOS/Glimmer.swift > "$d/Core.swift"
swiftc -DDEBUG -parse-as-library macOS/Catalog.swift macOS/Ports.swift macOS/Usage.swift macOS/LAN.swift "$d/Core.swift" Tests/Switch.swift -o "$d/Test"
"$d/Test" "$d"
swiftc -DDEBUG -parse-as-library macOS/Catalog.swift macOS/Ports.swift macOS/Usage.swift macOS/LAN.swift "$d/Core.swift" Tests/Services.swift -o "$d/Services"
python3 Tests/services.py "$d"
