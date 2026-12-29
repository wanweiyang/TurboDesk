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
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/src-tauri/target}"
python3 scripts/sidecar.py
cargo build --release --locked --manifest-path src-tauri/Cargo.toml
cp scripts/Info.plist "$APP/Contents/Info.plist"
cp "$CARGO_TARGET_DIR/release/turbodesk" "$APP/Contents/MacOS/TurboDesk"
cp "$CARGO_TARGET_DIR/release/turbodesk-gateway" "$APP/Contents/MacOS/turbodesk-gateway"
cp src-tauri/icons/icon.icns "$APP/Contents/Resources/AppIcon.icns"
codesign -fs - "$APP/Contents/MacOS/turbodesk-gateway"
codesign -fs - "$APP"
codesign --verify --deep --strict "$APP"
printf 'Built %s\n' "$APP"
