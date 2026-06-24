/**
 * OSIP Common Frontend Utilities
 *
 * Provides four exports:
 *
 *   OsipWS          — WebSocket lifecycle manager, port selector, status indicator
 *   OsipLogExplorer — CSV file browser panel (/logs API)
 *   osipTakeScreenshot(element?, prefix?) — capture + download PNG to the client
 *   osipSaveScreenshotToServer(element?, apiPath?) — capture + upload PNG to the
 *       server's logs/ folder (POST /logs/screenshot; requires logs_dir to be
 *       configured on create_instrument_app())
 *
 * Include in instrument pages:
 *   <link rel="stylesheet" href="/common_static/common.css">
 *   <script src="/common_static/common.js"></script>
 *
 * For screenshots, also include html2canvas before this file:
 *   <script src="...html2canvas.min.js"></script>
 */

// ===========================================================================
// OsipWS — WebSocket client with auto-reconnect, port selector, status dot
// ===========================================================================

class OsipWS {
    /**
     * @param {object}   opts
     * @param {function} opts.onMessage          Called with every parsed message object.
     * @param {function} [opts.onConnected]      Called when the WebSocket opens.
     * @param {function} [opts.onDisconnected]   Called when the WebSocket closes.
     * @param {function} [opts.onPortList]       Called with the port_list string array.
     * @param {string}   [opts.wsPath="/ws"]     WebSocket URL path.
     * @param {number}   [opts.reconnectMs=2000] Reconnect delay in milliseconds.
     */
    constructor(opts) {
        this._onMessage      = opts.onMessage      || (() => {});
        this._onConnected    = opts.onConnected    || (() => {});
        this._onDisconnected = opts.onDisconnected || (() => {});
        this._onPortList     = opts.onPortList     || (() => {});
        this._wsPath         = opts.wsPath         || '/ws';
        this._reconnectMs    = opts.reconnectMs    !== undefined ? opts.reconnectMs : 2000;

        this._ws              = null;
        this._reconnectTimer  = null;
        this._destroyed       = false;
        this._connected       = false;   // instrument-side connected (not WS state)

        // DOM references created by renderPortSelector
        this._portSelect  = null;
        this._connBtn     = null;
        this._statusDot   = null;
        this._statusLabel = null;
        this._screenshotBtn = null;
        this._screenshotTarget = null;
        this._screenshotPrefix = 'screenshot';

        this._connect();
    }

    // -----------------------------------------------------------------------
    // Send
    // -----------------------------------------------------------------------

    /** Send a message object (serialised to JSON). No-op if WS is not open. */
    send(msg) {
        if (this._ws && this._ws.readyState === WebSocket.OPEN) {
            this._ws.send(JSON.stringify(msg));
        }
    }

    // -----------------------------------------------------------------------
    // Port selector rendering
    // -----------------------------------------------------------------------

