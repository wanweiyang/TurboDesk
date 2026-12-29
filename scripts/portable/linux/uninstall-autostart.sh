#!/bin/sh
set -eu
dir=${XDG_CONFIG_HOME:-${HOME:?}/.config}/autostart
case "$dir" in /*) ;; *) echo '配置目录必须是绝对路径。' >&2; exit 1 ;; esac
rm -f -- "$dir/com.taku.TurboDesk.desktop"
echo '已取消 TurboDesk 登录自启，不影响正在运行的代理。'
