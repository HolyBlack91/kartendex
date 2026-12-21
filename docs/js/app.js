import * as api from './api.js?v=11';
import * as store from './store.js?v=11';
import * as scanner from './scanner.js?v=11';
import { createSession, languageOf } from './identify.js?v=11';

const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eur = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
const usd = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'USD' });
const fmtEur = v => (v == null ? '–' : eur.format(v));
const fmtUsd = v => (v == null ? '–' : usd.format(v));
const LANG_SHORT = l => l.toUpperCase();

// ---------------- Navigation ----------------
const TITLES = { scan: 'Scannen', search: 'Suchen', collection: 'Meine Sammlung', settings: 'Optionen' };
function showView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  $('#view-title').textContent = TITLES[name];
  if (name !== 'scan' && scanner.cameraRunning()) stopCam();
  if (name === 'collection') renderCollection();
}
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => showView(b.dataset.view)));

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

// ---------------- Kacheln ----------------
function tile({ image, name, sub, lang, badge, value, onClick }) {
  const el = document.createElement('button');
  el.className = 'tile';
  const img = api.imageUrl(image, 'low');
  el.innerHTML = `
    ${img ? `<img loading="lazy" src="${esc(img)}" alt="">` : '<div class="noimg">kein Bild</div>'}
    ${lang ? `<span class="badge lang">${esc(LANG_SHORT(lang))}</span>` : ''}
    ${badge ? `<span class="badge">${esc(badge)}</span>` : ''}
    <div class="t-name">${esc(name)}</div>
    <div class="t-sub">${esc(sub)}</div>
    ${value != null ? `<div class="t-val">${esc(value)}</div>` : ''}`;
  el.addEventListener('click', onClick);
  return el;
}

function ownedCount(cardId) {
  return store.entriesForCard(cardId).reduce((s, e) => s + e.count, 0);
}

function renderCandidates(container, list) {
  container.innerHTML = '';
  for (const c of list) {
    const owned = ownedCount(c.id);
    container.append(tile({
      image: c.image,
      name: c.name,
      sub: c.setName ? `${c.setName} · ${c.localId}${c.official ? '/' + c.official : ''}` : c.id,
      lang: c.lang,
      badge: owned ? owned + '×' : '',
      onClick: () => openDetail(c.lang, c.id, c.printed),
    }));
  }
}

// ---------------- Scannen ----------------
const video = $('#video');
const frame = document.querySelector('.frame');
const scanStatus = msg => ($('#scan-status').textContent = msg);
let loopTimer = null;
let busy = false;
let frameNo = 0;
let last = { key: '', time: 0 };
let unsure = {}; // Kamera: gelesene, aber nicht bestätigte Nummern → wie oft gesehen

async function startCam(deviceId) {
  try {
    scanStatus('Kamera wird gestartet …');
    if (scanner.cameraRunning()) scanner.stopCamera(video);
    const { caps, settings } = await scanner.startCamera(video, typeof deviceId === 'string' ? deviceId : store.getSettings().camera || '');
    $('#cam-placeholder').hidden = true;
    $('#btn-cam-start').hidden = true;
    $('#btn-cam-stop').hidden = false;
    setupCamControls(caps, settings);
    scanStatus('Texterkennung wird geladen …');
    await scanner.initOcr(m => {
      if (m.status === 'loading language traineddata' || m.status === 'initializing tesseract')
        scanStatus('Texterkennung wird geladen … ' + Math.round((m.progress || 0) * 100) + ' %');
    });
    scanStatus('Suche nach Kartennummer …');
    clearTimeout(loopTimer);
    scanLoop();
  } catch (e) {
    scanStatus(e.name === 'NotAllowedError'
      ? 'Kamera-Zugriff verweigert. Tippe auf das Symbol links neben der Adresse → Berechtigungen → Kamera erlauben, dann neu laden.'
      : e.name === 'NotFoundError' ? 'Keine Kamera gefunden.' : 'Kamera nicht verfügbar: ' + e.message);
    stopCam();
  }
}

async function setupCamControls(caps, settings) {
  $('#cam-controls').hidden = false;
  // Zoom
  const zoom = $('#zoom');
  if (caps.zoom && caps.zoom.max > caps.zoom.min) {
    zoom.min = caps.zoom.min;
    zoom.max = Math.min(caps.zoom.max, 6);
    zoom.step = caps.zoom.step || 0.1;
    const saved = Number(store.getSettings().zoom) || settings.zoom || caps.zoom.min;
    zoom.value = Math.min(Math.max(saved, caps.zoom.min), zoom.max);
    if (zoom.value != settings.zoom) scanner.setZoom(Number(zoom.value));
    $('#zoom-wrap').hidden = false;
  } else {
    $('#zoom-wrap').hidden = true;
  }
  // Objektive (Hauptkamera, Weitwinkel, Tele …)
  const cams = await scanner.listCameras().catch(() => []);
  const sel = $('#cam-select');
  if (cams.length > 1) {
    const cur = scanner.currentDeviceId();
    sel.innerHTML = cams.map((c, i) => `<option value="${esc(c.deviceId)}">${esc(c.label || 'Kamera ' + (i + 1))}</option>`).join('');
    sel.value = cur;
    sel.hidden = false;
  } else {
    sel.hidden = true;
  }
}

