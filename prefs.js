import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import GObject from 'gi://GObject';
import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

// Helper to build a GObject ParamSpec with consistent flags
const genParam = (type, name, ...dflt) =>
    GObject.ParamSpec[type](name, name, name, GObject.ParamFlags.READWRITE, ...dflt);

// Custom row for capturing a GTK accelerator. Defined before use so the class exists
// by the time fillPreferencesWindow() runs.
const ShortcutSettingWidget = GObject.registerClass({
    Properties: {
        shortcut: genParam('string', 'shortcut', '')
    },
    Signals: {
        changed: { param_types: [GObject.TYPE_STRING] }
    }
}, class ShortcutSettingWidget extends Adw.ActionRow {
    constructor(settings, key, label, sublabel) {
        super({
            title: label,
            subtitle: sublabel,
            activatable: true
        });

        this._key = key;
        this._settings = settings;
        this._description = sublabel;
        this._editor = null;

        // Shows the current accelerator as keycaps on the right side of the row
        this.shortcutBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            halign: Gtk.Align.CENTER,
            spacing: 5,
            hexpand: false,
            vexpand: false
        });

        this.shortLabel = new Adw.ShortcutLabel({
            disabled_text: _('Not set'),
            valign: Gtk.Align.CENTER,
            hexpand: false,
            vexpand: false
        });
        this.shortcutBox.append(this.shortLabel);

        // Enter or a click on the row opens the capture dialog
        this.connect('activated', this._onActivated.bind(this));

        // Keep the label in sync with the 'shortcut' property
        this.bind_property('shortcut', this.shortLabel, 'accelerator', GObject.BindingFlags.DEFAULT);

        // Screen readers do not read suffix widgets, so mirror the shortcut into the visible
        // subtitle (which Orca does read) whenever it changes
        this.connect('notify::shortcut', () => this._updateSubtitle());

        const [savedAccel] = this._settings.get_strv(this._key);
        this.shortcut = savedAccel || '';
        this._updateSubtitle();

        this.add_suffix(this.shortcutBox);
    }

    // Show the current shortcut in the subtitle so Orca speaks it when the row is focused
    _updateSubtitle() {
        let current = _('not set');
        if (this.shortcut) {
            const [ok, keyval, mods] = Gtk.accelerator_parse(this.shortcut);
            if (ok && keyval)
                current = Gtk.accelerator_get_label(keyval, mods);
        }

        // Subtitles are parsed as Pango markup, so escape characters such as < and &
        this.subtitle = GLib.markup_escape_text(
            `${_('Current shortcut:')} ${current}. ${this._description}`, -1);
    }

    // True if a non-empty accelerator is stored in GSettings
    isAcceleratorSet() {
        const [val] = this._settings.get_strv(this._key);
        return Boolean(val && val.trim() !== '');
    }

    // Clear the shortcut (used by the delete button in the group header)
    resetAccelerator() {
        this.clearShortcut();
    }

    // Open a small modal dialog that waits for the new key combination
    _onActivated() {
        // If the dialog is somehow already open, just move focus back into it
        if (this._editor) {
            this._editor.grab_focus();
            return;
        }

        const ctl = new Gtk.EventControllerKey();

        const content = new Adw.StatusPage({
            title: _('New accelerator…'),
            description: `${this._description}. ${_('Press Escape to cancel, or Backspace or Delete to clear.')}`,
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic'
        });

        // On-screen buttons: a mouse, keyboard and screen reader way to leave or clear that does
        // NOT depend on the key capture below, so the dialog can never trap the user.
        const cancelButton = new Gtk.Button({
            label: _('Cancel'),
            css_classes: ['pill']
        });
        const clearButton = new Gtk.Button({
            label: _('Clear Shortcut'),
            css_classes: ['pill', 'destructive-action']
        });
        cancelButton.connect('clicked', () => this._closeEditor());
        clearButton.connect('clicked', () => this.clearShortcut());

        const buttonBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 12,
            halign: Gtk.Align.CENTER
        });
        buttonBox.append(cancelButton);
        buttonBox.append(clearButton);
        content.child = buttonBox;
        this._editorPage = content;

        // Adw.Dialog has no titlebar of its own: wrap the content in a ToolbarView with a
        // HeaderBar so there is a title and a close button.
        const toolbar = new Adw.ToolbarView({ content });
        toolbar.add_top_bar(new Adw.HeaderBar());

        // Adw.Dialog is modal and attached to its parent by present(), so no transient_for
        this._editor = new Adw.Dialog({
            title: _('Set shortcut'),
            content_width: 480,
            content_height: 320,
            child: toolbar
        });

        // Forget the references once the dialog has closed ('closed' fires after any close,
        // including the header bar button and Escape)
        const editor = this._editor;
        editor.connect('closed', () => {
            if (this._editor === editor)
                this._editor = null;
            this._editorPage = null;
            this._restoreShortcuts();
        });

        // CAPTURE phase: this controller sees every key BEFORE any child widget (such as the
        // header bar's close button or the buttons above), so Escape, Backspace and Delete
        // can never be swallowed. 
        ctl.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
        this._editor.add_controller(ctl);
        ctl.connect('key-pressed', this._onKeyPressed.bind(this));
        this._editor.present(this.get_root());
        this._inhibitShortcuts();
    }

    // Ask the compositor to deliver system shortcuts to this window while the dialog is open,
    // so a key combination that GNOME or an extension already uses reaches the key handler
    // instead of being taken by the shell first. Wayland only; failures are harmless.
    _inhibitShortcuts() {
        try {
            const surface = this.get_root()?.get_surface();
            if (!surface || typeof surface.inhibit_system_shortcuts !== 'function')
                return;

            surface.inhibit_system_shortcuts(null);
            this._inhibitedSurface = surface;
        } catch (e) {
            console.error(`Shortcut inhibit failed: ${e}`);
        }
    }

    // Give system shortcuts back to the shell
    _restoreShortcuts() {
        const surface = this._inhibitedSurface;
        if (!surface)
            return;

        this._inhibitedSurface = null;
        try {
            surface.restore_system_shortcuts();
        } catch (e) {
            console.error(`Shortcut restore failed: ${e}`);
        }
    }

    // Safely close the dialog if it exists
    _closeEditor() {
        const editor = this._editor;
        if (editor) {
            // Clear the references first, then close the dialog
            this._editor = null;
            this._editorPage = null;
            editor.close();
        }
    }

    // GTK4 key-pressed handler: (controller, keyval, keycode, state)
    _onKeyPressed(_controller, keyval, keycode, state) {
        // Keep only the modifiers GTK cares about and ignore Caps Lock
        let mask = state & Gtk.accelerator_get_default_mod_mask();
        mask &= ~Gdk.ModifierType.LOCK_MASK;

        // Plain Escape cancels without changing anything
        if (!mask && keyval === Gdk.KEY_Escape) {
            this._closeEditor();
            return Gdk.EVENT_STOP;
        }

        // Unmodified Backspace or Delete clears the shortcut
        if (mask === 0 && (keyval === Gdk.KEY_BackSpace ||
                           keyval === Gdk.KEY_Delete ||
                           keyval === Gdk.KEY_KP_Delete)) {
            this.clearShortcut();
            return Gdk.EVENT_STOP;
        }

        // Because we capture keys first, let plain Tab / Shift+Tab and Enter / Space through
        // so a keyboard user can still move to and press the Cancel and Clear buttons.
        const isNavigationKey = (keyval === Gdk.KEY_Tab || keyval === Gdk.KEY_ISO_Left_Tab) &&
            (mask === 0 || mask === Gdk.ModifierType.SHIFT_MASK);
        const isActivateKey = mask === 0 &&
            (keyval === Gdk.KEY_Return || keyval === Gdk.KEY_KP_Enter || keyval === Gdk.KEY_space);
        if (isNavigationKey || isActivateKey) {
            return Gdk.EVENT_PROPAGATE;
        }

        // Ignore combinations that cannot be used as a global shortcut
        if (!this.isValidBinding(mask, keycode, keyval) || !this.isValidAccel(mask, keyval)) {
            return Gdk.EVENT_STOP;
        }

        // Refuse a combination that something else already uses and keep the dialog open
        const inUse = this._isShortcutInUse(keyval, mask);
        if (inUse) {
            this._announceInEditor(
                _('That key combination is already in use. Press a different one, or choose Cancel to close.'));
            return Gdk.EVENT_STOP;
        }

        this.saveShortcut(keyval, keycode, mask);
        return Gdk.EVENT_STOP;
    }

    // Write the accelerator to the property and GSettings without touching the dialog
    _writeShortcut(accel) {
        this.shortcut = accel;
        this.emit('changed', this.shortcut);
        // An empty list means "disabled"; [''] would be an invalid accelerator string
        this._settings.set_strv(this._key, this.shortcut ? [this.shortcut] : []);
    }

    // Store a newly captured shortcut and close the dialog
    saveShortcut(keyval, keycode, mask) {
        this._writeShortcut(Gtk.accelerator_name_with_keycode(null, keyval, keycode, mask));
        this._closeEditor();
    }

    // Clear the shortcut but leave the dialog open so a new one can be captured right away.
    // Also safe to call when no dialog is open (the header delete button).
    clearShortcut() {
        this._writeShortcut('');

        this._announceInEditor(
            _('Shortcut cleared. Press a new key combination, or choose Cancel to close.'));
    }

    // Show a message in the open dialog and have the screen reader speak it. Changing a
    // label's text does not make Orca speak it, so it is announced explicitly. A short delay
    // lets the key echo finish first so the message is not dropped.
    _announceInEditor(msg) {
        const page = this._editorPage;
        if (!page)
            return;

        page.description = msg;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            if (this._editorPage === page)
                page.announce(msg, Gtk.AccessibleAnnouncementPriority.HIGH);
            return GLib.SOURCE_REMOVE;
        });
    }

    // Gio.Settings objects for the other installed extensions that ship a schema. Extension
    // schemas are not in the default schema source, so each extension's own schemas folder is
    // read directly. Disabled extensions are included because they can be enabled at any time.
    _otherExtensionSettings() {
        const result = [];
        const ownId = this._settings.settings_schema.get_id();
        const defaultSource = Gio.SettingsSchemaSource.get_default();
        const roots = [
            GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-shell', 'extensions']),
            ...GLib.get_system_data_dirs().map(dir =>
                GLib.build_filenamev([dir, 'gnome-shell', 'extensions'])),
        ];

        for (const root of roots) {
            let enumerator;
            try {
                enumerator = Gio.File.new_for_path(root).enumerate_children(
                    'standard::name', Gio.FileQueryInfoFlags.NONE, null);
            } catch (e) {
                continue; // this folder does not exist
            }

            for (let info = enumerator.next_file(null); info; info = enumerator.next_file(null)) {
                const dir = GLib.build_filenamev([root, info.get_name(), 'schemas']);
                if (!GLib.file_test(GLib.build_filenamev([dir, 'gschemas.compiled']),
                    GLib.FileTest.EXISTS))
                    continue;

                try {
                    const source = Gio.SettingsSchemaSource.new_from_directory(dir, defaultSource, false);
                    const [ids] = source.list_schemas(false);
                    for (const id of ids) {
                        if (id === ownId)
                            continue;
                        const schema = source.lookup(id, false);
                        // Relocatable schemas have no fixed path and cannot be read this way
                        if (schema?.get_path())
                            result.push(new Gio.Settings({settings_schema: schema}));
                    }
                } catch (e) {
                    console.error(`Could not read schemas in ${dir}: ${e}`);
                }
            }
            enumerator.close(null);
        }

        return result;
    }

    // True if the key combination is already bound to something else: this extension's other
    // shortcuts, or GNOME's own window manager, shell, media key and custom shortcuts
    _isShortcutInUse(keyval, mask) {
        const target = Gdk.keyval_to_lower(keyval);

        // Compare against one stored accelerator string such as "<Super><Shift>s"
        const matches = value => {
            if (!value)
                return false;
            const [valid, k, m] = Gtk.accelerator_parse(value);
            return valid && Gdk.keyval_to_lower(k) === target && m === mask;
        };

        // Check every string-list key (the shortcut keys) of one Gio.Settings object
        const checkSettings = (settings, skipKey) => {
            const schema = settings.settings_schema;
            for (const key of schema.list_keys()) {
                if (key === skipKey)
                    continue;
                const value = settings.get_value(key);
                if (value.get_type_string() !== 'as')
                    continue;
                if (value.deepUnpack().some(matches))
                    return true;
            }
            return false;
        };

        // Each source is checked on its own so one failure cannot skip the others
        const attempt = (name, fn) => {
            try {
                return fn();
            } catch (e) {
                console.error(`Shortcut conflict check (${name}) failed: ${e}`);
                return false;
            }
        };

        // This extension's other shortcuts (not the one being edited)
        if (attempt('extension', () => checkSettings(this._settings, this._key)))
            return true;

        // Other installed extensions' shortcuts
        const others = attempt('other-extensions-list', () => this._otherExtensionSettings()) || [];
        for (const other of others) {
            if (attempt(`extension ${other.schema_id}`, () => checkSettings(other, null)))
                return true;
        }

        const source = Gio.SettingsSchemaSource.get_default();
        const schemas = [
            'org.gnome.desktop.wm.keybindings',
            'org.gnome.shell.keybindings',
            'org.gnome.mutter.keybindings',
            'org.gnome.mutter.wayland.keybindings',
            'org.gnome.settings-daemon.plugins.media-keys',
        ];
        for (const id of schemas) {
            const found = attempt(id, () => source.lookup(id, true) &&
                checkSettings(new Gio.Settings({schema_id: id}), null));
            if (found)
                return true;
        }

        // User-defined custom shortcuts
        return attempt('custom-keybindings', () => {
            const mediaKeys = 'org.gnome.settings-daemon.plugins.media-keys';
            const customSchema = `${mediaKeys}.custom-keybinding`;
            if (!source.lookup(mediaKeys, true) || !source.lookup(customSchema, true))
                return false;
            const paths = new Gio.Settings({schema_id: mediaKeys}).get_strv('custom-keybindings');
            return paths.some(path =>
                matches(new Gio.Settings({schema_id: customSchema, path}).get_string('binding')));
        });
    }

    // Keys that are never valid as (part of) a shortcut
    keyvalIsForbidden(keyval) {
        return [
            Gdk.KEY_Home,
            Gdk.KEY_Left,
            Gdk.KEY_Up,
            Gdk.KEY_Right,
            Gdk.KEY_Down,
            Gdk.KEY_Page_Up,
            Gdk.KEY_Page_Down,
            Gdk.KEY_End,
            Gdk.KEY_Tab,
            Gdk.KEY_KP_Enter,
            Gdk.KEY_Return,
            Gdk.KEY_Mode_switch
        ].includes(keyval);
    }

    // Same rules GNOME Settings uses: a modifier is required, and Shift alone with a
    // letter, digit or navigation key is not enough
    isValidBinding(mask, keycode, keyval) {
        return !(mask === 0 || (mask === Gdk.ModifierType.SHIFT_MASK && keycode !== 0 &&
                 ((keyval >= Gdk.KEY_a && keyval <= Gdk.KEY_z) ||
                  (keyval >= Gdk.KEY_A && keyval <= Gdk.KEY_Z) ||
                  (keyval >= Gdk.KEY_0 && keyval <= Gdk.KEY_9) ||
                  (keyval === Gdk.KEY_space && mask === 0) || this.keyvalIsForbidden(keyval)))
        );
    }

    // Let GTK confirm the accelerator is valid (Tab with a modifier is allowed as well)
    isValidAccel(mask, keyval) {
        return Gtk.accelerator_valid(keyval, mask) || (keyval === Gdk.KEY_Tab && mask !== 0);
    }
});

