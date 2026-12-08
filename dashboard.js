/**
 * dashboard.js - lead table + Filter Builder + CSV / XLSX / JSON export.
 *
 * The filter's single structure (filterEngine.js format) flows straight from
 * the builder: prune incomplete rows -> validate -> JSON textarea -> status
 * -> render. The table AND all three exports use the same filtered set.
 */

'use strict';

const PREFERRED_FIELDS = [
  'name',
  'searchTerm',
  'phone',
  'website',
  'address',
  'category',
  'rating',
  'reviews',
  'placeID',
  'cid',
  'latitude',
  'longitude',
  'hours',
  'tags',
];
const FILTER_KEY = 'mapsLeadGrabber.filter';
const THEME_KEY = 'mapsLeadGrabber.theme';

const { OPS, validateFilter, filterData } = window.FilterEngine;
const Builder = window.FilterBuilder;
const LeadStore = window.LeadStore;

let allLeads = [];
let activeFilter = null;
let sortCol = null; // column key currently sorted, or null
let sortDir = 'asc'; // 'asc' | 'desc'
let pageSize = 50; // rows per page
let page = 1; // current page (1-based)
const hiddenCols = new Set(); // column keys hidden via the column chooser
let lastTypeSig = ''; // last column-type signature the builder was rendered with
const selected = new Set(); // dedupe keys of checked rows (bulk actions)
let currentFiltered = []; // filtered + sorted rows from the last render

// ------------------------------------------------------------------
// Load + live refresh
// ------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
  Builder.init({
    mount: '#filter-builder',
    getColumns: () => collectColumns(allLeads),
    getColumnTypes: columnTypes,
    state: loadSaved(),
    onChange: applyFilter,
  });

  LeadStore.read().then((rows) => {
    allLeads = rows;
    syncBuilderTypes();
    render();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.leads) {
      allLeads = (changes.leads.newValue || []).map(LeadStore.normalize);
      syncBuilderTypes();
      render();
    }
  });

  bindActions();
  initTheme();
});

/** Add/remove the explicit theme override and sync the switcher. */
function applyTheme(mode) {
  const root = document.documentElement;
  if (mode === 'light' || mode === 'dark') {
    root.setAttribute('data-theme', mode);
  } else {
    root.removeAttribute('data-theme');
  }
  const sel = document.getElementById('theme');
  if (sel && sel.value !== mode) sel.value = mode;
}

/** Read the saved choice (auto by default) and apply it. */
function initTheme() {
  let cached = 'auto';
  try {
    cached = localStorage.getItem(THEME_KEY) || 'auto';
  } catch (e) {
    /* ignore */
  }
  applyTheme(cached);
  // chrome.storage holds the value the Maps overlay reads. If it exists it
  // wins; otherwise seed it from the local cache.
  try {
    chrome.storage.local.get('theme', (res) => {
      const shared = res && res.theme;
      if (shared) {
        applyTheme(shared);
        try {
          localStorage.setItem(THEME_KEY, shared);
        } catch (e) {
          /* ignore */
        }
      } else {
        chrome.storage.local.set({ theme: cached });
      }
    });
  } catch (e) {
    /* ignore */
  }
}

/** Persist the choice for this page and for the Maps overlay. */
function saveTheme(mode) {
  try {
    localStorage.setItem(THEME_KEY, mode);
  } catch (e) {
    /* ignore */
  }
  try {
    chrome.storage.local.set({ theme: mode });
  } catch (e) {
    /* ignore */
  }
}

function loadSaved() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(FILTER_KEY) || 'null');
  } catch (e) {
    /* ignore */
  }
  if (saved) {
    try {
      validateFilter(saved);
    } catch (e) {
      saved = null;
    }
  }
  activeFilter = saved; // a valid saved filter applies immediately
  return saved;
}

