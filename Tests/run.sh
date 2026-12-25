#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
HALO_TEST_ENGINE=$(python3 -B BuildTools/dependencies.py macos --path engine)
export HALO_TEST_ENGINE
d=$(mktemp -d)
trap 'rm -f "$d/Tiny.gguf" "$d/Core.swift" "$d/Services" "$d/Test" "$d/Strata" "$d/AppleCLI" "$d/Startup"; rmdir "$d"' EXIT
cat macOS/Catalog.swift macOS/Strata.swift Tests/MLXCatalog.swift Tests/ModelLocations.swift | swift -
cat macOS/Catalog.swift macOS/Strata.swift macOS/Usage.swift Tests/UsageCheck.swift | swift -
python3 Tests/tiny.py "$d/Tiny.gguf"
sed '/^struct Panel/,$d' macOS/Glimmer.swift > "$d/Core.swift"
core=(macOS/{Catalog,Strata,Ports,Usage,LAN}.swift "$d/Core.swift")
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/Startup.swift -o "$d/Startup"
"$d/Startup"
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/AppleCLI.swift -o "$d/AppleCLI"
"$d/AppleCLI"
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/StrataCheck.swift -o "$d/Strata"
"$d/Strata"
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/Switch.swift -o "$d/Test"
"$d/Test" "$d"
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/Services.swift -o "$d/Services"
python3 Tests/services.py "$d"
