/**
 * leadStore.js - the single writer for chrome.storage.local "leads".
 *
 * Both the Maps content script (content.js) and the dashboard
 * (dashboard.html) mutate the same list. A plain
 * chrome.storage.local.set({ leads }) would clobber the other side's
 * changes (a dashboard delete or tag edit reappearing on the next
 * capture), so every mutation here is a serialized read-modify-write on
 * the latest stored value.
 *
 * Browser: window.LeadStore. No DOM assumptions.
 */
(function (global) {
  'use strict';

  const KEY = 'leads';

  // Serialize writes inside this context so two calls can't interleave a
  // read with the other's write.
  let chain = Promise.resolve();
  function withLock(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  /** Identity used for dedupe + selection: Place ID, else name + address. */
  function key(lead) {
    if (!lead) return '';
    return lead.placeID || `${lead.name || ''}|${lead.address || ''}`;
  }

  /** Give a lead its default editable fields without dropping anything. */
  function normalize(lead) {
    const out = Object.assign({}, lead);
    if (!Array.isArray(out.tags)) {
      out.tags = out.tags
        ? String(out.tags)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    }
    return out;
  }

  function read() {
    return new Promise((resolve) => {
      chrome.storage.local.get(KEY, (res) => {
        const list = (res && res[KEY]) || [];
        resolve(Array.isArray(list) ? list.map(normalize) : []);
      });
    });
  }

  function write(leads) {
    return new Promise((resolve) => {
      chrome.storage.local.set({ [KEY]: leads }, () => resolve(leads));
    });
  }

  /** Add new leads, keeping existing rows (and their edits) untouched. */
  function merge(newLeads) {
    return withLock(async () => {
      const leads = await read();
      const have = new Set(leads.map(key));
      for (const raw of newLeads || []) {
        const lead = normalize(raw);
        const k = key(lead);
        if (!k || have.has(k)) continue;
        have.add(k);
        leads.push(lead);
      }
      return write(leads);
    });
  }

  /** Apply mutator(copy) to every lead whose key is in keys. */
  function patch(keys, mutator) {
    const set = new Set(keys || []);
    return withLock(async () => {
      const leads = await read();
      let changed = false;
      const next = leads.map((lead) => {
        if (!set.has(key(lead))) return lead;
        const copy = Object.assign({}, lead);
        mutator(copy);
        changed = true;
        return copy;
      });
      return changed ? write(next) : leads;
    });
  }

  /** Remove the leads whose key is in keys. */
  function remove(keys) {
    const set = new Set(keys || []);
    return withLock(async () => {
      const leads = await read();
      const next = leads.filter((lead) => !set.has(key(lead)));
      return next.length === leads.length ? leads : write(next);
    });
  }

  /** Replace the whole list (the panel's Clear, fresh sessions). */
  function setAll(leads) {
    return withLock(() => write((leads || []).map(normalize)));
  }

  global.LeadStore = { KEY, key, normalize, read, merge, patch, remove, setAll };
})(typeof self !== 'undefined' ? self : global);
