// Kamera + Texterkennung (Tesseract.js, läuft komplett im Gerät)
let worker = null;
let workerReady = null;

export function initOcr(onProgress) {
  if (workerReady) return workerReady;
  workerReady = (async () => {
    // eslint-disable-next-line no-undef
    worker = await Tesseract.createWorker('eng', 1, {
      logger: m => { if (m.status && onProgress) onProgress(m); },
    });
    await worker.setParameters({
      tessedit_pageseg_mode: '11', // verstreuter Text
      tessedit_char_whitelist: '0123456789/ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
    });
    return worker;
  })();
  workerReady.catch(() => { workerReady = null; });
  return workerReady;
}

export async function recognize(canvas) {
  const w = await initOcr();
  const { data } = await w.recognize(canvas);
  return data.text || '';
}

// ---------- Text auswerten ----------
const fixDigits = s => s.replace(/[Oo]/g, '0').replace(/[Il|]/g, '1').replace(/S/g, '5').replace(/B/g, '8');

/** Sucht in erkanntem Text nach "025/165", "TG05/TG30" usw. */
export function parseCardText(text) {
  const t = text.replace(/[⁄∕\\]/g, '/');
  const re = /(TG|GG|RC|SV)?\s?([0-9OoIlSB|]{1,3})\s*\/\s*(?:TG|GG|RC|SV)?\s?([0-9OoIlSB|]{2,3})/g;
  let m;
  const found = [];
  while ((m = re.exec(t))) {
    const num = parseInt(fixDigits(m[2]), 10);
    const total = parseInt(fixDigits(m[3]), 10);
    if (!(num >= 1) || !(total >= 10) || num > total + 200) continue;
    found.push({ num, total, prefix: m[1] || '' });
  }
  if (!found.length) {
    // Schrägstrich oft als 1, 7 oder l gelesen: "0061165" → 006/165
    const fz = /(?:^|[^0-9])([0-9Oo]{3})\s?[17Il|]\s?([0-9Oo]{3})(?![0-9])/.exec(t);
    if (fz) {
      const num = parseInt(fixDigits(fz[1]), 10), total = parseInt(fixDigits(fz[2]), 10);
      if (num >= 1 && total >= 10 && num <= total + 200) found.push({ num, total, prefix: '', fuzzy: true });
    }
  }
  if (!found.length) return null;
  const res = found[0];
  // Mögliche Set-Codes (z. B. "SV2a", "S12a", "M1L", "MEW") als Hinweise sammeln
  const words = (t.match(/\b[A-Za-z]{1,5}\d{0,3}[A-Za-z+]{0,2}\b/g) || []).filter(w => w.length >= 2 && /[A-Za-z]/.test(w));
  // "PALEN" (Kürzel + Sprachkürzel zusammengelesen) → "PAL"
  for (const w of [...words]) {
    const m = w.match(/^([A-Z]{3})(DE|EN|FR|IT|ES|PT)$/);
    if (m) words.push(m[1]);
  }
  res.hints = [...new Set(words)];
  // Sprachkürzel auf neueren Karten: "MEW DE 025/165" (auch zusammengelesen "MEWDE 025/165")
  const lang = t.match(/(?:\b|[A-Z]{3})(DE|EN|FR|IT|ES|PT)\s*[0-9OoIl]{1,3}\s*\//);
  if (lang) res.lang = lang[1].toLowerCase();
  else res.lang = detectLang(t) || undefined;
  return res;
}

// ---------- Kamera ----------
let stream = null;

export async function startCamera(video, deviceId = '') {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Kamera wird von diesem Browser nicht unterstützt');
  const base = { width: { ideal: 2560 }, height: { ideal: 1440 } };
  const constraints = deviceId
    ? { ...base, deviceId: { exact: deviceId } }
    : { ...base, facingMode: { ideal: 'environment' } };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: constraints });
  } catch (e) {
    if (!deviceId) throw e;
    // gespeichertes Objektiv gibt es nicht mehr → Standard
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...base, facingMode: { ideal: 'environment' } } });
  }
  video.srcObject = stream;
  await video.play();
  await focusContinuous();
  const track = stream.getVideoTracks()[0];
  return { caps: track.getCapabilities?.() || {}, settings: track.getSettings?.() || {} };
}