    /**
     * Inject the connection bar into `container`.
     *
     * @param {HTMLElement} container   Where to render the bar.
     * @param {object}      [opts]
     * @param {HTMLElement} [opts.screenshotTarget]  Element to capture (default: document.body).
     * @param {string}      [opts.screenshotPrefix]  Filename prefix for screenshots.
     * @param {boolean}     [opts.showScreenshotButton=true]    Set false to omit the button entirely
     *                                                           (e.g. instrument provides its own elsewhere).
     * @param {boolean}     [opts.saveScreenshotsToServer=false] If true, the button uploads to
     *                                                           opts.screenshotApiPath instead of
     *                                                           downloading to the client.
     * @param {string}      [opts.screenshotApiPath='/logs/screenshot'] Endpoint used when
     *                                                           saveScreenshotsToServer is true.
     * @param {function}    [opts.onConnect]    Called with port string when Connect clicked.
     * @param {function}    [opts.onDisconnect] Called when Disconnect clicked.
     */
    renderPortSelector(container, opts = {}) {
        this._screenshotTarget = opts.screenshotTarget || null;
        this._screenshotPrefix = opts.screenshotPrefix || 'screenshot';
        this._saveScreenshotsToServer = !!opts.saveScreenshotsToServer;
        this._screenshotApiPath = opts.screenshotApiPath || '/logs/screenshot';

        const bar = document.createElement('div');
        bar.className = 'osip-conn-bar';

        // Port select
        const sel = document.createElement('select');
        sel.className = 'osip-port-select';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = '— select port —';
        sel.appendChild(placeholder);
        this._portSelect = sel;

        // Connect / Disconnect button
        const btn = document.createElement('button');
        btn.className = 'osip-conn-btn';
        btn.textContent = 'Connect';
        btn.addEventListener('click', () => {
            if (this._connected) {
                this.send({ type: 'disconnect' });
                if (opts.onDisconnect) opts.onDisconnect();
            } else {
                const port = sel.value;
                if (!port) return;
                this.send({ type: 'select_port', port });
                if (opts.onConnect) opts.onConnect(port);
            }
        });
        this._connBtn = btn;

        // Status dot
        const dot = document.createElement('span');
        dot.className = 'osip-status-dot';
        this._statusDot = dot;

        // Status label
        const label = document.createElement('span');
        label.className = 'osip-status-label';
        label.textContent = 'Disconnected';
        this._statusLabel = label;

        bar.appendChild(sel);
        bar.appendChild(btn);
        bar.appendChild(dot);
        bar.appendChild(label);

        // Screenshot button (only shown when html2canvas is available or will be loaded)
        if (opts.showScreenshotButton !== false) {
            const ssBtn = document.createElement('button');
            ssBtn.className = 'osip-screenshot-btn';
            ssBtn.title = 'Take screenshot';
            ssBtn.textContent = '📷';
            ssBtn.style.display = 'none';   // hidden until html2canvas confirmed present
            ssBtn.addEventListener('click', () => {
                const target = this._screenshotTarget || document.body;
                if (this._saveScreenshotsToServer) {
                    osipSaveScreenshotToServer(target, this._screenshotApiPath);
                } else {
                    osipTakeScreenshot(target, this._screenshotPrefix);
                }
            });
            this._screenshotBtn = ssBtn;
            bar.appendChild(ssBtn);

            // Show screenshot button if html2canvas is already loaded
            this._checkHtml2canvas();
            // Also try after a short delay in case it loads slightly later
            setTimeout(() => this._checkHtml2canvas(), 500);
        }

        container.appendChild(bar);
    }

    _checkHtml2canvas() {
        if (typeof html2canvas === 'function' && this._screenshotBtn) {
            this._screenshotBtn.style.display = '';
        }
    }

    // -----------------------------------------------------------------------
    // Status update
    // -----------------------------------------------------------------------

    /**
     * Update the connection status indicator.
     * @param {boolean}     connected
     * @param {string|null} port
     */
    updateConnectionStatus(connected, port) {
        this._connected = connected;

        if (this._statusDot) {
            this._statusDot.classList.toggle('connected', connected);
        }
        if (this._statusLabel) {
            this._statusLabel.textContent = connected
                ? (port ? `Connected: ${port}` : 'Connected')
                : 'Disconnected';
            this._statusLabel.classList.toggle('connected', connected);
        }
        if (this._connBtn) {
            this._connBtn.textContent = connected ? 'Disconnect' : 'Connect';
            this._connBtn.classList.toggle('connected', connected);
        }
        // Keep the port dropdown in sync with the actual connection — covers
        // the case where the server auto-connected at startup (e.g. via the
        // -location CLI flag) before the user ever touched the selector.
        this._connectedPort = connected ? (port || null) : null;
        this._syncPortSelectValue();
    }

    /**
     * Select the dropdown option matching `this._connectedPort`, adding a
     * fallback option if the port list (which holds descriptive strings like
     * "COM3: USB Serial Device [SN]") doesn't contain a matching entry yet.
     * Bare device-name comparison is used since `state.port` only ever
     * carries the bare device name (e.g. "COM3"), not the full description.
     */
    _syncPortSelectValue() {
        const sel = this._portSelect;
        const port = this._connectedPort;
        if (!sel || !port) return;

        const match = [...sel.options].find(
            (o) => o.value === port || o.value.split(':')[0].trim() === port
        );
        if (match) {
            sel.value = match.value;
            return;
        }
        const opt = document.createElement('option');
        opt.value = port;
        opt.textContent = port;
        sel.appendChild(opt);
        sel.value = port;
    }

    // -----------------------------------------------------------------------
    // Destroy
    // -----------------------------------------------------------------------

