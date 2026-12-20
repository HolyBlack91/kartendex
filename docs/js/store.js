// Lokale Speicherung von Sammlung und Einstellungen
const KEY = 'kartendex:collection';
const SKEY = 'kartendex:settings';

let entries = load(KEY, {});
let settings = { lang: 'de', asia: false, ...load(SKEY, {}) };
const listeners = new Set();

function load(k, def) {
  try { return JSON.parse(localStorage.getItem(k)) ?? def; } catch { return def; }
}
function save() {
  localStorage.setItem(KEY, JSON.stringify(entries));
  listeners.forEach(fn => fn());
}
export const onChange = fn => listeners.add(fn);

export const entryKey = (lang, cardId, variant) => `${lang}|${cardId}|${variant}`;

export function getSettings() { return settings; }
export function setSettings(patch) {
  settings = { ...settings, ...patch };
  localStorage.setItem(SKEY, JSON.stringify(settings));
}

export function allEntries() { return Object.values(entries); }

/** Alle Einträge einer Karte (über alle Sprachen und Varianten) */
export function entriesForCard(cardId) {
  return allEntries().filter(e => e.cardId === cardId);
}

export function countFor(lang, cardId, variant) {
  return entries[entryKey(lang, cardId, variant)]?.count || 0;
}

/** Anzahl ändern; info enthält die Kartendaten für die Anzeige in der Sammlung */
export function changeCount(info, delta) {
  const k = entryKey(info.lang, info.cardId, info.variant);
  const cur = entries[k];
  const count = (cur?.count || 0) + delta;
  if (count <= 0) {
    delete entries[k];
  } else {
    entries[k] = { ...(cur || { addedAt: Date.now() }), ...info, count, updatedAt: Date.now() };
  }
  save();
  return Math.max(count, 0);
}

export function updatePrice(k, priceEur) {
  if (!entries[k]) return;
  entries[k].priceEur = priceEur;
  entries[k].priceUpdated = Date.now();
}
export function commit() { save(); }

export function exportJson() {
  return JSON.stringify({ app: 'kartendex', version: 1, exported: new Date().toISOString(), entries: allEntries() }, null, 2);
}

/** Import: zusammenführen (höhere Anzahl gewinnt) */
export function importJson(text) {
  const data = JSON.parse(text);
  const list = Array.isArray(data) ? data : data.entries;
  if (!Array.isArray(list)) throw new Error('Unbekanntes Dateiformat');
  let n = 0;
  for (const e of list) {
    if (!e || !e.cardId || !e.lang || !e.variant || !(e.count > 0)) continue;
    const k = entryKey(e.lang, e.cardId, e.variant);
    if (!entries[k] || entries[k].count < e.count) { entries[k] = e; n++; }
  }
  save();
  return n;
}