$('#zoom').addEventListener('input', e => {
  scanner.setZoom(Number(e.target.value));
  store.setSettings({ zoom: Number(e.target.value) });
});
$('#cam-select').addEventListener('change', e => {
  store.setSettings({ camera: e.target.value });
  startCam(e.target.value);
});
video.addEventListener('click', async () => {
  if (await scanner.refocus()) toast('Stelle scharf …');
});

function stopCam() {
  clearTimeout(loopTimer);
  scanner.stopCamera(video);
  $('#cam-placeholder').hidden = false;
  $('#btn-cam-start').hidden = false;
  $('#btn-cam-stop').hidden = true;
  $('#cam-controls').hidden = true;
}

// meist gezielt die Nummernecke, dazwischen der ganze untere Streifen (falls die Karte nicht genau im Rahmen liegt)
const SCAN_MODES = [0, 1, { part: 0.17 }, 3, 2, { part: 0.3 }, 0, 4, { part: 0.17, invert: true }, 1];

async function scanLoop() {
  if (!scanner.cameraRunning()) return;
  if (!busy && $('#sheet').hidden) {
    busy = true;
    try {
      const mode = SCAN_MODES[frameNo++ % SCAN_MODES.length];
      const wide = scanner.captureColor(video, frame, 0.12);
      const photo = wide && (scanner.cropCard(wide) || scanner.captureColor(video, frame, 0));
      if (photo) {
        const strip = typeof mode === 'number' ? null : scanner.captureStrip(video, frame, mode);
        const text = strip ? await scanner.recognize(strip) : await scanner.cornerText(photo, mode);
        if (scanner.looseReadings(text).length) {
          scanStatus('Nummer gelesen – vergleiche Kartenbild …');
          await checkFrame(photo, text);
        } else {
          const clean = text.replace(/\s+/g, ' ').trim();
          scanStatus(clean ? `Gelesen: „${clean.slice(0, 40)}“ – noch keine Nummer erkannt` : 'Suche nach Kartennummer …');
        }
      }
    } catch (e) {
      scanStatus('Fehler: ' + e.message);
    }
    busy = false;
  }
  loopTimer = setTimeout(scanLoop, 60);
}

/** Kamerabild prüfen: nur eine am Bild bestätigte Karte wird geöffnet */
async function checkFrame(photo, text) {
  const session = createSession(photo);
  let hit = await session.feed(text);
  const p = scanner.parseCardText(text);
  const key = p ? `${p.prefix}${p.num}/${p.total}` : '';
  if (!hit && key) {
    unsure[key] = (unsure[key] || 0) + 1;
    if (unsure[key] % 3 === 2) hit = await session.near();
  }
  if (hit) {
    unsure = {};
    if (hit.card.id === last.key && Date.now() - last.time < 8000) { scanStatus(`${hit.card.name} – nächste Karte in den Rahmen halten`); return; }
    document.querySelector('.camera').classList.add('found');
    setTimeout(() => document.querySelector('.camera').classList.remove('found'), 800);
    navigator.vibrate?.(60);
    await openHit(hit, photo);
    last = { key: hit.card.id, time: Date.now() };
  } else if (key && unsure[key] === 3) {
    showSuggestions(session);
  } else {
    scanStatus('Bild passt noch nicht – Karte ruhig und gerade in den Rahmen halten …');
  }
}

/** Bestätigte Karte in der richtigen Sprache öffnen */
async function openHit(hit, photo, textPromise = null) {
  const { card, reading } = hit;
  const chosen = store.getSettings().scanLang || 'auto';
  scanStatus(`Gefunden: ${card.name} – erkenne Sprache …`);
  let lang = chosen;
  if (chosen === 'auto' || !api.familyOf(card.lang).includes(chosen)) {
    lang = (await languageOf(card, textPromise, photo, scanStatus))
      || store.getSettings().lang;
    if (!api.familyOf(card.lang).includes(lang)) lang = card.lang;
  }
  // Trainerkarten sind z. B. in koreanischen Sets anders nummeriert: aufgedruckte Nummer merken
  let printed = null;
  if (hit.near && lang !== card.lang && api.ASIA_LANGS.includes(lang)) {
    const full = await api.getCard(card.lang, card.id).catch(() => null);
    if (full && full.category !== 'Pokemon') printed = String(reading.num).padStart(3, '0');
  }
  const shown = (await api.getCardWithFallback(lang, card.id).catch(() => null))?.card || card; // Name in der erkannten Sprache
  lastResults = [{ ...card, name: shown.name, image: shown.image || card.image, lang, localId: printed || card.localId, printed }];
  resultFilter = 'all';
  renderScanResults();
  scanStatus(`✓ ${shown.name} · ${printed || card.localId}/${card.official} · ${api.LANGS[lang]}`);
  await openDetail(lang, card.id, printed);
}

