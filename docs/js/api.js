// Zugriff auf die TCGdex-API (Kartendaten + Preise)
const BASE = 'https://api.tcgdex.net/v2';

export const LANGS = {
  de: 'Deutsch', en: 'Englisch', fr: 'Französisch', es: 'Spanisch', it: 'Italienisch',
  pt: 'Portugiesisch', nl: 'Niederländisch', pl: 'Polnisch', ru: 'Russisch',
  ja: 'Japanisch', ko: 'Koreanisch', 'zh-tw': 'Chinesisch (traditionell)',
  'zh-cn': 'Chinesisch (vereinfacht)', th: 'Thailändisch', id: 'Indonesisch',
};
export const ALL_LANGS = Object.keys(LANGS);
// Sprachen, die sich die internationalen Sets (gleiche IDs) teilen
// (nl, pl, ru gibt es in der Datenbank nur für wenige alte Sets)
export const INTL_LANGS = ['de', 'en', 'fr', 'es', 'it', 'pt', 'nl', 'pl', 'ru'];
// Asiatische Karten haben eigene Sets (IDs wie SV2a, S12a, M1L)
export const ASIA_LANGS = ['ja', 'zh-tw', 'zh-cn', 'ko', 'th', 'id'];
export const familyOf = lang => (ASIA_LANGS.includes(lang) ? ASIA_LANGS : INTL_LANGS);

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

/** Karte laden; fehlt sie in der Sprache (z. B. Koreanisch), Daten der verwandten Sprache nehmen */
export async function getCardWithFallback(lang, id) {
  const card = await getCard(lang, id);
  if (card) return { card, dataLang: lang };
  const others = ASIA_LANGS.includes(lang) ? ASIA_LANGS : ['en', ...INTL_LANGS];
  for (const l of others) {
    if (l === lang) continue;
    const c = await getCard(l, id).catch(() => null);
    if (c) return { card: c, dataLang: l };
  }
  return { card: null, dataLang: lang };
}
export function refreshCard(lang, id) {
  mem.delete(`/${lang}/cards/${encodeURIComponent(id)}`);
  return getCard(lang, id);
}
export const searchByName = (lang, name) =>
  get(`/${lang}/cards?name=${encodeURIComponent(name)}&pagination:itemsPerPage=80`).then(d => d || []);

// Aufgedruckte Set-Kürzel (PAL, MEW, OBF …) → Set-IDs; nur Kürzel ab 3 Zeichen (die stehen auf neueren Karten)
let codesPromise = null;
export function setCodes() {
  codesPromise ??= fetch(new URL('../data/setcodes.json', import.meta.url))
    .then(r => r.json())
    .then(m => Object.fromEntries(Object.entries(m).filter(([k]) => k.length >= 3)))
    .catch(() => ({}));
  return codesPromise;
}

export function imageUrl(base, quality = 'low') {
  return base ? `${base}/${quality}.webp` : null;
}

/**
 * Findet Karten anhand der aufgedruckten Nummer, z. B. 25 von 165, in allen Sprachen.
 * prefix: optionaler Buchstaben-Präfix (TG, GG, SV, RC …)
 * hints: Wörter aus dem erkannten Text; passt eines zu einer Set-ID (z. B. "SV2a"), kommt dieses Set nach oben
 * primary: bevorzugte Sprache (steht in der Liste vorne)
 */