async function focusContinuous() {
  const track = stream?.getVideoTracks()[0];
  try {
    const caps = track?.getCapabilities?.();
    if (caps?.focusMode?.includes('continuous')) await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
  } catch { /* egal */ }
}

/** Fokus neu auslösen (beim Tippen aufs Bild) */
export async function refocus() {
  const track = stream?.getVideoTracks()[0];
  const caps = track?.getCapabilities?.();
  if (!caps?.focusMode) return false;
  try {
    if (caps.focusMode.includes('single-shot')) {
      await track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] });
      setTimeout(focusContinuous, 1500);
    } else {
      await track.applyConstraints({ advanced: [{ focusMode: 'manual' }] }).catch(() => {});
      await focusContinuous();
    }
    return true;
  } catch { return false; }
}

export async function setZoom(z) {
  const track = stream?.getVideoTracks()[0];
  try { await track.applyConstraints({ advanced: [{ zoom: z }] }); } catch { /* nicht unterstützt */ }
}

export async function listCameras() {
  const devs = await navigator.mediaDevices.enumerateDevices();
  return devs.filter(d => d.kind === 'videoinput');
}
export const currentDeviceId = () => stream?.getVideoTracks()[0]?.getSettings?.().deviceId || '';

export function stopCamera(video) {
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
  video.srcObject = null;
}
export const cameraRunning = () => !!stream;

/** Schneidet den markierten Streifen (unten im Kartenrahmen) aus dem Videobild.
 *  part: Anteil des Rahmens von unten (0.17 = gelber Streifen, größer = toleranter) */
export function captureStrip(video, frameEl, { invert = false, part = 0.17 } = {}) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return null;
  const vr = video.getBoundingClientRect();
  const fr = frameEl.getBoundingClientRect();
  const scale = Math.max(vr.width / vw, vr.height / vh);
  const offX = (vr.width - vw * scale) / 2;
  const offY = (vr.height - vh * scale) / 2;
  const toVx = x => (x - vr.left - offX) / scale;
  const toVy = y => (y - vr.top - offY) / scale;

  // unterer Teil des Rahmens, etwas größer als der Rahmen
  const pad = fr.width * 0.06;
  const sx = Math.max(0, toVx(fr.left - pad));
  const ex = Math.min(vw, toVx(fr.right + pad));
  const sy = Math.max(0, toVy(fr.bottom - fr.height * part));
  const ey = Math.min(vh, toVy(fr.bottom + pad));
  return prepare(video, sx, sy, ex - sx, ey - sy, invert, 1600, 0, (ex - sx) / 900);
}

const dims = s => [s.naturalWidth || s.videoWidth || s.width, s.naturalHeight || s.videoHeight || s.height];

/** Bild um 0/90/180/270 Grad drehen (gibt ein Canvas zurück) */
export function rotate(src, deg, fill = '') {
  const [w, h] = dims(src);
  const c = document.createElement('canvas');
  const side = Math.abs(deg) % 180 === 90;
  c.width = side ? h : w;
  c.height = side ? w : h;
  const ctx = c.getContext('2d');
  if (fill) { ctx.fillStyle = fill; ctx.fillRect(0, 0, c.width, c.height); }
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(src, -w / 2, -h / 2);
  return c;
}

async function recognizeConf(canvas) {
  const w = await initOcr();
  const { data } = await w.recognize(canvas);
  return { text: data.text || '', conf: data.confidence || 0 };
}

/**
 * Durchsucht ein Foto nach Kartennummern – auch wenn das Foto gedreht ist.
 * Liefert nacheinander Kandidaten { parsed, text, image } (image = richtig gedrehtes Bild).
 */