/** Nichts sicher bestätigt: Vorschläge zeigen statt eine falsche Karte zu öffnen */
function showSuggestions(session) {
  lastResults = session.suggestions();
  resultFilter = 'all';
  renderScanResults();
  scanStatus(lastResults.length
    ? `Nicht ganz sicher – ${lastResults.length} mögliche Karten, ähnlichste zuerst. Tippe auf deine.`
    : 'Keine passende Karte gefunden.');
  return lastResults.length;
}

let lastResults = [];
let resultFilter = 'all';

function renderScanResults() {
  const counts = {};
  for (const c of lastResults) counts[c.lang] = (counts[c.lang] || 0) + 1;
  const langs = Object.keys(counts);
  if (resultFilter !== 'all' && !counts[resultFilter]) resultFilter = 'all';
  $('#scan-filter').innerHTML = langs.length > 1
    ? [`<button class="chip ${resultFilter === 'all' ? 'active' : ''}" data-f="all">Alle (${lastResults.length})</button>`,
       ...langs.map(l => `<button class="chip ${resultFilter === l ? 'active' : ''}" data-f="${l}" title="${esc(api.LANGS[l])}">${esc(LANG_SHORT(l))} (${counts[l]})</button>`)].join('')
    : '';
  $('#scan-filter').querySelectorAll('.chip').forEach(b => b.addEventListener('click', () => { resultFilter = b.dataset.f; renderScanResults(); }));
  renderCandidates($('#scan-results'), resultFilter === 'all' ? lastResults : lastResults.filter(c => c.lang === resultFilter));
}

/** Suche nur über die Nummer (Eingabe von Hand, ohne Foto) */
async function lookup(parsed) {
  let label = `${parsed.prefix}${String(parsed.num).padStart(3, '0')}/${parsed.prefix}${parsed.total}`;
  scanStatus(`Erkannt: ${label} – suche Karte …`);
  const out = $('#scan-results');
  $('#scan-filter').innerHTML = '';
  out.innerHTML = '<div class="spinner"></div>';
  try {
    const chosen = store.getSettings().scanLang || 'auto';
    const eff = chosen === 'auto' ? parsed.lang || null : chosen;
    let list;
    if (eff && api.ASIA_LANGS.includes(eff)) {
      list = await api.findByNumber(parsed, eff, [eff]);
    } else if (eff) {
      // europäische Sprache: Karte in dieser Sprache, sonst englische Daten als Ersatz
      list = (await api.findByNumber(parsed, eff)).filter(c => api.INTL_LANGS.includes(c.lang))
        .map(c => (c.lang === eff ? c : { ...c, lang: eff, dataLang: c.lang }));
      if (!list.length) list = await api.findByNumber(parsed, eff);
    } else {
      list = await api.findByNumber(parsed, store.getSettings().lang);
    }
    if (chosen === 'auto' && parsed.lang) label += ` · ${api.LANGS[parsed.lang]} erkannt`;
    list.sort((a, b) => ((b.hint ? 1 : 0) - (a.hint ? 1 : 0)) || ((b.exact ? 1 : 0) - (a.exact ? 1 : 0)));
    lastResults = list;
    resultFilter = 'all';
    if (!list.length) {
      out.innerHTML = '';
      scanStatus(`${label}: keine passende Karte gefunden. Stimmt die Nummer? Sonst probier die Namenssuche.`);
      return 0;
    }
    renderScanResults();
    const [a, b] = list;
    const sure = list.length === 1 || (a.hint && !b.hint) || (a.exact && !b.exact);
    scanStatus(sure ? `${label}: ${a.name}` : `${label}: ${list.length} mögliche Karten – vergleiche die Bilder und tippe auf deine`);
    if (sure) openDetail(a.lang, a.id);
    return list.length;
  } catch (e) {
    out.innerHTML = '';
    scanStatus('Suche fehlgeschlagen: ' + e.message + ' (Internet?)');
    return -1;
  }
}