    /** Close the WebSocket without scheduling a reconnect. */
    destroy() {
        this._destroyed = true;
        clearTimeout(this._reconnectTimer);
        if (this._ws) {
            this._ws.close();
            this._ws = null;
        }
    }

    // -----------------------------------------------------------------------
    // Internal — WebSocket lifecycle
    // -----------------------------------------------------------------------

    _connect() {
        if (this._destroyed) return;
        const proto = location.protocol === 'https:' ? 'wss' : 'ws';
        const url = `${proto}://${location.host}${this._wsPath}`;
        try {
            this._ws = new WebSocket(url);
        } catch (e) {
            this._scheduleReconnect();
            return;
        }

        this._ws.onopen = () => {
            clearTimeout(this._reconnectTimer);
            this._onConnected();
        };

        this._ws.onmessage = (ev) => {
            let msg;
            try { msg = JSON.parse(ev.data); } catch { return; }

            // Built-in: populate port dropdown
            if (msg.type === 'ports' && this._portSelect) {
                this._populatePortSelect(msg.port_list || []);
                this._onPortList(msg.port_list || []);
                return;
            }

            // Built-in: update status indicator
            if (msg.type === 'state') {
                this.updateConnectionStatus(!!msg.connected, msg.port || null);
                this._checkHtml2canvas();
            }

            this._onMessage(msg);
        };

        this._ws.onclose = () => {
            this._onDisconnected();
            this.updateConnectionStatus(false, null);
            this._scheduleReconnect();
        };

        this._ws.onerror = () => {
            this._ws.close();
        };
    }

    _scheduleReconnect() {
        if (this._destroyed) return;
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = setTimeout(() => this._connect(), this._reconnectMs);
    }

    _populatePortSelect(ports) {
        if (!this._portSelect) return;
        const current = this._portSelect.value;
        // Remove all but placeholder
        while (this._portSelect.options.length > 1) {
            this._portSelect.remove(1);
        }
        for (const p of ports) {
            const opt = document.createElement('option');
            opt.value = p;
            opt.textContent = p;
            this._portSelect.appendChild(opt);
        }
        if (this._connectedPort) {
            // The active connection always wins over whatever was selected
            // before this rebuild — otherwise a connected-but-not-yet-matched
            // selection gets silently reset to the placeholder.
            this._syncPortSelectValue();
        } else if (current && [...this._portSelect.options].some(o => o.value === current)) {
            // Restore previous selection if still present
            this._portSelect.value = current;
        }
    }
}


// ===========================================================================
// OsipLogExplorer — file browser panel with subfolder navigation,
//                   upload, rename, and delete support
// ===========================================================================

class OsipLogExplorer {
    /**
     * @param {HTMLElement} container
     * @param {object}      [opts]
     * @param {number}      [opts.refreshIntervalMs=5000]  Auto-refresh period.
     * @param {string}      [opts.logsApiPath="/logs"]     Base path for log REST API.
     * @param {function}    [opts.onStatus]                Called with a status string.
     */
    constructor(container, opts = {}) {
        this._container      = container;
        this._refreshMs      = opts.refreshIntervalMs !== undefined ? opts.refreshIntervalMs : 5000;
        this._apiPath        = opts.logsApiPath || '/logs';
        this._onStatus       = opts.onStatus    || (() => {});
        this._timer          = null;
        this._activeFilename = null;   // basename of the file currently being recorded
        this._currentFolder  = '';    // relative path within logs dir ('' = root)

        this._build();
        this.refresh();
        if (this._refreshMs > 0) {
            this._timer = setInterval(() => this.refresh(), this._refreshMs);
        }
    }

    /**
     * Mark a file as currently being recorded (disables its delete button).
     * Accepts a basename, relative path, or absolute path — only the basename
     * is used for matching.
     * @param {string|null} filepath
     */
    setActiveFile(filepath) {
        if (filepath) {
            // Normalise to basename so absolute/relative paths both work
            this._activeFilename = filepath.split('/').pop().split('\\').pop();
        } else {
            this._activeFilename = null;
        }
        this._renderActiveBadge();
        this._updateDeleteButtons();
    }

