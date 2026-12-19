#!/usr/bin/env bash
# Install (or update) TIDAL Hi-Fi Tile for the current user.
set -euo pipefail

cd "$(dirname "$0")"
UUID=$(python3 -c 'import json; print(json.load(open("extension/metadata.json"))["uuid"])')
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

echo "Installing $UUID to $DEST"
mkdir -p "$DEST"
cp -r extension/. "$DEST/"
glib-compile-schemas "$DEST/schemas/"

if gnome-extensions info "$UUID" >/dev/null 2>&1; then
    gnome-extensions enable "$UUID"
    echo "Enabled. If you updated an already running copy, log out and back in to load the new code."
else
    # GNOME Shell only discovers new extensions at login, so add it to the
    # enabled list directly; it loads after the next login.
    current=$(gsettings get org.gnome.shell enabled-extensions)
    updated=$(python3 -c 'import ast, sys
l = ast.literal_eval(sys.argv[1]) if sys.argv[1].startswith("[") else []
if sys.argv[2] not in l:
    l.append(sys.argv[2])
print(str(l))' "$current" "$UUID")
    gsettings set org.gnome.shell enabled-extensions "$updated"
    echo "Installed and enabled. Log out and back in to load it."
fi