// ------------------------------------------------------------------
// Filter application: prune -> build -> text -> status -> render
// Called by every action: UI change, Apply JSON, Clear.
// ------------------------------------------------------------------
function applyFilter() {
  let active = null;
  try {
    active = prune(Builder.getState());
    if (active) validateFilter(active);
  } catch (e) {
    setFilterStatus(e.message, 'err');
    render();
    return;
  }

  activeFilter = active;
  const json = active ? JSON.stringify(active, null, 2) : '';
  document.getElementById('filter-input').value = json;
  try {
    if (active) localStorage.setItem(FILTER_KEY, json);
    else localStorage.removeItem(FILTER_KEY);
  } catch (e) {
    /* ignore */
  }
  setFilterStatus(active ? 'Filter applied.' : 'No filter - showing all rows.', 'ok');
  page = 1;
  render();
}

/** Copy of the state minus incomplete rows (no column / empty value). */
function prune(node) {
  if (Array.isArray(node.children)) {
    const kids = node.children.map(prune).filter(Boolean);
    return kids.length ? { logic: node.logic, children: kids } : null;
  }
  if (!node.field || !OPS[node.op]) return null;
  const spec = OPS[node.op];
  if (spec.needsValue && missing(node.value)) return null;
  if (spec.needsValue2 && missing(node.value2)) return null;
  const out = { field: node.field, op: node.op };
  if (spec.needsValue) out.value = node.value;
  if (spec.needsValue2) out.value2 = node.value2;
  return out;
}

/** True for a missing/blank value (but not 0 / false, which are valid). */
function missing(v) {
  return v == null || String(v).trim() === '';
}

function applyJson() {
  const raw = document.getElementById('filter-input').value.trim();
  if (!raw) return clearFilter();
  try {
    const parsed = JSON.parse(raw);
    validateFilter(parsed); // throws on bad JSON/shape - state stays intact
    Builder.setState(parsed);
    applyFilter();
  } catch (e) {
    setFilterStatus(e.message, 'err');
  }
}

function clearFilter() {
  Builder.setState({ logic: 'and', children: [Builder.newCond()] });
  applyFilter();
}

function setFilterStatus(message, kind) {
  const el = document.getElementById('filter-status');
  if (!message) {
    el.textContent = '';
  } else {
    el.textContent = (kind === 'err' ? '✕ ' : '✓ ') + message;
    el.className = 'filter-status ' + (kind === 'err' ? 'err' : 'ok');
  }
}

// ------------------------------------------------------------------
// Table rendering
// ------------------------------------------------------------------
function collectColumns(rows) {
  const union = new Set();
  for (const r of rows) for (const k of Object.keys(r)) union.add(k);
  const cols = PREFERRED_FIELDS.filter((f) => union.has(f));
  for (const f of [...union].sort()) {
    if (!cols.includes(f)) cols.push(f);
  }
  return cols.length ? cols : PREFERRED_FIELDS;
}

/**
 * Guess each column's type from the loaded leads: a column is "number" when
 * every non-empty value parses as a plain number. Used to offer numeric
 * (>, >=, <, <=, between) operators only where they make sense.
 */
function columnTypes() {
  const types = {};
  for (const col of collectColumns(allLeads)) {
    let seen = 0;
    let numeric = 0;
    for (const r of allLeads) {
      const v = r[col];
      if (v == null) continue;
      const s = String(v).trim();
      if (s === '') continue;
      seen++;
      if (s.length <= 15 && Number.isFinite(Number(s))) numeric++;
    }
    types[col] = seen > 0 && numeric === seen ? 'number' : 'text';
  }
  return types;
}

/**
 * Re-render the Filter Builder only when the column-type map actually changes
 * (e.g. when the first batch of leads arrives), so numeric operators appear
 * without clobbering the builder on every scrape update.
 */
function syncBuilderTypes() {
  const sig = JSON.stringify(columnTypes());
  if (sig === lastTypeSig) return;
  lastTypeSig = sig;
  Builder.reRender();
}