$('#btn-cam-start').addEventListener('click', () => startCam());
$('#cam-placeholder').addEventListener('click', () => startCam());
$('#btn-cam-stop').addEventListener('click', () => { stopCam(); scanStatus('Kamera gestoppt'); });

$('#manual-form').addEventListener('submit', e => {
  e.preventDefault();
  const v = $('#manual-input').value.trim();
  const parsed = scanner.parseCardText(v.replace(/(\d)\s+(\d)/g, '$1$2'));
  if (!parsed) { scanStatus('Bitte im Format 025/165 eingeben (Nummer/Gesamtzahl), optional mit Set-Code davor, z. B. SV2a 006/165.'); return; }
  last = { key: '', time: 0 };
  lookup(parsed);
});

async function scanPhoto(e) {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (scanner.cameraRunning()) stopCam();
  const img = new Image();
  const url = URL.createObjectURL(file);
  img.src = url;
  try {
    await img.decode();
    scanStatus('Texterkennung wird geladen …');
    await scanner.initOcr();
    photoCancel = false;
    $('#btn-photo-pick').hidden = false;
    $('#scan-results').innerHTML = $('#scan-filter').innerHTML = '';
    const res = await identifyPhoto(img);
    $('#btn-photo-pick').hidden = true;
    if (res.hit) return await openHit(res.hit, res.image, res.text);
    if (!photoCancel && res.session && showSuggestions(res.session)) return;
    await openPick(res.image, photoCancel ? '' : 'Automatisch keine passende Kartennummer gefunden.');
  } catch (err) {
    scanStatus('Fehler: ' + err.message);
  } finally {
    $('#btn-photo-pick').hidden = true;
    URL.revokeObjectURL(url);
  }
}

/** Karte auf einem Foto bestimmen: erst gezielt die Nummernecke, dann das ganze Foto */
async function identifyPhoto(img) {
  const stop = () => photoCancel;
  const w = img.naturalWidth, h = img.naturalHeight;
  const k = Math.min(1, 3200 / Math.max(w, h));
  const base = document.createElement('canvas');
  base.width = Math.round(w * k); base.height = Math.round(h * k);
  base.getContext('2d').drawImage(img, 0, 0, base.width, base.height);
  let rots = [0];
  if (w > h * 1.1) { // Karten sind hochkant → Foto ist gedreht
    scanStatus('Erkenne Ausrichtung …');
    const o = await scanner.osd(scanner.captureWhole(base)).catch(() => null);
    rots = o && o.deg % 180 === 90 ? [o.deg, 360 - o.deg] : [90, 270];
  }
  let first = null;
  for (const rot of rots) {
    const turned = rot ? scanner.rotate(base, rot) : base;
    const image = scanner.cropCard(turned) || turned;
    const session = createSession(image);
    const text = scanner.readText(scanner.captureWhole(image)); // läuft nebenher für die Sprache
    text.catch(() => {});
    first ??= { image, session, text };
    let n = 0;
    scanStatus('Lese Kartennummer …');
    for await (const t of scanner.cornerTexts(image, stop)) {
      const hit = await session.feed(t);
      if (hit) return { hit, image, text };
      scanStatus(`Lese Kartennummer … (Versuch ${++n + 1})`);
      if (n === 4 && session.readings().length) {
        scanStatus('Vergleiche ähnliche Karten …');
        const near = await session.near();
        if (near) return { hit: near, image, text };
      }
    }
  }
  if (!photoCancel) {
    scanStatus('Nummer nicht lesbar – suche über den Namen …');
    const hit = await first.session.byName(await first.text.catch(() => ''), store.getSettings().lang);
    if (hit) return { hit, image: first.image, text: first.text };
  }
  // Karte füllt das Foto nicht aus → ganzes Foto absuchen (höchstens 60 Sekunden)
  const end = Date.now() + 60000;
  const sessions = new Map([[first.image, first.session]]);
  let lastSession = first.session;
  for await (const cand of scanner.photoCandidates(base, scanStatus, () => photoCancel || Date.now() > end)) {
    if (!cand.parsed || photoCancel) break;
    if (!sessions.has(cand.image)) sessions.set(cand.image, createSession(cand.image));
    const session = lastSession = sessions.get(cand.image);
    const p = cand.parsed;
    const hit = await session.feed(`${(p.hints || []).join(' ')} ${p.prefix}${p.num}/${p.total}`) || await session.feed(cand.text) || await session.near();
    if (hit) return { hit, image: cand.image };
  }
  return { image: first.image, session: lastSession.suggestions().length ? lastSession : first.session };
}
let photoCancel = false;
$('#btn-photo-pick').addEventListener('click', () => { photoCancel = true; scanStatus('Einen Moment …'); });
$('#file-input').addEventListener('change', scanPhoto);
$('#photo-input').addEventListener('change', scanPhoto);

