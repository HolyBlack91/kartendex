// Karte sicher bestimmen: gelesene Nummern liefern Vorschläge, der Bildvergleich entscheidet
import * as api from './api.js?v=11';
import * as scanner from './scanner.js?v=11';
import { photoPyramid, imageScore } from './match.js?v=11';

const SURE = 0.68;      // so ähnlich sind sich nur Foto und richtige Karte
const NEAR_SURE = 0.7;  // strenger, wenn viele Karten verglichen werden

// Wörter, die auf vielen Karten stehen und kein Name sind
const NO_NAME = /^(basic|basis|stage|phase|trainer|supporter|unterst|item|artikel|stadium|stadion|tool|energy|energie|pok[eé]mon|evolves|entwick|illus|ability|fähigkeit|search|your|this|when|once|niveau|dresseur|weakness|nintendo)/i;

async function scoreAll(cards, levels, stopAt = 2) {
  const queue = [...cards];
  let done = false;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (queue.length && !done) {
      const c = queue.shift();
      const m = await imageScore(c.image, levels);
      c.score = m ? m.score : null;
      c.rect = m?.rect;
      if (c.score >= stopAt) done = true;
    }
  }));
  return cards.filter(c => c.score !== undefined).sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
}

function isSure(list, min) {
  const [a] = list;
  if (!a || a.score == null) return false;
  const other = list.find(c => c.id !== a.id);
  const lead = a.score - (other?.score ?? 0);
  return a.score >= min || (min === SURE && a.score >= 0.6 && !!other && lead >= 0.15);
}

/** Ein Foto (bzw. Kamerabild), das nach und nach mit gelesenen Texten gefüttert wird */
export function createSession(photo) {
  const levels = photoPyramid(photo);
  const seen = new Map();      // "num/total" → { reading, n }
  const hints = new Set();
  const maybe = new Map();     // Vorschläge, die nicht sicher bestätigt sind
  return {
    photo,
    /** Text auswerten; liefert die bestätigte Karte oder null */
    async feed(text) {
      const parsed = scanner.parseCardText(text);
      for (const h of parsed?.hints || []) hints.add(h);
      for (const r of scanner.looseReadings(text)) {
        const key = `${r.prefix}${r.num}/${r.total}`;
        if (seen.has(key)) { seen.get(key).n++; continue; }
        seen.set(key, { ...r, n: 1 });
        const list = await scoreAll(await api.findByNumber({ ...r, hints: [...hints] }, 'en'), levels);
        for (const c of list) maybe.set(c.lang + c.id, { ...c, reading: r });
        if (isSure(list, SURE)) return { card: list[0], reading: r };
      }
      return null;
    },
    /** Letzter Versuch: ähnliche/benachbarte Nummern derselben Sets am Bild vergleichen */
    async near() {
      const rs = [...seen.values()].sort((a, b) => b.n - a.n).slice(0, 4);
      let best = null;
      for (const r of rs) {
        const list = await scoreAll(await api.findNear({ ...r, hints: [...hints] }), levels, 0.78);
        if (isSure(list, NEAR_SURE) && (!best || list[0].score > best.card.score)) best = { card: list[0], reading: r, near: true };
        if (best?.card.score >= 0.78) break;
      }
      return best;
    },
    /** Nummer unlesbar: Karten mit dem gelesenen Namen suchen und am Bild vergleichen (lateinische Schrift) */
    async byName(text, lang) {
      const names = [...new Set((text.match(/\p{Lu}[\p{L}'’-]{3,}/gu) || []).filter(w => !NO_NAME.test(w)))].slice(0, 5);
      for (const name of names) {
        for (const l of new Set(['en', lang])) {
          const found = (await api.searchByName(l, name).catch(() => [])).filter(c => c.image);
          if (!found.length) continue;
          const list = await scoreAll(found.map(c => ({ ...c, lang: l })), levels);
          for (const c of list.slice(0, 8)) if (c.score >= 0.58) maybe.set(c.lang + c.id, c);
          if (!isSure(list, NEAR_SURE)) continue;
          const card = list[0];
          const full = await api.getCard(l, card.id).catch(() => null);
          return { card: { ...card, setName: full?.set?.name, official: full?.set?.cardCount?.official }, reading: null };
        }
      }
      return null;
    },
    /** Unbestätigte Vorschläge, ähnlichste zuerst; klar unähnliche fallen weg */
    suggestions() {
      return [...maybe.values()].filter(c => c.score == null || c.score >= 0.5)
        .sort((a, b) => (b.score ?? 0.45) - (a.score ?? 0.45)).slice(0, 24);
    },
    readings: () => [...seen.values()],
  };
}

const words = s => new Set(String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z]{3,}/g) || []);

/** Sprache der bestimmten Karte. Die Set-Familie steht fest, darum muss nur noch innerhalb unterschieden werden. */
export async function languageOf(card, textPromise, photo, onProgress) {
  if (api.ASIA_LANGS.includes(card.lang)) return (await scanner.detectAsianLang(photo, card.rect, onProgress)) || card.lang;
  onProgress?.('Erkenne Sprache …');
  const text = await (textPromise || scanner.readText(scanner.captureWhole(photo)));
  // Text der Karte in allen Sprachen mit dem gelesenen Text vergleichen
  const seen = words(text);
  const scores = await Promise.all(['en', 'de', 'fr', 'es', 'it', 'pt'].map(async lang => {
    const c = await api.getCard(lang, card.id).catch(() => null);
    if (!c) return { lang, s: 0 };
    const w = words([c.name, c.effect, ...(c.attacks || []).flatMap(a => [a.name, a.effect]), ...(c.abilities || []).flatMap(a => [a.name, a.effect])].join(' '));
    return { lang, s: w.size ? [...w].filter(x => seen.has(x)).length / w.size : 0 };
  }));
  scores.sort((a, b) => b.s - a.s);
  if (scores[0].s >= 0.25 && scores[0].s >= scores[1].s * 1.25) return scores[0].lang;
  return scanner.detectLatinLang(text).lang || scanner.detectLang(text) || null;
}