export async function findByNumber(parsed, primary = 'de', onlyLangs = null) {
  // Asiatische Sprache gewählt: in allen asiatischen Daten suchen (gleiche Set-IDs),
  // aber nur Sets, die es in dieser Sprache gibt – z. B. Koreanisch hat Sets, aber kaum Kartendaten
  if (onlyLangs?.length === 1 && ASIA_LANGS.includes(onlyLangs[0])) {
    const L = onlyLangs[0];
    const own = new Set((await getSets(L).catch(() => [])).map(s => s.id));
    const order = [L, ...ASIA_LANGS.filter(l => l !== L)];
    const all = await findByNumber(parsed, L, order);
    const byId = new Map();
    for (const r of all) {
      if (!own.has(r.setId)) continue;
      const prev = byId.get(r.id);
      if (!prev || order.indexOf(r.lang) < order.indexOf(prev.dataLang)) byId.set(r.id, { ...r, lang: L, dataLang: r.lang });
    }
    return [...byId.values()].sort((a, b) => (b.hint - a.hint) || (b.release || '').localeCompare(a.release || ''));
  }
  const { num, total, prefix = '', hints = [] } = parsed;
  const intlPrimary = INTL_LANGS.includes(primary) ? primary : 'de';
  const langs = onlyLangs || [...new Set([intlPrimary, 'en', ...ASIA_LANGS])];
  // Hinweise: Set-IDs (asiatisch, z. B. "SV3") oder aufgedruckte Kürzel (z. B. "PAL" → sv02)
  const codes = await setCodes();
  const hintSet = new Set(hints.map(h => h.toLowerCase()));
  for (const h of hints) for (const id of codes[h.toUpperCase()] || []) hintSet.add(id.toLowerCase());
  const results = [];
  await Promise.all(langs.map(async lang => {
    const sets = await getSets(lang).catch(() => []);
    // Sets mit passender Gesamtzahl – oder deren Kürzel erkannt wurde (falls die Gesamtzahl falsch gelesen ist)
    const cands = sets.filter(s => (s.cardCount && (s.cardCount.official === total || s.cardCount.total === total)) || hintSet.has(s.id.toLowerCase()));
    await Promise.all(cands.map(async s => {
      const set = await getSet(lang, s.id).catch(() => null);
      if (!set || !set.cards) return;
      for (const c of set.cards) {
        if (matchLocalId(c.localId, num, prefix)) {
          results.push({
            ...c, lang, setName: set.name, setId: set.id, official: set.cardCount?.official,
            release: set.releaseDate, hint: hintSet.has(set.id.toLowerCase()),
            exact: set.cardCount?.official === total, // aufgedruckte Gesamtzahl passt genau
          });
        }
      }
    }));
  }));
  // Fehlt ein Bild, das der gleichen Karte in einer anderen Sprache nehmen (gleiches Motiv)
  const pics = new Map(results.filter(r => r.image).map(r => [r.id, r.image]));
  for (const r of results) r.image ??= pics.get(r.id);
  // Internationale Sets nur einmal anzeigen (bevorzugte Sprache, sonst Englisch)
  const intlSeen = new Map();
  for (const r of results) {
    if (!INTL_LANGS.includes(r.lang)) continue;
    const prev = intlSeen.get(r.id);
    if (!prev || r.lang === intlPrimary) intlSeen.set(r.id, r);
  }
  const list = onlyLangs ? results : results.filter(r => !INTL_LANGS.includes(r.lang) || intlSeen.get(r.id) === r);
  const langRank = l => (l === primary ? 0 : INTL_LANGS.includes(l) ? 1 : 2 + ASIA_LANGS.indexOf(l));
  list.sort((a, b) => (b.hint - a.hint) || (langRank(a.lang) - langRank(b.lang)) || (b.release || '').localeCompare(a.release || ''));
  return list;
}

/**
 * Karten in der Nähe einer (evtl. falsch gelesenen) Nummer: eine Ziffer anders oder benachbart.
 * Nötig auch, weil Trainerkarten z. B. in koreanischen Sets anders sortiert sind als in japanischen.
 */
export async function findNear({ num, total, hints = [] }, langs = ['en', 'ja']) {
  const hs = new Set(hints.map(h => h.toLowerCase()));
  const pad = n => String(n).padStart(3, '0');
  const lists = await Promise.all(langs.map(async lang => {
    const sets = (await getSets(lang).catch(() => [])).filter(s => s.cardCount?.official === total);
    return Promise.all(sets.map(async s => {
      const set = await getSet(lang, s.id).catch(() => null);
      return (set?.cards || []).filter(c => c.image).map(c => {
        const n = Number(c.localId);
        if (!n || n === num) return null;
        const diff = [...pad(n)].filter((d, i) => d !== pad(num)[i]).length;
        const dist = Math.abs(n - num);
        if (diff > 1 && dist > 25) return null;
        return {
          ...c, lang, setName: set.name, setId: set.id, official: total, release: set.releaseDate,
          hint: hs.has(set.id.toLowerCase()), exact: true, rank: diff === 1 ? 0 : dist,
        };
      }).filter(Boolean);
    }));
  }));
  return lists.flat(2).sort((a, b) => (b.hint - a.hint) || (a.rank - b.rank)).slice(0, 160);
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
