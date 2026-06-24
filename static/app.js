"use strict";
/* global OsipWS, OsipLogExplorer, osipSaveScreenshotToServer, html2canvas */

const TERM_MAX_LINES = 5000;

let lastState = {};
let logActive = false;
let termPaused = false;
let termLineEls = 0;
let lastRawLine = "";
let profilesCache = [];
let lastKnownActiveProfile = null;

// ── DOM refs ──────────────────────────────────────────────────────────────

const terminalEl   = document.getElementById("terminal");
const lineCountEl  = document.getElementById("line-count");
const chkAutoscroll = document.getElementById("chk-autoscroll");
const chkShowTs    = document.getElementById("chk-show-ts");
const btnTermPause = document.getElementById("btn-term-pause");

const inpSend     = document.getElementById("inp-send");
const selSendEol  = document.getElementById("sel-send-eol");
const inpBaud     = document.getElementById("inp-baud");

const selProfile        = document.getElementById("sel-profile");
const edName             = document.getElementById("ed-name");
const edLogTemplate      = document.getElementById("ed-log-template");
const selDelim           = document.getElementById("sel-delim");
const inpDelimCustom     = document.getElementById("inp-delim-custom");
const segmentsListEl     = document.getElementById("ed-segments-list");
const generatedPatternEl = document.getElementById("ed-generated-pattern");
const fieldsListEl       = document.getElementById("ed-fields-list");
const testResultEl       = document.getElementById("ed-test-result");

const parseStatsEl    = document.getElementById("parse-stats");
const previewTable    = document.getElementById("parse-preview-table");

const logStatusEl = document.getElementById("log-status");
const btnLog      = document.getElementById("btn-log");
const inpLogFilenameOverride = document.getElementById("inp-log-filename-override");

// ── Plot sub-tab DOM refs ───────────────────────────────────────────────────

const plotColumnsListEl = document.getElementById("plot-columns-list");
const selPlotWindow     = document.getElementById("plot-window");
let lastPlottedTs = null;

// ── Log file browser ─────────────────────────────────────────────────────

const logExplorer = new OsipLogExplorer(document.getElementById("log-panel"), {
  refreshIntervalMs: 5000,
});

// ── WebSocket ─────────────────────────────────────────────────────────────

const ws = new OsipWS({
  onMessage: handleMessage,
  reconnectMs: 2000,
});

// Screenshots are handled by our own button (below) so we can show a toast
// and refresh the log explorer — suppress the conn-bar's auto-injected one
// to avoid having two screenshot buttons on the page.
ws.renderPortSelector(document.getElementById("conn-bar"), {
  showScreenshotButton: false,
});

// Relocate the baud control from the header into the conn-bar itself, between
// the port select and the connect/disconnect button.
const connBarPortSelect = document.querySelector("#conn-bar .osip-port-select");
const baudRow = document.getElementById("baud-row");
if (connBarPortSelect && baudRow) {
  connBarPortSelect.insertAdjacentElement("afterend", baudRow);
}

function handleMessage(msg) {
  switch (msg.type) {
    case "state":      handleState(msg);       break;
    case "log_status": handleLogStatus(msg);   break;
    case "info":       showToast(msg.message, "info"); break;
    case "error":      showToast(msg.message); break;
    // "baud_set" / "profile_selected" are informational acks only;
    // the next "state" broadcast already carries the authoritative values.
  }
}

function handleState(s) {
  lastState = s;

  lineCountEl.textContent = `Lines: ${s.line_count ?? 0}`;

  if (s.baud !== undefined && document.activeElement !== inpBaud) {
    inpBaud.value = String(s.baud);
  }

  if (s.lines && s.lines.length) {
    appendTerminalLines(s.lines);
  }

  if (s.active_profile !== lastKnownActiveProfile) {
    lastKnownActiveProfile = s.active_profile;
    const want = s.active_profile || "";
    if (selProfile.value !== want) selProfile.value = want;
    refreshPlotColumnOptions(s.active_profile);
  }

  const okN = s.parse_ok_count ?? 0;
  const failN = s.parse_fail_count ?? 0;
  parseStatsEl.textContent = s.active_profile
    ? `Active: ${s.active_profile} — OK: ${okN}  Fail: ${failN}`
    : "No profile selected";

  renderParsePreview(s.last_parsed);

  // Only feed the plot a new point when a *new* parse has actually happened —
  // most broadcast ticks repeat the same last_parsed/last_parsed_ts.
  if (s.last_parsed && s.last_parsed_ts && s.last_parsed_ts !== lastPlottedTs) {
    lastPlottedTs = s.last_parsed_ts;
    updatePlotData(s.last_parsed_ts, s.last_parsed);
  }

  if (s.log_active !== undefined) {
    logActive = s.log_active;
    btnLog.textContent = logActive ? "Stop Logging" : "Start Logging";
    if (logActive && s.log_filename) {
      logStatusEl.textContent = `Logging: ${s.log_filename}`;
      logExplorer.setActiveFile(s.log_filename);
    } else if (!logActive) {
      logStatusEl.textContent = "Stopped";
      logExplorer.setActiveFile(null);
    }
  }
}

function handleLogStatus(msg) {
  logActive = msg.active;
  btnLog.textContent = logActive ? "Stop Logging" : "Start Logging";
  if (msg.active) {
    const name = (msg.filename || "").split(/[\\/]/).pop();
    logStatusEl.textContent = `Logging: ${name}`;
    showToast(`Logging started: ${name}`, "info");
    logExplorer.setActiveFile(name);
  } else {
    logStatusEl.textContent = "Stopped";
    logExplorer.setActiveFile(null);
    logExplorer.refresh();
  }
}

