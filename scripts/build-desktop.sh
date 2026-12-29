#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export MACOSX_DEPLOYMENT_TARGET=14.0
export COPYFILE_DISABLE=1
APP="${1:-$PWD/build/TurboDesk.app}"
case "$APP" in */TurboDesk.app) ;; *) echo 'Expected a path ending in /TurboDesk.app' >&2; exit 1;; esac
if [ -e "$APP" ] && [ "$(plutil -extract CFBundleIdentifier raw "$APP/Contents/Info.plist")" != com.taku.TurboDesk ]; then
  echo 'Refusing to overwrite an unrelated application.' >&2
  exit 1
fi
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp desktop/Info.plist "$APP/Contents/Info.plist"
swiftc -swift-version 5 -O -parse-as-library desktop/*.swift -o "$APP/Contents/MacOS/TurboDesk"
go build -trimpath -o "$APP/Contents/MacOS/ai-turbo-proxy" .
swift desktop/tools/Icon.swift "$APP/Contents/Resources/AppIcon.icns"
codesign -fs - "$APP/Contents/MacOS/ai-turbo-proxy"
codesign -fs - "$APP"
codesign --verify --deep --strict "$APP"
printf 'Built %s\n' "$APP"
