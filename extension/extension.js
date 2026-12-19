// TIDAL Hi-Fi Tile: a now-playing desktop tile for TIDAL Hi-Fi, driven by its
// local HTTP API.
//
// SPDX-License-Identifier: GPL-2.0-or-later
//
// The tile lives in the shell's chrome layer so it can be clicked and dragged,
// and hides itself while any window overlaps it, so it behaves like
// part of the desktop.
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import Soup from 'gi://Soup?version=3.0';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const TILE_WIDTH = 400;
const ART_SIZE = 108;
const POLL_MS = 250;          // while playing; every 4th tick otherwise
const COVER_CHECK_MS = 150;
const DRIFT_PX = 14;
const DRIFT_INTERVAL_S = 150;
// TIDAL Hi-Fi's desktop file ID depends on how it was installed.
const TIDAL_APP_IDS = [
    'tidal-hifi_tidal-hifi.desktop',        // Snap
    'com.mastermindzh.tidal-hifi.desktop',  // Flatpak
    'tidal-hifi.desktop',                   // .deb / AppImage / AUR
];

const COVERING_TYPES = [
    Meta.WindowType.NORMAL,
    Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG,
    Meta.WindowType.UTILITY,
];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function setText(label, text) {
    if (label.text !== text)
        label.text = text;
}