// ── Terminal ─────────────────────────────────────────────────────────────

function appendTerminalLines(lines) {
  const showTs = chkShowTs.checked;
  const frag = document.createDocumentFragment();
  let appended = 0;

  for (const [ts, raw] of lines) {
    lastRawLine = raw;
    if (termPaused) continue;

    const div = document.createElement("div");
    div.className = "term-line";
    if (showTs) {
      const span = document.createElement("span");
      span.className = "term-ts";
      const d = new Date(ts * 1000);
      const pad = n => String(n).padStart(2, "0");
      span.textContent = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      div.appendChild(span);
    }
    div.appendChild(document.createTextNode(raw));
    frag.appendChild(div);
    appended++;
  }

  if (!appended) return;
  terminalEl.appendChild(frag);
  termLineEls += appended;

  while (termLineEls > TERM_MAX_LINES && terminalEl.firstChild) {
    terminalEl.removeChild(terminalEl.firstChild);
    termLineEls--;
  }

  if (chkAutoscroll.checked) {
    terminalEl.scrollTop = terminalEl.scrollHeight;
  }
}

btnTermPause.addEventListener("click", () => {
  termPaused = !termPaused;
  btnTermPause.textContent = termPaused ? "Resume" : "Pause";
});

document.getElementById("btn-term-clear").addEventListener("click", () => {
  terminalEl.innerHTML = "";
  termLineEls = 0;
});

// ── Terminal / Plot sub-tabs ─────────────────────────────────────────────────

const subtabButtons = {
  terminal: document.getElementById("subtab-btn-terminal"),
  plot:     document.getElementById("subtab-btn-plot"),
};
const subtabContents = {
  terminal: document.getElementById("subtab-terminal"),
  plot:     document.getElementById("subtab-plot"),
};

function showSubtab(name) {
  for (const key of Object.keys(subtabButtons)) {
    subtabButtons[key].classList.toggle("active", key === name);
    subtabContents[key].classList.toggle("hidden", key !== name);
  }
  if (name === "plot") {
    // Canvas was hidden (display:none) until now, so it has no real size yet —
    // Chart.js needs a resize once it's actually visible to lay out correctly.
    setTimeout(resizePlotChart, 0);
  }
}

subtabButtons.terminal.addEventListener("click", () => showSubtab("terminal"));
subtabButtons.plot.addEventListener("click", () => showSubtab("plot"));

// ── Send command ─────────────────────────────────────────────────────────

const EOL_MAP = { "\\n": "\n", "\\r\\n": "\r\n", "": "" };

function sendCommand() {
  const text = inpSend.value;
  if (text === "") return;
  const eol = EOL_MAP[selSendEol.value] ?? "\n";
  ws.send({ type: "send_command", cmd: text + eol });
  inpSend.value = "";
}

document.getElementById("btn-send").addEventListener("click", sendCommand);
inpSend.addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendCommand();
});

inpBaud.addEventListener("change", () => {
  ws.send({ type: "set_baud", baud: parseInt(inpBaud.value, 10) || 115200 });
});

// ── Parse preview ─────────────────────────────────────────────────────────

function renderParsePreview(parsed) {
  const tbody = previewTable.querySelector("tbody");
  if (!parsed) {
    previewTable.classList.add("hidden");
    tbody.innerHTML = "";
    return;
  }
  previewTable.classList.remove("hidden");
  tbody.innerHTML = "";
  for (const [k, v] of Object.entries(parsed)) {
    const tr = document.createElement("tr");
    const tdK = document.createElement("td");
    tdK.textContent = k;
    const tdV = document.createElement("td");
    tdV.textContent = v;
    tr.appendChild(tdK);
    tr.appendChild(tdV);
    tbody.appendChild(tr);
  }
}

// ── Plot view (Chart.js) ─────────────────────────────────────────────────────

const PLOT_COLORS = ["#16C41E", "#4488ff", "#f0c040", "#ff6b6b", "#b388ff", "#4dd0e1", "#ff8a65", "#aed581"];
const PLOT_MAX_PTS = 500000;

let plotWindowSec = 0; // 0 = Continuous (default)
let plotPaused = false;
let plotLastUpdate = 0;
let plotSelectedColumns = new Set();
let plotBuffers = {}; // { columnName: { ts: [], val: [] } }
let plotColorByColumn = {};
let plotColorCursor = 0;

function colorForColumn(col) {
  if (!plotColorByColumn[col]) {
    plotColorByColumn[col] = PLOT_COLORS[plotColorCursor % PLOT_COLORS.length];
    plotColorCursor++;
  }
  return plotColorByColumn[col];
}

const plotChartCtx = document.getElementById("plot-chart").getContext("2d");
const plotChart = new window["Chart"](plotChartCtx, {
  type: "line",
  data: { datasets: [] },
  options: {
    animation: false,
    responsive: false,
    maintainAspectRatio: false,
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { labels: { color: "#d8d8d8", boxWidth: 14, font: { size: 11 } } },
      tooltip: {
        callbacks: {
          title: (items) => {
            if (!items.length || !items[0].raw || items[0].raw.t === undefined) return "";
            const d = new Date(items[0].raw.t * 1000);
            const pad = n => String(n).padStart(2, "0");
            return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}  ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
          },
        },
      },
    },
    scales: {
      x: {
        type: "linear",
        ticks: { color: "#888", maxTicksLimit: 8, font: { size: 10 }, callback: (v) => Math.abs(v) },
        grid: { display: true, color: "#2a2a2a" },
        border: { color: "#555" },
        title: { display: true, text: "Time", color: "#888", font: { size: 10 } },
      },
      y: {
        type: "linear",
        position: "left",
        ticks: { color: "#aaa", font: { size: 10 } },
        grid: { display: true, color: "#2a2a2a" },
        border: { color: "#555" },
        title: { display: true, text: "Value", color: "#aaa", font: { size: 10 } },
      },
    },
  },
});

