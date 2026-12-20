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
  res.hints = [...new Set((t.match(/\b[A-Za-z]{1,4}\d{0,3}[A-Za-z+]{0,2}\b/g) || []).filter(w => w.length >= 2 && /[A-Za-z]/.test(w)))];
  // Sprachkürzel auf neueren Karten: "MEW DE 025/165"
  const lang = t.match(/\b(DE|EN|FR|IT|ES|PT)\s+[0-9OoIl]{1,3}\s*\//);
  if (lang) res.lang = lang[1].toLowerCase();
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

/** Für Fotos: Bild in überlappende waagrechte Streifen teilen (Nummer kann überall liegen) */
export function imageBands(img) {
  const w = img.naturalWidth, h = img.naturalHeight;
  const bands = [];
  // erst grob das ganze Bild, dann Streifen von unten nach oben
  bands.push(prepare(img, 0, 0, w, h, false, 2000));
  const bh = h * 0.22, step = h * 0.11;
  for (let y = h - bh; y > -step; y -= step) {
    const sy = Math.max(0, y);
    bands.push({ lazy: () => prepare(img, 0, sy, w, Math.min(bh, h - sy), false, Math.max(1600, Math.min(w, 3200))) });
  }
  return bands;
}

/** Bereiche rund um eine angetippte Stelle (Bildkoordinaten), klein und groß, normal und invertiert */
export function regionsAround(img, x, y) {
  const W = img.naturalWidth, H = img.naturalHeight;
  const out = [];
  for (const f of [0.3, 0.55]) {
    const w = W * f, h = Math.max(w * 0.22, 40);
    const sx = Math.max(0, Math.min(W - w, x - w / 2));
    const sy = Math.max(0, Math.min(H - h, y - h / 2));
    for (const invert of [false, true]) out.push(() => prepare(img, sx, sy, Math.min(w, W), Math.min(h, H), invert));
  }
  return out;
}

function prepare(src, sx, sy, sw, sh, invert, maxW = 1600) {
  const targetW = Math.min(maxW, Math.max(900, sw * 2));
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
