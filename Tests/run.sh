#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
HALO_TEST_ENGINE=$(python3 -B BuildTools/dependencies.py macos --path engine)
export HALO_TEST_ENGINE
d=$(mktemp -d)
trap 'rm -f "$d/Images" "$d/Tiny.gguf" "$d/Services" "$d/Test" "$d/Idle" "$d/OnDemand" "$d/Strata" "$d/ExternalAuth" "$d/AppleCLI" "$d/Startup" "$d/ChatLayout" "$d/ChironGoRoundTCVF.ttf"; rmdir "$d"' EXIT
ln -s "$PWD/Resources/ChironGoRoundTCVF.ttf" "$d/"
swiftc -O -parse-as-library macOS/Typography.swift Tests/ChatLayout.swift -o "$d/ChatLayout"
"$d/ChatLayout"
cat macOS/EngineScheduler.swift Tests/Scheduler.swift | swift -
cat macOS/PDFInput.swift Tests/PDFSample.swift Tests/PDFInputCheck.swift | swift -
cat macOS/Catalog.swift macOS/ModelDisplay.swift macOS/Strata.swift macOS/ImageModels.swift macOS/InferSSD.swift Tests/MLXCatalog.swift Tests/ModelLocations.swift Tests/InferCheck.swift | swift -
cat macOS/Catalog.swift macOS/ModelDisplay.swift macOS/Strata.swift macOS/ImageModels.swift macOS/InferSSD.swift macOS/Usage.swift Tests/UsageCheck.swift | swift -
python3 Tests/tiny.py "$d/Tiny.gguf"
core=(macOS/{Catalog,ModelDisplay,Strata,ImageModels,InferSSD,Images,Ports,Usage,ModelLibrary,ModelRouting,EngineScheduler,PDFInput,LAN,ChatStream,EngineProcess,ServiceControl,ServiceCatalog,Glimmer}.swift Tests/FixtureEngine.swift)
python3 -B Tests/image-engine.py
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/ImageCheck.swift -o "$d/Images"
"$d/Images"
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/Startup.swift -o "$d/Startup"
"$d/Startup"
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/AppleCLI.swift -o "$d/AppleCLI"
"$d/AppleCLI"
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/StrataCheck.swift -o "$d/Strata"
"$d/Strata"
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/ExternalAuth.swift -o "$d/ExternalAuth"
"$d/ExternalAuth"
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/Idle.swift -o "$d/Idle"
"$d/Idle" "$d"
if [[ "${GLIMMER_STRESS:-0}" == 1 ]]; then "$d/Idle" "$d" --cycles; fi
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/OnDemand.swift -o "$d/OnDemand"
"$d/OnDemand" "$d"
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/Switch.swift -o "$d/Test"
"$d/Test" "$d"
swiftc -DDEBUG -parse-as-library "${core[@]}" Tests/Services.swift -o "$d/Services"
python3 Tests/services.py "$d"
