#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
export HALO_TEST_ENGINE="${BUILD_DEPENDENCY_DIR:-${WG_DEPENDENCY_DIR:-$HOME/Library/Application Support/BuildDependencies}}/ollama/0.40.25-mlx0.33.0-arm64/Engine"
d=$(mktemp -d)
trap 'rm -f "$d/Tiny.gguf" "$d/Core.swift" "$d/Services" "$d/Test"; rmdir "$d"' EXIT
cat macOS/Catalog.swift Tests/MLXCatalog.swift Tests/ModelLocations.swift | swift -
python3 Tests/tiny.py "$d/Tiny.gguf"
sed '/^struct Panel/,$d' macOS/Glimmer.swift > "$d/Core.swift"
swiftc -DDEBUG -parse-as-library macOS/Catalog.swift macOS/Ports.swift macOS/Usage.swift macOS/LAN.swift "$d/Core.swift" Tests/Switch.swift -o "$d/Test"
"$d/Test" "$d"
swiftc -DDEBUG -parse-as-library macOS/Catalog.swift macOS/Ports.swift macOS/Usage.swift macOS/LAN.swift "$d/Core.swift" Tests/Services.swift -o "$d/Services"
python3 Tests/services.py "$d"