/** Human-friendly header label for a column key. */
function colLabel(c) {
  return c === 'cid' ? 'CID' : c.replace(/([A-Z])/g, ' $1').replace(/^./, (s) => s.toUpperCase());
}

/** Fill the Columns dropdown with a checkbox per column. */
function renderColumnList(cols) {
  const list = document.getElementById('column-list');
  list.innerHTML = '';
  for (const c of cols) {
    const item = document.createElement('label');
    item.className = 'column-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !hiddenCols.has(c);
    cb.addEventListener('change', () => toggleColumn(c, cb.checked));
    const span = document.createElement('span');
    span.textContent = colLabel(c);
    item.appendChild(cb);
    item.appendChild(span);
    list.appendChild(item);
  }
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.id = 'columns-show-all';
  reset.className = 'column-reset';
  reset.textContent = 'Show all';
  reset.addEventListener('click', () => {
    hiddenCols.clear();
    render();
  });
  list.appendChild(reset);
}

/** Toggle a column's visibility, always keeping at least one column shown. */
function toggleColumn(col, visible) {
  if (visible) {
    hiddenCols.delete(col);
  } else {
    const remaining = collectColumns(allLeads).filter((c) => c !== col && !hiddenCols.has(c));
    if (!remaining.length) return;
    hiddenCols.add(col);
  }
  render();
}

function filteredRows() {
  let rows = allLeads;
  if (activeFilter) rows = filterData(rows, activeFilter);
  const q = (document.getElementById('search').value || '').trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((r) =>
    Object.values(r).some((v) => String(v == null ? '' : v).toLowerCase().includes(q))
  );
}

/** Sort a copy of the rows by the active column; blank values always sink. */
function sortedRows(rows) {
  if (!sortCol) return rows;
  const dir = sortDir === 'desc' ? -1 : 1;
  return rows.slice().sort((a, b) => {
    const va = a[sortCol];
    const vb = b[sortCol];
    const ba = va == null || String(va).trim() === '';
    const bb = vb == null || String(vb).trim() === '';
    if (ba && bb) return 0;
    if (ba) return 1;
    if (bb) return -1;
    return dir * compareValues(va, vb);
  });
}

/** Numeric when both sides are plain numbers; otherwise natural text order. */
function compareValues(a, b) {
  const sa = String(a);
  const sb = String(b);
  const na = Number(sa);
  const nb = Number(sb);
  if (!Number.isNaN(na) && !Number.isNaN(nb) && sa.length <= 15 && sb.length <= 15) {
    return na - nb;
  }
  return sa.localeCompare(sb, undefined, { numeric: true, sensitivity: 'base' });
}

function toggleSort(col) {
  if (sortCol === col) {
    sortDir = sortDir === 'asc' ? 'desc' : 'asc';
  } else {
    sortCol = col;
    sortDir = 'asc';
  }
  page = 1;
  render();
}