    /** Refresh the file list for the current folder. */
    async refresh() {
        // Don't wipe the table while an inline rename editor is open
        if (this._tbody && this._tbody.querySelector('.osip-log-rename-input')) return;
        try {
            const url = this._currentFolder
                ? `${this._apiPath}?folder=${encodeURIComponent(this._currentFolder)}`
                : this._apiPath;
            const resp = await fetch(url);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            this._renderContent(data.folders || [], data.files || []);
        } catch (e) {
            this._onStatus(`Refresh failed: ${e.message}`);
        }
    }

    /** Stop auto-refresh and clean up. */
    destroy() {
        clearInterval(this._timer);
        this._timer = null;
    }

    // -----------------------------------------------------------------------
    // Internal — build DOM skeleton
    // -----------------------------------------------------------------------

    _build() {
        this._container.innerHTML = '';
        this._container.className = (this._container.className + ' osip-log-explorer').trim();

        // Header
        const header = document.createElement('div');
        header.className = 'osip-log-header';

        const title = document.createElement('span');
        title.textContent = 'Log Files';
        header.appendChild(title);

        const actions = document.createElement('div');
        actions.className = 'osip-log-header-actions';

        // Upload button + hidden file input
        const uploadBtn = document.createElement('button');
        uploadBtn.className = 'osip-log-toolbar-btn';
        uploadBtn.title = 'Upload files';
        uploadBtn.textContent = '⬆';
        uploadBtn.addEventListener('click', () => this._fileInput.click());
        actions.appendChild(uploadBtn);

        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = '.csv,.png';
        fileInput.multiple = true;
        fileInput.style.display = 'none';
        fileInput.addEventListener('change', () => {
            if (fileInput.files.length) {
                this._uploadFiles(fileInput.files);
                fileInput.value = '';
            }
        });
        this._fileInput = fileInput;
        actions.appendChild(fileInput);

        // New-folder button
        const mkdirBtn = document.createElement('button');
        mkdirBtn.className = 'osip-log-toolbar-btn';
        mkdirBtn.title = 'New folder';
        mkdirBtn.textContent = '📁+';
        mkdirBtn.addEventListener('click', () => this._promptCreateFolder());
        actions.appendChild(mkdirBtn);

        // Refresh button
        const refreshBtn = document.createElement('button');
        refreshBtn.className = 'osip-log-refresh-btn';
        refreshBtn.textContent = '↻';
        refreshBtn.title = 'Refresh file list';
        refreshBtn.addEventListener('click', () => this.refresh());
        actions.appendChild(refreshBtn);

        header.appendChild(actions);
        this._container.appendChild(header);

        // Breadcrumb nav
        const breadcrumb = document.createElement('div');
        breadcrumb.className = 'osip-log-breadcrumb';
        this._breadcrumb = breadcrumb;
        this._container.appendChild(breadcrumb);

        // Active recording badge
        const badge = document.createElement('div');
        badge.className = 'osip-log-active-badge';
        const dot = document.createElement('span');
        dot.className = 'osip-log-active-dot';
        this._activeDot = dot;
        this._activeBadgeLabel = document.createElement('span');
        badge.appendChild(dot);
        badge.appendChild(this._activeBadgeLabel);
        this._activeBadge = badge;
        this._container.appendChild(badge);

        // Table
        const table = document.createElement('table');
        table.className = 'osip-log-table';
        const thead = document.createElement('thead');
        thead.innerHTML = '<tr><th>Name</th><th>Size</th><th>Modified</th><th></th></tr>';
        table.appendChild(thead);
        const tbody = document.createElement('tbody');
        this._tbody = tbody;
        table.appendChild(tbody);
        this._table = table;
        this._container.appendChild(table);

        // Empty state
        const empty = document.createElement('div');
        empty.className = 'osip-log-empty';
        empty.textContent = 'No files yet.';
        this._emptyEl = empty;
        this._container.appendChild(empty);

        this._renderActiveBadge();
        this._renderBreadcrumb();
    }

    // -----------------------------------------------------------------------
    // Internal — navigation
    // -----------------------------------------------------------------------

    _navigateTo(folder) {
        this._currentFolder = folder;
        this._renderBreadcrumb();
        this.refresh();
    }