export async function* photoCandidates(img, onProgress = () => {}, shouldStop = () => false) {
  const [w0, h0] = dims(img);
  // große Fotos verkleinern (schneller, Text bleibt lesbar)
  const scale = Math.min(1, 3200 / Math.max(w0, h0));
  let base = img;
  if (scale < 1) {
    base = document.createElement('canvas');
    base.width = Math.round(w0 * scale);
    base.height = Math.round(h0 * scale);
    base.getContext('2d').drawImage(img, 0, 0, base.width, base.height);
  }
  // Karten sind hochkant: ist das Foto quer, liegt die Karte um 90° gedreht
  const [bw, bh0] = dims(base);
  let rots = bw > bh0 * 1.1 ? [90, 270] : bh0 > bw * 1.1 ? [0, 180] : [0, 90, 270, 180];
  // Ausrichtung per Schrifterkennung schätzen und zuerst probieren
  try {
    onProgress('Erkenne Ausrichtung …');
    const o = await osd(prepare(base, 0, 0, bw, bh0, false, 1600, Math.min(1600, bw)));
    if (o && typeof o.deg === 'number') rots = [o.deg % 360, ...rots.filter(r => r !== o.deg % 360)];
  } catch { /* egal */ }
  // 1) ganzes Bild je Drehung lesen, nach Lesbarkeit sortieren
  const tries = [];
  for (let i = 0; i < rots.length; i++) {
    if (shouldStop()) break;
    onProgress(`Prüfe Ausrichtung ${i + 1}/${rots.length} …`);
    const image = rots[i] ? rotate(base, rots[i]) : base;
    const [w, h] = dims(image);
    const r = await recognizeConf(prepare(image, 0, 0, w, h, false, 2000, 0, w / 900));
    tries.push({ conf: r.conf, image, text: r.text });
    const parsed = parseCardText(r.text);
    if (parsed) yield { parsed, text: r.text, image };
  }
  // 2) Foto in kleine Kacheln teilen (Nummer wird dadurch stärker vergrößert) –
  //    von unten nach oben, Ausrichtungen abwechselnd, invertiert erst ganz am Ende
  const jobs = [];
  for (const invert of [false, true]) {
    // die Nummer steht unten auf der Karte → nur die untere Bildhälfte genauer lesen (invertiert nur das untere Drittel)
    const rows = (invert ? tries.slice(0, 1) : tries).map(t => {
      const [w, h] = dims(t.image);
      const bh = h * 0.16, step = h * 0.08, tw = w * 0.5, tstep = w * 0.25;
      const stopY = h * (invert ? 0.65 : 0.4);
      const list = [];
      for (let y = h - bh; y >= stopY - step; y -= step) {
        const sy = Math.max(0, y);
        const row = [];
        for (let x = 0; x + tw <= w + 1; x += tstep) row.push({ t, sx: x, sy, w: tw, h: Math.min(bh, h - sy), invert });
        list.push(row);
      }
      return list;
    });
    const maxRows = Math.max(...rows.map(r => r.length));
    for (let i = 0; i < maxRows; i++) for (const r of rows) if (r[i]) jobs.push(...r[i]);
  }
  for (let n = 0; n < jobs.length && !shouldStop(); n++) {
    const j = jobs[n];
    onProgress(`Lese Foto genauer … ${n + 1}/${jobs.length}`);
    const text = (await recognizeConf(prepare(j.t.image, j.sx, j.sy, j.w, j.h, j.invert, 1400, 0, j.w / 450))).text;
    const parsed = parseCardText(text);
    if (!parsed) continue;
    // Gegenprobe in anderen Vergrößerungen (z. B. 058 nicht als 055 lesen)
    const votes = [parsed];
    for (const tw of [1400, 2600]) {
      const p = parseCardText((await recognizeConf(prepare(j.t.image, j.sx, j.sy, j.w, j.h, j.invert, tw, tw))).text);
      if (p) votes.push(p);
    }
    const count = {};
    for (const v of votes) count[v.num + '/' + v.total] = (count[v.num + '/' + v.total] || 0) + 1;
    const bestKey = Object.keys(count).sort((a, b) => count[b] - count[a])[0];
    const chosen = votes.find(v => v.num + '/' + v.total === bestKey);
    chosen.hints = [...new Set(votes.flatMap(v => v.hints || []))];
    chosen.lang = votes.map(v => v.lang).find(Boolean);
    yield { parsed: chosen, text, image: j.t.image };
  }
  const fin = tries[0] || { text: '', image: base };
  yield { parsed: null, text: fin.text || '', image: fin.image };
}