function render() {
  const all = sortedRows(filteredRows());
  const cols = collectColumns(allLeads);
  const visibleCols = cols.filter((c) => !hiddenCols.has(c));
  const shown = visibleCols.length ? visibleCols : cols;

  currentFiltered = all;
  if (selected.size) {
    const live = new Set(allLeads.map(rowKey));
    for (const k of [...selected]) if (!live.has(k)) selected.delete(k);
  }

  const head = document.getElementById('table-head');
  head.innerHTML = '';
  const hr = document.createElement('tr');
  hr.appendChild(selectAllCell(all));
  for (const c of shown) {
    const th = document.createElement('th');
    th.textContent = colLabel(c);
    th.classList.add('sortable');
    th.title = 'Click to sort';
    if (sortCol === c) {
      th.classList.add('sorted');
      th.setAttribute('aria-sort', sortDir === 'desc' ? 'descending' : 'ascending');
      const ind = document.createElement('span');
      ind.className = 'sort-ind';
      ind.textContent = sortDir === 'desc' ? '▼' : '▲';
      th.appendChild(ind);
    }
    th.addEventListener('click', () => toggleSort(c));
    hr.appendChild(th);
  }
  const actionsTh = document.createElement('th');
  actionsTh.textContent = 'Maps Link';
  hr.appendChild(actionsTh);
  head.appendChild(hr);

  renderColumnList(cols);

  const total = all.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (page > totalPages) page = totalPages;
  if (page < 1) page = 1;
  const start = (page - 1) * pageSize;
  const rows = all.slice(start, start + pageSize);

  const body = document.getElementById('table-body');
  body.innerHTML = '';
  for (const r of rows) {
    const tr = document.createElement('tr');
    tr.appendChild(selectCell(r));
    for (const c of shown) {
      const td = document.createElement('td');
      if (c === 'tags') {
        for (const t of tagsOf(r[c])) {
          const chip = document.createElement('span');
          chip.className = 'tag-chip';
          chip.textContent = t;
          td.appendChild(chip);
        }
      } else {
        td.textContent = r[c] == null ? '' : String(r[c]);
      }
      tr.appendChild(td);
    }
    const td = document.createElement('td');
    if (r && r.placeID) {
      const a = document.createElement('a');
      a.href = `https://www.google.com/maps/place/?q=place_id:${r.placeID}`;
      a.target = '_blank';
      a.textContent = 'open';
      td.appendChild(a);
    }
    tr.appendChild(td);
    body.appendChild(tr);
  }

  const empty = document.getElementById('empty');
  document.getElementById('summary').textContent = allLeads.length
    ? `Leads: ${total} shown (of ${allLeads.length})`
    : 'Leads: 0';
  empty.hidden = !!allLeads.length;

  document.getElementById('pager').hidden = total <= pageSize;
  document.getElementById('page-info').textContent = `Page ${page} of ${totalPages}`;
  document.getElementById('page-prev').disabled = page <= 1;
  document.getElementById('page-next').disabled = page >= totalPages;

  refreshSelectionUI();
}

// ------------------------------------------------------------------
// Selection helpers (bulk actions)
// ------------------------------------------------------------------
function rowKey(r) {
  return LeadStore.key(r);
}

/** Selected leads, resolved against the full list (order preserved). */
function selectedLeads() {
  return allLeads.filter((r) => selected.has(rowKey(r)));
}

/** Tags of a lead, tolerating a legacy comma-joined string. */
function tagsOf(v) {
  if (Array.isArray(v)) return v;
  return v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : [];
}

/** Header cell holding the select-all checkbox. */
function selectAllCell(viewRows) {
  const th = document.createElement('th');
  th.className = 'col-select';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.id = 'select-all';
  cb.title = 'Select all filtered rows';
  cb.disabled = viewRows.length === 0;
  cb.addEventListener('change', () => {
    if (cb.checked) viewRows.forEach((r) => selected.add(rowKey(r)));
    else viewRows.forEach((r) => selected.delete(rowKey(r)));
    render();
  });
  th.appendChild(cb);
  return th;
}

/** Row cell holding a single row's checkbox. */
function selectCell(r) {
  const td = document.createElement('td');
  td.className = 'col-select';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = selected.has(rowKey(r));
  cb.addEventListener('change', () => {
    if (cb.checked) selected.add(rowKey(r));
    else selected.delete(rowKey(r));
    refreshSelectionUI();
  });
  td.appendChild(cb);
  return td;
}

/** Sync the select-all box, the bulk bar and the tag suggestions. */
function refreshSelectionUI() {
  const viewKeys = currentFiltered.map(rowKey);
  const inView = viewKeys.filter((k) => selected.has(k)).length;
  const sa = document.getElementById('select-all');
  if (sa) {
    sa.checked = viewKeys.length > 0 && inView === viewKeys.length;
    sa.indeterminate = inView > 0 && inView < viewKeys.length;
  }

  const bar = document.getElementById('bulk-bar');
  if (bar) bar.hidden = selected.size === 0;
  const count = document.getElementById('bulk-count');
  if (count) count.textContent = `${selected.size} selected`;

  const dl = document.getElementById('bulk-tag-list');
  if (dl) {
    const tags = new Set();
    for (const r of allLeads) for (const t of tagsOf(r.tags)) tags.add(t);
    dl.innerHTML = '';
    for (const t of [...tags].sort((a, b) => a.localeCompare(b))) {
      const o = document.createElement('option');
      o.value = t;
      dl.appendChild(o);
    }
  }
}