function fmt(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

const Tile = GObject.registerClass(
class TidalTile extends St.Widget {
    _init(owner) {
        super._init({
            style_class: 'tidal-tile',
            reactive: true,
            track_hover: true,
            layout_manager: new Clutter.BinLayout(),
            opacity: 0,
            visible: false,
        });
        this._owner = owner;
        this._artPath = null;
        this._artBg = null;
        this._duration = 0;
        this._scale = 1;

        this._content = new St.BoxLayout({x_expand: true, y_expand: true});
        this.add_child(this._content);

        this._art = new St.Bin({style_class: 'tidal-tile-art', y_align: Clutter.ActorAlign.CENTER});
        this._artIcon = new St.Icon({
            style_class: 'tidal-tile-art-icon',
            icon_name: 'audio-x-generic-symbolic',
            visible: false,
        });
        this._art.set_child(this._artIcon);
        this._idle = null;
        this._content.add_child(this._art);

        const info = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'tidal-tile-info',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._content.add_child(info);

        // Title row with the audio-quality badge in the top right.
        const titleRow = new St.BoxLayout({style_class: 'tidal-tile-title-row', x_expand: true});
        this._title = this._label('tidal-tile-title');
        this._badge = new St.Label({style_class: 'tidal-tile-badge', y_align: Clutter.ActorAlign.CENTER, visible: false});
        titleRow.add_child(this._title);
        titleRow.add_child(this._badge);
        info.add_child(titleRow);

        this._artist = this._label('tidal-tile-artist');
        info.add_child(this._artist);

        // Progress bar with press-and-drag scrubbing. The scrub area is a taller
        // reactive strip; the track, fill and knob inside it are placed at exact
        // pixel positions by _layoutScrub() rather than by automatic alignment.
        this._scrub = new St.Widget({
            style_class: 'tidal-tile-scrub',
            reactive: true,
            track_hover: true,
            x_expand: true,
            // Don't let the children's sizes feed back into the strip's own size.
            min_width: 0,
            natural_width: 0,
        });
        this._bar = new St.Widget({style_class: 'tidal-tile-bar'});
        this._fill = new St.Widget({style_class: 'tidal-tile-fill'});
        this._knob = new St.Widget({style_class: 'tidal-tile-knob'});
        this._scrub.add_child(this._bar);
        this._scrub.add_child(this._fill);
        this._scrub.add_child(this._knob);
        this._scrub.connect('notify::width', () => this._layoutScrub());
        this._scrub.connect('notify::height', () => this._layoutScrub());
        this._scrubbing = false;
        this._scrubHoldUntil = 0;
        this._scrub.connect('button-press-event', (a, ev) => {
            if (ev.get_button() === Clutter.BUTTON_PRIMARY && this._duration > 0)
                this._beginScrub(ev);
            return Clutter.EVENT_STOP;
        });
        info.add_child(this._scrub);

        // Time row under the bar: elapsed on the left, total on the right.
        const timeRow = new St.BoxLayout({style_class: 'tidal-tile-time-row', x_expand: true});
        this._timeCur = new St.Label({style_class: 'tidal-tile-time', text: '0:00'});
        this._timeDur = new St.Label({style_class: 'tidal-tile-time', text: '0:00'});
        timeRow.add_child(this._timeCur);
        timeRow.add_child(new St.Widget({x_expand: true}));
        timeRow.add_child(this._timeDur);
        info.add_child(timeRow);

        // Controls row: heart on the left, transport centered with a big play
        // button, and an invisible spacer on the right matching the heart so
        // the transport stays exactly centered.
        this._controls = new St.BoxLayout({style_class: 'tidal-tile-controls', x_expand: true});
        this._playPendingUntil = 0;
        this._favPendingUntil = 0;
        this._fav = false;
        this._favBtn = this._button('emblem-favorite-symbolic', 'tidal-tile-fav', () => {
            this._favPendingUntil = GLib.get_monotonic_time() + 1500000;
            this._setFav(!this._fav);
            this._owner.action('/player/favorite/toggle');
        });
        this._prevBtn = this._button('media-skip-backward-symbolic', 'tidal-tile-skip', () => {
            this._optimisticRestart();
            this._owner.action('/player/previous');
        });
        this._playBtn = this._button('media-playback-start-symbolic', 'tidal-tile-play', () => {
            if (this._idle === 'closed') {
                this._owner.launch();
            } else if (this._idle === 'empty') {
                this._owner.action('/player/play');
            } else {
                this._optimisticPlayPause();
                this._owner.action('/player/playpause');
            }
        });
        this._nextBtn = this._button('media-skip-forward-symbolic', 'tidal-tile-skip', () => {
            this._optimisticRestart();
            this._owner.action('/player/next');
        });
        this._buttons = [this._favBtn, this._prevBtn, this._playBtn, this._nextBtn];

        this._transport = new St.BoxLayout({style_class: 'tidal-tile-transport'});
        this._transport.add_child(this._prevBtn);
        this._transport.add_child(this._playBtn);
        this._transport.add_child(this._nextBtn);
        this._balance = new St.Widget();

        this._controls.add_child(this._favBtn);
        this._controls.add_child(new St.Widget({x_expand: true}));
        this._controls.add_child(this._transport);
        this._controls.add_child(new St.Widget({x_expand: true}));
        this._controls.add_child(this._balance);
        info.add_child(this._controls);

        // Drag from empty space on the tile to move it. Presses on the
        // controls or scrubber are left alone so their clicks complete.
        this._interactive = [...this._buttons, this._scrub];
        this.connect('button-press-event', (a, ev) => {
            if (ev.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            const src = global.stage.get_event_actor(ev);
            if (src && this._interactive.some(w => w.contains(src)))
                return Clutter.EVENT_PROPAGATE;
            this._owner.beginDrag(ev);
            return Clutter.EVENT_STOP;
        });

        // Live progress: anchor to TIDAL's reported position and advance it on
        // every frame while playing, so the bar moves smoothly like TIDAL's own.
        this._anchorPos = 0;
        this._anchorT = 0;
        this._playing = false;
        this._trackId = null;
        this._shownSec = -1;
        this._ticker = new Clutter.Timeline({actor: this, duration: 1000, repeat_count: -1});
        this._ticker.connect('new-frame', () => this._tick());

        this.connect('destroy', () => this.shutdown());
        this.applyScale(1);
    }

    _label(styleClass) {
        const l = new St.Label({style_class: styleClass, x_expand: true});
        l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        return l;
    }

    _button(iconName, extraClass, cb) {
        const b = new St.Button({
            style_class: `tidal-tile-btn ${extraClass}`,
            child: new St.Icon({icon_name: iconName}),
            y_align: Clutter.ActorAlign.CENTER,
        });
        b.connect('clicked', cb);
        return b;
    }

    applyScale(s) {
        this._scale = s;
        const px = v => Math.max(1, Math.round(v * s));
        const pt = v => (v * s).toFixed(1);

        this.width = px(TILE_WIDTH);
        this.style = `padding: ${px(14)}px; border-radius: ${px(22)}px;`;
        this._content.style = `spacing: ${px(14)}px;`;
        this._art.set_size(px(ART_SIZE), px(ART_SIZE));
        this._artIcon.icon_size = px(40);
        this._updateArtStyle();

        this._title.style = `font-size: ${pt(11.5)}pt;`;
        this._artist.style = `font-size: ${pt(10)}pt;`;
        this._timeCur.style = `font-size: ${pt(8)}pt;`;
        this._timeDur.style = `font-size: ${pt(8)}pt;`;
        this._badge.style = `font-size: ${pt(7)}pt; padding: 0 ${px(5)}px; border-radius: ${px(5)}px;`;
        this._barH = Math.max(3, px(4));
        this._knobSize = Math.max(8, px(12));
        this._scrub.height = px(18);
        this._bar.style = `border-radius: ${this._barH}px;`;
        this._fill.style = `border-radius: ${this._barH}px;`;
        this._knob.style = `border-radius: ${this._knobSize}px;`;
        this._layoutScrub();
        // Controls
        this._controls.style = `padding-top: ${px(4)}px;`;
        this._transport.style = `spacing: ${px(10)}px;`;
        const favBox = px(34);
        this._favBtn.child.icon_size = px(17);
        this._favBtn.set_size(favBox, favBox);
        this._favBtn.style = `border-radius: ${favBox}px;`;
        this._balance.set_size(favBox, favBox);
        const skipBox = px(36);
        for (const b of [this._prevBtn, this._nextBtn]) {
            b.child.icon_size = px(20);
            b.set_size(skipBox, skipBox);
            b.style = `border-radius: ${skipBox}px;`;
        }
        const playBox = px(44);
        this._playBtn.child.icon_size = px(20);
        this._playBtn.set_size(playBox, playBox);
        this._playBtn.style = `border-radius: ${playBox}px;`;
    }

    // Stop the progress animation and any scrub grab. Called before the tile
    // leaves the stage, since a running timeline must not outlive it there.
    shutdown() {
        this._ticker?.stop();
        this._endScrub(false);
    }

    // ---- Progress / scrubbing ----------------------------------------------

    _setPlayIcon(playing) {
        const name = playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        if (this._playBtn.child.icon_name !== name)
            this._playBtn.child.icon_name = name;
    }

    _setFav(on) {
        if (on === this._fav)
            return;
        this._fav = on;
        if (on)
            this._favBtn.add_style_class_name('fav-on');
        else
            this._favBtn.remove_style_class_name('fav-on');
    }

    _optimisticPlayPause() {
        const now = GLib.get_monotonic_time();
        this._anchor(this._position(now), now);
        this._playing = !this._playing;
        this._playPendingUntil = now + 1000000;
        this._setPlayIcon(this._playing);
        if (this._playing)
            this._ticker.start();
        else
            this._ticker.stop();
        this._tick();
    }

    _optimisticRestart() {
        // Next/previous both land at the start of a track.
        this._scrubHoldUntil = GLib.get_monotonic_time() + 1500000;
        this._anchor(0);
        this._tick();
    }

    _anchor(pos, now = GLib.get_monotonic_time()) {
        this._anchorPos = pos;
        this._anchorT = now;
    }

    _position(now = GLib.get_monotonic_time()) {
        let pos = this._anchorPos;
        if (this._playing)
            pos += (now - this._anchorT) / 1e6;
        return this._duration > 0 ? clamp(pos, 0, this._duration) : Math.max(0, pos);
    }

    _tick() {
        if (this._scrubbing)
            return;
        const pos = this._position();
        this._setProgress(this._duration > 0 ? pos / this._duration : 0);
        const sec = Math.floor(pos);
        if (sec !== this._shownSec || this._shownDur !== this._duration) {
            this._shownSec = sec;
            this._shownDur = this._duration;
            setText(this._timeCur, fmt(sec));
            setText(this._timeDur, fmt(this._duration));
        }
    }

    // Progress changes only touch the fill's clip and the knob's translation.
    // Neither triggers a relayout, so moving every frame stays cheap.
    _setProgress(frac) {
        this._frac = frac;
        // Reading the allocated width is cheap; if it differs from what the
        // track was laid out for, lay it out again (this also recovers from a
        // missed size-change notification). Otherwise no relayout happens.
        const cur = Math.round(this._scrub.width);
        if (cur !== this._scrubW || Math.round(this._scrub.height) !== this._scrubH) {
            this._layoutScrub();
            return;
        }
        this._applyProgress();
    }

    // Sizes and base positions: only when the strip itself changes size.
    _layoutScrub() {
        const w = Math.max(0, Math.round(this._scrub.width));
        const h = Math.max(0, Math.round(this._scrub.height));
        const bh = this._barH ?? 4;
        const k = this._knobSize ?? 12;
        const by = Math.round((h - bh) / 2);
        this._scrubW = w;
        this._scrubH = h;

        this._bar.set_position(0, by);
        this._bar.set_size(w, bh);
        this._fill.set_position(0, by);
        this._fill.set_size(w, bh);
        this._knob.set_size(k, k);
        this._knob.set_position(0, Math.round((h - k) / 2));
        this._applyProgress();
    }

    _applyProgress() {
        const w = this._scrubW ?? 0;
        const k = this._knobSize ?? 12;
        const bh = this._barH ?? 4;
        const fw = Math.round((this._frac ?? 0) * w);
        this._fill.set_clip(0, 0, fw, bh);
        this._knob.translation_x = Math.round(clamp(fw - k / 2, 0, Math.max(0, w - k)));
    }

    _fracAt(ev) {
        const [x, y] = ev.get_coords();
        const [ok, lx] = this._scrub.transform_stage_point(x, y);
        if (!ok || this._scrub.width <= 0)
            return this._frac ?? 0;
        return clamp(lx / this._scrub.width, 0, 1);
    }

    _previewScrub(frac) {
        this._setProgress(frac);
        this._timeCur.text = fmt(frac * this._duration);
        this._timeDur.text = fmt(this._duration);
    }

    _beginScrub(ev) {
        this._scrubbing = true;
        this.add_style_class_name('scrubbing');
        this._previewScrub(this._fracAt(ev));
        this._scrubGrab = global.stage.grab(this._scrub);
        this._scrubEvId = this._scrub.connect('captured-event', (a, e) => {
            const type = e.type();
            if (type === Clutter.EventType.MOTION) {
                this._previewScrub(this._fracAt(e));
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_RELEASE) {
                this._previewScrub(this._fracAt(e));
                this._endScrub(true);
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_PRESS)
                return Clutter.EVENT_STOP;
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _endScrub(commit) {
        if (this._scrubEvId) {
            this._scrub.disconnect(this._scrubEvId);
            this._scrubEvId = 0;
        }
        this._scrubGrab?.dismiss();
        this._scrubGrab = null;
        if (!this._scrubbing)
            return;
        this._scrubbing = false;
        this._shownSec = -1;
        this.remove_style_class_name('scrubbing');
        if (commit) {
            // Keep showing the new position until TIDAL reports it.
            const target = Math.round(this._frac * this._duration);
            this._scrubHoldUntil = GLib.get_monotonic_time() + 1500000;
            this._anchor(target);
            this._owner.seek(target);
        }
    }


    // ---- Not playing ---------------------------------------------------------

    setIdle(reason) {
        if (this._idle === reason)
            return;
        this._idle = reason;
        this.add_style_class_name('idle');
        setText(this._title, 'Not playing');
        setText(this._artist, reason === 'closed' ? 'TIDAL is closed. Press play to open it.' : 'Press play to start TIDAL.');
        this._badge.visible = false;

        this._artPath = null;
        this._artBg = null;
        this._updateArtStyle();
        this._artIcon.visible = true;

        this._ticker.stop();
        this._playing = false;
        this._trackId = null;
        this._duration = 0;
        this._anchor(0);
        this._setProgress(0);
        this._shownSec = -1;
        setText(this._timeCur, '--:--');
        setText(this._timeDur, '--:--');
        this._setPlayIcon(false);
        this._setFav(false);
        for (const b of [this._favBtn, this._prevBtn, this._nextBtn]) {
            b.reactive = false;
            b.add_style_class_name('disabled');
        }
    }

    _leaveIdle() {
        if (!this._idle)
            return;
        this._idle = null;
        this.remove_style_class_name('idle');
        this._artIcon.visible = false;
        this._artPath = undefined;   // force the album art to load
        this._shownSec = -1;
        for (const b of [this._favBtn, this._prevBtn, this._nextBtn]) {
            b.reactive = true;
            b.remove_style_class_name('disabled');
        }
    }

    _updateArtStyle() {
        const r = Math.round(14 * this._scale);
        this._art.style = `border-radius: ${r}px;${this._artBg ?? ''}`;
    }

    update(d) {
        this._leaveIdle();
        setText(this._title, d.title ?? '');
        setText(this._artist, d.artists ?? d.artist ?? '');

        const cur = d.currentInSeconds ?? 0;
        this._duration = d.durationInSeconds ?? 0;
        const status = d.player?.status ?? d.status;
        const now0 = GLib.get_monotonic_time();
        // Right after a click, trust the instant UI change over a poll that
        // may not have caught up yet.
        const playing = now0 < this._playPendingUntil ? this._playing : status === 'playing';

        // TIDAL reports whole seconds. Keep our smooth estimate while it agrees
        // with the report (within the same second); otherwise re-anchor. A new
        // track, a seek elsewhere or play/pause re-anchors straight away.
        const now = GLib.get_monotonic_time();
        const predicted = this._position(now);
        if (now > this._scrubHoldUntil || Math.abs(cur - predicted) < 2) {
            if (d.trackId !== this._trackId || playing !== this._playing ||
                Math.abs(cur - predicted) >= 2)
                this._anchor(cur, now);
            else
                this._anchor(clamp(predicted, cur, cur + 0.999), now);
        }
        this._trackId = d.trackId;
        this._playing = playing;
        if (playing)
            this._ticker.start();
        else
            this._ticker.stop();
        this._tick();

        const badge = d.audioQuality?.badgeText ?? '';
        if (this._badge.visible !== Boolean(badge))
            this._badge.visible = Boolean(badge);
        if (badge)
            setText(this._badge, badge);

        this._setPlayIcon(playing);
        if (now0 >= this._favPendingUntil)
            this._setFav(Boolean(d.favorite));

        const art = d.localAlbumArt;
        if (art !== this._artPath) {
            this._artPath = art;
            this._artBg = art && GLib.file_test(art, GLib.FileTest.EXISTS)
                ? ` background-image: url("file://${art}"); background-size: cover;`
                : null;
            this._artIcon.visible = !this._artBg;
            this._updateArtStyle();
        }
    }
});

export default class TidalTileExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._session = new Soup.Session({timeout: 3});
        this._cancellable = new Gio.Cancellable();
        this._decoder = new TextDecoder();
        this._shown = false;
        this._playShow = false;
        this._pausedSince = null;
        this._inFlight = false;
        this._drift = [0, 0];
        this._drag = null;
        this._grab = null;
        this._signals = [];
        this._followIds = new Set();

        this._tile = new Tile({
            action: path => this._request('POST', path),
            launch: () => this._launchTidal(),
            seek: secs => this._request('PUT', `/player/seek/absolute?seconds=${secs}`),
            beginDrag: ev => this._beginDrag(ev),
        });
        this._tile.applyScale(this._settings.get_double('scale'));
        Main.layoutManager.addChrome(this._tile);

        const vis = () => this._updateVisibility();
        this._connect(Main.layoutManager, 'monitors-changed', () => this._reposition());
        this._connect(this._settings, 'changed', (s, key) => this._onSettingChanged(key));
        this._connect(this._tile, 'notify::width', () => this._reposition());
        this._connect(this._tile, 'notify::height', () => this._reposition());
        this._connect(Main.overview, 'showing', vis);
        this._connect(Main.overview, 'hidden', vis);
        this._connect(global.display, 'restacked', vis);
        this._connect(global.workspace_manager, 'active-workspace-changed', vis);

        this._pollTick = 0;
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._pollTick = (this._pollTick + 1) % 4;
            if (this._playingNow || this._pollTick === 0)
                this._poll();
            return GLib.SOURCE_CONTINUE;
        });
        this._coverId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, COVER_CHECK_MS, () => {
            this._updateVisibility();
            return GLib.SOURCE_CONTINUE;
        });
        this._driftId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, DRIFT_INTERVAL_S, () => {
            if (this._settings.get_boolean('drift') && !this._drag) {
                this._drift = [
                    Math.round((Math.random() * 2 - 1) * DRIFT_PX),
                    Math.round((Math.random() * 2 - 1) * DRIFT_PX),
                ];
                this._reposition(true);
            }
            return GLib.SOURCE_CONTINUE;
        });

        this._reposition();
        this._poll();
    }

    disable() {
        for (const id of [this._pollId, this._coverId, this._driftId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._pollId = this._coverId = this._driftId = 0;
        for (const id of this._followIds ?? [])
            GLib.source_remove(id);
        this._followIds?.clear();

        this._endDrag(false);
        this._cancellable?.cancel();
        this._session?.abort();
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];

        if (this._tile) {
            this._tile.shutdown();
            Main.layoutManager.removeChrome(this._tile);
            this._tile.destroy();
        }
        this._tile = null;
        this._session = null;
        this._cancellable = null;
        this._settings = null;
    }

    _connect(obj, signal, cb) {
        this._signals.push([obj, obj.connect(signal, cb)]);
    }

    _onSettingChanged(key) {
        if (key === 'scale')
            this._tile.applyScale(this._settings.get_double('scale'));
        else if (key === 'port')
            this._poll();
        this._reposition();
        this._updateVisibility();
    }

    _launchTidal() {
        const appSystem = Shell.AppSystem.get_default();
        const app = TIDAL_APP_IDS.map(id => appSystem.lookup_app(id)).find(a => a);
        if (app)
            app.activate();
        else
            Main.notify('TIDAL Hi-Fi Tile', 'TIDAL Hi-Fi doesn\'t seem to be installed.');
    }

    // ---- TIDAL API -------------------------------------------------------

    _url(path) {
        return `http://127.0.0.1:${this._settings.get_int('port')}${path}`;
    }

    _request(method, path) {
        const msg = Soup.Message.new(method, this._url(path));
        if (!msg)
            return;
        this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable, (s, res) => {
            try {
                s.send_and_read_finish(res);
            } catch (e) {
                return;
            }
            if (!this._tile)
                return;
            this._poll();
            // TIDAL's UI can take a moment to apply the change; check again soon.
            for (const ms of [200, 500]) {
                const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                    this._followIds?.delete(id);
                    if (this._tile)
                        this._poll();
                    return GLib.SOURCE_REMOVE;
                });
                this._followIds.add(id);
            }
        });
    }

    _poll() {
        if (this._inFlight || !this._session)
            return;
        this._inFlight = true;
        const msg = Soup.Message.new('GET', this._url('/current'));
        this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable, (s, res) => {
            this._inFlight = false;
            let data = null;
            try {
                const bytes = s.send_and_read_finish(res);
                if (msg.get_status() === Soup.Status.OK) {
                    const raw = bytes.get_data();
                    if (raw)
                        data = JSON.parse(this._decoder.decode(raw));
                }
            } catch (e) {
                if (e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    return;
                data = null;
            }
            if (this._tile)
                this._apply(data);
        });
    }

    _apply(data) {
        const hasTrack = Boolean(data?.title);
        const status = data?.player?.status ?? data?.status;
        const playing = hasTrack && status === 'playing';
        this._playingNow = playing;

        if (hasTrack)
            this._tile.update(data);

        const now = GLib.get_monotonic_time();
        if (playing) {
            this._pausedSince = null;
            this._playShow = true;
        } else if (hasTrack) {
            // Hovering the tile keeps it up, so you can press play.
            if (this._pausedSince === null || (this._shown && this._tile.hover))
                this._pausedSince = now;
            const hideAfter = this._settings.get_int('hide-after-paused');
            this._playShow = hideAfter === 0 || now - this._pausedSince < hideAfter * 1e6;
        } else {
            // TIDAL closed (no answer) or nothing loaded: show "Not playing".
            this._pausedSince = null;
            this._tile.setIdle(data ? 'empty' : 'closed');
            this._playShow = this._settings.get_boolean('show-when-idle');
        }
        this._updateVisibility();
    }

    // ---- Visibility --------------------------------------------------------

    _isCovered() {
        const t = this._tile;
        const [tx, ty, tw, th] = [t.x, t.y, t.width, t.height];
        const ws = global.workspace_manager.get_active_workspace();
        for (const actor of global.get_window_actors()) {
            const w = actor.meta_window;
            if (!w || w.minimized || w.skip_taskbar)
                continue;
            if (!COVERING_TYPES.includes(w.get_window_type()))
                continue;
            if (!w.is_on_all_workspaces() && w.get_workspace() !== ws)
                continue;
            if (!w.showing_on_its_workspace())
                continue;
            const f = w.get_frame_rect();
            if (f.x < tx + tw && f.x + f.width > tx && f.y < ty + th && f.y + f.height > ty)
                return true;
        }
        return false;
    }

    _updateVisibility() {
        if (!this._tile)
            return;
        let show;
        if (this._drag)
            show = true;
        else
            show = this._playShow && !Main.overview.visible &&
                !(this._settings.get_boolean('hide-when-covered') && this._isCovered());
        this._setShown(show);
    }

    _setShown(show) {
        if (show === this._shown)
            return;
        this._shown = show;
        const tile = this._tile;
        tile.remove_transition('opacity');
        if (show) {
            tile.show();
            tile.reactive = true;
            tile.ease({opacity: 255, duration: 300, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        } else {
            tile.reactive = false;
            tile.ease({
                opacity: 0,
                duration: 250,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._tile && !this._shown)
                        this._tile.hide();
                },
            });
        }
    }

    // ---- Placement -------------------------------------------------------

    _connectorForIndex(idx) {
        try {
            for (const lm of global.backend.get_monitor_manager().get_logical_monitors()) {
                if (lm.get_number() === idx)
                    return lm.get_monitors()[0]?.get_connector() ?? null;
            }
        } catch (e) {
            // ignore
        }
        return null;
    }

    _monitorIndex() {
        const lm = Main.layoutManager;
        const want = this._settings.get_string('monitor');
        if (want && want !== 'primary') {
            try {
                const idx = global.backend.get_monitor_manager().get_monitor_for_connector(want);
                if (idx >= 0 && idx < lm.monitors.length)
                    return idx;
            } catch (e) {
                // fall through to primary
            }
        }
        return lm.primaryIndex;
    }

    _reposition(animate = false) {
        if (!this._tile || this._drag)
            return;
        const lm = Main.layoutManager;
        const idx = this._monitorIndex();
        if (idx < 0 || !lm.monitors[idx])
            return;
        const wa = lm.getWorkAreaForMonitor(idx);
        const [w, h] = [this._tile.width, this._tile.height];
        const [dx, dy] = this._settings.get_boolean('drift') ? this._drift : [0, 0];

        let x, y;
        const fx = this._settings.get_double('position-x');
        const fy = this._settings.get_double('position-y');
        if (fx >= 0 && fy >= 0) {
            x = wa.x + fx * (wa.width - w);
            y = wa.y + fy * (wa.height - h);
        } else {
            const m = this._settings.get_int('margin');
            const corner = this._settings.get_string('corner');
            x = corner.endsWith('left') ? wa.x + m : wa.x + wa.width - w - m;
            y = corner.startsWith('top') ? wa.y + m : wa.y + wa.height - h - m;
        }
        x = Math.round(clamp(x + dx, wa.x, wa.x + wa.width - w));
        y = Math.round(clamp(y + dy, wa.y, wa.y + wa.height - h));

        if (animate && this._shown) {
            this._tile.add_style_class_name('moving');
            this._tile.ease({
                x, y, duration: 2500, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
                onComplete: () => this._tile?.remove_style_class_name('moving'),
            });
        } else {
            this._tile.remove_transition('x');
            this._tile.remove_transition('y');
            this._tile.set_position(x, y);
        }
    }

    // ---- Drag to move --------------------------------------------------------

    _beginDrag(ev) {
        if (this._drag)
            return;
        const [sx, sy] = ev.get_coords();
        this._tile.remove_transition('x');
        this._tile.remove_transition('y');
        this._drag = {sx, sy, x: this._tile.x, y: this._tile.y};
        // The soft outer shadow isn't always repainted as the tile moves,
        // which leaves trails; drop it while moving.
        this._tile.add_style_class_name('moving');
        this._grab = global.stage.grab(this._tile);
        this._dragEventId = this._tile.connect('captured-event', (a, e) => this._onDragEvent(e));
    }

    _onDragEvent(e) {
        const d = this._drag;
        if (!d)
            return Clutter.EVENT_PROPAGATE;
        const type = e.type();
        if (type === Clutter.EventType.MOTION) {
            const [x, y] = e.get_coords();
            this._tile.set_position(Math.round(d.x + x - d.sx), Math.round(d.y + y - d.sy));
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE) {
            this._endDrag(true);
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_PRESS)
            return Clutter.EVENT_STOP;
        return Clutter.EVENT_PROPAGATE;
    }

    _endDrag(save) {
        const d = this._drag;
        if (this._dragEventId) {
            this._tile?.disconnect(this._dragEventId);
            this._dragEventId = 0;
        }
        this._grab?.dismiss();
        this._grab = null;
        this._tile?.remove_style_class_name('moving');
        if (!d)
            return;

        if (save)
            this._savePosition();
        this._drag = null;
        this._reposition();
        this._updateVisibility();
    }

    _savePosition() {
        const lm = Main.layoutManager;
        const t = this._tile;
        const cx = t.x + t.width / 2;
        const cy = t.y + t.height / 2;
        let idx = lm.monitors.findIndex(m =>
            cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height);
        if (idx < 0)
            idx = this._monitorIndex();
        const wa = lm.getWorkAreaForMonitor(idx);
        const fx = clamp((t.x - wa.x) / Math.max(1, wa.width - t.width), 0, 1);
        const fy = clamp((t.y - wa.y) / Math.max(1, wa.height - t.height), 0, 1);
        const conn = idx === lm.primaryIndex ? 'primary' : (this._connectorForIndex(idx) ?? 'primary');

        this._drift = [0, 0];
        this._settings.set_string('monitor', conn);
        this._settings.set_double('position-x', fx);
        this._settings.set_double('position-y', fy);
    }
}
