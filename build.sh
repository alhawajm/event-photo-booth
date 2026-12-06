#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

build="$PWD/.build"
app="$PWD/Event Photo Booth.app"
staged="$build/Event Photo Booth.app"
contents="$staged/Contents"
resources="$contents/Resources"
mkdir -p "$contents/MacOS" "$resources"

xcrun swift Resources/MakeAssets.swift "$build"
cp Resources/AppIcon.icns "$resources/"
cp "$build/Sample Frame.png" "$resources/"
cp "Resources/Padel A4.png" "$resources/"
cp Resources/Info.plist "$contents/"
xcrun swiftc -O -swift-version 6 -target "$(uname -m)-apple-macosx14.0" Sources/*.swift -o "$contents/MacOS/EventPhotoBooth"
codesign --force --sign - "$staged"
codesign --verify --strict "$staged"
ditto "$staged" "$app"
codesign --verify --strict "$app"
printf '%s\n' "$app"