/** Close every open dropdown menu (Columns picker + the bulk menus). */
function closeDropdowns() {
  document
    .querySelectorAll('.column-picker[open], .bulk-menu[open]')
    .forEach((d) => d.removeAttribute('open'));
}

function closeBulkMenus() {
  document.querySelectorAll('#bulk-bar details[open]').forEach((d) => d.removeAttribute('open'));
}

// ------------------------------------------------------------------
// Export helpers (CSV keeps a UTF-8 BOM so Excel opens it correctly)
// ------------------------------------------------------------------
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(
    d.getMinutes()
  )}`;
}

/** Cell text for CSV/XLSX: arrays join with "; ". */
function cellText(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.join('; ');
  return String(v);
}

function makeCSV(rows, cols) {
  const esc = (v) => `"${cellText(v).replace(/"/g, '""')}"`;
  const lines = [cols.map(esc).join(',')];
  for (const r of rows) lines.push(cols.map((c) => esc(r[c])).join(','));
  return '\uFEFF' + lines.join('\r\n');
}

function download(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function makeSheet(rows, cols) {
  const data = rows.map((r) => {
    const o = {};
    for (const c of cols) o[c] = cellText(r[c]);
    return o;
  });
  const sheet = XLSX.utils.json_to_sheet(data, { header: cols });
  sheet['!cols'] = cols.map((c) => ({
    wch: Math.min(
      45,
      Math.max(c.length + 2, ...rows.slice(0, 120).map((r) => cellText(r[c]).length + 2))
    ),
  }));
  return sheet;
}

// ------------------------------------------------------------------
// Action buttons
// ------------------------------------------------------------------
function bindActions() {
  const themeSel = document.getElementById('theme');
  themeSel.addEventListener('change', () => {
    applyTheme(themeSel.value);
    saveTheme(themeSel.value);
  });

  document.getElementById('search').addEventListener('input', () => {
    page = 1;
    render();
  });

  document.getElementById('page-prev').addEventListener('click', () => {
    if (page > 1) {
      page--;
      render();
    }
  });
  document.getElementById('page-next').addEventListener('click', () => {
    page++;
    render();
  });
  document.getElementById('page-size').addEventListener('change', (e) => {
    pageSize = parseInt(e.target.value, 10) || 50;
    page = 1;
    render();
  });

  document.getElementById('clear-filter').addEventListener('click', clearFilter);
  document.getElementById('apply-json').addEventListener('click', applyJson);

  // --- bulk actions (act on the selected rows) ---
  document.getElementById('bulk-clear').addEventListener('click', () => {
    selected.clear();
    render();
  });

  document.getElementById('bulk-delete').addEventListener('click', () => {
    if (!selected.size) return;
    if (!confirm(`Delete ${selected.size} selected lead(s)? This cannot be undone.`)) return;
    const keys = [...selected];
    const count = keys.length;
    selected.clear();
    closeBulkMenus();
    LeadStore.remove(keys).then(() =>
      setFilterStatus(`Deleted ${count} lead(s).`, 'ok')
    ); // storage.onChanged re-renders
  });

  const applyTag = (add) => {
    const input = document.getElementById('bulk-tag-input');
    const tag = (input.value || '').trim();
    if (!tag || !selected.size) return;
    const count = selected.size;
    closeBulkMenus();
    LeadStore.patch([...selected], (lead) => {
      const tags = tagsOf(lead.tags);
      const i = tags.findIndex((t) => t.toLowerCase() === tag.toLowerCase());
      if (add) {
        if (i === -1) tags.push(tag);
      } else if (i !== -1) {
        tags.splice(i, 1);
      }
      lead.tags = tags;
    }).then(() => {
      setFilterStatus(
        `${add ? 'Added' : 'Removed'} tag "${tag}" on ${count} lead(s).`,
        'ok'
      );
    });
    input.value = '';
  };
  document.getElementById('bulk-tag-add').addEventListener('click', () => applyTag(true));
  document.getElementById('bulk-tag-remove').addEventListener('click', () => applyTag(false));

  document.getElementById('bulk-export-csv').addEventListener('click', () => {
    const rows = selectedLeads();
    if (!rows.length) return;
    closeBulkMenus();
    download(`maps-leads-selected-${stamp()}.csv`, makeCSV(rows, collectColumns(rows)), 'text/csv');
  });
  document.getElementById('bulk-export-xlsx').addEventListener('click', () => {
    const rows = selectedLeads();
    if (!rows.length) return;
    closeBulkMenus();
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, makeSheet(rows, collectColumns(rows)), 'Leads');
    XLSX.writeFile(wb, `maps-leads-selected-${stamp()}.xlsx`);
  });
  document.getElementById('bulk-export-json').addEventListener('click', () => {
    const rows = selectedLeads();
    if (!rows.length) return;
    closeBulkMenus();
    download(`maps-leads-selected-${stamp()}.json`, JSON.stringify(rows, null, 2), 'application/json');
  });

  const copyField = (field) => {
    const values = [
      ...new Set(
        selectedLeads()
          .map((r) => String(r[field] == null ? '' : r[field]).trim())
          .filter(Boolean)
      ),
    ];
    closeBulkMenus();
    if (!values.length) {
      setFilterStatus(`No ${field} values in the selection.`, 'err');
      return;
    }
    if (!navigator.clipboard) {
      setFilterStatus('Clipboard is unavailable.', 'err');
      return;
    }
    navigator.clipboard.writeText(values.join('\n')).then(
      () => setFilterStatus(`Copied ${values.length} ${field}(s).`, 'ok'),
      () => setFilterStatus('Copy failed.', 'err')
    );
  };
  document.getElementById('bulk-copy-phone').addEventListener('click', () => copyField('phone'));
  document.getElementById('bulk-copy-website').addEventListener('click', () => copyField('website'));

  document.getElementById('export-csv').addEventListener('click', () => {
    const rows = filteredRows();
    if (!rows.length) return alert('Nothing to export.');
    download(`maps-leads-${stamp()}.csv`, makeCSV(rows, collectColumns(rows)), 'text/csv');
  });

  document.getElementById('export-xlsx').addEventListener('click', () => {
    const rows = filteredRows();
    if (!rows.length) return alert('Nothing to export.');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, makeSheet(rows, collectColumns(rows)), 'Leads');
    XLSX.writeFile(wb, `maps-leads-${stamp()}.xlsx`);
  });

  document.getElementById('export-json').addEventListener('click', () => {
    const rows = filteredRows();
    if (!rows.length) return alert('Nothing to export.');
    download(`maps-leads-${stamp()}.json`, JSON.stringify(rows, null, 2), 'application/json');
  });

  document.getElementById('clear').addEventListener('click', () => {
    if (!confirm('Delete all captured leads?')) return;
    selected.clear();
    allLeads = [];
    LeadStore.setAll([]); // storage.onChanged keeps other tabs in sync
    // Full reset: search text + saved filter + builder all back to clean
    document.getElementById('search').value = '';
    clearFilter();
  });

  // --- dropdowns: any open menu closes on an outside click or Escape ---
  // (a click on a <summary> is inside its own details, so the native
  // toggle still works; opening one menu closes the others.)
  document.addEventListener('click', (e) => {
    document.querySelectorAll('.column-picker[open], .bulk-menu[open]').forEach((d) => {
      if (!d.contains(e.target)) d.removeAttribute('open');
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDropdowns();
  });
}