// Foto: Nummer antippen (Bild wird als Canvas gehalten, damit man es drehen kann)
let pickSrc = null;
let pickUrl = null;
let pickBusy = false;
async function openPick(src, msg) {
  pickSrc = src instanceof HTMLCanvasElement ? src : scanner.rotate(src, 0);
  await showPickImage();
  $('#pick-status').textContent = msg || '';
  $('#pick').hidden = false;
  scanStatus('Tippe im Foto auf die Kartennummer.');
}
async function showPickImage() {
  const blob = await new Promise(r => pickSrc.toBlob(r, 'image/jpeg', 0.9));
  if (pickUrl) URL.revokeObjectURL(pickUrl);
  pickUrl = URL.createObjectURL(blob);
  $('#pick-img').src = pickUrl;
}
$('#pick-rotate').addEventListener('click', async () => {
  if (!pickSrc || pickBusy) return;
  pickSrc = scanner.rotate(pickSrc, 90);
  await showPickImage();
});
$('#pick-cancel').addEventListener('click', () => { $('#pick').hidden = true; scanStatus('Abgebrochen – du kannst die Nummer auch unten eintippen.'); });
$('#pick-img').addEventListener('click', async e => {
  if (pickBusy || !pickSrc) return;
  const r = e.target.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width * pickSrc.width;
  const y = (e.clientY - r.top) / r.height * pickSrc.height;
  pickBusy = true;
  $('#pick-status').textContent = 'Lese Nummer …';
  try {
    let seen = '';
    let unsureSession = null;
    // Nummer kann waagrecht oder (bei gedrehtem Foto) senkrecht stehen
    const sources = [[pickSrc, x, y], [scanner.rotate(pickSrc, 90), pickSrc.height - y, x], [scanner.rotate(pickSrc, 270), y, pickSrc.width - x]];
    for (const [src, sx, sy] of sources) {
      const session = createSession(src);
      for (const make of scanner.regionsAround(src, sx, sy)) {
        const text = await scanner.recognize(make());
        seen = seen || text.replace(/\s+/g, ' ').trim();
        const hit = await session.feed(text);
        if (hit) { $('#pick').hidden = true; await openHit(hit, src); return; }
        if (session.suggestions().length) unsureSession ??= session;
      }
    }
    if (unsureSession) {
      const hit = await unsureSession.near();
      $('#pick').hidden = true;
      if (hit) await openHit(hit, unsureSession.photo); else showSuggestions(unsureSession);
      return;
    }
    $('#pick-status').textContent = seen
      ? `Gelesen: „${seen.slice(0, 50)}“ – keine passende Nummer. Tippe nochmal genau auf die Nummer oder gib sie von Hand ein.`
      : 'Dort nichts lesbar. Tippe nochmal genau auf die Nummer.';
  } catch (err) {
    $('#pick-status').textContent = 'Fehler: ' + err.message;
  } finally {
    pickBusy = false;
  }
});

// Sprache der Karten beim Scannen
const scanLangSel = $('#scan-lang');
scanLangSel.innerHTML = '<option value="auto">Automatisch erkennen</option>' +
  api.ALL_LANGS.map(l => `<option value="${l}">${esc(api.LANGS[l])}</option>`).join('');
scanLangSel.value = store.getSettings().scanLang || 'auto';
scanLangSel.addEventListener('change', () => {
  store.setSettings({ scanLang: scanLangSel.value });
  last = { key: '', time: 0 };
  if ($('#manual-input').value.trim()) $('#manual-form').requestSubmit();
});

// ---------------- Suche nach Name ----------------
$('#search-form').addEventListener('submit', async e => {
  e.preventDefault();
  const q = $('#search-input').value.trim();
  if (q.length < 2) return;
  const s = store.getSettings();
  const langs = /[぀-ヿ]/.test(q) ? ['ja'] : /[一-鿿]/.test(q) ? ['ja', 'zh-tw', 'zh-cn'] : /[가-힯]/.test(q) ? ['ko'] : /[฀-๿]/.test(q) ? ['th'] : [...new Set([s.lang, 'en'])];
  $('#search-status').innerHTML = '<div class="spinner"></div>';
  $('#search-results').innerHTML = '';
  try {
    const lists = await Promise.all(langs.map(l => api.searchByName(l, q).then(r => r.map(c => ({ ...c, lang: l })))));
    // gleiche Karte nur einmal (erste Sprache gewinnt)
    const seen = new Set();
    const list = lists.flat().filter(c => (seen.has(c.id) ? false : seen.add(c.id)));
    $('#search-status').textContent = list.length ? `${list.length} Treffer` : 'Keine Treffer';
    renderCandidates($('#search-results'), list);
  } catch (err) {
    $('#search-status').textContent = 'Suche fehlgeschlagen: ' + err.message;
  }
});

