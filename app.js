/* Smart Table — Tableau dashboard extension
 * Shows a worksheet's data as a flexible table: full headers, drag to reorder/resize,
 * show/hide/rename columns, sort, per-column filters, totals, copy and CSV export.
 */
(function () {
  'use strict';

  const SETTINGS_KEY = 'smartTable';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const DEFAULT_LAYOUT = {
    worksheet: '',
    pivot: true,
    mergeRepeats: true,
    rowSelect: false,
    allowViewer: true,
    frozen: 1,
    pageSize: 100,
    compact: false,
    columns: [],   // [{key, label, visible, width, total}] in display order
    sort: [],      // [{key, dir: 1|-1}]
    filters: {},   // key -> {kind:'values', values:[...]} | {kind:'range', min, max}
    search: ''
  };

  const S = {
    authoring: false,
    dashboard: null,
    worksheet: null,
    unregister: [],
    data: { columns: [], rows: [] }, // columns: {key, field, type, measure}; rows: [{cells:[{v,f}]}]
    colIndex: {},                    // key -> index into row cells
    layout: clone(DEFAULT_LAYOUT),
    defaults: null,                  // layout stored in the workbook
    page: 0,
    view: [],                        // filtered+sorted rows
    selectedRow: -1
  };

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

  // ---------------------------------------------------------------- startup
  document.addEventListener('DOMContentLoaded', () => {
    if (!window.tableau || !tableau.extensions) {
      showMessage('The Tableau Extensions library did not load. Open this page from a Tableau dashboard, or add ?demo to the URL to try it with sample data.', true);
      return;
    }
    tableau.extensions.initializeAsync({ configure: () => openDrawer('setDrawer') })
      .then(start)
      .catch((e) => showMessage('Could not start the extension: ' + (e && e.message || e), true));
  });

  async function start() {
    S.authoring = tableau.extensions.environment.mode === 'authoring';
    S.dashboard = tableau.extensions.dashboardContent.dashboard;
    const raw = tableau.extensions.settings.get(SETTINGS_KEY);
    try { S.defaults = raw ? Object.assign(clone(DEFAULT_LAYOUT), JSON.parse(raw)) : null; } catch (e) { S.defaults = null; }

    S.layout = clone(S.defaults || DEFAULT_LAYOUT);
    const sheets = S.dashboard.worksheets;
    if (!sheets.length) { showMessage('Add at least one worksheet to this dashboard, then pick it in the extension settings.', true); return; }
    if (!S.layout.worksheet || !sheets.find((w) => w.name === S.layout.worksheet)) S.layout.worksheet = sheets[0].name;
    if (!S.defaults) S.defaults = clone(S.layout);

    if (!S.authoring && S.layout.allowViewer) {
      const mine = loadLocal(S.layout.worksheet);
      if (mine) S.layout = Object.assign(S.layout, mine, { worksheet: S.layout.worksheet, pivot: S.layout.pivot, rowSelect: S.layout.rowSelect, allowViewer: true });
    }

    wireUi();
    applyChrome();
    await connectSheet();
  }

  async function connectSheet() {
    S.unregister.forEach((u) => { try { u(); } catch (e) { /* ignore */ } });
    S.unregister = [];
    S.worksheet = S.dashboard.worksheets.find((w) => w.name === S.layout.worksheet);
    if (!S.worksheet) { showMessage('Pick a source sheet in the extension settings.', true); return; }
    const reload = debounce(() => loadData(), 250);
    const T = tableau.TableauEventType;
    [T.SummaryDataChanged, T.FilterChanged].forEach((ev) => {
      if (!ev) return;
      try { S.unregister.push(S.worksheet.addEventListener(ev, reload)); } catch (e) { /* event not supported in this version */ }
    });
    if (!T.SummaryDataChanged) {
      try { S.dashboard.getParametersAsync().then((ps) => ps.forEach((p) => S.unregister.push(p.addEventListener(T.ParameterChanged, reload)))); } catch (e) { /* ignore */ }
    }
    await loadData();
  }

  // ---------------------------------------------------------------- data
  async function fetchTable(ws) {
    if (typeof ws.getSummaryDataReaderAsync === 'function') {
      const reader = await ws.getSummaryDataReaderAsync(undefined, { ignoreSelection: true });
      try { return await reader.getAllPagesAsync(); } finally { await reader.releaseAsync(); }
    }
    return ws.getSummaryDataAsync({ ignoreSelection: true, maxRows: 0 });
  }

  const NULLISH = new Set(['%null%', null, undefined]);
  function toCell(dv, type) {
    let v = dv.nativeValue !== undefined ? dv.nativeValue : dv.value;
    let f = dv.formattedValue;
    if (NULLISH.has(v)) v = null;
    if (f === '%null%' || f == null) f = '';
    if (v !== null && type === 'number' && typeof v !== 'number') { const n = Number(v); v = isNaN(n) ? null : n; }
    if (v !== null && type === 'date' && !(v instanceof Date)) { const d = new Date(v); v = isNaN(d) ? null : d; }
    if (v instanceof Date) v = v.getTime();
    return { v, f };
  }
  function typeOf(dt) {
    if (dt === 'int' || dt === 'float') return 'number';
    if (dt === 'date' || dt === 'date-time') return 'date';
    if (dt === 'bool') return 'bool';
    return 'string';
  }
  // "SUM(Sales)" → "Sales", "CNTD(User)" → "Distinct count of User", like Tableau's own headers
  function cleanName(n) {
    const m = /^([A-Z]+)\((.*)\)$/.exec(n);
    if (!m) return n;
    const fn = m[1], inner = m[2];
    if (fn === 'CNTD' || fn === 'COUNTD') return 'Distinct count of ' + inner;
    if (fn === 'CNT' || fn === 'COUNT') return 'Count of ' + inner;
    if (['AGG', 'ATTR', 'SUM', 'AVG', 'MIN', 'MAX', 'MEDIAN', 'DAY', 'MDY', 'MONTH', 'YEAR', 'QUARTER', 'WEEK', 'TDY', 'TMN', 'TQR', 'TWK', 'TYR', 'NONE'].includes(fn)) return inner;
    return n;
  }

  async function loadData() {
    try {
      if (!S.data.rows.length) showMessage('Loading data from “' + S.layout.worksheet + '”…');
      const table = await fetchTable(S.worksheet);
      buildData(table);
      reconcileColumns();
      refresh();
    } catch (e) {
      console.error(e);
      showMessage('Could not read data from “' + S.layout.worksheet + '”: ' + (e && e.message || e), true);
    }
  }

  function buildData(table) {
    const cols = table.columns.map((c, i) => ({ field: c.fieldName, type: typeOf(c.dataType), idx: c.index ?? i }));
    const mnIdx = cols.findIndex((c) => c.field === 'Measure Names');
    const mvIdx = cols.findIndex((c) => c.field === 'Measure Values');

    if (S.layout.pivot && mnIdx >= 0 && mvIdx >= 0) {
      // Long → wide: one column per measure name, one row per combination of the other fields.
      const dims = cols.filter((c, i) => i !== mnIdx && i !== mvIdx);
      const measures = [];
      const mSeen = new Map();
      const groups = new Map();
      for (const r of table.data) {
        const mName = r[cols[mnIdx].idx].formattedValue;
        if (!mSeen.has(mName)) { mSeen.set(mName, measures.length); measures.push(mName); }
        const dimCells = dims.map((d) => toCell(r[d.idx], d.type));
        const gk = dimCells.map((c) => c.f).join('\u0001');
        let g = groups.get(gk);
        if (!g) { g = { dims: dimCells, m: {} }; groups.set(gk, g); }
        g.m[mName] = toCell(r[cols[mvIdx].idx], 'number');
      }
      S.data.columns = dims.map((d) => ({ key: d.field, field: d.field, type: d.type }))
        .concat(measures.map((m) => ({ key: 'MN:' + m, field: m, type: 'number', measure: true })));
      S.data.rows = [...groups.values()].map((g) => ({ cells: g.dims.concat(measures.map((m) => g.m[m] || { v: null, f: '' })) }));
    } else {
      S.data.columns = cols.map((c) => ({ key: c.field, field: c.field, type: c.type }));
      S.data.rows = table.data.map((r) => ({ cells: cols.map((c) => toCell(r[c.idx], c.type)) }));
    }
    S.colIndex = {};
    S.data.columns.forEach((c, i) => { S.colIndex[c.key] = i; });
    S.data.rows.forEach((r, i) => { r.id = i; });
  }

  function reconcileColumns() {
    const have = new Map(S.layout.columns.map((c) => [c.key, c]));
    const next = [];
    for (const c of S.layout.columns) if (S.colIndex[c.key] !== undefined) next.push(c);
    const fresh = [];
    for (const dc of S.data.columns) {
      if (!have.has(dc.key)) fresh.push({ key: dc.key, label: cleanName(dc.field), visible: true, width: 0, total: '' });
    }
    S.layout.columns = next.concat(fresh);
    S.layout.columns.forEach((c) => { if (!c.width) c.width = autoWidth(c); });
    for (const k of Object.keys(S.layout.filters)) if (S.colIndex[k] === undefined) delete S.layout.filters[k];
    S.layout.sort = S.layout.sort.filter((s) => S.colIndex[s.key] !== undefined);
  }

  const measureCtx = document.createElement('canvas').getContext('2d');
  function textWidth(t, bold) { measureCtx.font = (bold ? '600 ' : '') + '12px "Segoe UI", Arial, sans-serif'; return measureCtx.measureText(t).width; }
  function autoWidth(col) {
    const i = S.colIndex[col.key];
    let w = 0;
    const n = Math.min(S.data.rows.length, 300);
    for (let r = 0; r < n; r++) w = Math.max(w, textWidth(S.data.rows[r].cells[i].f));
    // Header can wrap to ~3 lines: size it so the longest word fits and the label needs at most 3 lines.
    const words = String(col.label).split(/\s+/);
    const longestWord = Math.max(...words.map((x) => textWidth(x, true)));
    const headerW = Math.max(longestWord, textWidth(col.label, true) / 3);
    return Math.round(Math.min(320, Math.max(70, w + 20, headerW + 34)));
  }

  // ---------------------------------------------------------------- pipeline
  function colDef(key) { return S.data.columns[S.colIndex[key]]; }
  function visibleCols() { return S.layout.columns.filter((c) => c.visible && S.colIndex[c.key] !== undefined); }

  function passesFilters(row, skipKey) {
    for (const [key, flt] of Object.entries(S.layout.filters)) {
      if (key === skipKey) continue;
      const cell = row.cells[S.colIndex[key]];
      if (flt.kind === 'values') {
        if (!flt.set) flt.set = new Set(flt.values);
        if (!flt.set.has(cell.f)) return false;
      } else if (flt.kind === 'range') {
        if (cell.v === null) { if (flt.min != null || flt.max != null) return false; continue; }
        if (flt.min != null && cell.v < flt.min) return false;
        if (flt.max != null && cell.v > flt.max) return false;
      }
    }
    return true;
  }

  function computeView() {
    const term = S.layout.search.trim().toLowerCase();
    const vis = visibleCols().map((c) => S.colIndex[c.key]);
    let rows = S.data.rows.filter((r) => passesFilters(r));
    if (term) rows = rows.filter((r) => vis.some((i) => r.cells[i].f.toLowerCase().includes(term)));
    if (S.layout.sort.length) {
      const sorts = S.layout.sort.map((s) => ({ i: S.colIndex[s.key], dir: s.dir, type: colDef(s.key).type }));
      const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      rows = rows.slice().sort((a, b) => {
        for (const s of sorts) {
          const x = a.cells[s.i], y = b.cells[s.i];
          if (x.v === null && y.v === null) continue;
          if (x.v === null) return 1;      // nulls last regardless of direction
          if (y.v === null) return -1;
          const c = (typeof x.v === 'number' && typeof y.v === 'number') ? x.v - y.v : coll.compare(x.f, y.f);
          if (c) return c * s.dir;
        }
        return a.id - b.id;
      });
    }
    S.view = rows;
  }

  // ---------------------------------------------------------------- render
  function refresh() {
    for (const f of Object.values(S.layout.filters)) delete f.set;
    computeView();
    const ps = S.layout.pageSize;
    const pages = ps ? Math.max(1, Math.ceil(S.view.length / ps)) : 1;
    if (S.page >= pages) S.page = pages - 1;
    render();
    renderChips();
    renderFooter(pages);
    $('colCount').textContent = visibleCols().length + '/' + S.layout.columns.length;
    persist();
  }

  function render() {
    const cols = visibleCols();
    if (!S.data.columns.length) { showMessage('The sheet “' + S.layout.worksheet + '” has no data.'); return; }
    if (!cols.length) { showMessage('All columns are hidden. Use Columns to show some.'); return; }
    $('message').hidden = true;
    const grid = $('grid');
    grid.hidden = false;
    grid.classList.toggle('row-select', !!S.layout.rowSelect);

    const frozenN = Math.min(S.layout.frozen, cols.length);
    const lefts = [];
    let acc = 0;
    cols.forEach((c, i) => { lefts[i] = acc; acc += c.width; });
    const fz = (i) => i < frozenN ? ` frozen${i === frozenN - 1 ? ' frozen-last' : ''}" style="left:${lefts[i]}px` : '';

    $('colgroup').innerHTML = cols.map((c) => `<col style="width:${c.width}px">`).join('');

    const sortPos = {};
    S.layout.sort.forEach((s, i) => { sortPos[s.key] = { dir: s.dir, n: i + 1 }; });
    $('thead').innerHTML = '<tr>' + cols.map((c, i) => {
      const d = colDef(c.key);
      const sp = sortPos[c.key];
      const ind = sp ? (sp.dir > 0 ? '▲' : '▼') + (S.layout.sort.length > 1 ? sp.n : '') : '';
      const filtered = S.layout.filters[c.key] ? ' filtered' : '';
      const tip = c.label === d.field ? c.label : `${c.label}\n(source: ${d.field})`;
      return `<th data-key="${esc(c.key)}" draggable="${canCustomize()}" class="${d.type === 'number' ? 'num' : ''}${filtered}${fz(i)}" title="${esc(tip)}">` +
        `<div class="th-inner"><span class="th-label">${esc(c.label)}</span><span class="sort-ind">${ind}</span>` +
        `<button class="th-menu" title="Sort, filter, hide…">${filtered ? '⧩' : '▾'}</button></div>` +
        (canCustomize() ? '<div class="resizer"></div>' : '') + '</th>';
    }).join('') + '</tr>';

    const ps = S.layout.pageSize;
    const start = ps ? S.page * ps : 0;
    const rows = ps ? S.view.slice(start, start + ps) : S.view;
    const idx = cols.map((c) => S.colIndex[c.key]);
    const types = cols.map((c) => colDef(c.key).type);
    const mergeN = S.layout.mergeRepeats && !S.layout.search ? frozenN : 0;
    let prev = start > 0 ? S.view[start - 1] : null;
    const out = [];
    for (const r of rows) {
      let same = !!prev; // still matching previous row on leading columns
      let grp = false;
      let html = '';
      for (let j = 0; j < idx.length; j++) {
        const cell = r.cells[idx[j]];
        let cls = types[j] === 'number' ? 'num' : '';
        if (types[j] === 'number' && typeof cell.v === 'number' && cell.v < 0) cls += ' neg';
        if (cell.v === null) cls += ' null';
        if (j < mergeN && types[j] !== 'number') {
          same = same && prev.cells[idx[j]].f === cell.f;
          if (same) cls += ' repeat';
          else if (j === 0 && prev) grp = true;
        }
        const style = j < frozenN ? ` style="left:${lefts[j]}px"` : '';
        if (j < frozenN) cls += ' frozen' + (j === frozenN - 1 ? ' frozen-last' : '');
        html += `<td class="${cls}"${style} title="${esc(cell.f)}">${esc(cell.f)}</td>`;
      }
      out.push(`<tr data-id="${r.id}" class="${grp ? 'grp-start' : ''}${r.id === S.selectedRow ? ' selected' : ''}">${html}</tr>`);
      prev = r;
    }
    $('tbody').innerHTML = out.join('');
    renderTotals(cols, frozenN, lefts);
  }

  function renderTotals(cols, frozenN, lefts) {
    if (!cols.some((c) => c.total)) { $('tfoot').innerHTML = ''; return; }
    const cells = cols.map((c, j) => {
      const style = j < frozenN ? ` style="left:${lefts[j]}px"` : '';
      const fcls = j < frozenN ? ' frozen' + (j === frozenN - 1 ? ' frozen-last' : '') : '';
      if (j === 0 && !c.total) return `<td class="${fcls}"${style}>Total</td>`;
      if (!c.total) return `<td class="${fcls}"${style}></td>`;
      const i = S.colIndex[c.key];
      const vals = S.view.map((r) => r.cells[i].v).filter((v) => typeof v === 'number');
      let v = null;
      if (c.total === 'count') v = S.view.filter((r) => r.cells[i].f !== '').length;
      else if (vals.length) {
        if (c.total === 'sum') v = vals.reduce((a, b) => a + b, 0);
        if (c.total === 'avg') v = vals.reduce((a, b) => a + b, 0) / vals.length;
        if (c.total === 'min') v = Math.min(...vals);
        if (c.total === 'max') v = Math.max(...vals);
      }
      const label = { sum: 'Sum', avg: 'Avg', min: 'Min', max: 'Max', count: 'Count' }[c.total];
      const txt = v === null ? '' : (c.total === 'count' ? v.toLocaleString() : formatLike(c.key, v));
      return `<td class="num${fcls}"${style} title="${label}">${esc(txt)}</td>`;
    });
    $('tfoot').innerHTML = '<tr>' + cells.join('') + '</tr>';
  }

  // Format a computed number the way Tableau formats that column (percent, decimals).
  function formatLike(key, v) {
    const i = S.colIndex[key];
    let pct = 0, dec = 0, n = 0;
    for (const r of S.data.rows) {
      const c = r.cells[i];
      if (typeof c.v !== 'number' || !c.f) continue;
      n++;
      if (/%\s*$/.test(c.f)) pct++;
      const m = /[.,](\d+)\s*%?\s*$/.exec(c.f);
      if (m) dec = Math.max(dec, m[1].length);
      if (n > 200) break;
    }
    dec = Math.min(dec, 2);
    if (n && pct / n > 0.5) return (v * 100).toLocaleString(undefined, { maximumFractionDigits: dec, minimumFractionDigits: dec }) + '%';
    return v.toLocaleString(undefined, { maximumFractionDigits: Math.max(dec, 1), minimumFractionDigits: dec });
  }

  function renderChips() {
    const chips = [];
    for (const [key, f] of Object.entries(S.layout.filters)) {
      const c = S.layout.columns.find((x) => x.key === key);
      const d = colDef(key);
      let desc;
      if (f.kind === 'values') desc = f.values.length === 1 ? (f.values[0] || '(blank)') : f.values.length + ' selected';
      else {
        const fmt = (x) => d.type === 'date' ? new Date(x).toISOString().slice(0, 10) : x;
        desc = f.min != null && f.max != null ? `${fmt(f.min)} – ${fmt(f.max)}` : f.min != null ? `≥ ${fmt(f.min)}` : `≤ ${fmt(f.max)}`;
      }
      chips.push(`<span class="chip" data-key="${esc(key)}" title="Edit filter"><span><b>${esc(c ? c.label : key)}:</b> ${esc(desc)}</span><button class="x" data-clear="${esc(key)}" title="Remove filter">×</button></span>`);
    }
    if (chips.length > 1) chips.push('<span class="chip clear-all" data-clear="*">Clear all</span>');
    $('chips').innerHTML = chips.join('');
  }

  function renderFooter(pages) {
    const ps = S.layout.pageSize;
    const total = S.data.rows.length, shown = S.view.length;
    const a = shown ? (ps ? S.page * ps + 1 : 1) : 0;
    const b = ps ? Math.min(shown, (S.page + 1) * ps) : shown;
    $('rowInfo').textContent = `Showing ${a.toLocaleString()}–${b.toLocaleString()} of ${shown.toLocaleString()} rows` + (shown !== total ? ` (filtered from ${total.toLocaleString()})` : '');
    $('pgInfo').textContent = `Page ${S.page + 1} of ${pages}`;
    $('pgFirst').disabled = $('pgPrev').disabled = S.page === 0;
    $('pgNext').disabled = $('pgLast').disabled = S.page >= pages - 1;
    $('pageSize').value = String(ps);
    document.querySelector('.pager').style.display = ps && pages > 1 ? '' : 'none';
  }

  function showMessage(msg, isErr) {
    const m = $('message');
    m.hidden = false; m.textContent = msg; m.classList.toggle('error', !!isErr);
    $('grid').hidden = true;
  }

  function toast(msg) {
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 2200);
  }

  // ---------------------------------------------------------------- persistence
  function canCustomize() { return S.authoring || S.layout.allowViewer; }
  function localKey(ws) { return 'smartTable|' + (S.dashboard ? S.dashboard.name : '') + '|' + (ws || ''); }
  function loadLocal(ws) { try { const s = localStorage.getItem(localKey(ws)); return s ? JSON.parse(s) : null; } catch (e) { return null; } }
  function serializable() {
    const l = clone(Object.assign({}, S.layout, { filters: {} }));
    for (const [k, f] of Object.entries(S.layout.filters)) l.filters[k] = f.kind === 'values' ? { kind: 'values', values: f.values } : { kind: 'range', min: f.min, max: f.max };
    return l;
  }
  const persist = debounce(() => {
    const l = serializable();
    if (S.authoring) {
      const json = JSON.stringify(l);
      if (json === tableau.extensions.settings.get(SETTINGS_KEY)) return;
      tableau.extensions.settings.set(SETTINGS_KEY, json);
      $('saveState').textContent = 'Saving…';
      tableau.extensions.settings.saveAsync()
        .then(() => { S.defaults = clone(l); $('saveState').textContent = 'Saved to workbook ' + new Date().toLocaleTimeString(); })
        .catch((e) => { $('saveState').textContent = 'Could not save: ' + (e && e.message || e); });
    } else if (S.layout.allowViewer) {
      try { localStorage.setItem(localKey(l.worksheet), JSON.stringify(l)); } catch (e) { /* storage blocked */ }
    }
  }, 600);

  // ---------------------------------------------------------------- UI wiring
  function applyChrome() {
    document.body.classList.toggle('compact', !!S.layout.compact);
    $('btnDensity').classList.toggle('on', !!S.layout.compact);
    $('btnSettings').style.display = S.authoring ? '' : 'none';
    $('btnColumns').style.display = canCustomize() ? '' : 'none';
    $('btnReset').style.display = canCustomize() ? '' : 'none';
    $('btnReset').title = S.authoring ? 'Clear sorting, filters and column changes' : 'Return to the dashboard\'s default layout';
    $('search').value = S.layout.search || '';
  }

  function wireUi() {
    $('search').addEventListener('input', debounce((e) => { S.layout.search = e.target.value; S.page = 0; refresh(); }, 200));
    $('pageSize').addEventListener('change', (e) => { S.layout.pageSize = +e.target.value; S.page = 0; refresh(); });
    $('pgFirst').onclick = () => { S.page = 0; refresh(); };
    $('pgPrev').onclick = () => { S.page--; refresh(); };
    $('pgNext').onclick = () => { S.page++; refresh(); };
    $('pgLast').onclick = () => { S.page = 1e9; refresh(); };
    $('btnDensity').onclick = () => { S.layout.compact = !S.layout.compact; applyChrome(); refresh(); };
    $('btnColumns').onclick = () => toggleDrawer('colDrawer');
    $('btnSettings').onclick = () => toggleDrawer('setDrawer');
    $('btnExport').onclick = exportCsv;
    $('btnCopy').onclick = copyTable;
    $('btnReset').onclick = resetLayout;
    document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => { $(b.dataset.close).hidden = true; }; });

    $('chips').addEventListener('click', (e) => {
      const clr = e.target.closest('[data-clear]');
      if (clr) {
        if (clr.dataset.clear === '*') S.layout.filters = {}; else delete S.layout.filters[clr.dataset.clear];
        S.page = 0; refresh(); return;
      }
      const chip = e.target.closest('.chip[data-key]');
      if (chip) openFilter(chip.dataset.key, chip.getBoundingClientRect());
    });

    wireHeader();
    wireBody();
    wireColumnDrawer();
    wireSettings();

    document.addEventListener('mousedown', (e) => {
      const pop = $('popover');
      if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('.th-menu') && !e.target.closest('.chip')) pop.hidden = true;
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('popover').hidden = true; } });
  }

  function wireHeader() {
    const thead = $('thead');
    thead.addEventListener('click', (e) => {
      const th = e.target.closest('th');
      if (!th || e.target.closest('.resizer')) return;
      const key = th.dataset.key;
      if (e.target.closest('.th-menu')) { openColumnMenu(key, e.target.closest('.th-menu').getBoundingClientRect()); return; }
      cycleSort(key, e.shiftKey);
    });

    // Resize
    thead.addEventListener('mousedown', (e) => {
      const rz = e.target.closest('.resizer');
      if (!rz) return;
      e.preventDefault(); e.stopPropagation();
      const th = rz.closest('th');
      const col = S.layout.columns.find((c) => c.key === th.dataset.key);
      const startX = e.clientX, startW = col.width;
      rz.classList.add('active');
      const colEl = $('colgroup').children[[...th.parentNode.children].indexOf(th)];
      const move = (ev) => { col.width = Math.max(40, startW + ev.clientX - startX); colEl.style.width = col.width + 'px'; };
      const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); rz.classList.remove('active'); refresh(); };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    thead.addEventListener('dblclick', (e) => {
      const rz = e.target.closest('.resizer');
      if (!rz) return;
      const col = S.layout.columns.find((c) => c.key === rz.closest('th').dataset.key);
      col.width = autoWidth(col); refresh();
    });

    // Drag to reorder
    let dragKey = null;
    thead.addEventListener('dragstart', (e) => {
      const th = e.target.closest('th');
      if (!th) return;
      dragKey = th.dataset.key;
      th.classList.add('drag-src');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', dragKey); } catch (err) { /* IE */ }
    });
    const clearMarks = () => thead.querySelectorAll('th').forEach((t) => t.classList.remove('drop-before', 'drop-after', 'drag-src'));
    thead.addEventListener('dragover', (e) => {
      const th = e.target.closest('th');
      if (!th || !dragKey) return;
      e.preventDefault();
      const r = th.getBoundingClientRect();
      const after = e.clientX > r.left + r.width / 2;
      thead.querySelectorAll('th').forEach((t) => t.classList.remove('drop-before', 'drop-after'));
      if (th.dataset.key !== dragKey) th.classList.add(after ? 'drop-after' : 'drop-before');
    });
    thead.addEventListener('drop', (e) => {
      const th = e.target.closest('th');
      e.preventDefault();
      if (th && dragKey && th.dataset.key !== dragKey) {
        const r = th.getBoundingClientRect();
        moveColumn(dragKey, th.dataset.key, e.clientX > r.left + r.width / 2);
      }
      dragKey = null; clearMarks();
    });
    thead.addEventListener('dragend', () => { dragKey = null; clearMarks(); });
  }

  function moveColumn(key, targetKey, after) {
    const cols = S.layout.columns;
    const from = cols.findIndex((c) => c.key === key);
    const [c] = cols.splice(from, 1);
    let to = cols.findIndex((x) => x.key === targetKey);
    if (after) to++;
    cols.splice(to, 0, c);
    refresh();
    if (!$('colDrawer').hidden) renderColumnList();
  }

  function cycleSort(key, multi) {
    const cur = S.layout.sort.find((s) => s.key === key);
    const isNum = colDef(key).type !== 'string';
    const first = isNum ? -1 : 1; // numbers default to high→low
    if (!multi) {
      if (!cur || S.layout.sort.length > 1) S.layout.sort = [{ key, dir: cur ? cur.dir : first }];
      else if (cur.dir === first) cur.dir = -first;
      else S.layout.sort = [];
    } else {
      if (!cur) S.layout.sort.push({ key, dir: first });
      else if (cur.dir === first) cur.dir = -first;
      else S.layout.sort = S.layout.sort.filter((s) => s.key !== key);
    }
    S.page = 0; refresh();
  }

  function wireBody() {
    $('tbody').addEventListener('click', async (e) => {
      if (!S.layout.rowSelect) return;
      const tr = e.target.closest('tr');
      if (!tr) return;
      const id = +tr.dataset.id;
      const row = S.data.rows[id];
      const T = tableau.SelectionUpdateType;
      try {
        if (S.selectedRow === id) {
          S.selectedRow = -1;
          await S.worksheet.clearSelectedMarksAsync();
        } else {
          S.selectedRow = id;
          const crit = S.data.columns
            .map((c, i) => ({ c, cell: row.cells[i] }))
            .filter((x) => !x.c.measure && x.c.type !== 'number' && x.cell.v !== null && !/^(AGG|SUM|AVG|MIN|MAX|CNT|CNTD|MEDIAN)\(/.test(x.c.field))
            .map((x) => ({ fieldName: x.c.field, value: [x.c.type === 'date' ? x.cell.f : x.cell.v] }));
          await S.worksheet.selectMarksByValueAsync(crit, T.Replace);
        }
      } catch (err) { console.warn(err); toast('Could not select that row on the sheet.'); }
      $('tbody').querySelectorAll('tr.selected').forEach((t) => t.classList.remove('selected'));
      if (S.selectedRow >= 0) tr.classList.add('selected');
    });
  }

  // ---------------------------------------------------------------- popovers
  function placePopover(rect) {
    const pop = $('popover');
    pop.hidden = false;
    const w = pop.offsetWidth, h = pop.offsetHeight;
    let left = Math.min(rect.left, window.innerWidth - w - 6);
    let top = rect.bottom + 4;
    if (top + h > window.innerHeight - 6) top = Math.max(6, rect.top - h - 4);
    pop.style.left = Math.max(6, left) + 'px';
    pop.style.top = top + 'px';
  }

  function openColumnMenu(key, rect) {
    const col = S.layout.columns.find((c) => c.key === key);
    const d = colDef(key);
    const cur = S.layout.sort.find((s) => s.key === key);
    const vis = visibleCols();
    const pos = vis.findIndex((c) => c.key === key);
    const sortLbl = d.type === 'number' ? ['Smallest → largest', 'Largest → smallest'] : d.type === 'date' ? ['Oldest → newest', 'Newest → oldest'] : ['A → Z', 'Z → A'];
    const totals = d.type === 'number'
      ? `<div class="sub">Total row</div><div class="row">${['', 'sum', 'avg', 'min', 'max'].map((t) => `<button class="mi${(col.total || '') === t ? ' on' : ''}" data-total="${t}">${t ? t[0].toUpperCase() + t.slice(1) : 'None'}</button>`).join('')}</div>`
      : `<div class="sub">Total row</div><div class="row">${['', 'count'].map((t) => `<button class="mi${(col.total || '') === t ? ' on' : ''}" data-total="${t}">${t ? 'Count' : 'None'}</button>`).join('')}</div>`;
    const pop = $('popover');
    pop.innerHTML =
      `<div class="title">${esc(col.label)}</div>` +
      `<button class="mi${cur && cur.dir === 1 ? ' on' : ''}" data-act="asc">Sort ${sortLbl[0]}</button>` +
      `<button class="mi${cur && cur.dir === -1 ? ' on' : ''}" data-act="desc">Sort ${sortLbl[1]}</button>` +
      (cur ? '<button class="mi" data-act="nosort">Clear sort</button>' : '') +
      '<hr>' +
      `<button class="mi" data-act="filter">Filter…${S.layout.filters[key] ? ' (active)' : ''}</button>` +
      (S.layout.filters[key] ? '<button class="mi" data-act="clearfilter">Clear filter</button>' : '') +
      (canCustomize() ? '<hr>' +
        '<button class="mi" data-act="hide">Hide column</button>' +
        '<button class="mi" data-act="rename">Rename…</button>' +
        `<button class="mi" data-act="freeze">${S.layout.frozen === pos + 1 ? 'Unfreeze columns' : 'Freeze columns up to here'}</button>` +
        '<button class="mi" data-act="fit">Auto-fit width</button>' +
        '<hr>' + totals : '');
    placePopover(rect);
    pop.onclick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.total !== undefined) { col.total = b.dataset.total; pop.hidden = true; refresh(); return; }
      const act = b.dataset.act;
      pop.hidden = true;
      if (act === 'asc' || act === 'desc') { S.layout.sort = [{ key, dir: act === 'asc' ? 1 : -1 }]; S.page = 0; }
      if (act === 'nosort') S.layout.sort = S.layout.sort.filter((s) => s.key !== key);
      if (act === 'filter') { openFilter(key, rect); return; }
      if (act === 'clearfilter') delete S.layout.filters[key];
      if (act === 'hide') col.visible = false;
      if (act === 'rename') {
        pop.innerHTML = `<div class="title">Rename column</div><div class="fpanel"><input id="rnInput" class="input" value="${esc(col.label)}">` +
          `<div class="hint">Source field: ${esc(colDef(key).field)}</div>` +
          '<div class="fbtns"><button class="btn sm" id="rnDefault">Use original</button><button class="btn sm primary" id="rnOk">Rename</button></div></div>';
        placePopover(rect);
        pop.onclick = null;
        const done = (v) => { if (v && v.trim()) col.label = v.trim(); pop.hidden = true; refresh(); if (!$('colDrawer').hidden) renderColumnList(); };
        $('rnOk').onclick = () => done($('rnInput').value);
        $('rnDefault').onclick = () => done(cleanName(colDef(key).field));
        $('rnInput').onkeydown = (ev) => { if (ev.key === 'Enter') done($('rnInput').value); };
        $('rnInput').select();
        return;
      }
      if (act === 'freeze') { S.layout.frozen = S.layout.frozen === pos + 1 ? 0 : pos + 1; $('setFrozen').value = String(Math.min(S.layout.frozen, 4)); }
      if (act === 'fit') col.width = autoWidth(col);
      refresh();
      if (!$('colDrawer').hidden) renderColumnList();
    };
  }

  function openFilter(key, rect) {
    const col = S.layout.columns.find((c) => c.key === key);
    const d = colDef(key);
    const i = S.colIndex[key];
    const cur = S.layout.filters[key];
    const pop = $('popover');
    pop.onclick = null;

    if (d.type === 'number' || d.type === 'date') {
      const isDate = d.type === 'date';
      const toInput = (v) => v == null ? '' : isDate ? new Date(v).toISOString().slice(0, 10) : v;
      const vals = S.data.rows.map((r) => r.cells[i].v).filter((v) => v !== null);
      const lo = vals.length ? Math.min(...vals) : null, hi = vals.length ? Math.max(...vals) : null;
      pop.innerHTML = `<div class="title">Filter: ${esc(col.label)}</div><div class="fpanel">` +
        `<div class="hint">Data ranges from ${esc(toInput(lo))} to ${esc(toInput(hi))}.${d.type === 'number' && /%/.test((S.data.rows[0] || { cells: [] }).cells[i]?.f || '') ? ' Percentages are stored as decimals (50% = 0.5).' : ''}</div>` +
        `<div class="frange"><label for="fMin">${isDate ? 'From' : 'At least'}</label><input id="fMin" class="input" type="${isDate ? 'date' : 'number'}" step="any" value="${esc(toInput(cur && cur.min))}">` +
        `<label for="fMax">${isDate ? 'To' : 'At most'}</label><input id="fMax" class="input" type="${isDate ? 'date' : 'number'}" step="any" value="${esc(toInput(cur && cur.max))}"></div>` +
        `<div class="fbtns"><button class="btn sm" id="fClear">Clear</button><button class="btn sm primary" id="fApply">Apply</button></div></div>`;
      placePopover(rect);
      const read = (id) => {
        const s = $(id).value;
        if (s === '') return null;
        if (isDate) { const t = Date.parse(s + 'T00:00:00Z'); return id === 'fMax' ? t + 86399999 : t; }
        return Number(s);
      };
      $('fApply').onclick = () => {
        const min = read('fMin'), max = read('fMax');
        if (min == null && max == null) delete S.layout.filters[key]; else S.layout.filters[key] = { kind: 'range', min, max };
        pop.hidden = true; S.page = 0; refresh();
      };
      $('fClear').onclick = () => { delete S.layout.filters[key]; pop.hidden = true; S.page = 0; refresh(); };
      $('fMin').focus();
      return;
    }

    // Value list (respects the other active filters, like Tableau's "only relevant values")
    const counts = new Map();
    for (const r of S.data.rows) {
      if (!passesFilters(r, key)) continue;
      const f = r.cells[i].f;
      counts.set(f, (counts.get(f) || 0) + 1);
    }
    const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    const values = [...counts.keys()].sort(coll.compare);
    const chosen = new Set(cur ? cur.values : values);
    pop.innerHTML = `<div class="title">Filter: ${esc(col.label)}</div><div class="fpanel">` +
      `<input id="fSearch" class="input" type="search" placeholder="Search ${values.length.toLocaleString()} values…">` +
      `<div class="drawer-actions"><button class="link" id="fAll">Select all</button><button class="link" id="fNone">Select none</button><button class="link" id="fOnly" title="Keep only the values that match the search">Only matches</button></div>` +
      `<div class="fvals" id="fVals"></div>` +
      `<div class="fbtns"><button class="btn sm" id="fClear">Clear</button><button class="btn sm primary" id="fApply">Apply</button></div></div>`;
    const MAX = 1000;
    const drawVals = () => {
      const t = $('fSearch').value.toLowerCase();
      const list = values.filter((v) => v.toLowerCase().includes(t));
      $('fVals').innerHTML = list.slice(0, MAX).map((v) =>
        `<label><input type="checkbox" data-v="${esc(v)}"${chosen.has(v) ? ' checked' : ''}><span class="lbl" title="${esc(v)}">${esc(v || '(blank)')}</span><span class="cnt">${counts.get(v)}</span></label>`).join('') +
        (list.length > MAX ? `<div class="sub">${(list.length - MAX).toLocaleString()} more — refine the search</div>` : '');
      return list;
    };
    drawVals();
    placePopover(rect);
    $('fVals').onchange = (e) => { const v = e.target.dataset.v; if (e.target.checked) chosen.add(v); else chosen.delete(v); };
    $('fSearch').oninput = drawVals;
    $('fAll').onclick = () => { drawVals().forEach((v) => chosen.add(v)); drawVals(); };
    $('fNone').onclick = () => { drawVals().forEach((v) => chosen.delete(v)); drawVals(); };
    $('fOnly').onclick = () => { const l = drawVals(); chosen.clear(); l.forEach((v) => chosen.add(v)); drawVals(); };
    $('fApply').onclick = () => {
      if (values.every((v) => chosen.has(v))) delete S.layout.filters[key];
      else S.layout.filters[key] = { kind: 'values', values: [...chosen] };
      pop.hidden = true; S.page = 0; refresh();
    };
    $('fClear').onclick = () => { delete S.layout.filters[key]; pop.hidden = true; S.page = 0; refresh(); };
    $('fSearch').focus();
  }

  // ---------------------------------------------------------------- drawers
  function toggleDrawer(id) { const d = $(id); if (d.hidden) openDrawer(id); else d.hidden = true; }
  function openDrawer(id) {
    ['colDrawer', 'setDrawer'].forEach((x) => { $(x).hidden = x !== id; });
    if (id === 'colDrawer') renderColumnList();
    if (id === 'setDrawer') fillSettings();
  }

  function renderColumnList() {
    const t = $('colSearch').value.toLowerCase();
    $('colList').innerHTML = S.layout.columns.map((c) => {
      const d = colDef(c.key);
      if (!d) return '';
      const match = !t || c.label.toLowerCase().includes(t) || d.field.toLowerCase().includes(t);
      const typ = { number: '#', date: 'date', string: 'Abc', bool: 'T/F' }[d.type];
      return `<li data-key="${esc(c.key)}" draggable="${!t}" style="${match ? '' : 'display:none'}">` +
        `<span class="grip" title="Drag to reorder">⋮⋮</span>` +
        `<input type="checkbox" data-vis${c.visible ? ' checked' : ''} title="Show / hide">` +
        `<div class="col-name"><input type="text" value="${esc(c.label)}" data-label title="Click to rename">` +
        (c.label !== cleanName(d.field) ? `<div class="col-src" title="${esc(d.field)}">${esc(d.field)}</div>` : '') + '</div>' +
        `<span class="type-tag">${typ}</span></li>`;
    }).join('');
  }

  function wireColumnDrawer() {
    const list = $('colList');
    $('colSearch').addEventListener('input', renderColumnList);
    $('colShowAll').onclick = () => { S.layout.columns.forEach((c) => { c.visible = true; }); renderColumnList(); refresh(); };
    $('colHideAll').onclick = () => { S.layout.columns.forEach((c) => { c.visible = false; }); renderColumnList(); refresh(); };
    $('colAutofit').onclick = () => { S.layout.columns.forEach((c) => { c.width = autoWidth(c); }); refresh(); };
    list.addEventListener('change', (e) => {
      const li = e.target.closest('li');
      const col = S.layout.columns.find((c) => c.key === li.dataset.key);
      if (e.target.hasAttribute('data-vis')) { col.visible = e.target.checked; refresh(); }
      if (e.target.hasAttribute('data-label')) {
        const d = colDef(col.key);
        col.label = e.target.value.trim() || cleanName(d.field);
        refresh(); renderColumnList();
      }
    });
    list.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.hasAttribute('data-label')) e.target.blur(); });

    let dragKey = null;
    list.addEventListener('dragstart', (e) => {
      const li = e.target.closest('li');
      if (!li || e.target.tagName === 'INPUT') { e.preventDefault(); return; }
      dragKey = li.dataset.key; li.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', dragKey); } catch (err) { /* ignore */ }
    });
    const clear = () => list.querySelectorAll('li').forEach((l) => l.classList.remove('drop-before', 'drop-after', 'dragging'));
    list.addEventListener('dragover', (e) => {
      const li = e.target.closest('li');
      if (!li || !dragKey) return;
      e.preventDefault();
      const r = li.getBoundingClientRect();
      list.querySelectorAll('li').forEach((l) => l.classList.remove('drop-before', 'drop-after'));
      if (li.dataset.key !== dragKey) li.classList.add(e.clientY > r.top + r.height / 2 ? 'drop-after' : 'drop-before');
    });
    list.addEventListener('drop', (e) => {
      e.preventDefault();
      const li = e.target.closest('li');
      if (li && dragKey && li.dataset.key !== dragKey) {
        const r = li.getBoundingClientRect();
        moveColumn(dragKey, li.dataset.key, e.clientY > r.top + r.height / 2);
      }
      dragKey = null; clear();
    });
    list.addEventListener('dragend', () => { dragKey = null; clear(); });
  }

  function fillSettings() {
    const sel = $('setSheet');
    sel.innerHTML = S.dashboard.worksheets.map((w) => `<option${w.name === S.layout.worksheet ? ' selected' : ''}>${esc(w.name)}</option>`).join('');
    $('setPivot').checked = !!S.layout.pivot;
    $('setMerge').checked = !!S.layout.mergeRepeats;
    $('setRowSelect').checked = !!S.layout.rowSelect;
    $('setViewer').checked = !!S.layout.allowViewer;
    $('setFrozen').value = String(Math.min(S.layout.frozen, 4));
  }

  function wireSettings() {
    $('setSheet').onchange = async (e) => {
      S.layout = Object.assign(clone(DEFAULT_LAYOUT), {
        worksheet: e.target.value, pivot: S.layout.pivot, mergeRepeats: S.layout.mergeRepeats,
        rowSelect: S.layout.rowSelect, allowViewer: S.layout.allowViewer, frozen: S.layout.frozen,
        pageSize: S.layout.pageSize, compact: S.layout.compact
      });
      S.data = { columns: [], rows: [] }; S.page = 0; S.selectedRow = -1;
      await connectSheet();
    };
    $('setPivot').onchange = (e) => { S.layout.pivot = e.target.checked; S.layout.columns = []; S.layout.filters = {}; S.layout.sort = []; loadData(); };
    $('setMerge').onchange = (e) => { S.layout.mergeRepeats = e.target.checked; refresh(); };
    $('setRowSelect').onchange = (e) => { S.layout.rowSelect = e.target.checked; refresh(); };
    $('setViewer').onchange = (e) => { S.layout.allowViewer = e.target.checked; refresh(); };
    $('setFrozen').onchange = (e) => { S.layout.frozen = +e.target.value; refresh(); };
  }

  // ---------------------------------------------------------------- reset / export
  function resetLayout() {
    if (S.authoring) {
      const b = $('btnReset');
      if (!b.dataset.armed) {
        b.dataset.armed = '1'; b.textContent = 'Click again to reset';
        setTimeout(() => { delete b.dataset.armed; b.textContent = 'Reset'; }, 3000);
        return;
      }
      delete b.dataset.armed; b.textContent = 'Reset';
      const keep = { worksheet: S.layout.worksheet, pivot: S.layout.pivot, mergeRepeats: S.layout.mergeRepeats, rowSelect: S.layout.rowSelect, allowViewer: S.layout.allowViewer };
      S.layout = Object.assign(clone(DEFAULT_LAYOUT), keep);
    } else {
      try { localStorage.removeItem(localKey(S.layout.worksheet)); } catch (e) { /* ignore */ }
      S.layout = clone(S.defaults);
    }
    S.page = 0;
    applyChrome();
    reconcileColumns();
    refresh();
    toast('Layout reset');
  }

  function tableText(sep) {
    const cols = visibleCols();
    const idx = cols.map((c) => S.colIndex[c.key]);
    const q = sep === ','
      ? (s) => /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
      : (s) => String(s).replace(/[\t\r\n]+/g, ' ');
    const lines = [cols.map((c) => q(c.label)).join(sep)];
    for (const r of S.view) lines.push(idx.map((i) => q(r.cells[i].f)).join(sep));
    return lines.join('\r\n');
  }

  function exportCsv() {
    const csv = '﻿' + tableText(',');
    const name = (S.layout.worksheet || 'table').replace(/[^\w\- ]+/g, '').trim() + '.csv';
    try {
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      toast(`Exported ${S.view.length.toLocaleString()} rows`);
    } catch (e) {
      copyTable();
    }
  }

  async function copyTable() {
    const txt = tableText('\t');
    try {
      await navigator.clipboard.writeText(txt);
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch (err) { toast('Copy was blocked by the browser'); ta.remove(); return; }
      ta.remove();
    }
    toast(`Copied ${S.view.length.toLocaleString()} rows — paste into Excel`);
  }
})();
