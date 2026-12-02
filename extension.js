import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension, gettext as _, ngettext } from 'resource:///org/gnome/shell/extensions/extension.js';

// Identical copies closer together than this count as one event (re-ownership noise)
const DUPLICATE_WINDOW_US = 750 * 1000;
// Upper bound on file entries examined (stat'd) per clipboard event; any extra entries are
// still counted and announced as part of the total
const MAX_FILE_LINES = 200;
// Upper bound on lines compared when matching a plain-text clipboard to a file selection
const MAX_KEY_LINES = 5000;
// Give up waiting for slow or stale mounts after this long and announce what is known
const FILE_QUERY_TIMEOUT_MS = 3000;
// How long an announced file selection is remembered for recognising a plain-text echo of it
const FILES_KEY_LIFETIME_US = 5 * 60 * 1000 * 1000;
/* Text that equals the last announced file selection is only treated as that selection being
   converted to plain text if the user has had no keyboard or pointer input for this long.
   A deliberate copy (Ctrl+C, context menu) always happens within a moment of input.
*/
const USER_ACTIVE_WINDOW_MS = 2000;
// Any scheme:// URI, and the subset that is a web link rather than a file location
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const WEB_LINK_RE = /^(https?|ftp):\/\//i;
const DEFAULT_TRIM_LENGTH = 50;
const MAX_TRIM_LENGTH = 1000;

// Fill positional placeholders (%1$s, %2$d, ...) in a translated string. Positional
// placeholders let translators reorder the words of a sentence.
const fmt = (template, ...args) =>
    template.replace(/%(\d+)\$[sd]/g, (match, n) => String(args[n - 1] ?? match));

export default class ClipboardAnnouncerExtension extends Extension {
    enable() {
        this._active = true;

        // Ensure that the timer to silence the first clipboard ownership change in the boot sequence does not get re-triggered by lock screen or wake
        if (ClipboardAnnouncerExtension._hasBooted === undefined) {
            ClipboardAnnouncerExtension._hasBooted = false;
        }

        this._settings = this.getSettings();
        this._clipboard = St.Clipboard.get_default();
        this._selection = global.display.get_selection();

        this._lastClipboardContent = '';
        this._lastEventTime = 0;
        // Canonical key (sorted paths) of the last file selection announced as files
        this._lastFilesKey = '';
        this._lastFilesKeyTime = 0;
        this._summaryTimeoutIds = new Set();
        this._readGeneration = 0;
        this._timeoutId = 0;
        this._startupTimeoutId = 0;

        //Timer to silence the first clipboard ownership change not triggered by user action during the boot / login sequence
        if (!ClipboardAnnouncerExtension._hasBooted) {
            this._startupTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10000, () => {
                this._startupTimeoutId = 0;
                ClipboardAnnouncerExtension._hasBooted = true;
                return GLib.SOURCE_REMOVE;
            });
        }

        this._cancellable = new Gio.Cancellable();

        /* Register custom keyboard shortcut to inspect current clipboard contents on demand.
         Limited to normal, overview and popup modes, not ActionMode.ALL, which also covers
         the lock screen and would let anyone at a locked machine have the clipboard read aloud.
         A missing schema key would abort the whole shell, so check for it first.
        */
        if (this._settings.settings_schema?.has_key('inspect-shortcut')) {
            Main.wm.addKeybinding(
                'inspect-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP,
                () => this._inspectClipboard()
            );
            this._hasInspectKeybinding = true;
        } else {
            console.error("ClipboardAnnouncer: Setting 'inspect-shortcut' not found, inspect shortcut disabled");
            this._hasInspectKeybinding = false;
        }

        // Register custom keyboard shortcut to toggle strict privacy mode on demand.
        if (this._settings.settings_schema?.has_key('privacy-shortcut')) {
            Main.wm.addKeybinding(
                'privacy-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP,
                () => this._toggleStrictPrivacy()
            );
            this._hasPrivacyKeybinding = true;
        } else {
            this._hasPrivacyKeybinding = false;
        }