// ---------------- Kartendetail ----------------
const sheet = $('#sheet');
let current = null; // { lang, card }

function closeSheet() { sheet.hidden = true; current = null; }
$('#sheet-close').addEventListener('click', closeSheet);
sheet.addEventListener('click', e => { if (e.target === sheet) closeSheet(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !sheet.hidden) closeSheet(); });

async function openDetail(lang, id, printed = null) {
  sheet.hidden = false;
  $('#sheet-content').innerHTML = '<div class="spinner"></div>';
  try {
    const { card, dataLang } = await api.getCardWithFallback(lang, id);
    if (!card) { $('#sheet-content').innerHTML = `<p>Diese Karte gibt es nicht auf ${esc(api.LANGS[lang] || lang)}.</p>`; return; }
    current = { lang, card, dataLang, printed: printed && printed !== card.localId ? printed : null };
    renderDetail();
  } catch (e) {
    $('#sheet-content').innerHTML = `<p>Konnte Karte nicht laden: ${esc(e.message)}</p>`;
  }
}

function renderDetail() {
  const { lang, card } = current;
  const localId = current.printed || card.localId; // Nummer, wie sie auf der Karte steht
  const variants = api.variantsOf(card);
  const cm = card.pricing?.cardmarket;
  const all = store.entriesForCard(card.id);
  const total = all.reduce((s, e) => s + e.count, 0);
  const ownedText = total
    ? `✓ In deiner Sammlung: ${total}× (${all.map(e => `${e.count}× ${api.VARIANT_LABELS[e.variant] || e.variant} ${LANG_SHORT(e.lang)}`).join(', ')})`
    : 'Noch nicht in deiner Sammlung';

  const langChips = api.ALL_LANGS
    .map(l => `<button class="chip ${l === lang ? 'active' : ''}" data-lang="${l}" title="${esc(api.LANGS[l])}">${esc(LANG_SHORT(l))}</button>`).join('');

  const priceRows = variants.map(v => {
    const holo = v === 'reverse';
    const g = k => (cm ? cm[holo ? k + '-holo' : k] : null);
    const pos = x => (x > 0 ? x : null);
    return `<tr><td>${esc(api.VARIANT_LABELS[v])}</td>
      <td><b>${fmtEur(api.priceEur(card, v))}</b></td>
      <td>${fmtEur(pos(g('avg30')))}</td>
      <td>${fmtEur(pos(g('low')))}</td>
      <td>${fmtUsd(api.priceUsd(card, v))}</td></tr>`;
  }).join('');

  const updated = cm?.updated ? new Date(cm.updated).toLocaleDateString('de-DE') : null;
  const attacks = (card.attacks || []).map(a => `
    <div class="attack"><b><span>${esc(a.name)}</span><span>${esc(a.damage ?? '')}</span></b>
    ${a.effect ? `<div class="muted">${esc(a.effect)}</div>` : ''}</div>`).join('');
  const cmSearch = `https://www.cardmarket.com/de/Pokemon/Products/Search?searchString=${encodeURIComponent(card.name)}`;

  $('#sheet-content').innerHTML = `
    <div class="d-head">
      ${card.image ? `<img class="d-img" src="${esc(api.imageUrl(card.image, 'high'))}" alt="">` : '<div class="d-img"></div>'}
      <div>
        <h2>${esc(card.name)}</h2>
        <div class="d-meta">
          <div>Set: <b>${esc(card.set?.name)}</b></div>
          <div>Nummer: <b>${esc(localId)}${card.set?.cardCount?.official ? '/' + card.set.cardCount.official : ''}</b></div>
          ${card.rarity ? `<div>Seltenheit: <b>${esc(card.rarity)}</b></div>` : ''}
          ${card.category ? `<div>Kategorie: <b>${esc(card.category)}</b>${card.stage ? ' · ' + esc(card.stage) : ''}</div>` : ''}
          ${card.hp ? `<div>KP: <b>${esc(card.hp)}</b>${card.types ? ' · ' + esc(card.types.join(', ')) : ''}</div>` : ''}
          ${card.illustrator ? `<div>Illustrator: <b>${esc(card.illustrator)}</b></div>` : ''}
          ${card.regulationMark ? `<div>Regulierung: <b>${esc(card.regulationMark)}</b></div>` : ''}
          <div>ID: <b>${esc(card.id)}</b></div>
        </div>
      </div>
    </div>
    <div class="owned ${total ? 'yes' : 'no'}">${esc(ownedText)}</div>
    ${current.dataLang !== lang ? `<p class="note">ℹ️ Für die Ausgabe auf ${esc(api.LANGS[lang])} gibt es in der Datenbank keine Kartendaten. Bild, Name und Preise stammen von der gleichen Karte auf ${esc(api.LANGS[current.dataLang])} (gleiches Set${current.printed ? `, dort Nummer ${esc(card.localId)}` : ''}).${card.category !== 'Pokemon' && !current.printed ? ' Achtung: Trainerkarten können in dieser Sprache anders nummeriert sein – vergleiche das Bild.' : ''} In deiner Sammlung wird sie als ${esc(LANG_SHORT(lang))} gespeichert.</p>` : ''}

    <h3 class="section-title">Kartensprache</h3>
    <div class="langs">${langChips}</div>
    <p class="muted small" id="lang-note">Tippe auf die Sprache deiner Karte. Ausgegraut = in der Datenbank nicht vorhanden.</p>

    <h3 class="section-title">Meine Exemplare (${esc(LANG_SHORT(lang))})</h3>
    ${variants.map(v => `
      <div class="variant-row">
        <div><div class="v-name">${esc(api.VARIANT_LABELS[v])}</div><div class="v-price">${fmtEur(api.priceEur(card, v))} pro Stück</div></div>
        <div class="stepper">
          <button data-v="${v}" data-d="-1" aria-label="weniger">−</button>
          <span>${store.countFor(lang, card.id, v)}</span>
          <button class="plus" data-v="${v}" data-d="1" aria-label="mehr">+</button>
        </div>
      </div>`).join('')}

    <h3 class="section-title">Wert</h3>
    ${cm || card.pricing?.tcgplayer ? `
      <table class="prices">
        <tr><th>Variante</th><th>Trend</th><th>Ø 30 T.</th><th>ab</th><th>TCGplayer</th></tr>
        ${priceRows}
      </table>
      <p class="muted small">Cardmarket-Preise in € (gelten für alle Sprachen gemeinsam)${updated ? ', Stand ' + updated : ''}. <a class="link" href="${esc(cmSearch)}" target="_blank" rel="noopener">Auf Cardmarket suchen</a></p>`
    : '<p class="muted">Für diese Karte sind keine Preise verfügbar.</p>'}

    ${attacks ? `<h3 class="section-title">Attacken</h3>${attacks}` : ''}
    ${card.description ? `<p class="muted small">${esc(card.description)}</p>` : ''}
  `;

  $('#sheet-content').querySelectorAll('.stepper button').forEach(b => b.addEventListener('click', () => {
    const v = b.dataset.v;
    const d = Number(b.dataset.d);
    const n = store.changeCount({
      lang, cardId: card.id, variant: v, name: card.name,
      setName: card.set?.name, setId: card.set?.id, localId,
      official: card.set?.cardCount?.official, image: card.image, rarity: card.rarity,
      priceEur: api.priceEur(card, v), priceUpdated: Date.now(),
    }, d);
    if (d > 0) navigator.vibrate?.(30);
    toast(d > 0 ? `${card.name} (${api.VARIANT_LABELS[v]}) hinzugefügt – jetzt ${n}×` : `Entfernt – noch ${n}×`);
    renderDetail();
  }));
  const family = api.familyOf(lang);
  const shown = current;
  $('#sheet-content').querySelectorAll('.chip[data-lang]').forEach(b => {
    const l = b.dataset.lang;
    b.addEventListener('click', () => { if (l !== lang) switchLanguage(card, l); });
    // gleiche Set-Familie: gleiche ID → prüfen, ob es die Karte in der Sprache gibt
    if (l !== lang && family.includes(l)) {
      api.getCard(l, card.id).then(c => { if (!c && current === shown) b.disabled = true; }).catch(() => {});
    }
  });
}