/** Bereiche rund um eine angetippte Stelle (Bildkoordinaten), klein und groß, normal und invertiert */
export function regionsAround(img, x, y) {
  const [W, H] = dims(img);
  const out = [];
  for (const f of [0.3, 0.55]) {
    const w = W * f, h = Math.max(w * 0.22, 40);
    const sx = Math.max(0, Math.min(W - w, x - w / 2));
    const sy = Math.max(0, Math.min(H - h, y - h / 2));
    for (const invert of [false, true]) out.push(() => prepare(img, sx, sy, Math.min(w, W), Math.min(h, H), invert));
  }
  return out;
}

// ---------- Sprache am Text erkennen ----------
// Die Zeile "Schwäche / Resistenz / Rückzug" steht direkt über der Nummer
const LANG_WORDS = {
  en: [/weakn/i, /retreat/i, /resistance/i, /\bdamage/i],
  de: [/schw.{0,2}che/i, /r.{0,2}ckzug/i, /resistenz(?!a)/i, /\bschaden/i],
  fr: [/faiblesse/i, /retraite/i, /d.?g.?ts\b/i],
  es: [/debilidad/i, /retirada/i, /resistencia/i, /\bda.?o\b/i],
  it: [/debolezza/i, /ritirata/i, /resistenza/i, /\bdanni\b/i],
  pt: [/fraqueza/i, /recuo/i, /resist.?ncia/i],
};
export function detectLang(text) {
  let best = null, bestScore = 0;
  for (const [lang, res] of Object.entries(LANG_WORDS)) {
    const score = res.reduce((s, re) => s + (re.test(text) ? 1 : 0), 0);
    if (score > bestScore) { best = lang; bestScore = score; }
  }
  return best;
}

// Häufige kurze Wörter je Sprache – damit lässt sich jeder Kartentext (auch Trainer) zuordnen
const COMMON = {
  en: 'the your of to and this from deck hand card cards opponent opponents damage energy attach pokemon each if you may for turn during draw search shuffle put into weakness resistance retreat discard pile bench active',
  de: 'der die das und deinen deine dein deiner von aus auf zu ist eine einen ein karte karten gegner gegners schaden energie lege lege ziehe mische dieses diese wenn du kannst deck hand ablagestapel bank aktive schwache resistenz ruckzug',
  fr: 'le la les de des du et votre vos ce cette carte cartes adversaire degats energie main deck si vous pouvez piochez melangez pile defausse banc actif faiblesse resistance retraite',
  es: 'el la los las de del y tu tus este esta carta cartas rival dano energia mano baraja si puedes roba baraja pila descartes banca activo debilidad resistencia retirada',
  it: 'il lo la le gli di del e tuo tua tuoi questo questa carta carte avversario danni energia mano mazzo se puoi pesca mescola pila scarti panchina attivo debolezza resistenza ritirata',
  pt: 'o a os as de do da e seu sua seus este esta carta cartas oponente dano energia mao baralho se voce pode compre embaralhe pilha descarte banco ativo fraqueza resistencia recuo',
};
const COMMON_SETS = Object.fromEntries(Object.entries(COMMON).map(([l, s]) => [l, new Set(s.split(' '))]));

