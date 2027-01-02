#!/usr/bin/env bash
# User-local install. Never starts sharing or enables autostart.
set -euo pipefail
cd "$(dirname "$0")"
bin="$HOME/.local/bin"
data="${XDG_DATA_HOME:-$HOME/.local/share}"
app=io.riftdesk.Host
if [[ "$bin" == *['"\$%`']* || "$bin" == *$'\n'* ]]; then
    echo 'Choose a home directory without desktop entry special characters.' >&2
    exit 1
fi
install -Dm755 riftdesk-host "$bin/riftdesk-host"
install -Dm644 "$app.svg" "$data/icons/hicolor/scalable/apps/$app.svg"
install -Dm644 "$app.desktop" "$data/applications/$app.desktop"
# KDE launched from a display manager may not inherit the shell PATH.
awk -v exe="$bin/riftdesk-host" '/^Exec=/{print "Exec=\"" exe "\"";next}1' "$app.desktop" > "$data/applications/$app.desktop"
echo "RiftDesk Host installed. Open it from the KDE application launcher."
