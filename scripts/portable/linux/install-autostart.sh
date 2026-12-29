#!/bin/sh
set -eu
umask 077

script=$(realpath -- "$0")
exe=${script%/*}/TurboDesk
if [ ! -f "$exe" ] || [ ! -x "$exe" ]; then
    echo '请将可执行的 TurboDesk 与本脚本放在同一目录。' >&2
    exit 1
fi
# Exec uses desktop-entry escaping and field codes, not shell quoting.
case "$exe" in
    *[[:cntrl:]]*|*'"'*|*'\'*|*'$'*|*'`'*|*'%'*|*'='*)
        echo '路径含有自启动项不支持的特殊字符，请改用简单的目录名。' >&2
        exit 1 ;;
esac

dir=${XDG_CONFIG_HOME:-${HOME:?}/.config}/autostart
case "$dir" in /*) ;; *) echo '配置目录必须是绝对路径。' >&2; exit 1 ;; esac
mkdir -p -- "$dir"
tmp=$(mktemp "$dir/.TurboDesk.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp" <<EOF
[Desktop Entry]
Type=Application
Name=TurboDesk
Exec="$exe" --background
Terminal=false
EOF
mv -fT -- "$tmp" "$dir/com.taku.TurboDesk.desktop"
echo '已启用 TurboDesk 登录自启，下次登录桌面时仅启动代理。'
