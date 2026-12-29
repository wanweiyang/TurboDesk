#!/bin/sh
set -eu

LABEL=com.taku.ai-turbo-proxy
SERVICE="$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl bootout "gui/$(id -u)" "$SERVICE" 2>/dev/null || true
rm -f "$SERVICE" "$HOME/.local/bin/ai-turbo-proxy"
printf 'removed %s\n' "$LABEL"
