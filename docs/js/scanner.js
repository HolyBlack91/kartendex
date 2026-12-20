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
  const base = { width: { ideal: 1920 }, height: { ideal: 1080 } };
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
  return prepare(video, sx, sy, ex - sx, ey - sy, invert);
}

const dims = s => [s.naturalWidth || s.videoWidth || s.width, s.naturalHeight || s.videoHeight || s.height];

/** Bild um 0/90/180/270 Grad drehen (gibt ein Canvas zurück) */
export function rotate(src, deg) {
  const [w, h] = dims(src);
  const c = document.createElement('canvas');
  const side = deg % 180 !== 0;
  c.width = side ? h : w;
  c.height = side ? w : h;
  const ctx = c.getContext('2d');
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
    const r = await recognizeConf(prepare(image, 0, 0, w, h, false, 2000));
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
    const text = (await recognizeConf(prepare(j.t.image, j.sx, j.sy, j.w, j.h, j.invert, 3200))).text;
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
let asiaWorker = null;
const ZH_SIMP = '这们个对时将为从还进务发张伤击让选弃宝梦场战斗换给该无数让当说过点'; // nur vereinfacht
const ZH_TRAD = '這們個對時將為從還進務發張傷擊讓選棄寶夢場戰鬥換給該無數讓當說過點'; // nur traditionell

/**
 * Liest einen größeren Kartenausschnitt und bestimmt die Sprache.
 * Erst europäisch (schnell), sonst asiatische Schriften (lädt beim ersten Mal ~10 MB Sprachdaten).
 */
export async function detectCardLanguage(canvas, onProgress = () => {}, allowAsia = true) {
  // eslint-disable-next-line no-undef
  textWorker ??= Tesseract.createWorker('eng');
  const tw = await textWorker;
  const latinText = (await tw.recognize(canvas)).data.text || '';
  const latin = detectLatinLang(latinText);
  if (latin.lang || !allowAsia) return { lang: latin.lang, text: latinText };
  // kaum europäischer Text erkannt → Schrift bestimmen (Tesseract-Schrifterkennung, schnell)
  onProgress('Erkenne Schrift …');
  const o = await osd(canvas).catch(() => null);
  const script = o?.script || '';
  let lang = null;
  if (/korean|hangul/i.test(script)) lang = 'ko';
  else if (/japanese|katakana|hiragana/i.test(script)) lang = 'ja';
  else if (/thai/i.test(script)) lang = 'th';
  else if (/han/i.test(script)) {
    // Chinesisch: traditionell oder vereinfacht? Zeichen zählen
    onProgress('Unterscheide traditionelles/vereinfachtes Chinesisch …');
    // eslint-disable-next-line no-undef
    asiaWorker ??= Tesseract.createWorker(['chi_tra', 'chi_sim']);
    const t = ((await (await asiaWorker).recognize(canvas)).data.text) || '';
    const s = [...t].filter(c => ZH_SIMP.includes(c)).length;
    const tr = [...t].filter(c => ZH_TRAD.includes(c)).length;
    lang = s > tr ? 'zh-cn' : 'zh-tw';
  }
  return { lang, text: latinText };
}

// Schrift- und Ausrichtungserkennung (OSD)
let osdWorker = null;
export async function osd(canvas) {
  // eslint-disable-next-line no-undef
  osdWorker ??= Tesseract.createWorker('osd', 0, { legacyCore: true, legacyLang: true });
  const d = (await (await osdWorker).detect(canvas)).data;
  return { script: d.script, conf: d.script_confidence, deg: d.orientation_degrees, degConf: d.orientation_confidence };
}

/** Ganzer Kartenrahmen aus dem Videobild (für Sprach- und Namenserkennung) */
export function captureCard(video, frameEl) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return null;
  const vr = video.getBoundingClientRect();
  const fr = frameEl.getBoundingClientRect();
  const scale = Math.max(vr.width / vw, vr.height / vh);
  const offX = (vr.width - vw * scale) / 2;
  const offY = (vr.height - vh * scale) / 2;
  const sx = Math.max(0, (fr.left - vr.left - offX) / scale);
  const sy = Math.max(0, (fr.top - vr.top - offY) / scale);
  const sw = Math.min(vw - sx, fr.width / scale);
  const sh = Math.min(vh - sy, fr.height / scale);
  return prepare(video, sx, sy, sw, sh, false, 1400);
}

/** Ganzes (richtig gedrehtes) Foto verkleinert für die Spracherkennung */
export function captureWhole(img) {
  const [w, h] = dims(img);
  return prepare(img, 0, 0, w, h, false, 1600, Math.min(1600, w));
}

/** Wie gut passt ein Kartenname zum gelesenen Text? (0 = gar nicht) */
export function nameScore(name, text) {
  const norm = s => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ');
  const tw = norm(text).split(/\s+/).filter(w => w.length >= 3);
  const nw = norm(name).split(/\s+/).filter(w => w.length >= 3);
  if (!nw.length || !tw.length) return 0;
  let hit = 0;
  for (const n of nw) if (tw.some(w => w === n || (n.length >= 5 && lev(w, n) <= 1) || (n.length >= 8 && lev(w, n) <= 2))) hit++;
  return hit / nw.length;
}
function lev(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}


function prepare(src, sx, sy, sw, sh, invert, maxW = 1600, fixedW = 0) {
  const targetW = fixedW || Math.min(maxW, Math.max(900, sw * 2));
  const k = targetW / sw;
  const c = document.createElement('canvas');
  c.width = Math.round(sw * k);
  c.height = Math.round(sh * k);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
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