    _renderBreadcrumb() {
        if (!this._breadcrumb) return;
        this._breadcrumb.innerHTML = '';
        const parts = this._currentFolder ? this._currentFolder.split('/') : [];

        const makeRoot = () => {
            const el = document.createElement('span');
            el.className = 'osip-log-crumb' + (parts.length === 0 ? ' current' : '');
            el.textContent = '📁 root';
            if (parts.length > 0) el.addEventListener('click', () => this._navigateTo(''));
            return el;
        };
        this._breadcrumb.appendChild(makeRoot());

        for (let i = 0; i < parts.length; i++) {
            const sep = document.createElement('span');
            sep.className = 'osip-log-crumb-sep';
            sep.textContent = ' › ';
            this._breadcrumb.appendChild(sep);

            const crumb = document.createElement('span');
            crumb.className = 'osip-log-crumb' + (i === parts.length - 1 ? ' current' : '');
            crumb.textContent = parts[i];
            if (i < parts.length - 1) {
                const dest = parts.slice(0, i + 1).join('/');
                crumb.addEventListener('click', () => this._navigateTo(dest));
            }
            this._breadcrumb.appendChild(crumb);
        }
    }

    // -----------------------------------------------------------------------
    // Internal — render content
    // -----------------------------------------------------------------------

    _renderActiveBadge() {
        if (this._activeFilename) {
            this._activeBadge.classList.add('visible');
            this._activeBadgeLabel.textContent = `Recording: ${this._activeFilename}`;
        } else {
            this._activeBadge.classList.remove('visible');
        }
    }

    _renderContent(folders, files) {
        this._tbody.innerHTML = '';

        if (folders.length === 0 && files.length === 0) {
            this._table.style.display = 'none';
            this._emptyEl.style.display = '';
            return;
        }
        this._table.style.display = '';
        this._emptyEl.style.display = 'none';

        // Folders first
        for (const folder of folders) {
            const tr = document.createElement('tr');
            tr.className = 'osip-log-folder-row';

            const tdName = document.createElement('td');
            const nameSpan = document.createElement('span');
            nameSpan.className = 'osip-log-filename osip-log-folder-name';
            nameSpan.textContent = '📁 ' + folder.name;
            nameSpan.title = folder.name;
            nameSpan.addEventListener('click', () => this._navigateTo(folder.path));
            tdName.appendChild(nameSpan);
            tr.appendChild(tdName);
            tr.appendChild(document.createElement('td'));
            tr.appendChild(document.createElement('td'));

            const tdAct = document.createElement('td');
            tdAct.className = 'osip-log-actions';
            const delBtn = document.createElement('button');
            delBtn.className = 'osip-log-del-btn';
            delBtn.title = 'Delete folder (must be empty)';
            delBtn.textContent = '✕';
            delBtn.addEventListener('click', () => this._deleteEntry(folder.path, folder.name, tr, delBtn, true));
            tdAct.appendChild(delBtn);
            tr.appendChild(tdAct);
            this._tbody.appendChild(tr);
        }

        // Files
        for (const f of files) {
            const tr = document.createElement('tr');

            const tdName = document.createElement('td');
            const nameSpan = document.createElement('span');
            nameSpan.className = 'osip-log-filename';
            nameSpan.textContent = f.name;
            nameSpan.title = f.name;
            tdName.appendChild(nameSpan);
            tr.appendChild(tdName);

            const tdSize = document.createElement('td');
            tdSize.className = 'osip-log-size';
            tdSize.textContent = _fmtBytes(f.size);
            tr.appendChild(tdSize);

            const tdMod = document.createElement('td');
            tdMod.className = 'osip-log-modified';
            tdMod.textContent = f.modified || '';
            tr.appendChild(tdMod);

            const tdAct = document.createElement('td');
            tdAct.className = 'osip-log-actions';

            const encodedPath = _encodeLogPath(f.path || f.name);

            const dlA = document.createElement('a');
            dlA.className = 'osip-log-dl-btn';
            dlA.href = `${this._apiPath}/${encodedPath}`;
            dlA.download = f.name;
            dlA.title = 'Download';
            dlA.textContent = '⬇';
            tdAct.appendChild(dlA);

            const renBtn = document.createElement('button');
            renBtn.className = 'osip-log-ren-btn';
            renBtn.title = 'Rename';
            renBtn.textContent = '✏';
            renBtn.addEventListener('click', () => this._inlineRename(f, tdName, nameSpan, dlA));
            tdAct.appendChild(renBtn);

            const delBtn = document.createElement('button');
            delBtn.className = 'osip-log-del-btn';
            delBtn.title = 'Delete';
            delBtn.textContent = '✕';
            delBtn.dataset.filename = f.name;
            if (this._activeFilename && f.name === this._activeFilename) {
                delBtn.disabled = true;
                delBtn.title = 'Cannot delete active log';
            }
            delBtn.addEventListener('click', () => this._deleteEntry(f.path || f.name, f.name, tr, delBtn, false));
            tdAct.appendChild(delBtn);

            tr.appendChild(tdAct);
            this._tbody.appendChild(tr);
        }
    }