function resizePlotChart() {
  const container = document.getElementById("plot-chart-container");
  const canvas = document.getElementById("plot-chart");
  canvas.width = container.clientWidth;
  canvas.height = container.clientHeight;
  plotChart.resize();
}
window.addEventListener("resize", resizePlotChart);

function refreshPlotColumnOptions(activeProfileName) {
  // Only called when the active profile actually changes (handleState already
  // gates this), so a full reset here is correct — a different profile means
  // a different data source, not a continuation of the same one.
  plotColumnsListEl.innerHTML = "";
  plotSelectedColumns.clear();
  plotBuffers = {};

  if (!activeProfileName) {
    plotColumnsListEl.textContent = "Select a profile to choose columns.";
    renderPlotChart();
    return;
  }
  const profile = profilesCache.find(p => p.name === activeProfileName);
  const columns = (profile && profile.columns) || [];
  if (!columns.length) {
    plotColumnsListEl.textContent = "This profile has no columns.";
    renderPlotChart();
    return;
  }
  for (const col of columns) {
    const label = document.createElement("label");
    const chk = document.createElement("input");
    chk.type = "checkbox";
    // Checking/unchecking only changes what's *rendered* — the underlying
    // buffer for every column keeps recording in the background regardless
    // (see updatePlotData), so toggling a column back on shows its full
    // accumulated history with no gap.
    chk.addEventListener("change", () => {
      if (chk.checked) plotSelectedColumns.add(col);
      else plotSelectedColumns.delete(col);
      renderPlotChart();
    });
    label.appendChild(chk);
    label.appendChild(document.createTextNode(col));
    plotColumnsListEl.appendChild(label);
  }
  renderPlotChart();
}

function updatePlotData(ts, parsed) {
  // Record every numeric column from the active profile, not just the
  // currently-checked ones, so nothing is lost while a column is unchecked.
  let touchedSelected = false;
  for (const col of Object.keys(parsed)) {
    const num = parseFloat(parsed[col]);
    if (isNaN(num)) continue;
    const buf = plotBuffers[col] || (plotBuffers[col] = { ts: [], val: [] });
    buf.ts.push(ts);
    buf.val.push(num);
    // Hard memory ceiling only — never trimmed by the selected time window,
    // so switching window sizes (or Continuous) never discards data.
    if (buf.ts.length > PLOT_MAX_PTS) {
      const excess = buf.ts.length - PLOT_MAX_PTS;
      buf.ts.splice(0, excess);
      buf.val.splice(0, excess);
    }
    if (plotSelectedColumns.has(col)) touchedSelected = true;
  }

  if (!touchedSelected || plotPaused) return;
  const now = Date.now();
  if (now - plotLastUpdate < 80) return;
  plotLastUpdate = now;
  renderPlotChart();
}

function renderPlotChart() {
  const cols = [...plotSelectedColumns];
  let ref = null;
  for (const col of cols) {
    const buf = plotBuffers[col];
    if (buf && buf.ts.length) {
      const last = buf.ts[buf.ts.length - 1];
      if (ref === null || last > ref) ref = last;
    }
  }

  const datasets = cols.map(col => {
    const buf = plotBuffers[col] || { ts: [], val: [] };
    // Slice a *view* of the buffer for the selected window — the underlying
    // arrays are never mutated, so going back to Continuous (or a wider
    // window) afterward still has everything.
    let startIdx = 0;
    if (plotWindowSec > 0 && ref !== null) {
      const cutoff = ref - plotWindowSec;
      while (startIdx < buf.ts.length && buf.ts[startIdx] < cutoff) startIdx++;
    }
    const tsView = plotWindowSec > 0 ? buf.ts.slice(startIdx) : buf.ts;
    const valView = plotWindowSec > 0 ? buf.val.slice(startIdx) : buf.val;
    const base = plotWindowSec === 0 ? (tsView[0] ?? 0) : (ref ?? 0);
    return {
      label: col,
      data: tsView.map((t, i) => ({ x: +(t - base).toFixed(2), y: valView[i], t })),
      borderColor: colorForColumn(col),
      backgroundColor: "transparent",
      borderWidth: 1.5,
      pointRadius: 0,
      tension: 0,
    };
  });
  plotChart.data.datasets = datasets;

  if (ref !== null) {
    if (plotWindowSec === 0) {
      const base = cols.length ? (plotBuffers[cols[0]]?.ts[0] ?? ref) : ref;
      plotChart.options.scales.x.min = 0;
      plotChart.options.scales.x.max = +(ref - base).toFixed(2);
    } else {
      plotChart.options.scales.x.min = -plotWindowSec;
      plotChart.options.scales.x.max = 0;
    }
  }
  plotChart.update("none");
}

function clearPlot() {
  // The only action that actually discards recorded plot data — separate
  // from switching window size or toggling which columns are shown.
  plotPaused = false;
  document.getElementById("btn-plot-pause").textContent = "Pause";
  plotBuffers = {};
  renderPlotChart();
}

document.getElementById("btn-plot-clear").addEventListener("click", clearPlot);

document.getElementById("btn-plot-pause").addEventListener("click", function () {
  plotPaused = !plotPaused;
  this.textContent = plotPaused ? "Resume" : "Pause";
  if (!plotPaused) renderPlotChart();
});

selPlotWindow.addEventListener("change", function () {
  plotWindowSec = parseInt(this.value, 10) || 0;
  plotChart.options.scales.x.title.text = plotWindowSec === 0 ? "Time" : "Seconds ago";
  renderPlotChart(); // switching window/Continuous never drops accumulated data
});