/** Sprache europäischer Karten über häufige Wörter; liefert { lang, score } */
export function detectLatinLang(text) {
  const words = text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z]{2,}/g) || [];
  const keyword = detectLang(text);
  let best = null, bestScore = 0, second = 0;
  for (const [lang, set] of Object.entries(COMMON_SETS)) {
    let score = 0;
    // kurze Wörter (2 Buchstaben) zählen nur halb – die entstehen auch zufällig aus Bildrauschen
    for (const w of words) if (set.has(w)) score += w.length >= 3 ? 1 : 0.5;
    score += keyword === lang ? 3 : 0;
    if (score > bestScore) { second = bestScore; best = lang; bestScore = score; } else if (score > second) second = score;
  }
  // echter Text: viele Treffer im Verhältnis zur Wortzahl; Rauschen (z. B. asiatische Schrift): kaum
  const ratio = bestScore / Math.max(1, words.length);
  const ok = bestScore >= 4 && ratio >= 0.12 && bestScore >= second * 1.5;
  return ok ? { lang: best, score: bestScore } : { lang: null, score: bestScore };
}

let textWorker = null;
// Schrift- und Ausrichtungserkennung (OSD)
let osdWorker = null;
export async function osd(canvas) {
  // eslint-disable-next-line no-undef
  osdWorker ??= Tesseract.createWorker('osd', 0, { legacyCore: true, legacyLang: true });
  const d = (await (await osdWorker).detect(canvas)).data;
  return { script: d.script, conf: d.script_confidence, deg: d.orientation_degrees, degConf: d.orientation_confidence };
}

/** Ganzes (richtig gedrehtes) Foto verkleinert für die Spracherkennung */
export function captureWhole(img) {
  const [w, h] = dims(img);
  return prepare(img, 0, 0, w, h, false, 1600, Math.min(1600, w), w / 1100);
}

