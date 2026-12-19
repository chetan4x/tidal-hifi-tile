// SPDX-License-Identifier: GPL-2.0-or-later
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
const CORNER_NAMES = ['Top left', 'Top right', 'Bottom left', 'Bottom right'];

export default class TidalTilePrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const s = this.getSettings();
        const page = new Adw.PreferencesPage();
        window.add(page);

        const place = new Adw.PreferencesGroup({title: 'Placement'});
        page.add(place);

        // Monitor choice by connector
        const ids = ['primary'];
        const names = ['Primary monitor'];
        const mons = Gdk.Display.get_default().get_monitors();
        for (let i = 0; i < mons.get_n_items(); i++) {
            const mon = mons.get_item(i);
            const c = mon.get_connector();
            if (!c || ids.includes(c))
                continue;
            ids.push(c);
            const label = c.startsWith('eDP') ? 'Built-in display' : (mon.get_model() || c);
            names.push(`${label} (${c})`);
        }
        const cur = s.get_string('monitor');
        if (!ids.includes(cur)) {
            ids.push(cur);
            names.push(`${cur} (not connected)`);
        }
        const monRow = new Adw.ComboRow({
            title: 'Monitor',
            subtitle: 'Dragging the tile onto another screen also changes this',
            model: Gtk.StringList.new(names),
            selected: ids.indexOf(cur),
        });
        monRow.connect('notify::selected', () => s.set_string('monitor', ids[monRow.selected]));
        place.add(monRow);

        const cornerRow = new Adw.ComboRow({
            title: 'Corner',
            subtitle: 'Used until you drag the tile somewhere',
            model: Gtk.StringList.new(CORNER_NAMES),
            selected: Math.max(0, CORNERS.indexOf(s.get_string('corner'))),
        });
        cornerRow.connect('notify::selected', () => {
            s.set_string('corner', CORNERS[cornerRow.selected]);
            // Picking a corner drops any dragged position.
            s.reset('position-x');
            s.reset('position-y');
        });
        place.add(cornerRow);

        const marginRow = Adw.SpinRow.new_with_range(0, 600, 4);
        marginRow.title = 'Margin from edges (px)';
        s.bind('margin', marginRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        place.add(marginRow);

        const scaleRow = Adw.SpinRow.new_with_range(0.6, 2.2, 0.05);
        scaleRow.title = 'Size';
        scaleRow.digits = 2;
        s.bind('scale', scaleRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        place.add(scaleRow);

        const resetRow = new Adw.ActionRow({
            title: 'Reset position and size',
            subtitle: 'Back to the chosen corner at normal size',
        });
        const resetBtn = new Gtk.Button({label: 'Reset', valign: Gtk.Align.CENTER});
        resetBtn.connect('clicked', () => {
            s.reset('position-x');
            s.reset('position-y');
            s.reset('scale');
        });
        resetRow.add_suffix(resetBtn);
        place.add(resetRow);

        const behave = new Adw.PreferencesGroup({title: 'Behaviour'});
        page.add(behave);

        const idleRow = new Adw.SwitchRow({
            title: 'Show "Not playing" when inactive',
            subtitle: 'When TIDAL is closed or nothing is loaded, instead of hiding',
        });
        s.bind('show-when-idle', idleRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behave.add(idleRow);

        const coverRow = new Adw.SwitchRow({
            title: 'Hide when a window overlaps it',
            subtitle: 'Makes it behave like part of the desktop',
        });
        s.bind('hide-when-covered', coverRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behave.add(coverRow);

        const hideRow = Adw.SpinRow.new_with_range(0, 3600, 5);
        hideRow.title = 'Fade out after paused (seconds)';
        hideRow.subtitle = '0 keeps it on screen while paused';
        s.bind('hide-after-paused', hideRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        behave.add(hideRow);

        const driftRow = new Adw.SwitchRow({
            title: 'Drift slightly over time',
            subtitle: 'Moves the tile a few pixels every few minutes to protect OLED screens',
        });
        s.bind('drift', driftRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behave.add(driftRow);

        const portRow = Adw.SpinRow.new_with_range(1, 65535, 1);
        portRow.title = 'TIDAL Hi-Fi API port';
        s.bind('port', portRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        behave.add(portRow);
    }
}