export default class ClipboardAnnouncerPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        // Keep the settings object alive for as long as the window exists
        window._settings = settings;

        // Signal handler ids to disconnect when the window closes
        const signalIds = [];

        // A page title and icon are what libadwaita shows in the view switcher / search
        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'preferences-system-symbolic'
        });

        
        // Icon-only button that clears the inspect shortcut; flat style fits a group header
        const deleteInspectButton = new Gtk.Button({
            icon_name: 'edit-delete-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            hexpand: false,
            vexpand: false,
            tooltip_text: _('Delete clipboard inspection shortcut')
        });
        // Icon-only buttons need an explicit accessible label for screen readers
        deleteInspectButton.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [_('Delete clipboard inspection shortcut')]
        );

        const groupShortcut = new Adw.PreferencesGroup({
            title: _('Clipboard Inspection Shortcut'),
            header_suffix: deleteInspectButton
        });

        const inspectShortcutKeyBoard = new ShortcutSettingWidget(
            settings,
            'inspect-shortcut',
            _('Inspect Clipboard Shortcut'),
            _('Press Enter to set or change shortcut')
        );

        // The delete button is only useful while a shortcut is actually set
        const syncDeleteButton = () => {
            deleteInspectButton.visible = inspectShortcutKeyBoard.isAcceleratorSet();
        };
        syncDeleteButton();

        deleteInspectButton.connect('clicked', () => {
            inspectShortcutKeyBoard.resetAccelerator();
            // The button hides itself now, so move focus to the shortcut row instead of
            // letting it fall to nowhere (important for keyboard and screen reader users)
            inspectShortcutKeyBoard.grab_focus();
        });

        // Keep the button in step with changes made elsewhere (dconf, another window)
        signalIds.push(settings.connect('changed::inspect-shortcut', syncDeleteButton));

        groupShortcut.add(inspectShortcutKeyBoard);
        page.add(groupShortcut);

        
        // Maximum number of characters spoken when inspecting text on the clipboard
        const lengthGroup = new Adw.PreferencesGroup({
            title: _('Inspection Character Limit')
        });

        // Spin row for max characters
        const lengthRow = new Adw.SpinRow({
            title: _('Maximum Characters to Announce'),
            subtitle: _('Sets the maximum number of characters spoken when inspecting text clipboard content'),
            numeric: true,
            adjustment: new Gtk.Adjustment({
                lower: 10,
                upper: 500,
                step_increment: 5,
                page_increment: 25
            })
        });

        // Two-way binding: no manual value-changed handler needed
        settings.bind('max-trim-length', lengthRow, 'value', Gio.SettingsBindFlags.DEFAULT);

        lengthGroup.add(lengthRow);
        page.add(lengthGroup);

        //  Voice rate
        const speechGroup = new Adw.PreferencesGroup({
            title: _('Voice Rate Settings')
        });

        const rateRow = new Adw.ActionRow({
            title: _('Voice Rate Adjustment'),
            subtitle: _('Alters the speech rate of the speech dispatcher voice output using up/down arrows or page up/page down')
        });

        // -100 (slowest) to 100 (fastest), the range spd-say accepts; 0 is the default rate
        const adjustment = new Gtk.Adjustment({
            lower: -100,
            upper: 100,
            step_increment: 1,
            page_increment: 5
        });

        const scale = new Gtk.Scale({
            orientation: Gtk.Orientation.HORIZONTAL,
            adjustment,
            digits: 0,
            value_pos: Gtk.PositionType.RIGHT,
            draw_value: true,
            hexpand: true,
            valign: Gtk.Align.CENTER,
            width_request: 200
        });
        // Give the slider a name for screen readers (the row title is not inherited)
        scale.update_property([Gtk.AccessibleProperty.LABEL], [_('Voice rate')]);

        // Two-way binding; GSettings converts between the int key and the double value
        settings.bind('speech-rate', adjustment, 'value', Gio.SettingsBindFlags.DEFAULT);

        rateRow.add_suffix(scale);
        // Clicking or activating the row now focuses the slider
        rateRow.activatable_widget = scale;
        speechGroup.add(rateRow);
        page.add(speechGroup);

        //  Repeated copies 
        if (settings.settings_schema.has_key('announce-repeat-copies')) {
            const repeatGroup = new Adw.PreferencesGroup({
                title: _('Repeated Copies')
            });

            const repeatRow = new Adw.SwitchRow({
                title: _('Announce Repeated Copies'),
                subtitle: _('Announce again when the same content is copied again')
            });

            settings.bind('announce-repeat-copies', repeatRow, 'active', Gio.SettingsBindFlags.DEFAULT);

            repeatGroup.add(repeatRow);
            page.add(repeatGroup);
        }

        // Strict privacy mode
        if (settings.settings_schema.has_key('strict-privacy-mode')) {
            const privacyGroup = new Adw.PreferencesGroup({
                title: _('Privacy Mode')
            });
            
            if (settings.settings_schema.has_key('privacy-shortcut')) {
                // Icon-only button that clears the privacy shortcut; flat style fits a group header
                const deletePrivacyButton = new Gtk.Button({
                    icon_name: 'edit-delete-symbolic',
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat'],
                    hexpand: false,
                    vexpand: false,
                    tooltip_text: _('Delete privacy mode toggle shortcut')
                });
                // Icon-only buttons need an explicit accessible label for screen readers
                deletePrivacyButton.update_property(
                    [Gtk.AccessibleProperty.LABEL],
                    [_('Delete privacy mode toggle shortcut')]
                );

                const privacyShortcutRow = new ShortcutSettingWidget(
                    settings,
                    'privacy-shortcut',
                    _('Toggle Privacy Mode Shortcut'),
                    _('Press Enter to set or change shortcut')
                );

                // The delete button is only useful while a shortcut is actually set
                const syncPrivacyDeleteButton = () => {
                    deletePrivacyButton.visible = privacyShortcutRow.isAcceleratorSet();
                };
                syncPrivacyDeleteButton();

                deletePrivacyButton.connect('clicked', () => {
                    privacyShortcutRow.resetAccelerator();
                    // The button hides itself now, so move focus to the shortcut row instead of
                    // letting it fall to nowhere (important for keyboard and screen reader users)
                    privacyShortcutRow.grab_focus();
                });

                // Keep the button in step with changes made elsewhere (dconf, another window)
                signalIds.push(settings.connect('changed::privacy-shortcut', syncPrivacyDeleteButton));

                privacyGroup.set_header_suffix(deletePrivacyButton);
                privacyGroup.add(privacyShortcutRow);
                
                const privacyRow = new Adw.SwitchRow({
                title: _('Strict Privacy Mode'),
                subtitle: _('Announce that the clipboard contains sensitive information instead of text to prevent against password announcement when using the inspect shortcut')
                });

                settings.bind('strict-privacy-mode', privacyRow, 'active', Gio.SettingsBindFlags.DEFAULT);
                privacyGroup.add(privacyRow);
            }

            page.add(privacyGroup);
        }

        // Disconnect when the window closes so the handlers do not outlive their widgets
        window.connect('close-request', () => {
            signalIds.forEach(id => settings.disconnect(id));
            return false;
        });

        window.add(page);
    }
}

