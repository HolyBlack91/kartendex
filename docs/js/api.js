// Zugriff auf die TCGdex-API (Kartendaten + Preise)
const BASE = 'https://api.tcgdex.net/v2';

export const LANGS = {
  de: 'Deutsch', en: 'Englisch', fr: 'Französisch', es: 'Spanisch', it: 'Italienisch',
  pt: 'Portugiesisch', ja: 'Japanisch', ko: 'Koreanisch', 'zh-tw': 'Chinesisch (trad.)',
};
// Sprachen, die sich die internationalen Sets (gleiche IDs) teilen
export const INTL_LANGS = ['de', 'en', 'fr', 'es', 'it', 'pt'];
export const ASIA_LANGS = ['ja', 'ko', 'zh-tw'];

const DAY = 24 * 3600 * 1000;
const mem = new Map();

async function get(path, cacheMs = 0) {
  if (mem.has(path)) return mem.get(path);
  const key = 'tcg:' + path;
  if (cacheMs) {
    try {
      const c = JSON.parse(localStorage.getItem(key));
      if (c && Date.now() - c.t < cacheMs) {
        const p = Promise.resolve(c.d);
        mem.set(path, p);
        return p;
      }
    } catch { /* ignorieren */ }
  }
  const p = fetch(BASE + path)
    .then(r => {
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('Server-Fehler ' + r.status);
      return r.json();
    })
    .then(d => {
      if (cacheMs && d) {
        try { localStorage.setItem(key, JSON.stringify({ t: Date.now(), d })); } catch { /* Speicher voll */ }
      }
      return d;
    });
  mem.set(path, p);
  p.catch(() => mem.delete(path));
  return p;
}

export const getSets = lang => get(`/${lang}/sets`, DAY).then(d => d || []);
export const getSet = (lang, id) => get(`/${lang}/sets/${encodeURIComponent(id)}`, 7 * DAY);
export const getCard = (lang, id) => get(`/${lang}/cards/${encodeURIComponent(id)}`);
export function refreshCard(lang, id) {
  mem.delete(`/${lang}/cards/${encodeURIComponent(id)}`);
  return getCard(lang, id);
}
export const searchByName = (lang, name) =>
  get(`/${lang}/cards?name=${encodeURIComponent(name)}&pagination:itemsPerPage=80`).then(d => d || []);

export function imageUrl(base, quality = 'low') {
  return base ? `${base}/${quality}.webp` : null;
}

/**
 * Findet Karten anhand der aufgedruckten Nummer, z. B. 25 von 165.
 * prefix: optionaler Buchstaben-Präfix (TG, GG, SV, RC …)
 * setCode: optional erkannter Set-Code (z. B. "SV2a" bei japanischen Karten)
 */
export async function findByNumber({ num, total, prefix = '', setCode = '' }, langs) {
  const results = [];
  await Promise.all(langs.map(async lang => {
    const sets = await getSets(lang).catch(() => []);
    let cands = sets.filter(s => s.cardCount && (s.cardCount.official === total || s.cardCount.total === total));
    if (setCode) {
      const exact = sets.filter(s => s.id.toLowerCase() === setCode.toLowerCase());
      if (exact.length) cands = exact;
    }
    await Promise.all(cands.map(async s => {
      const set = await getSet(lang, s.id).catch(() => null);
      if (!set || !set.cards) return;
      for (const c of set.cards) {
        if (matchLocalId(c.localId, num, prefix)) {
          results.push({ ...c, lang, setName: set.name, setId: set.id, official: set.cardCount?.official, release: set.releaseDate });
        }
      }
    }));
  }));
  // neueste Sets zuerst
  results.sort((a, b) => (b.release || '').localeCompare(a.release || ''));
  return results;
}

function matchLocalId(localId, num, prefix) {
  const m = String(localId).toUpperCase().match(/^([A-Z]*)0*(\d+)([A-Z]*)$/);
  if (!m) return false;
  return m[1] === prefix.toUpperCase() && Number(m[2]) === num && !m[3];
}

// Varianten einer Karte, die es tatsächlich gibt
export const VARIANT_LABELS = { normal: 'Normal', reverse: 'Reverse Holo', holo: 'Holo', firstEdition: '1. Edition' };
export function variantsOf(card) {
  const v = card?.variants || {};
  const list = ['normal', 'holo', 'reverse', 'firstEdition'].filter(k => v[k]);
  return list.length ? list : ['normal'];
}

const pos = x => (typeof x === 'number' && x > 0 ? x : null);

/** Preis in Euro (Cardmarket-Trend) für eine Variante */
export function priceEur(card, variant) {
  const cm = card?.pricing?.cardmarket;
  if (!cm) return null;
  const normal = pos(cm.trend) ?? pos(cm.avg30) ?? pos(cm.avg);
  const holo = pos(cm['trend-holo']) ?? pos(cm['avg30-holo']) ?? pos(cm['avg-holo']);
  // Bei Cardmarket stehen die "-holo"-Felder für Reverse-Holo-Versionen
  if (variant === 'reverse') return holo ?? normal;
  return normal ?? holo;
}

const TCGP_KEYS = {
  normal: ['normal', 'unlimited'],
  holo: ['holofoil', 'unlimitedHolofoil'],
  reverse: ['reverse-holofoil', 'reverseHolofoil'],
  firstEdition: ['1stEditionHolofoil', '1stEditionNormal', '1stEdition'],
};
export function priceUsd(card, variant) {
  const tp = card?.pricing?.tcgplayer;
  if (!tp) return null;
  for (const k of TCGP_KEYS[variant] || []) {
    const p = tp[k];
    if (p) return pos(p.marketPrice) ?? pos(p.midPrice);
  }
  return null;
}
