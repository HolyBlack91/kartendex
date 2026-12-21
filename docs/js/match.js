// Bildvergleich: Passt das Kartenbild aus der Datenbank zum Foto?
// Das Motiv (Bildfenster der Karte) wird stark verkleinert und in verschiedenen Größen/Positionen
// über das Foto geschoben. Ergebnis: Ähnlichkeit von -1 bis 1 (normierte Korrelation der Farben).
import { imageUrl } from './api.js?v=11';

const TW = 18, TH = 13;                               // Größe der Motiv-Schablone
const ART = { x: 0.09, y: 0.11, w: 0.82, h: 0.37 };   // Bildfenster auf der Karte (Anteile)
const RATIO = 88 / 63;                                // Höhe/Breite einer Karte

const dims = s => [s.naturalWidth || s.videoWidth || s.width, s.naturalHeight || s.videoHeight || s.height];

/** Verkleinert in Halbierungsschritten (vermeidet Flimmern durch das Druckraster) */
function shrink(src, sx, sy, sw, sh, w, h) {
  let cur = src, x = sx, y = sy, cw = sw, ch = sh;
  while (cw > w * 2.5 && ch > h * 2.5) {
    const c = document.createElement('canvas');
    c.width = Math.max(w, Math.round(cw / 2));
    c.height = Math.max(h, Math.round(ch / 2));
    c.getContext('2d').drawImage(cur, x, y, cw, ch, 0, 0, c.width, c.height);
    cur = c; x = 0; y = 0; cw = c.width; ch = c.height;
  }
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(cur, x, y, cw, ch, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h).data;
}

const templates = new Map();
/** Motiv-Schablone einer Karte aus der Datenbank (null, wenn es kein Bild gibt) */
function template(image) {
  if (!image) return Promise.resolve(null);
  if (!templates.has(image)) {
    const p = (async () => {
      const r = await fetch(imageUrl(image, 'low'));
      if (!r.ok) return null;
      const bmp = await createImageBitmap(await r.blob());
      const d = shrink(bmp, bmp.width * ART.x, bmp.height * ART.y, bmp.width * ART.w, bmp.height * ART.h, TW, TH);
      const t = new Float32Array(TW * TH * 3);
      for (let c = 0; c < 3; c++) {
        let m = 0;
        for (let i = 0; i < TW * TH; i++) m += d[i * 4 + c];
        m /= TW * TH;
        for (let i = 0; i < TW * TH; i++) t[i * 3 + c] = d[i * 4 + c] - m;
      }
      let n = 0;
      for (const v of t) n += v * v;
      n = Math.sqrt(n) || 1;
      return t.map(v => v / n);
    })();
    templates.set(image, p);
    p.catch(() => templates.delete(image));
  }
  return templates.get(image);
}

/** Foto vorbereiten: verkleinerte Fassungen für verschiedene angenommene Kartengrößen */
export function photoPyramid(photo) {
  const [W, H] = dims(photo);
  const levels = [];
  // Kartenbreite als Anteil der Fotobreite (über 1: Karte ist am Rand leicht abgeschnitten)
  const maxF = Math.min(1.06, (H / RATIO / W) * 1.06);
  for (let f = maxF; f >= 0.4; f *= 0.94) {
    const cardW = TW / ART.w;                 // Kartenbreite in Schablonen-Pixeln
    const w = Math.round(cardW / f), h = Math.round((w * H) / W);
    if (w < TW || h < TH) continue;
    levels.push({ w, h, d: shrink(photo, 0, 0, W, H, w, h) });
  }
  return levels;
}

function bestCorrelation(t, levels) {
  let best = -1, rect = null;
  for (const { w, h, d } of levels) {
    for (let oy = 0; oy + TH <= h; oy++) for (let ox = 0; ox + TW <= w; ox++) {
      let s0 = 0, s1 = 0, s2 = 0, sq = 0, dot = 0, k = 0;
      for (let y = 0; y < TH; y++) {
        let i = ((oy + y) * w + ox) * 4;
        for (let x = 0; x < TW; x++, i += 4) {
          const a = d[i], b = d[i + 1], c = d[i + 2];
          s0 += a; s1 += b; s2 += c;
          sq += a * a + b * b + c * c;
          dot += a * t[k++] + b * t[k++] + c * t[k++];
        }
      }
      const n = TW * TH;
      const v = sq - (s0 * s0 + s1 * s1 + s2 * s2) / n;
      const r = v > 0 ? dot / Math.sqrt(v) : -1;
      if (r > best) {
        best = r;
        const cw = TW / ART.w, ch = TH / ART.h; // daraus ergibt sich, wo die ganze Karte liegt
        rect = { x: (ox - ART.x * cw) / w, y: (oy - ART.y * ch) / h, w: cw / w, h: ch / h };
      }
    }
  }
  return { score: best, rect };
}

/** Ähnlichkeit einer Karte mit dem Foto und Lage der Karte darin (Anteile); null = kein Bild in der Datenbank */
export async function imageScore(image, levels) {
  const t = await template(image).catch(() => null);
  return t ? bestCorrelation(t, levels) : null;
}