/** Wechselt die Kartensprache; über Set-Familien hinweg (z. B. DE → JA) per Nummer */
async function switchLanguage(card, lang) {
  if (api.familyOf(lang).includes(current.lang)) return openDetail(lang, card.id);
  const m = String(card.localId).toUpperCase().match(/^([A-Z]*)0*(\d+)/);
  const total = card.set?.cardCount?.official;
  if (!m || !total) { toast('Für diese Karte ist kein Sprachwechsel möglich.'); return; }
  $('#lang-note').textContent = `Suche Version auf ${api.LANGS[lang]} …`;
  try {
    const list = await api.findByNumber({ num: Number(m[2]), total, prefix: m[1] }, lang, [lang]);
    // gleicher Name im Englischen/Japanischen hilft nicht – darum bei mehreren Treffern auswählen lassen
    if (list.length === 1) return openDetail(lang, list[0].id);
    if (!list.length) {
      $('#lang-note').textContent = `Keine Karte auf ${api.LANGS[lang]} mit der Nummer ${card.localId}/${total} gefunden. Asiatische Sets sind oft anders nummeriert – probier die Namenssuche oder tippe die Nummer deiner Karte ein.`;
      return;
    }
    closeSheet();
    showView('scan');
    lastResults = list;
    resultFilter = 'all';
    renderScanResults();
    scanStatus(`${list.length} Karten auf ${api.LANGS[lang]} mit Nummer ${card.localId}/${total} – tippe auf deine`);
  } catch (e) {
    $('#lang-note').textContent = 'Fehler: ' + e.message;
  }
}