    _updateDeleteButtons() {
        if (!this._tbody) return;
        this._tbody.querySelectorAll('.osip-log-del-btn[data-filename]').forEach(btn => {
            const isActive = this._activeFilename && btn.dataset.filename === this._activeFilename;
            btn.disabled = !!isActive;
            btn.title = isActive ? 'Cannot delete active log' : 'Delete';
        });
    }

    // -----------------------------------------------------------------------
    // Internal — actions
    // -----------------------------------------------------------------------

    _inlineRename(file, tdName, nameSpan, dlA) {
        if (tdName.querySelector('.osip-log-rename-input')) return;  // already open

        nameSpan.style.display = 'none';

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'osip-log-rename-input';
        input.value = file.name;

        const saveBtn = document.createElement('button');
        saveBtn.className = 'osip-log-rename-save';
        saveBtn.textContent = '✓';
        saveBtn.title = 'Save';

        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'osip-log-rename-cancel';
        cancelBtn.textContent = '✗';
        cancelBtn.title = 'Cancel';

        const cancel = () => {
            input.remove();
            saveBtn.remove();
            cancelBtn.remove();
            nameSpan.style.display = '';
        };

        const save = async () => {
            const newName = input.value.trim();
            if (!newName || newName === file.name) { cancel(); return; }
            saveBtn.disabled = cancelBtn.disabled = true;
            try {
                const resp = await fetch(
                    `${this._apiPath}/${_encodeLogPath(file.path || file.name)}`,
                    {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ new_name: newName }),
                    }
                );
                if (resp.ok) {
                    const data = await resp.json();
                    file.name = data.name;
                    file.path = data.path;
                    nameSpan.textContent = data.name;
                    nameSpan.title = data.name;
                    dlA.href = `${this._apiPath}/${_encodeLogPath(data.path)}`;
                    dlA.download = data.name;
                    cancel();
                    this._onStatus(`Renamed to ${data.name}`);
                } else {
                    alert(`Rename failed: ${await resp.text() || 'HTTP ' + resp.status}`);
                    saveBtn.disabled = cancelBtn.disabled = false;
                }
            } catch (e) {
                alert(`Rename failed: ${e.message}`);
                saveBtn.disabled = cancelBtn.disabled = false;
            }
        };

        saveBtn.addEventListener('click', save);
        cancelBtn.addEventListener('click', cancel);
        input.addEventListener('keydown', e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') cancel(); });

        tdName.appendChild(input);
        tdName.appendChild(saveBtn);
        tdName.appendChild(cancelBtn);
        input.focus();
        input.select();
    }

    async _deleteEntry(entryPath, displayName, rowEl, btnEl, isFolder) {
        const msg = isFolder
            ? `Delete folder "${displayName}"? It must be empty.`
            : `Delete "${displayName}"?`;
        if (!confirm(msg)) return;
        btnEl.disabled = true;
        try {
            const resp = await fetch(`${this._apiPath}/${_encodeLogPath(entryPath)}`, { method: 'DELETE' });
            if (resp.status === 204) {
                rowEl.remove();
                if (this._tbody.children.length === 0) {
                    this._table.style.display = 'none';
                    this._emptyEl.style.display = '';
                }
                this._onStatus(`Deleted ${displayName}`);
            } else if (resp.status === 409) {
                alert(isFolder ? 'Cannot delete: folder is not empty.' : 'Cannot delete: file is currently being recorded.');
                btnEl.disabled = false;
            } else {
                alert(`Delete failed (HTTP ${resp.status}).`);
                btnEl.disabled = false;
            }
        } catch (e) {
            alert(`Delete failed: ${e.message}`);
            btnEl.disabled = false;
        }
    }

    async _uploadFiles(fileList) {
        const folder = this._currentFolder;
        const baseUrl = folder
            ? `${this._apiPath}/upload?folder=${encodeURIComponent(folder)}`
            : `${this._apiPath}/upload`;

        let uploaded = 0;
        let failed = 0;
        for (const file of Array.from(fileList)) {
            const fd = new FormData();
            fd.append('file', file);
            try {
                const resp = await fetch(baseUrl, { method: 'POST', body: fd });
                if (resp.ok) { uploaded++; } else { failed++; }
            } catch { failed++; }
        }

        this._onStatus(failed === 0
            ? `Uploaded ${uploaded} file${uploaded !== 1 ? 's' : ''}`
            : `Uploaded ${uploaded}, failed ${failed}`
        );
        this.refresh();
    }

    async _promptCreateFolder() {
        const name = prompt('New folder name:');
        if (!name || !name.trim()) return;
        const folderPath = this._currentFolder
            ? `${this._currentFolder}/${name.trim()}`
            : name.trim();
        try {
            const resp = await fetch(`${this._apiPath}/mkdir`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ folder: folderPath }),
            });
            if (resp.ok) {
                this._onStatus(`Created folder ${name.trim()}`);
                this.refresh();
            } else if (resp.status === 409) {
                alert('Folder already exists.');
            } else {
                alert(`Failed to create folder (HTTP ${resp.status}).`);
            }
        } catch (e) {
            alert(`Failed: ${e.message}`);
        }
    }
}


