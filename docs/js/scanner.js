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
  if (!found.length) return null;
  const res = found[0];
  // Japanischer Set-Code, z. B. "SV2a", "S12a", "SM11b"
  const code = t.match(/\b((?:SV|SM|S|XY|BW)\d{1,2}[a-dA-D]?)\b/);
  if (code && code[1].toUpperCase() !== res.prefix + res.num) res.setCode = code[1];
  // Sprachkürzel auf neueren Karten: "MEW DE 025/165"
  const lang = t.match(/\b(DE|EN|FR|IT|ES|PT)\b/);
  if (lang) res.lang = lang[1].toLowerCase();
  return res;
}

// ---------- Kamera ----------
let stream = null;

export async function startCamera(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Kamera wird von diesem Browser nicht unterstützt');
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  });
  video.srcObject = stream;
  await video.play();
  // Autofokus anfordern, wenn möglich
  const track = stream.getVideoTracks()[0];
  try {
    const caps = track.getCapabilities?.();
    if (caps?.focusMode?.includes('continuous')) await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
  } catch { /* egal */ }
}

export function stopCamera(video) {
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
  video.srcObject = null;
}
export const cameraRunning = () => !!stream;

/** Schneidet den markierten Streifen (unten im Kartenrahmen) aus dem Videobild */
export function captureStrip(video, frameEl, { invert = false } = {}) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return null;
  const vr = video.getBoundingClientRect();
  const fr = frameEl.getBoundingClientRect();
  const scale = Math.max(vr.width / vw, vr.height / vh);
  const offX = (vr.width - vw * scale) / 2;
  const offY = (vr.height - vh * scale) / 2;
  const toVx = x => (x - vr.left - offX) / scale;
  const toVy = y => (y - vr.top - offY) / scale;

  // unterste ~17 % des Rahmens, etwas breiter als der Rahmen
  const sx = Math.max(0, toVx(fr.left) - 10);
  const ex = Math.min(vw, toVx(fr.right) + 10);
  const sy = Math.max(0, toVy(fr.bottom - fr.height * 0.17));
  const ey = Math.min(vh, toVy(fr.bottom) + 10);
  return prepare(video, sx, sy, ex - sx, ey - sy, invert);
}

/** Für hochgeladene Fotos: unterer Bereich oder ganzes Bild */
export function captureImage(img, { bottomOnly = true, invert = false } = {}) {
  const w = img.naturalWidth, h = img.naturalHeight;
  const sy = bottomOnly ? h * 0.8 : 0;
  return prepare(img, 0, sy, w, h - sy, invert);
}

function prepare(src, sx, sy, sw, sh, invert) {
  const targetW = Math.min(1600, Math.max(900, sw * 2));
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