function downloadPlotData() {
  const cols = [...plotSelectedColumns];
  if (!cols.length || cols.every(c => !(plotBuffers[c] && plotBuffers[c].ts.length))) {
    showToast("No plotted data to download");
    return;
  }
  const allTs = new Set();
  for (const col of cols) (plotBuffers[col]?.ts || []).forEach(t => allTs.add(t));
  const sortedTs = [...allTs].sort((a, b) => a - b);

  const pad = n => String(n).padStart(2, "0");
  const rows = [["Timestamp", "Unix Time", ...cols].join(",")];
  for (const t of sortedTs) {
    const d = new Date(t * 1000);
    const tsStr = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    const vals = cols.map(col => {
      const buf = plotBuffers[col];
      if (!buf) return "";
      const idx = buf.ts.indexOf(t);
      return idx === -1 ? "" : buf.val[idx];
    });
    rows.push([tsStr, t.toFixed(3), ...vals].join(","));
  }
  const blob = new Blob([rows.join("\n")], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `SerialLogger_plot_${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

document.getElementById("btn-plot-download").addEventListener("click", downloadPlotData);

// ── Client-side parser (mirrors serial_manager.parse_line) ────────────────

function jsParseLine(line, profile) {
  if (profile.mode === "regex") {
    if (!profile.regex) return null;
    let re;
    try { re = new RegExp(profile.regex); } catch { return null; }
    const m = line.match(re);
    if (!m) return null;
    const groups = m.slice(1);

    const valueFields = profile.value_fields;
    if (valueFields && valueFields.length) {
      const result = {};
      for (const f of valueFields) {
        const gi = f.group_index;
        if (gi === undefined || gi >= groups.length || groups[gi] === undefined) return null;
        const raw = groups[gi];
        let unitText = null;
        if (f.unit_group_index !== undefined && f.unit_group_index !== null && f.unit_group_index < groups.length) {
          unitText = groups[f.unit_group_index];
        }
        let value = raw;
        if (f.unit_scale) {
          const table = f.unit_scale.table || {};
          const target = f.unit_scale.target;
          let factor = 1;
          if (unitText !== null && target !== undefined) {
            const fromScale = table[unitText];
            const toScale = table[target];
            if (fromScale !== undefined && toScale) factor = fromScale / toScale;
          }
          const num = parseFloat(raw) * factor;
          value = isNaN(num) ? raw : String(Math.round(num * 1e9) / 1e9);
        }
        result[f.column] = value;
        if (f.add_unit_column && unitText !== null) {
          result[`${f.column} Unit`] = unitText;
        }
      }
      return result;
    }

    // Legacy fallback for profiles saved before value_fields existed.
    const n = Math.min(groups.length, (profile.columns || []).length);
    if (n === 0) return null;
    const result = {};
    for (let i = 0; i < n; i++) result[profile.columns[i]] = groups[i];
    return result;
  }
  if (profile.mode === "delimiter") {
    let delim = profile.delimiter;
    if (delim === "\\t") delim = "\t";
    const parts = delim ? line.split(delim) : line.split(/\s+/).filter(Boolean);
    if (!profile.fields || !profile.fields.length) return null;
    const result = {};
    for (const f of profile.fields) {
      if (f.index < 0 || f.index >= parts.length) return null;
      result[f.name] = parts[f.index].trim();
    }
    return result;
  }
  return null;
}

// ── Profile editor ─────────────────────────────────────────────────────────

function toggleModeBlocks() {
  const mode = document.querySelector('input[name="ed-mode"]:checked').value;
  document.getElementById("ed-regex-block").classList.toggle("hidden", mode !== "regex");
  document.getElementById("ed-delim-block").classList.toggle("hidden", mode !== "delimiter");
}
document.querySelectorAll('input[name="ed-mode"]').forEach(r => r.addEventListener("change", toggleModeBlocks));

function toggleCustomDelim() {
  document.getElementById("custom-delim-row").classList.toggle("hidden", selDelim.value !== "custom");
}
selDelim.addEventListener("change", toggleCustomDelim);

// ── Pattern builder (Text / Number / Text Value pieces — no regex shown) ───

function escapeRegexLiteral(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPatternFromSegments(segments) {
  const parts = [];
  const columns = [];
  const valueFields = [];
  let groupIndex = 0; // tracks the 0-based index a piece will land at in m.groups()

  for (const seg of segments) {
    if (seg.type === "text") {
      parts.push(escapeRegexLiteral(seg.value || ""));
    } else if (seg.type === "number") {
      // Numbers always accept an optional leading + or - sign automatically —
      // the user never has to add anything for that.
      // Both kinds accept an optional exponent suffix (e.g. 34e-3, 23E6) on top
      // of an optional leading sign — covers scientific notation automatically.
      const numRe = seg.kind === "integer"
        ? "[+-]?\\d+(?:[eE][+-]?\\d+)?"
        : "[+-]?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?";
      parts.push("(" + numRe + ")");
      const valueGroupIndex = groupIndex++;
      const colName = seg.name || `Value${columns.length + 1}`;
      columns.push(colName);

      const units = (seg.units || []).filter(u => u && u.symbol);
      let unitGroupIndex = null;
      if (units.length) {
        const sorted = [...units].sort((a, b) => b.symbol.length - a.symbol.length);
        const alt = sorted.map(u => escapeRegexLiteral(u.symbol)).join("|");
        parts.push("\\s*(" + alt + ")"); // captured this time, so we know which unit matched
        unitGroupIndex = groupIndex++;
      }

      const field = { column: colName, group_index: valueGroupIndex };
      if (unitGroupIndex !== null) field.unit_group_index = unitGroupIndex;
      if (seg.convertTo && units.length) {
        const table = {};
        for (const u of units) table[u.symbol] = u.scale;
        field.unit_scale = { target: seg.convertTo, table };
      }
      if (seg.addUnitColumn && unitGroupIndex !== null) {
        field.add_unit_column = true;
        columns.push(`${colName} Unit`);
      }
      valueFields.push(field);
    } else if (seg.type === "text_value") {
      parts.push("(\\S+)");
      const colName = seg.name || `Value${columns.length + 1}`;
      columns.push(colName);
      valueFields.push({ column: colName, group_index: groupIndex++ });
    }
  }
  return { regex: parts.join(""), columns, value_fields: valueFields };
}

function appendSegRemoveBtn(row) {
  const rm = document.createElement("button");
  rm.className = "rm-btn";
  rm.textContent = "✕";
  rm.title = "Remove";
  rm.addEventListener("click", () => {
    row.remove();
    updateGeneratedPatternPreview();
  });
  row.appendChild(rm);
  row.querySelectorAll("input").forEach(el => el.addEventListener("input", updateGeneratedPatternPreview));
  row.querySelectorAll("select").forEach(el => el.addEventListener("change", updateGeneratedPatternPreview));
}

function addTextSegmentRow(value) {
  const row = document.createElement("div");
  row.className = "seg-row";
  row.dataset.segType = "text";
  const badge = document.createElement("span");
  badge.className = "seg-badge seg-badge-text";
  badge.textContent = "Text";
  const inp = document.createElement("input");
  inp.type = "text";
  inp.className = "seg-text-value mono";
  inp.placeholder = 'Exact text, e.g. "CH A "';
  inp.value = value || "";
  row.appendChild(badge);
  row.appendChild(inp);
  appendSegRemoveBtn(row);
  segmentsListEl.appendChild(row);
  updateGeneratedPatternPreview();
}

function addNumberSegmentRow(name, kind, units, convertTo, addUnitColumn) {
  const row = document.createElement("div");
  row.className = "seg-row seg-row-number";
  row.dataset.segType = "number";

  const topLine = document.createElement("div");
  topLine.className = "seg-row-topline";
  const badge = document.createElement("span");
  badge.className = "seg-badge seg-badge-num";
  badge.textContent = "Number";
  const nameInp = document.createElement("input");
  nameInp.type = "text";
  nameInp.className = "seg-name";
  nameInp.placeholder = "Column name";
  nameInp.value = name || "";
  const kindSel = document.createElement("select");
  kindSel.className = "seg-kind";
  kindSel.innerHTML = '<option value="decimal">Decimal (23.5, or 3.4e-2)</option><option value="integer">Integer (23, or 23e3)</option>';
  kindSel.value = kind || "decimal";
  topLine.appendChild(badge);
  topLine.appendChild(nameInp);
  topLine.appendChild(kindSel);
  row.appendChild(topLine);

  // ── Unit sub-editor (optional) ──────────────────────────────────────────
  const unitsBox = document.createElement("div");
  unitsBox.className = "seg-units-box";

  const unitsLabel = document.createElement("div");
  unitsLabel.className = "small-val";
  unitsLabel.textContent = "Unit(s) that may follow this number (optional):";
  unitsBox.appendChild(unitsLabel);

  const unitsDesc = document.createElement("div");
  unitsDesc.className = "small-val seg-units-desc";
  unitsDesc.textContent =
    "Each unit needs a Conversion Factor — its size relative to the other units listed here. " +
    "Only the ratio between factors matters, so any consistent scale works (e.g. V = 1, mV = 0.001).";
  unitsBox.appendChild(unitsDesc);

  const unitHeader = document.createElement("div");
  unitHeader.className = "seg-unit-header-row";
  const symHeaderLabel = document.createElement("span");
  symHeaderLabel.className = "seg-unit-col-label";
  symHeaderLabel.textContent = "Symbol";
  const scaleHeaderLabel = document.createElement("span");
  scaleHeaderLabel.className = "seg-unit-col-label";
  scaleHeaderLabel.textContent = "Conversion Factor";
  const headerSpacer = document.createElement("span");
  unitHeader.appendChild(symHeaderLabel);
  unitHeader.appendChild(scaleHeaderLabel);
  unitHeader.appendChild(headerSpacer);
  unitsBox.appendChild(unitHeader);

  const unitListEl = document.createElement("div");
  unitListEl.className = "seg-unit-list";
  unitsBox.appendChild(unitListEl);

  const addUnitBtn = document.createElement("button");
  addUnitBtn.className = "action-btn";
  addUnitBtn.type = "button";
  addUnitBtn.textContent = "+ Add unit";
  unitsBox.appendChild(addUnitBtn);

  const convertRow = document.createElement("div");
  convertRow.className = "input-row hidden";
  const convertLabel = document.createElement("label");
  convertLabel.className = "inp-label";
  convertLabel.textContent = "Convert all readings to";
  const convertSel = document.createElement("select");
  convertSel.className = "seg-convert-to";
  convertRow.appendChild(convertLabel);
  convertRow.appendChild(convertSel);
  unitsBox.appendChild(convertRow);

  const addColRow = document.createElement("div");
  addColRow.className = "input-row hidden";
  const addColLabel = document.createElement("label");
  addColLabel.className = "white";
  addColLabel.style.fontSize = "12px";
  const addColChk = document.createElement("input");
  addColChk.type = "checkbox";
  addColChk.className = "seg-add-unit-col";
  addColLabel.appendChild(addColChk);
  addColLabel.appendChild(document.createTextNode(" Also record the matched unit in its own column"));
  addColRow.appendChild(addColLabel);
  unitsBox.appendChild(addColRow);

  row.appendChild(unitsBox);

  function refreshConvertOptions() {
    const symbols = [...unitListEl.querySelectorAll(".seg-unit-symbol")]
      .map(i => i.value.trim())
      .filter(Boolean);
    const hasUnits = symbols.length > 0;
    convertRow.classList.toggle("hidden", !hasUnits);
    addColRow.classList.toggle("hidden", !hasUnits);
    const prev = convertSel.value;
    convertSel.innerHTML = '<option value="">(no conversion — keep raw value)</option>';
    for (const sym of symbols) {
      const opt = document.createElement("option");
      opt.value = sym;
      opt.textContent = sym;
      convertSel.appendChild(opt);
    }
    if (prev && symbols.includes(prev)) convertSel.value = prev;
  }

  function addUnitRow(symbol, scale) {
    const uRow = document.createElement("div");
    uRow.className = "seg-unit-row";
    const symInp = document.createElement("input");
    symInp.type = "text";
    symInp.className = "seg-unit-symbol mono";
    symInp.placeholder = "Symbol, e.g. mV";
    symInp.value = symbol || "";
    const scaleInp = document.createElement("input");
    scaleInp.type = "number";
    scaleInp.className = "seg-unit-scale";
    scaleInp.step = "any";
    scaleInp.placeholder = "e.g. 0.001";
    scaleInp.value = scale !== undefined && scale !== null ? scale : 1;
    const rmUnit = document.createElement("button");
    rmUnit.className = "rm-btn";
    rmUnit.type = "button";
    rmUnit.textContent = "✕";
    rmUnit.addEventListener("click", () => {
      uRow.remove();
      refreshConvertOptions();
      updateGeneratedPatternPreview();
    });
    symInp.addEventListener("input", () => { refreshConvertOptions(); updateGeneratedPatternPreview(); });
    scaleInp.addEventListener("input", updateGeneratedPatternPreview);
    uRow.appendChild(symInp);
    uRow.appendChild(scaleInp);
    uRow.appendChild(rmUnit);
    unitListEl.appendChild(uRow);
    refreshConvertOptions();
  }

  (units || []).forEach(u => addUnitRow(u.symbol, u.scale));
  if (convertTo) convertSel.value = convertTo;
  if (addUnitColumn) addColChk.checked = true;
  refreshConvertOptions();
  if (convertTo) convertSel.value = convertTo; // re-apply now options exist

  addUnitBtn.addEventListener("click", () => { addUnitRow("", 1); updateGeneratedPatternPreview(); });
  convertSel.addEventListener("change", updateGeneratedPatternPreview);
  addColChk.addEventListener("change", updateGeneratedPatternPreview);
  nameInp.addEventListener("input", updateGeneratedPatternPreview);
  kindSel.addEventListener("change", updateGeneratedPatternPreview);

  const rm = document.createElement("button");
  rm.className = "rm-btn seg-rm-top";
  rm.title = "Remove";
  rm.textContent = "✕";
  rm.addEventListener("click", () => {
    row.remove();
    updateGeneratedPatternPreview();
  });
  topLine.appendChild(rm);

  segmentsListEl.appendChild(row);
  updateGeneratedPatternPreview();
}

function addTextValueSegmentRow(name) {
  const row = document.createElement("div");
  row.className = "seg-row";
  row.dataset.segType = "text_value";
  const badge = document.createElement("span");
  badge.className = "seg-badge seg-badge-txtval";
  badge.textContent = "Text Value";
  const nameInp = document.createElement("input");
  nameInp.type = "text";
  nameInp.className = "seg-name";
  nameInp.placeholder = "Column name";
  nameInp.value = name || "";
  row.appendChild(badge);
  row.appendChild(nameInp);
  appendSegRemoveBtn(row);
  segmentsListEl.appendChild(row);
  updateGeneratedPatternPreview();
}

function readSegmentsFromDom() {
  return [...segmentsListEl.children].map(row => {
    const type = row.dataset.segType;
    if (type === "text") {
      return { type, value: row.querySelector(".seg-text-value").value };
    }
    if (type === "number") {
      const units = [...row.querySelectorAll(".seg-unit-list .seg-unit-row")]
        .map(uRow => ({
          symbol: uRow.querySelector(".seg-unit-symbol").value.trim(),
          scale: parseFloat(uRow.querySelector(".seg-unit-scale").value),
        }))
        .filter(u => u.symbol && !isNaN(u.scale));
      const convertSel = row.querySelector(".seg-convert-to");
      const addColChk = row.querySelector(".seg-add-unit-col");
      return {
        type,
        name: row.querySelector(".seg-name").value.trim(),
        kind: row.querySelector(".seg-kind").value,
        units,
        convertTo: convertSel && convertSel.value ? convertSel.value : null,
        addUnitColumn: !!(addColChk && addColChk.checked),
      };
    }
    if (type === "text_value") {
      return { type, name: row.querySelector(".seg-name").value.trim() };
    }
    return null;
  }).filter(Boolean);
}

function updateGeneratedPatternPreview() {
  const segments = readSegmentsFromDom();
  const { regex } = buildPatternFromSegments(segments);
  generatedPatternEl.textContent = regex || "(empty)";
}

document.getElementById("btn-add-text-seg").addEventListener("click", () => addTextSegmentRow(""));
document.getElementById("btn-add-number-seg").addEventListener("click", () => addNumberSegmentRow("", "decimal", [], null, false));
document.getElementById("btn-add-textval-seg").addEventListener("click", () => addTextValueSegmentRow(""));

function addFieldRow(index, name) {
  const row = document.createElement("div");
  row.className = "editor-row";
  const idxInp = document.createElement("input");
  idxInp.type = "number";
  idxInp.className = "field-index";
  idxInp.min = "0";
  idxInp.value = index !== undefined && index !== null ? index : 0;
  const nameInp = document.createElement("input");
  nameInp.type = "text";
  nameInp.className = "field-name";
  nameInp.placeholder = "Column name";
  nameInp.value = name || "";
  const rm = document.createElement("button");
  rm.className = "rm-btn";
  rm.textContent = "✕";
  rm.title = "Remove";
  rm.addEventListener("click", () => row.remove());
  row.appendChild(idxInp);
  row.appendChild(nameInp);
  row.appendChild(rm);
  fieldsListEl.appendChild(row);
}

document.getElementById("btn-add-field").addEventListener("click", () => {
  addFieldRow(fieldsListEl.querySelectorAll(".editor-row").length, "");
});

function resetEditor() {
  edName.value = "";
  document.querySelector('input[name="ed-mode"][value="regex"]').checked = true;
  toggleModeBlocks();
  segmentsListEl.innerHTML = "";
  addTextSegmentRow("");
  selDelim.value = ",";
  inpDelimCustom.value = ";";
  toggleCustomDelim();
  fieldsListEl.innerHTML = "";
  edLogTemplate.value = "{name}_{timestamp}.csv";
  testResultEl.textContent = "";
}

function loadProfileIntoEditor(profile) {
  edName.value = profile.name || "";
  const isDelim = profile.mode === "delimiter";
  document.querySelector(`input[name="ed-mode"][value="${isDelim ? "delimiter" : "regex"}"]`).checked = true;
  toggleModeBlocks();

  segmentsListEl.innerHTML = "";
  if (profile.builder_segments && profile.builder_segments.length) {
    for (const seg of profile.builder_segments) {
      if (seg.type === "text") addTextSegmentRow(seg.value);
      else if (seg.type === "number") addNumberSegmentRow(seg.name, seg.kind, seg.units, seg.convertTo, seg.addUnitColumn);
      else if (seg.type === "text_value") addTextValueSegmentRow(seg.name);
    }
  } else if (profile.mode === "regex" && profile.regex) {
    // Legacy profile saved without builder pieces — nothing to rebuild into the
    // UI; show the raw pattern read-only and let the user add fresh pieces.
    generatedPatternEl.textContent = `${profile.regex}  (legacy pattern — add pieces below to redefine it)`;
  }
  if (!segmentsListEl.children.length) addTextSegmentRow("");

  if (isDelim) {
    const delim = profile.delimiter ?? ",";
    const isPreset = [...selDelim.options].some(o => o.value === delim && o.value !== "custom");
    if (isPreset) {
      selDelim.value = delim;
    } else {
      selDelim.value = "custom";
      inpDelimCustom.value = delim;
    }
    toggleCustomDelim();
  }
  fieldsListEl.innerHTML = "";
  (profile.fields || []).forEach(f => addFieldRow(f.index, f.name));

  edLogTemplate.value = profile.log_name_template || "{name}_{timestamp}.csv";
  testResultEl.textContent = "";
  updateGeneratedPatternPreview();
}

function gatherEditorProfile() {
  const name = edName.value.trim();
  const mode = document.querySelector('input[name="ed-mode"]:checked').value;
  const logTemplate = edLogTemplate.value.trim() || "{name}_{timestamp}.csv";

  if (mode === "regex") {
    const segments = readSegmentsFromDom();
    const { regex, columns, value_fields } = buildPatternFromSegments(segments);
    return { name, mode, regex, columns, value_fields, builder_segments: segments, log_name_template: logTemplate };
  }

  const delim = selDelim.value === "custom" ? inpDelimCustom.value : selDelim.value;
  const fields = [...fieldsListEl.querySelectorAll(".editor-row")]
    .map(row => ({
      index: parseInt(row.querySelector(".field-index").value, 10),
      name: row.querySelector(".field-name").value.trim(),
    }))
    .filter(f => f.name && !isNaN(f.index));
  const columns = fields.map(f => f.name);
  return { name, mode, delimiter: delim, fields, columns, log_name_template: logTemplate };
}

document.getElementById("btn-test-profile").addEventListener("click", () => {
  if (!lastRawLine) {
    testResultEl.textContent = "No terminal line received yet.";
    return;
  }
  try {
    const profile = gatherEditorProfile();
    const result = jsParseLine(lastRawLine, profile);
    testResultEl.textContent = result
      ? `Match: ${JSON.stringify(result)}`
      : `No match against last line: "${lastRawLine}"`;
  } catch (e) {
    showToast(`Test failed: ${e.message}`);
  }
});

// ── Profile list (REST) ────────────────────────────────────────────────────

function populateProfileDropdown(profiles, selectName) {
  const prev = selectName !== undefined ? selectName : selProfile.value;
  selProfile.innerHTML = '<option value="">— none —</option>';
  for (const p of profiles) {
    const opt = document.createElement("option");
    opt.value = p.name;
    opt.textContent = p.name;
    selProfile.appendChild(opt);
  }
  if (prev && [...selProfile.options].some(o => o.value === prev)) {
    selProfile.value = prev;
  }
}

async function fetchProfiles(selectName) {
  try {
    const resp = await fetch("/profiles");
    const data = await resp.json();
    profilesCache = data.profiles || [];
    populateProfileDropdown(profilesCache, selectName);
  } catch (e) {
    showToast(`Failed to load profiles: ${e.message}`);
  }
}

selProfile.addEventListener("change", () => {
  const name = selProfile.value;
  if (!name) {
    ws.send({ type: "select_profile", name: null });
    return;
  }
  const profile = profilesCache.find(p => p.name === name);
  if (profile) loadProfileIntoEditor(profile);
  ws.send({ type: "select_profile", name });
});

document.getElementById("btn-new-profile").addEventListener("click", () => {
  resetEditor();
  selProfile.value = "";
  openProfileEditor();
});

document.getElementById("btn-edit-profile").addEventListener("click", () => {
  openProfileEditor();
});

document.getElementById("btn-delete-profile").addEventListener("click", async () => {
  const name = selProfile.value;
  if (!name) {
    showToast("Select a profile to delete");
    return;
  }
  if (!confirm(`Delete profile "${name}"?`)) return;
  try {
    const resp = await fetch(`/profiles/${encodeURIComponent(name)}`, { method: "DELETE" });
    if (resp.status !== 204) {
      showToast(`Delete failed (HTTP ${resp.status})`);
      return;
    }
    showToast(`Profile "${name}" deleted`, "info");
    resetEditor();
    await fetchProfiles("");
    ws.send({ type: "select_profile", name: null });
  } catch (e) {
    showToast(`Delete failed: ${e.message}`);
  }
});

document.getElementById("btn-save-profile").addEventListener("click", async () => {
  let profile;
  try {
    profile = gatherEditorProfile();
  } catch (e) {
    showToast(`Could not read profile editor: ${e.message}`);
    return;
  }
  if (!profile.name) {
    showToast("Enter a profile name");
    return;
  }
  if (!profile.columns.length) {
    showToast("Add at least one column");
    return;
  }
  try {
    const resp = await fetch("/profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    });
    if (!resp.ok) {
      showToast(`Save failed: ${await resp.text()}`);
      return;
    }
    showToast(`Profile "${profile.name}" saved`, "info");
    await fetchProfiles(profile.name);
    ws.send({ type: "select_profile", name: profile.name });
  } catch (e) {
    showToast(`Save failed: ${e.message}`);
  }
});

// ── Log files modal ──────────────────────────────────────────────────────────
// The shared log explorer's table (Name/Size/Modified/Download/Rename/Delete)
// doesn't fit in the 340px side panel — the action buttons end up off-screen
// with no way to reach them. Moving it into a wide modal fixes that.

const logFilesModal = document.getElementById("log-files-modal");

function openLogFiles() {
  logFilesModal.classList.remove("hidden");
  logExplorer.refresh();
}
function closeLogFiles() {
  logFilesModal.classList.add("hidden");
}

document.getElementById("btn-open-files").addEventListener("click", openLogFiles);
document.getElementById("btn-log-files-close").addEventListener("click", closeLogFiles);
logFilesModal.addEventListener("click", (e) => {
  if (e.target === logFilesModal) closeLogFiles();
});

// ── Profile editor modal ─────────────────────────────────────────────────────

const profileEditorModal = document.getElementById("profile-editor-modal");

function openProfileEditor() {
  profileEditorModal.classList.remove("hidden");
}
function closeProfileEditor() {
  profileEditorModal.classList.add("hidden");
}

document.getElementById("btn-profile-editor-close").addEventListener("click", closeProfileEditor);
profileEditorModal.addEventListener("click", (e) => {
  if (e.target === profileEditorModal) closeProfileEditor();
});

// ── Pattern builder help modal ──────────────────────────────────────────────

const regexHelpModal = document.getElementById("regex-help-modal");

function openRegexHelp() {
  regexHelpModal.classList.remove("hidden");
}
function closeRegexHelp() {
  regexHelpModal.classList.add("hidden");
}

document.getElementById("btn-regex-help").addEventListener("click", openRegexHelp);
document.getElementById("btn-regex-help-close").addEventListener("click", closeRegexHelp);
regexHelpModal.addEventListener("click", (e) => {
  if (e.target === regexHelpModal) closeRegexHelp(); // click on the dark overlay, not the box
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!regexHelpModal.classList.contains("hidden")) closeRegexHelp();
  if (!profileEditorModal.classList.contains("hidden")) closeProfileEditor();
  if (!logFilesModal.classList.contains("hidden")) closeLogFiles();
});

// ── Logging control ───────────────────────────────────────────────────────

btnLog.addEventListener("click", () => {
  const action = logActive ? "stop" : "start";
  const payload = { type: "logging_control", action };
  if (action === "start") {
    const override = inpLogFilenameOverride.value.trim();
    if (override) payload.filename = override;
  }
  ws.send(payload);
});

// ── Screenshot ────────────────────────────────────────────────────────────

document.getElementById("btn-screenshot").addEventListener("click", async () => {
  if (typeof html2canvas === "undefined") {
    showToast("Screenshot library not loaded");
    return;
  }
  const btn = document.getElementById("btn-screenshot");
  btn.disabled = true;
  btn.textContent = "Saving…";
  try {
    // Shared helper (osip_common/static/common.js): captures via html2canvas
    // and uploads to POST /logs/screenshot, where the server assigns the
    // filename (same timestamp format as CSV logs) instead of the client.
    const data = await osipSaveScreenshotToServer(document.getElementById("panel"), "/logs/screenshot");
    if (data) {
      showToast(`Screenshot saved: ${data.name}`, "info");
      logExplorer.refresh();
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Screenshot";
  }
});

// ── Toast ─────────────────────────────────────────────────────────────────

function showToast(message, kind = "error") {
  const el = document.createElement("div");
  el.className = kind === "info" ? "toast info" : "toast";
  el.textContent = message;
  document.getElementById("toast-container").appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

// ── Init ──────────────────────────────────────────────────────────────────

resetEditor();
fetchProfiles();
