#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
LABEL=com.taku.ai-turbo-proxy
SERVICE_DIR="$HOME/Library/LaunchAgents"
SERVICE="$SERVICE_DIR/$LABEL.plist"
BIN_DIR="$HOME/.local/bin"
BIN="$BIN_DIR/ai-turbo-proxy"
LOG_DIR="$HOME/Library/Logs"

mkdir -p "$SERVICE_DIR" "$BIN_DIR" "$LOG_DIR"
go build -o "$BIN" "$ROOT"
sed -e "s#__BINARY__#$BIN#g" -e "s#__LOG_DIR__#$LOG_DIR#g" \
  "$ROOT/scripts/$LABEL.plist" > "$SERVICE"

launchctl bootout "gui/$(id -u)" "$SERVICE" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$SERVICE"
launchctl enable "gui/$(id -u)/$LABEL"
launchctl kickstart -k "gui/$(id -u)/$LABEL"
printf 'installed and started %s\n' "$LABEL"
printf 'health: http://127.0.0.1:8787/healthz\n'