// ---------------- Sammlung ----------------
function renderCollection() {
  const entries = store.allEntries();
  const totalCount = entries.reduce((s, e) => s + e.count, 0);
  const unique = new Set(entries.map(e => e.cardId)).size;
  const value = entries.reduce((s, e) => s + (e.priceEur || 0) * e.count, 0);
  $('#stat-total').textContent = totalCount;
  $('#stat-unique').textContent = unique;
  $('#stat-value').textContent = eur.format(value);

  const q = $('#coll-filter').value.trim().toLowerCase();
  let list = entries.filter(e => !q || `${e.name} ${e.setName} ${e.localId} ${e.rarity}`.toLowerCase().includes(q));
  const sort = $('#coll-sort').value;
  const cmp = {
    value: (a, b) => (b.priceEur || 0) * b.count - (a.priceEur || 0) * a.count,
    added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
    name: (a, b) => a.name.localeCompare(b.name, 'de'),
    set: (a, b) => (a.setName || '').localeCompare(b.setName || '', 'de') || parseInt(a.localId) - parseInt(b.localId),
    count: (a, b) => b.count - a.count,
  }[sort];
  list.sort(cmp);

  const grid = $('#coll-grid');
  grid.innerHTML = '';
  $('#coll-status').textContent = entries.length ? (list.length ? '' : 'Nichts gefunden') : 'Deine Sammlung ist noch leer. Scanne deine erste Karte!';
  for (const e of list) {
    grid.append(tile({
      image: e.image,
      name: e.name,
      sub: `${api.VARIANT_LABELS[e.variant] || e.variant} · ${e.setName || ''} · ${e.localId}${e.official ? '/' + e.official : ''}`,
      lang: e.lang,
      badge: e.count + '×',
      value: e.priceEur ? `${fmtEur(e.priceEur)}${e.count > 1 ? ' · ges. ' + fmtEur(e.priceEur * e.count) : ''}` : 'kein Preis',
      onClick: () => openDetail(e.lang, e.cardId, e.localId),
    }));
  }
}
$('#coll-filter').addEventListener('input', renderCollection);
$('#coll-sort').addEventListener('change', renderCollection);
store.onChange(() => { if ($('#view-collection').classList.contains('active')) renderCollection(); });

// ---------------- Optionen ----------------
const langSel = $('#set-lang');
langSel.innerHTML = Object.entries(api.LANGS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
langSel.value = store.getSettings().lang;
langSel.addEventListener('change', () => store.setSettings({ lang: langSel.value }));

$('#btn-refresh').addEventListener('click', async () => {
  const btn = $('#btn-refresh');
  const status = $('#refresh-status');
  const entries = store.allEntries();
  const cards = [...new Map(entries.map(e => [e.lang + '|' + e.cardId, e])).values()];
  if (!cards.length) { status.textContent = 'Sammlung ist leer.'; return; }
  btn.disabled = true;
  let done = 0, failed = 0;
  const queue = [...cards];
  const worker = async () => {
    while (queue.length) {
      const e = queue.shift();
      try {
        const card = await api.refreshCard(e.lang, e.cardId);
        for (const x of entries.filter(x => x.lang === e.lang && x.cardId === e.cardId)) {
          store.updatePrice(store.entryKey(x.lang, x.cardId, x.variant), api.priceEur(card, x.variant));
        }
      } catch { failed++; }
      status.textContent = `Aktualisiere … ${++done}/${cards.length}`;
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  store.commit();
  btn.disabled = false;
  status.textContent = `Fertig: ${cards.length - failed} Karten aktualisiert${failed ? `, ${failed} fehlgeschlagen` : ''}.`;
});

$('#btn-export').addEventListener('click', () => {
  const blob = new Blob([store.exportJson()], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `kartendex-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$('#import-input').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try { toast(`${store.importJson(await f.text())} Einträge importiert`); } catch (err) { toast('Import fehlgeschlagen: ' + err.message); }
});

// Debug-Zugriff für Tests in der Browser-Konsole
window.kartendex = { api, store, scanner, openDetail, lookup, createSession };