// ===========================================================================
// osipTakeScreenshot — capture element to PNG and auto-download
// ===========================================================================

/**
 * Capture a DOM element (or document.body) as a PNG and trigger a download.
 *
 * Requires html2canvas to be loaded before calling:
 *   <script src="https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js"></script>
 *
 * @param {HTMLElement} [targetEl=document.body]  Element to capture.
 * @param {string}      [filenamePrefix="screenshot"]  PNG filename prefix.
 */
async function osipTakeScreenshot(targetEl, filenamePrefix) {
    if (typeof html2canvas !== 'function') {
        alert('Screenshot unavailable: html2canvas library not loaded.');
        return;
    }
    const target = targetEl || document.body;
    const prefix = filenamePrefix || 'screenshot';
    try {
        const canvas = await html2canvas(target, {
            scale: window.devicePixelRatio || 1,
            useCORS: true,
            logging: false,
        });
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const a = document.createElement('a');
        a.href = canvas.toDataURL('image/png');
        a.download = `${prefix}_${ts}.png`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    } catch (e) {
        alert(`Screenshot failed: ${e.message}`);
    }
}


/**
 * Capture a DOM element (or document.body) as a PNG and upload it to the
 * server instead of downloading it to the client — the server assigns the
 * filename (POST /logs/screenshot, requires logs_dir to be configured on
 * create_instrument_app()). Useful when the instrument may be viewed from
 * multiple devices: the file lands in the same logs/ folder as CSV logs,
 * named with the instrument's own clock instead of whichever browser took
 * the screenshot.
 *
 * Requires html2canvas to be loaded before calling, same as osipTakeScreenshot().
 *
 * @param {HTMLElement} [targetEl=document.body]   Element to capture.
 * @param {string}      [apiPath='/logs/screenshot'] Upload endpoint.
 * @returns {Promise<object|null>} The server's JSON response ({name, path, size, modified}),
 *                                 or null on failure (an alert is also shown).
 */
async function osipSaveScreenshotToServer(targetEl, apiPath) {
    if (typeof html2canvas !== 'function') {
        alert('Screenshot unavailable: html2canvas library not loaded.');
        return null;
    }
    const target = targetEl || document.body;
    const path = apiPath || '/logs/screenshot';
    try {
        const canvas = await html2canvas(target, {
            scale: window.devicePixelRatio || 1,
            useCORS: true,
            logging: false,
        });
        const dataUrl = canvas.toDataURL('image/png');
        const resp = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dataUrl }),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
        return await resp.json();
    } catch (e) {
        alert(`Screenshot failed: ${e.message}`);
        return null;
    }
}


// ===========================================================================
// Internal helpers
// ===========================================================================

/** Encode each path segment individually, preserving '/' separators. */
function _encodeLogPath(path) {
    return (path || '').split('/').map(encodeURIComponent).join('/');
}

function _fmtBytes(bytes) {
    if (bytes === undefined || bytes === null) return '';
    if (bytes < 1024)       return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