        // Listen for selection owner changes (monitor clipboard update events)
        this._selectionOwnerId = this._selection.connect('owner-changed', (selection, type, _owner) => {
            if (!this._active) return;

            /* To find an unknown clipboard actor that keeps taking over the clipboard,
             uncomment the lines below and watch journalctl when it happens:
            */ 
             //if (type === Meta.SelectionType.SELECTION_CLIPBOARD) {
             //    const mt = this._selection.get_mimetypes(type) || [];
             //    console.log(`ClipboardAnnouncer: owner-changed owner=${_owner} mimes=${mt.join(',')}`);
             //}

            if (type !== Meta.SelectionType.SELECTION_CLIPBOARD) return;
            if (!ClipboardAnnouncerExtension._hasBooted) return;

            this._queueClipboardChange();
        });
    }

    disable() {
        this._active = false;
        this._readGeneration++;

        // Cancel pending asynchronous operations
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        // Disconnect display selection signals
        if (this._selectionOwnerId && this._selection) {
            this._selection.disconnect(this._selectionOwnerId);
            this._selectionOwnerId = 0;
        }

        // Clear active timeout loops
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }

        if (this._startupTimeoutId) {
            GLib.source_remove(this._startupTimeoutId);
            this._startupTimeoutId = 0;
        }
        
        // Cleanup the _startupTimeoutID if it is still running and the extension is disabled
        if (this._startupTimeoutId) {
            GLib.source_remove(this._startupTimeoutId);
            this._startupTimeoutId = 0;
            ClipboardAnnouncerExtension._hasBooted = undefined;
        }   

        // Stop any file-query timeouts that are still waiting
        if (this._summaryTimeoutIds) {
            for (const id of this._summaryTimeoutIds)
                GLib.source_remove(id);
            this._summaryTimeoutIds.clear();
        }

        // Remove shortcut keybinding mappings
        if (this._hasInspectKeybinding) {
            Main.wm.removeKeybinding('inspect-shortcut');
            this._hasInspectKeybinding = false;
        }

        if (this._hasPrivacyKeybinding) {
            Main.wm.removeKeybinding('privacy-shortcut');
            this._hasPrivacyKeybinding = false;
        }

        this._settings = null;
        this._clipboard = null;
        this._selection = null;
    }

    // True while the read that started with this generation number is still the newest one
    _isCurrent(generation) {
        return this._active && generation === this._readGeneration;
    }

    // Debounce clipboard updates to prevent duplicate or rapid-fire trigger signals
    _queueClipboardChange() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
        }

        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._timeoutId = 0;

            if (!this._active) return GLib.SOURCE_REMOVE;

            try {
                this._handleClipboardChange();
            } catch (e) {
                console.error(`ClipboardAnnouncer: Error handling clipboard change: ${e.message}`);
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    //Check clipboard contents for different mimetypes: files, images, text, and binary fallback
    _checkMimeCategory(callback) {
        let mimetypes = [];
        try {
            mimetypes = this._selection.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD) || [];
        } catch (e) {
            console.error(`ClipboardAnnouncer: Failed to get mimetypes: ${e.message}`);
        }

        if (mimetypes.length === 0) {
            callback('empty');
            return;
        }

        // File copies are recognised by type here. Clipboards that were converted to plain text
        // later on are handled separately by _summarizeTextAsFiles().
        const hasFiles = mimetypes.some(m => m === 'text/uri-list' || m === 'x-special/gnome-copied-files');
        if (hasFiles) {
            callback('files');
            return;
        }

        const hasImage = mimetypes.some(m => typeof m === 'string' && m.startsWith('image/'));
        if (hasImage) {
            callback('image');
            return;
        }

        const hasText = mimetypes.some(m => {
            if (typeof m !== 'string') return false;
            return m.startsWith('text/') ||
                   m === 'UTF8_STRING' ||
                   m === 'STRING' ||
                   m === 'TEXT';
        });

        if (hasText) {
            callback('text');
            return;
        }

        callback('binary');
    }

    // Read the list of copied files. Tries text/uri-list, then
    // x-special/gnome-copied-files, then plain text. Calls back with a string or null.
    _readFileListText(generation, callback) {
        const tryMimes = (mimes) => {
            // Stop early if disabled or a newer clipboard event has superseded this read
            if (!this._clipboard || !this._isCurrent(generation)) return;

            if (mimes.length === 0) {
                this._clipboard.get_text(St.ClipboardType.CLIPBOARD, (_clipboard, text) => {
                    callback(text && text.trim().length > 0 ? text : null);
                });
                return;
            }

            const [mime, ...rest] = mimes;
            this._clipboard.get_content(St.ClipboardType.CLIPBOARD, mime, (_clipboard, bytes) => {
                let text = null;
                try {
                    const data = bytes ? bytes.get_data() : null;
                    if (data && data.length > 0)
                        text = new TextDecoder().decode(data);
                } catch (e) {
                    console.error(`ClipboardAnnouncer: Failed to read ${mime}: ${e.message}`);
                }

                if (text && mime === 'x-special/gnome-copied-files') {
                    // First line is the operation ("copy" or "cut"), the rest are URIs
                    const lines = text.split(/\r?\n/);
                    if (lines.length > 0 && /^(copy|cut)$/i.test(lines[0].trim()))
                        text = lines.slice(1).join('\n');
                }

                if (text && text.trim().length > 0)
                    callback(text);
                else
                    tryMimes(rest);
            });
        };

        tryMimes(['text/uri-list', 'x-special/gnome-copied-files']);
    }

    /* Count files and folders asynchronously so slow or stale mounts cannot freeze the shell.
       Calls back exactly once with:
       { fileCount, folderCount, lastSingleName, overflow, timedOut, total }
       total     every local file entry in the list
       overflow  entries beyond MAX_FILE_LINES that were counted but not examined
       timedOut  true if some queries were still pending after FILE_QUERY_TIMEOUT_MS
     */  
    _summarizeFiles(text, callback) {
        // File entries are absolute paths or URIs of any file-like scheme (file://, smb://,
        // mtp://, ...). Comments and web links are not file entries.
        const entries = text.split(/\r?\n/)
            .map(l => l.trim())
            .filter(l => this._isFileEntry(l));

        const uris = [];
        for (const line of entries.slice(0, MAX_FILE_LINES)) {
            if (line.startsWith('/')) {
                try {
                    uris.push(GLib.filename_to_uri(line, null));
                } catch (e) {
                    uris.push(`file://${line}`);
                }
            } else {
                uris.push(line);
            }
        }

        const result = {
            fileCount: 0,
            folderCount: 0,
            lastSingleName: '',
            overflow: entries.length - uris.length,
            timedOut: false,
            total: entries.length
        };

        if (uris.length === 0) {
            callback(result);
            return;
        }

        let pending = uris.length;
        let finished = false;
        let timeoutId = 0;

        const finish = () => {
            if (finished) return;
            finished = true;
            // disable() may already have removed the timeout; only remove it if still tracked
            if (timeoutId) {
                if (this._summaryTimeoutIds?.delete(timeoutId))
                    GLib.source_remove(timeoutId);
                timeoutId = 0;
            }
            callback(result);
        };

        // A hung mount must not silence the announcement: report what is known after a while
        timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FILE_QUERY_TIMEOUT_MS, () => {
            this._summaryTimeoutIds?.delete(timeoutId);
            timeoutId = 0;
            result.timedOut = true;
            finish();
            return GLib.SOURCE_REMOVE;
        });
        this._summaryTimeoutIds?.add(timeoutId);

        const done = () => {
            pending--;
            if (pending === 0)
                finish();
        };

        for (const uri of uris) {
            try {
                const file = Gio.File.new_for_uri(uri);
                file.query_info_async(
                    'standard::type,standard::display-name',
                    Gio.FileQueryInfoFlags.NONE,
                    GLib.PRIORITY_DEFAULT,
                    this._cancellable,
                    (f, res) => {
                        try {
                            const info = f.query_info_finish(res);
                            const name = info.get_display_name() || f.get_basename();
                            if (info.get_file_type() === Gio.FileType.DIRECTORY)
                                result.folderCount++;
                            else
                                result.fileCount++;
                            result.lastSingleName = name;
                        } catch (e) {
                            // Missing files and cancellation are expected; report anything else
                            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) &&
                                !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                                console.error(`ClipboardAnnouncer: Failed to query file ${uri}: ${e.message}`);
                            }
                        }
                        done();
                    }
                );
            } catch (e) {
                console.error(`ClipboardAnnouncer: Failed to start file query for ${uri}: ${e.message}`);
                done();
            }
        }
    }

    // True for an absolute path or a non-web URI such as file://, smb:// or mtp://
    _isFileEntry(line) {
        return line.startsWith('/') || (URI_SCHEME_RE.test(line) && !WEB_LINK_RE.test(line));
    }

    // True if the list is made only of web links (some apps offer copied links as text/uri-list),
    // ignoring blank lines and # comments. Those are text, not files.
    _isWebLinkList(text) {
        const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('#'));
        return lines.length > 0 && lines.every(l => WEB_LINK_RE.test(l));
    }

    /* Some clipboards start as a file copy (text/uri-list) and, after a while, are re-offered
       as plain text holding just the paths (for example when a clipboard manager or the
       file manager hands the clipboard over). This summarizes such text as files, but only
       when EVERY line is an absolute path or file:// URI and every one of them exists.
       Callers only use it for text that matches the selection last announced as files
       (see _lastFilesKey), so a path the user deliberately copies as text stays plain text.
       All disk checks are asynchronous. Calls back with a summary object, or null.
     */  
    _summarizeTextAsFiles(text, callback) {
        const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);

        // Cheap pre-checks first: nothing touches the disk unless every line looks like a path
        if (lines.length === 0 || lines.length > MAX_KEY_LINES ||
            !lines.every(l => this._isFileEntry(l))) {
            callback(null);
            return;
        }

        this._summarizeFiles(text, (result) => {
            // A timed-out check cannot confirm the files still exist, so do not trust it
            if (result.timedOut) {
                callback(null);
                return;
            }

            // Entries beyond the examined limit count as present
            const found = result.fileCount + result.folderCount + result.overflow;
            callback(found === lines.length ? result : null);
        });
    }

    // Milliseconds since the last keyboard or pointer input, or null if it cannot be read
    _getIdleTimeMs() {
        try {
            return Number(global.backend.get_core_idle_monitor().get_idletime());
        } catch (e) {
            console.error(`ClipboardAnnouncer: Failed to read idle time: ${e.message}`);
            return null;
        }
    }

    // True if the user did something very recently, so a clipboard change is a deliberate
    // copy. If the idle time cannot be read, assume it was deliberate.
    _userWasActiveRecently() {
        const idleMs = this._getIdleTimeMs();
        return idleMs === null || idleMs < USER_ACTIVE_WINDOW_MS;
    }

    // Canonical form of a file selection: sorted, decoded paths without trailing slashes.
    // A text/uri-list copy and the plain-text version of the same files give the same key.
    _fileKeyFromText(text) {
        const paths = [];
        const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
        // Too many entries to compare cheaply: treat as not matchable
        if (lines.length > MAX_KEY_LINES)
            return '';
        for (const line of lines) {
            let path = null;
            try {
                if (line.startsWith('file://'))
                    path = Gio.File.new_for_uri(line).get_path();
                else if (line.startsWith('/'))
                    path = line;
                else if (this._isFileEntry(line))
                    path = line; // non-local URI (smb://, mtp://, ...): compare as written
            } catch (e) {
                console.error(`ClipboardAnnouncer: Failed to normalise ${line}: ${e.message}`);
            }
            if (path)
                paths.push(path.replace(/\/+$/, '') || '/');
        }
        return paths.sort().join('\n');
    }

    // Remember the file selection that was just announced, so a later plain-text version of
    // the same files is recognised as the same selection
    _rememberFilesKey(key) {
        this._lastFilesKey = key;
        this._lastFilesKeyTime = key ? GLib.get_monotonic_time() : 0;
    }

    // True if text is exactly the file selection announced within FILES_KEY_LIFETIME_US
    _matchesLastFiles(text) {
        if (!this._lastFilesKey)
            return false;

        if (GLib.get_monotonic_time() - this._lastFilesKeyTime > FILES_KEY_LIFETIME_US) {
            this._lastFilesKey = '';
            this._lastFilesKeyTime = 0;
            return false;
        }

        return this._fileKeyFromText(text) === this._lastFilesKey;
    }

    // Build the spoken sentence for a file summary (empty string when nothing was found)
    _buildFileAnnouncement(result, isInspection) {
        const { fileCount, folderCount, lastSingleName, overflow = 0, timedOut = false, total = 0 } = result;

        // Some examined entries could not be queried (deleted, no permission, ...)
        const unresolved = (fileCount + folderCount) < (total - overflow);

        // Wrap a counted phrase such as "3 files" in the full spoken sentence
        const sentence = (phrase) => isInspection
            ? fmt(_('Clipboard contains %1$s'), phrase)
            : fmt(_('%1$s added to clipboard'), phrase);
        const filesPhrase = () => fmt(ngettext('%1$d file', '%1$d files', fileCount), fileCount);
        const foldersPhrase = () => fmt(ngettext('%1$d folder', '%1$d folders', folderCount), folderCount);

        // The files/folders breakdown is incomplete (very large copy, a slow mount or entries
        // that could not be read), so give the total without claiming what kinds of items they are
        if ((overflow > 0 || timedOut || unresolved) && total > 0)
            return sentence(fmt(ngettext('%1$d item', '%1$d items', total), total));

        if (fileCount === 1 && folderCount === 0) {
            return fmt(isInspection ? _('Clipboard contains file %1$s') : _('File %1$s added to clipboard'), lastSingleName);
        } else if (folderCount === 1 && fileCount === 0) {
            return fmt(isInspection ? _('Clipboard contains folder %1$s') : _('Folder %1$s added to clipboard'), lastSingleName);
        } else if (fileCount > 0 && folderCount > 0) {
            return sentence(fmt(_('%1$s and %2$s'), filesPhrase(), foldersPhrase()));
        } else if (fileCount > 1) {
            return sentence(filesPhrase());
        } else if (folderCount > 1) {
            return sentence(foldersPhrase());
        }

        return '';
    }

    // Read an integer setting safely. GSettings aborts the whole shell (uncatchable) when a
    // key is missing from the schema, so check has_key() first, then clamp to [min, max].
    _getIntSetting(key, fallback, min, max) {
        let value = fallback;
        try {
            const schema = this._settings?.settings_schema;
            if (schema && schema.has_key(key))
                value = this._settings.get_int(key);
            else
                console.error(`ClipboardAnnouncer: Setting '${key}' not found, using ${fallback}`);
        } catch (e) {
            console.error(`ClipboardAnnouncer: Failed to read ${key}, using ${fallback}: ${e.message}`);
        }
        return Math.max(min, Math.min(max, value));
    }

    // Trim clipboard text to the user-configured maximum for the inspection shortcut
    _trimForInspection(trimmed) {
        // 0 or negative would produce an empty message, so the minimum is 1
        const maxChars = this._getIntSetting('max-trim-length', DEFAULT_TRIM_LENGTH, 1, MAX_TRIM_LENGTH);

        // trimEnd(): a cut that lands after whitespace should not leave a trailing space
        return trimmed.length > maxChars ? trimmed.substring(0, maxChars).trimEnd() : trimmed;
    }

    // Whether identical consecutive copies should be announced again.
    _repeatAnnouncementsEnabled() {
        try {
            const schema = this._settings?.settings_schema;
            if (schema && schema.has_key('announce-repeat-copies'))
                return this._settings.get_boolean('announce-repeat-copies');
        } catch (e) {
            console.error(`ClipboardAnnouncer: Failed to read announce-repeat-copies: ${e.message}`);
        }
        return true;
    }

    // Whether strict privacy mode is active (inspection does not read the clipboard text aloud).
    // Defaults to false.
    _strictPrivacyEnabled() {
        try {
            const schema = this._settings?.settings_schema;
            if (schema && schema.has_key('strict-privacy-mode'))
                return this._settings.get_boolean('strict-privacy-mode');
        } catch (e) {
            console.error(`ClipboardAnnouncer: Failed to read strict-privacy-mode: ${e.message}`);
        }
        return false;
    }

    /* What to say for text found on the clipboard during inspection: the text itself, or a generic
       notice in strict privacy mode (meant for passwords and other sensitive information).
       To announce the character count instead, uncomment the count lines below and comment out
       the generic return.
    */
    _describeTextForInspection(text) {
        const trimmed = text.trim();

        if (this._strictPrivacyEnabled()) {
            // To announce the character count instead, remove the leading // from the next four
            // lines and comment out the generic return below.
            // const count = trimmed.length;
            // return count === 1
            //     ? 'Clipboard contains 1 character of text'
            //     : `Clipboard contains ${count} characters of text`;
            return _('Clipboard contains sensitive information');
        }

        return this._trimForInspection(trimmed);
    }

    // Toggle strict privacy mode via the keyboard shortcut and speak confirmation
    _toggleStrictPrivacy() {
        if (!this._active || !this._settings) return;

        const schema = this._settings.settings_schema;
        if (!schema || !schema.has_key('strict-privacy-mode')) return;

        const next = !this._strictPrivacyEnabled();
        this._settings.set_boolean('strict-privacy-mode', next);
        this._speakFeedback(next ? _('Strict privacy mode on') : _('Strict privacy mode off'));
    }

    /* True if this content should be silently ignored as a duplicate event.
       Strict mode (setting = false): any identical content is a duplicate (old behavior).
       Default mode: only identical content arriving within DUPLICATE_WINDOW_US of the
       previous event is a duplicate, so a deliberate second copy is announced again.
    */  
    _isDuplicate(content) {
        const now = GLib.get_monotonic_time();
        const strict = !this._repeatAnnouncementsEnabled();
        const isDuplicate = content === this._lastClipboardContent &&
            (strict || (now - this._lastEventTime) < DUPLICATE_WINDOW_US);

        this._lastClipboardContent = content;
        // Sliding window: a burst of re-ownership events stays suppressed as a whole
        this._lastEventTime = now;
        return isDuplicate;
    }

    //Handles the clipboard ownership change by mimetype categories
    _handleClipboardChange() {
        if (!this._active || !this._clipboard || !this._cancellable) return;

        const generation = ++this._readGeneration;

        this._checkMimeCategory((category) => {
            if (!this._isCurrent(generation)) return;

            if (category === 'empty') {
                this._lastClipboardContent = '';
                this._lastFilesKey = '';
                return;
            }

            if (category === 'image') {
                this._lastClipboardContent = '';
                this._lastFilesKey = '';
                this._speakFeedback(_('Image added to clipboard'));
                return;
            }

            if (category === 'binary') {
                this._lastClipboardContent = '';
                this._lastFilesKey = '';
                this._speakFeedback(_('Unknown binary added to clipboard'));
                return;
            }

            if (category === 'files') {
                this._readFileListText(generation, (text) => {
                    if (!this._isCurrent(generation)) return;

                    // Could not read the list at all: still tell the user something was copied
                    if (!text) {
                        this._speakFeedback(_('Files added to clipboard'));
                        return;
                    }

                    // Copied web links offered as a URI list are text, not files
                    if (this._isWebLinkList(text)) {
                        this._rememberFilesKey('');
                        if (this._isDuplicate(text)) return;
                        this._speakFeedback(_('Text added to clipboard'));
                        return;
                    }

                    if (this._isDuplicate(text)) return;

                    // Remember what was announced so a later plain-text version of the
                    // same files is recognised as the same selection
                    this._rememberFilesKey(this._fileKeyFromText(text));

                    this._summarizeFiles(text, (result) => {
                        if (!this._isCurrent(generation)) return;
                        this._speakFeedback(this._buildFileAnnouncement(result, false) || _('Files added to clipboard'));
                    });
                });
                return;
            }

            // category === 'text'
            this._clipboard.get_text(St.ClipboardType.CLIPBOARD, (_clipboard, text) => {
                if (!this._isCurrent(generation)) return;

                if (!text || text.trim() === '') return;
                if (this._isDuplicate(text)) return;

                /* Plain text that is exactly the selection we already announced as files may be
                   the same clipboard re-offered as text (the files were converted). That only
                   counts when the user is idle: if they just pressed a key or clicked, they
                   copied this text on purpose (for example typed a folder path in an editor and
                   copied it), so it is announced as text and remembered as text.
                */  
                if (this._matchesLastFiles(text)) {
                    // An echo right after the file copy cannot be a deliberate second copy,
                    // whether or not the user is active; a later one is judged by idle time
                    const justAnnounced =
                        GLib.get_monotonic_time() - this._lastFilesKeyTime < DUPLICATE_WINDOW_US;
                    if (justAnnounced || !this._userWasActiveRecently())
                        return;
                }

                this._lastFilesKey = '';
                this._speakFeedback(_('Text added to clipboard'));
            });
        });
    }

    //Handles clipboard inspection via the keyboard shortcut
    _inspectClipboard() {
        if (!this._active || !this._clipboard) return;

        const generation = ++this._readGeneration;

        this._checkMimeCategory((category) => {
            if (!this._isCurrent(generation)) return;

            if (category === 'empty') {
                this._speakFeedback(_('Clipboard is empty'));
                return;
            }

            if (category === 'image') {
                this._speakFeedback(_('Clipboard contains image'));
                return;
            }

            if (category === 'binary') {
                this._speakFeedback(_('Clipboard contains unknown binary data'));
                return;
            }

            if (category === 'files') {
                this._readFileListText(generation, (text) => {
                    if (!this._isCurrent(generation)) return;

                    if (!text) {
                        this._speakFeedback(_('Clipboard contains files'));
                        return;
                    }

                    // Copied web links offered as a URI list are text, not files
                    if (this._isWebLinkList(text)) {
                        this._speakFeedback(this._describeTextForInspection(text), 'all');
                        return;
                    }

                    this._summarizeFiles(text, (result) => {
                        if (!this._isCurrent(generation)) return;
                        this._speakFeedback(this._buildFileAnnouncement(result, true) || _('Clipboard contains files'));
                    });
                });
                return;
            }

            // category === 'text'
            this._clipboard.get_text(St.ClipboardType.CLIPBOARD, (_clipboard, text) => {
                if (!this._isCurrent(generation)) return;

                if (!text || text.trim() === '') {
                    this._speakFeedback(_('Clipboard is empty'));
                    return;
                }

                /* Text that is exactly the files last announced (the clipboard was converted to
                   plain text) is described as files. File names are not secrets, and strict
                   privacy mode exists to keep passwords from being read aloud, so it does not
                   apply to them.
                */
                if (this._matchesLastFiles(text)) {
                    this._summarizeTextAsFiles(text, (result) => {
                        if (!this._isCurrent(generation)) return;

                        // Files since moved or deleted: treat it as ordinary text
                        if (result)
                            this._speakFeedback(this._buildFileAnnouncement(result, true) || _('Clipboard contains files'));
                        else
                            this._speakFeedback(this._describeTextForInspection(text), 'all');
                    });
                    return;
                }

                // Any other text is read out, or only counted in strict privacy mode
                this._speakFeedback(this._describeTextForInspection(text), 'all');
            });
        });
    }

    /* Send speech feedback strings to Speech Dispatcher using user-configured speech rate
       punctuation: optional spd-say punctuation mode ('none', 'some' or 'all'); when omitted,
       Speech Dispatcher's own default applies
    */
    _speakFeedback(message, punctuation = null) {
        if (!this._active || !this._settings) return;
        if (!message || message.trim().length === 0) return;

        // spd-say accepts -100..100; clamp so an out-of-range setting cannot break speech
        const rate = this._getIntSetting('speech-rate', 50, -100, 100).toString();

        try {
            let proc = new Gio.Subprocess({
                //  '--' ends option parsing, so a message starting with '-' is read aloud
                argv: ['spd-say', '-P', 'notification', '-r', rate,
                    ...(punctuation ? ['-m', punctuation] : []),
                    '--', message],
                flags: Gio.SubprocessFlags.NONE,
            });
            proc.init(null);
            proc.wait_async(null, (p, res) => {
                try {
                    p.wait_finish(res);
                } catch (e) {
                    console.error(`ClipboardAnnouncer: spd-say wait failed: ${e.message}`);
                }
            });
        } catch (e) {
            console.error(`ClipboardAnnouncer: Failed to call Speech Dispatcher: ${e.message}`);
        }
    }
}