/** Graustufen + Kontrast. blur (in Quellpixeln) glättet das Druckraster, das sonst als Zeichen gelesen wird */
function prepare(src, sx, sy, sw, sh, invert, maxW = 1600, fixedW = 0, blur = 0) {
  const targetW = fixedW || Math.min(maxW, Math.max(900, sw * 2));
  const k = targetW / sw;
  const c = document.createElement('canvas');
  c.width = Math.round(sw * k);
  c.height = Math.round(sh * k);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  if (blur * k >= 0.3) ctx.filter = `blur(${blur * k}px)`;
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
  ctx.filter = 'none';
  // Graustufen + Kontrast strecken
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  let min = 255, max = 0;
  for (let i = 0; i < d.length; i += 4) {
    const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    d[i] = g;
    if (g < min) min = g;
    if (g > max) max = g;
  }
  const range = Math.max(1, max - min);
  for (let i = 0; i < d.length; i += 4) {
    let g = ((d[i] - min) / range) * 255;
    if (invert) g = 255 - g;
    d[i] = d[i + 1] = d[i + 2] = g;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// ---------- Gezielt die Nummernecke lesen ----------
/** Alle denkbaren Lesarten "Nummer/Gesamtzahl" – auch wenn Zeichen fehlen oder verschmolzen sind.
 *  Darf großzügig sein: jede Lesart wird danach am Kartenbild überprüft. */
export function looseReadings(text) {
  const t = text.replace(/[⁄∕\\]/g, '/');
  const fix = s => s.replace(/[OoDQ]/g, '0').replace(/[Il|]/g, '1').replace(/[Ss]/g, '5').replace(/B/g, '8').replace(/Z/g, '2');
  const out = [];
  const add = (a, b, prefix = '') => {
    const num = parseInt(a, 10), total = parseInt(b, 10);
    if (!(num >= 1) || !(total >= 10) || num > total + 200) return;
    if (!out.some(o => o.num === num && o.total === total && o.prefix === prefix)) out.push({ num, total, prefix });
  };
  const strict = parseCardText(text);
  if (strict) add(strict.num, strict.total, strict.prefix);
  for (const m of t.matchAll(/([0-9OoDQIlSsBZ|]{2,6})\s*\/\s*([0-9OoDQIlSsBZ|]{2,5})/g)) {
    const a = fix(m[1]), b = fix(m[2]);
    for (const x of new Set([a.slice(-3), a.slice(0, 3)])) for (const y of new Set([b.slice(0, 3), b.slice(-3)])) add(x, y);
  }
  // Schrägstrich verschluckt oder als Ziffer gelesen: "143195", "0587108"
  for (const m of t.matchAll(/([0-9]{3})[0-9a-zA-Z]?([0-9]{3})(?![0-9])/g)) add(m[1], m[2]);
  return out;
}

// Ausschnitte [x, y, Breite, Höhe] als Anteile der Karte und Aufbereitung [Glättung, Zielbreite, invertiert]
const CORNERS = { left: [0, 0.925, 0.4, 0.06], leftBig: [0, 0.89, 0.5, 0.1], right: [0.55, 0.915, 0.45, 0.07] };
const PASSES = [
  ['left', 2, 900], ['left', 2.6, 620], ['leftBig', 1.5, 1000], ['left', 1.2, 900],
  ['right', 2, 900], ['left', 2, 900, true], ['leftBig', 2.4, 800], ['right', 1.2, 900],
];
/** Liest die Nummernecke eines Kartenbilds mit Einstellung Nr. i */
export function cornerText(img, i) {
  const [w, h] = dims(img);
  const [corner, blur, tw, invert = false] = PASSES[i % PASSES.length];
  const [x, y, cw, ch] = CORNERS[corner];
  return recognize(prepare(img, x * w, y * h, cw * w, ch * h, invert, tw, tw, blur * w / 1400));
}
/** Alle Einstellungen nacheinander; die Karte muss (fast) das ganze Bild füllen */
export async function* cornerTexts(img, shouldStop = () => false) {
  for (let i = 0; i < PASSES.length && !shouldStop(); i++) yield cornerText(img, i);
}

/** Kartenrahmen in Farbe aus dem Videobild (für den Bildvergleich), mit etwas Rand */
export function captureColor(video, frameEl, margin = 0.06) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return null;
  const vr = video.getBoundingClientRect(), fr = frameEl.getBoundingClientRect();
  const scale = Math.max(vr.width / vw, vr.height / vh);
  const offX = (vr.width - vw * scale) / 2, offY = (vr.height - vh * scale) / 2;
  const pad = fr.width * margin;
  const sx = Math.max(0, (fr.left - pad - vr.left - offX) / scale), sy = Math.max(0, (fr.top - pad - vr.top - offY) / scale);
  const sw = Math.min(vw - sx, (fr.width + 2 * pad) / scale), sh = Math.min(vh - sy, (fr.height + 2 * pad) / scale);
  const c = document.createElement('canvas');
  c.width = Math.round(sw); c.height = Math.round(sh);
  c.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c;
}

/** Kartentext mit lateinischen Buchstaben lesen */
export async function readText(canvas) {
  // eslint-disable-next-line no-undef
  textWorker ??= Tesseract.createWorker('eng');
  return (await (await textWorker).recognize(canvas)).data.text || '';
}

// Je Sprache ein eigenes Lesemodell: nur das passende liest den Text mit hoher Sicherheit
const ASIA_MODELS = [
  ['ko', 'kor', /[가-힣]/g, 62], ['ja', 'jpn', /[ぁ-ヿ]/g, 66], ['zh-tw', 'chi_tra', /[一-鿿]/g, 101],
  ['zh-cn', 'chi_sim', /[一-鿿]/g, 101], ['th', 'tha', /[ก-๛]/g, 75],
];
const asiaWorkers = {};
/** Sprache asiatischer Karten am Textfeld bestimmen (null, wenn unklar). rect = Lage der Karte im Foto */
export async function detectAsianLang(photo, rect, onProgress = () => {}) {
  onProgress('Erkenne Sprache …');
  const [W, H] = dims(photo);
  const r = rect || { x: 0, y: 0, w: 1, h: 1 };
  const x = Math.max(0, (r.x + 0.05 * r.w) * W), y = Math.max(0, (r.y + 0.6 * r.h) * H);
  const w = Math.min(W - x, 0.9 * r.w * W), h = Math.min(H - y, 0.2 * r.h * H);
  if (w < 50 || h < 20) return null;
  const canvas = prepare(photo, x, y, w, h, false, 1000, 1000, w / 840);
  let best = null, bestConf = 50;
  for (const [lang, model, chars, sure] of ASIA_MODELS) {
    asiaWorkers[model] ??= (async () => {
      // eslint-disable-next-line no-undef
      const wk = await Tesseract.createWorker(model);
      await wk.setParameters({ tessedit_pageseg_mode: '6' });
      return wk;
    })();
    asiaWorkers[model].catch(() => delete asiaWorkers[model]);
    const { data } = await (await asiaWorkers[model]).recognize(canvas);
    if ((data.text.match(chars) || []).length < 5) continue;
    if (data.confidence >= sure) return lang;
    if (data.confidence > bestConf) { best = lang; bestConf = data.confidence; }
  }
  return best;
}

/** Karte vor halbwegs einfarbigem Hintergrund freistellen und geraderücken; null, wenn das nicht geht */
export function cropCard(img) {
  const first = cardBox(img);
  if (!first) return null;
  let src = img, box = first;
  if (Math.abs(first.angle) > 0.4 && Math.abs(first.angle) < 20) {
    src = rotate(img, -first.angle, first.bg);
    box = cardBox(src) || first;
    if (box === first) src = img;
  }
  const c = document.createElement('canvas');
  c.width = Math.round(box.w); c.height = Math.round(box.h);
  c.getContext('2d').drawImage(src, box.x, box.y, box.w, box.h, 0, 0, c.width, c.height);
  return c;
}
function cardBox(img) {
  const [W, H] = dims(img);
  const k = 240 / Math.max(W, H), w = Math.round(W * k), h = Math.round(H * k);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  // Hintergrundfarbe = Median der Randpixel
  const edge = [];
  for (let x = 0; x < w; x++) edge.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) edge.push(y * w, y * w + w - 1);
  const med = [0, 1, 2].map(ch => edge.map(i => d[i * 4 + ch]).sort((a, b) => a - b)[edge.length >> 1]);
  const isCard = i => Math.abs(d[i * 4] - med[0]) + Math.abs(d[i * 4 + 1] - med[1]) + Math.abs(d[i * 4 + 2] - med[2]) > 75;
  if (edge.filter(isCard).length > edge.length * 0.35) return null; // unruhig oder Karte füllt das Bild
  const cols = new Array(w).fill(0), rows = new Array(h).fill(0);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (isCard(y * w + x)) { cols[x]++; rows[y]++; }
  const span = (arr, min) => [arr.findIndex(v => v > min), arr.length - 1 - [...arr].reverse().findIndex(v => v > min)];
  const [x0, x1] = span(cols, Math.max(...cols) * 0.3), [y0, y1] = span(rows, Math.max(...rows) * 0.3);
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  if (bw / bh < 0.6 || bw / bh > 0.85 || bw < w * 0.25) return null;
  // Neigung aus der Unterkante
  const pts = [];
  for (let x = Math.round(x0 + bw * 0.2); x < x0 + bw * 0.8; x++) {
    let y = Math.min(h - 1, y1 + 8);
    while (y > y0 && !isCard(y * w + x)) y--;
    pts.push([x, y]);
  }
  const mx = pts.reduce((s, p) => s + p[0], 0) / pts.length, my = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const slope = pts.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / pts.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
  return { x: x0 / k, y: y0 / k, w: bw / k, h: bh / k, angle: Math.atan(slope) * 180 / Math.PI, bg: `rgb(${med})` };
}
