# TIDAL Hi-Fi Tile

A now-playing tile for your GNOME desktop, for [TIDAL Hi-Fi](https://github.com/Mastermindzh/tidal-hifi), the community TIDAL client for Linux.

![TIDAL Hi-Fi Tile on the desktop](docs/screenshot.png)

## Features

- **Album art, title, artist and audio quality** (for example `24-bit 44.1kHz`) at a glance.
- **Live progress bar** that moves smoothly with the song, with **click or drag to scrub**.
- **Controls:** play/pause, previous, next and favorite, which respond instantly.
- **Behaves like part of the desktop:** it hides while a window overlaps it and in the Activities overview.
- **"Not playing" card** when TIDAL Hi-Fi is closed or idle; press play to open TIDAL or start playback.
- **Drag it anywhere**, on any monitor. It remembers where you put it.
- **Settings** for monitor, corner, size, fade-out when paused, and more.
- Optional **drift** for OLED screens: shifts the tile a few pixels every couple of minutes.

## Requirements

- **GNOME Shell 50**
- **TIDAL Hi-Fi** with its **API enabled**: in TIDAL Hi-Fi, open **Settings → Integrations** and turn on the API (default port `47836`). The tile talks only to this local API on your own computer.

TIDAL Hi-Fi can be installed as a Snap, Flatpak, `.deb`, AppImage or from the AUR; the tile works with all of them.

## Install

### From a release (recommended)

Download `tidal-hifi-tile@chetan4x.github.io.shell-extension.zip` from the [latest release](https://github.com/chetan4x/tidal-hifi-tile/releases/latest), then:

```bash
gnome-extensions install --force tidal-hifi-tile@chetan4x.github.io.shell-extension.zip
```

**Log out and back in**, then enable it:

```bash
gnome-extensions enable tidal-hifi-tile@chetan4x.github.io
```

You can also enable it from **Extension Manager**. GNOME Shell on Wayland only loads new extensions at login.

### From source

```bash
git clone https://github.com/chetan4x/tidal-hifi-tile.git
cd tidal-hifi-tile
./install.sh
```

Then log out and back in. To update, `git pull` and run `./install.sh` again, then log out and back in.

## Settings

Open the settings with:

```bash
gnome-extensions prefs tidal-hifi-tile@chetan4x.github.io
```

or from **Extension Manager**.

| Setting | What it does |
|---|---|
| Monitor | Which screen the tile appears on. Dragging it onto another screen changes this too. |
| Corner | Starting corner, used until you drag the tile somewhere. |
| Margin | Distance from the screen edges. |
| Size | Scales the whole tile. |
| Reset position and size | Back to the chosen corner at normal size. |
| Show "Not playing" when inactive | Show the idle card instead of hiding when TIDAL is closed or idle. |
| Hide when a window overlaps it | Keeps the tile behind your work like a desktop widget. |
| Fade out after paused | Seconds paused before the tile fades out; `0` keeps it visible. |
| Drift slightly over time | Moves the tile a few pixels every few minutes (OLED burn-in care). Off by default. |
| TIDAL Hi-Fi API port | Change this if you changed the port in TIDAL Hi-Fi. |

## How it works

The tile polls TIDAL Hi-Fi's local API (`http://127.0.0.1:47836`) for the current track: four times a second while music plays and once a second otherwise, and draws the progress bar on every frame in between so it moves smoothly. Controls send the matching API requests. Nothing leaves your computer.

## Uninstall

```bash
gnome-extensions disable tidal-hifi-tile@chetan4x.github.io
rm -rf ~/.local/share/gnome-shell/extensions/tidal-hifi-tile@chetan4x.github.io
```

## License

[GPL-2.0-or-later](LICENSE)
