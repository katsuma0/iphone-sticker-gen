// Sticker Studio — make iMessage-ready stickers in the browser.
// Everything runs on-device: background removal uses an in-browser AI model.

const BG_LIB = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';
const GIFUCT_LIB = 'https://cdn.jsdelivr.net/npm/gifuct-js@2.1.2/+esm';
const GIFENC_LIB = 'https://cdn.jsdelivr.net/npm/gifenc@1.0.3/dist/gifenc.esm.js';

const OUT = 512;               // still sticker size (px)
const OUT_ANIM = 400;          // animated sticker size (px)
const MAX_SRC = 1024;          // max source dimension for stills
const MAX_SRC_ANIM = 400;      // max source dimension for animation frames
const MAX_FRAMES = 24;
const VIDEO_FPS = 10;
const VIDEO_MAX_SEC = 4;

const COLORS = ['#ffffff', '#000000', '#ff4fa3', '#ffd23f', '#3ddc97', '#4cc9f0', '#7c5cff', '#ff6b35'];
const FONTS = {
  bubble: '"Arial Rounded MT Bold", "SF Pro Rounded", "Nunito", system-ui, sans-serif',
  bold: 'Impact, "Arial Black", "Helvetica Neue", sans-serif',
  hand: '"Marker Felt", "Chalkboard SE", "Comic Sans MS", cursive',
  serif: '"Snell Roundhand", "Brush Script MT", Georgia, serif',
};
const FONT_WEIGHT = { bubble: 900, bold: 900, hand: 700, serif: 700 };

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ---------- state ----------
const S = {
  frames: [],        // [{ canvas, delay }]
  bgMasks: null,     // per-frame canvases whose alpha = subject (from AI)
  animated: false,
  w: 0, h: 0,
  removeBg: false,
  erase: null,       // canvas, alpha = erased
  restore: null,     // canvas, alpha = force-visible
  undo: [],
  tool: 'move',
  brush: 28,
  tf: { x: 0, y: 0, scale: 1, rot: 0, flip: false },
  outline: 12,
  outlineColor: '#ffffff',
  shadow: true,
  shape: 'none',
  text: '', font: 'bubble', textColor: '#ffffff', textSize: 64, textPos: 'bottom',
  bright: 0, contrast: 0, sat: 0,
  sourceName: 'sticker',
};

let subjCache = [];      // per-frame processed subject (source-space)
let renderCache = [];    // per-frame rendered output
let animTimer = null;
let currentExport = null;

const mk = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const ctx2 = (c) => c.getContext('2d', { willReadFrequently: true });

// ---------- UI helpers ----------
function showScreen(name) {
  $$('.screen').forEach((s) => s.classList.toggle('active', s.id === 'screen-' + name));
  $('#btn-home').hidden = name === 'home';
  if (name !== 'editor') stopAnim();
}
function busy(text, sub = '', pct = null) {
  $('#busy').hidden = false;
  $('#busy-text').textContent = text;
  $('#busy-sub').textContent = sub;
  $('#busy-bar').parentElement.hidden = pct == null;
  if (pct != null) $('#busy-bar').style.width = Math.round(pct * 100) + '%';
}
const idle = () => ($('#busy').hidden = true);
let toastT;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 2200);
}
const nextPaint = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

// ---------- loading media ----------
async function loadFile(file) {
  stopAnim();
  S.sourceName = (file.name || 'sticker').replace(/\.[^.]+$/, '').slice(0, 40) || 'sticker';
  const type = (file.type || '').toLowerCase();
  const name = (file.name || '').toLowerCase();
  try {
    if (type === 'image/gif' || name.endsWith('.gif')) {
      busy('Reading GIF…');
      await loadGif(file);
    } else if (type.startsWith('video/') || /\.(mov|mp4|m4v|webm)$/.test(name)) {
      busy('Reading video…');
      await loadVideo(file);
    } else {
      busy('Loading image…');
      await loadImage(file);
    }
  } catch (e) {
    console.error(e);
    idle();
    toast("Couldn't open that file 😕");
    return;
  }
  resetEdits();
  fitToContent();
  syncControls();
  showScreen('editor');
  idle();
  invalidate();
  // Auto-remove background — that's what most people want.
  $('#opt-removebg').checked = true;
  await setRemoveBg(true);
}

function setFrames(frames, animated) {
  S.frames = frames;
  S.animated = animated;
  S.w = frames[0].canvas.width;
  S.h = frames[0].canvas.height;
  S.bgMasks = null;
  S.erase = mk(S.w, S.h);
  S.restore = mk(S.w, S.h);
  S.undo = [];
}

function fitSize(w, h, max) {
  const k = Math.min(1, max / Math.max(w, h));
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
}

async function loadImage(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    bmp = await new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = rej;
      img.src = URL.createObjectURL(file);
    });
  }
  const [w, h] = fitSize(bmp.width, bmp.height, MAX_SRC);
  const c = mk(w, h);
  ctx2(c).drawImage(bmp, 0, 0, w, h);
  setFrames([{ canvas: c, delay: 100 }], false);
}

async function loadGif(file) {
  const { parseGIF, decompressFrames } = await import(GIFUCT_LIB);
  const buf = await file.arrayBuffer();
  const gif = parseGIF(buf);
  const raw = decompressFrames(gif, true);
  if (!raw.length) throw new Error('empty gif');
  if (raw.length === 1) return loadImage(file);
  const W = gif.lsd.width, H = gif.lsd.height;
  const full = mk(W, H), fctx = ctx2(full);
  const patch = mk(1, 1), pctx = ctx2(patch);
  const [w, h] = fitSize(W, H, MAX_SRC_ANIM);
  let out = [];
  let prev = null, saved = null;
  for (const f of raw) {
    if (prev) {
      if (prev.disposalType === 2) fctx.clearRect(prev.dims.left, prev.dims.top, prev.dims.width, prev.dims.height);
      else if (prev.disposalType === 3 && saved) fctx.putImageData(saved, 0, 0);
    }
    if (f.disposalType === 3) saved = fctx.getImageData(0, 0, W, H);
    patch.width = f.dims.width; patch.height = f.dims.height;
    pctx.putImageData(new ImageData(f.patch, f.dims.width, f.dims.height), 0, 0);
    fctx.drawImage(patch, f.dims.left, f.dims.top);
    const c = mk(w, h);
    ctx2(c).drawImage(full, 0, 0, w, h);
    out.push({ canvas: c, delay: Math.max(20, f.delay || 100) });
    prev = f;
  }
  setFrames(thinFrames(out), true);
}

// Too many frames makes AI processing slow: drop frames evenly, keep total duration.
function thinFrames(frames) {
  if (frames.length <= MAX_FRAMES) return frames;
  const step = frames.length / MAX_FRAMES;
  const out = [];
  for (let i = 0; i < MAX_FRAMES; i++) {
    const a = Math.floor(i * step), b = Math.floor((i + 1) * step);
    let d = 0;
    for (let j = a; j < b; j++) d += frames[j].delay;
    out.push({ canvas: frames[a].canvas, delay: d });
  }
  return out;
}

async function loadVideo(file) {
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
  await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = rej; v.load(); });
  const dur = Math.min(v.duration || 1, VIDEO_MAX_SEC);
  const n = Math.max(2, Math.min(MAX_FRAMES, Math.round(dur * VIDEO_FPS)));
  const [w, h] = fitSize(v.videoWidth, v.videoHeight, MAX_SRC_ANIM);
  const frames = [];
  const seek = (t) => new Promise((res) => {
    const done = () => { v.removeEventListener('seeked', done); res(); };
    v.addEventListener('seeked', done);
    v.currentTime = t;
  });
  for (let i = 0; i < n; i++) {
    busy('Reading video…', `${i + 1} / ${n}`, (i + 1) / n);
    await seek((i / n) * dur + 0.001);
    const c = mk(w, h);
    ctx2(c).drawImage(v, 0, 0, w, h);
    frames.push({ canvas: c, delay: Math.round((dur / n) * 1000) });
  }
  URL.revokeObjectURL(url);
  setFrames(frames, true);
}

// ---------- background removal ----------
let useGpu = !!navigator.gpu;
let bgLibPromise;

// Remap alpha with a smoothstep so faint AI noise disappears and edges stay soft.
function cleanAlpha(c, lo, hi) {
  const x = ctx2(c);
  const img = x.getImageData(0, 0, c.width, c.height), d = img.data;
  const L = lo * 255, H = hi * 255;
  for (let p = 3; p < d.length; p += 4) {
    const a = d[p];
    if (a <= L) d[p] = 0;
    else if (a >= H) d[p] = 255;
    else { const t = (a - L) / (H - L); d[p] = 255 * t * t * (3 - 2 * t); }
  }
  x.putImageData(img, 0, 0);
}
const bgLib = () => (bgLibPromise ||= import(BG_LIB));

async function setRemoveBg(on) {
  if (on && !S.bgMasks) {
    try {
      await computeMasks();
    } catch (e) {
      console.error(e);
      idle();
      $('#opt-removebg').checked = false;
      S.removeBg = false;
      toast('Background removal failed — check your connection');
      invalidate();
      return;
    }
  }
  S.removeBg = on;
  if (on) fitToContent();
  invalidate();
}

async function computeMasks() {
  busy('Removing background…', 'Loading AI model (first time only)', 0);
  const { removeBackground } = await bgLib();
  const masks = [];
  const n = S.frames.length;
  const config = {
    model: 'isnet_fp16',
    device: useGpu ? 'gpu' : 'cpu',
    output: { format: 'image/png', quality: 1 },
    progress: (key, cur, total) => {
      if (key.startsWith('fetch')) busy('Removing background…', 'Downloading AI model (first time only)', total ? cur / total : null);
    },
  };
  for (let i = 0; i < n; i++) {
    busy('Removing background…', n > 1 ? `Frame ${i + 1} of ${n}` : 'Finding your subject', i / n);
    await nextPaint();
    const blob = await canvasBlob(S.frames[i].canvas, 'image/png');
    let res;
    try {
      res = await removeBackground(blob, config);
    } catch (e) {
      if (config.device !== 'gpu') throw e;
      console.warn('GPU failed, falling back to CPU', e);
      useGpu = false; config.device = 'cpu';
      res = await removeBackground(blob, config);
    }
    const bmp = await createImageBitmap(res);
    const m = mk(S.w, S.h);
    ctx2(m).drawImage(bmp, 0, 0, S.w, S.h);
    cleanAlpha(m, 0.25, 0.75);
    masks.push(m);
  }
  S.bgMasks = masks;
  idle();
}

// ---------- processing pipeline ----------
function invalidate(subjectToo = true) {
  if (subjectToo) subjCache = [];
  renderCache = [];
  drawStage();
}

// Source-space subject for frame i (bg removal, brush edits, color adjust).
function subject(i) {
  if (subjCache[i]) return subjCache[i];
  const c = mk(S.w, S.h), x = ctx2(c);
  x.drawImage(S.frames[i].canvas, 0, 0);
  if (S.removeBg && S.bgMasks) {
    const m = mk(S.w, S.h), mx = ctx2(m);
    mx.drawImage(S.bgMasks[i], 0, 0);
    mx.drawImage(S.restore, 0, 0);
    x.globalCompositeOperation = 'destination-in';
    x.drawImage(m, 0, 0);
  }
  x.globalCompositeOperation = 'destination-out';
  x.drawImage(S.erase, 0, 0);
  x.globalCompositeOperation = 'source-over';
  if (S.bright || S.contrast || S.sat) adjustPixels(c);
  subjCache[i] = c;
  return c;
}

function adjustPixels(c) {
  const x = ctx2(c);
  const img = x.getImageData(0, 0, c.width, c.height), d = img.data;
  const b = S.bright * 1.2;
  const k = (259 * (S.contrast * 1.6 + 255)) / (255 * (259 - S.contrast * 1.6));
  const s = 1 + S.sat / 100;
  for (let p = 0; p < d.length; p += 4) {
    if (!d[p + 3]) continue;
    let r = d[p], g = d[p + 1], bl = d[p + 2];
    r = k * (r - 128) + 128 + b; g = k * (g - 128) + 128 + b; bl = k * (bl - 128) + 128 + b;
    const l = 0.299 * r + 0.587 * g + 0.114 * bl;
    d[p] = l + (r - l) * s; d[p + 1] = l + (g - l) * s; d[p + 2] = l + (bl - l) * s;
  }
  x.putImageData(img, 0, 0);
}

// Render final sticker for frame i at size `size`.
function render(i, size = OUT) {
  const k = size / OUT; // all transform values are stored in OUT space
  const layer = mk(size, size), lx = ctx2(layer);
  const subj = subject(i);

  // subject with transform
  lx.save();
  if (S.shape !== 'none') {
    clipShape(lx, size);
  }
  lx.translate(size / 2 + S.tf.x * k, size / 2 + S.tf.y * k);
  lx.rotate(S.tf.rot);
  lx.scale(S.tf.scale * k * (S.tf.flip ? -1 : 1), S.tf.scale * k);
  lx.drawImage(subj, -S.w / 2, -S.h / 2);
  lx.restore();
  if (S.shape !== 'none' && S.removeBg) {
    // badge look: fill the shape behind the cutout
    lx.save();
    lx.globalCompositeOperation = 'destination-over';
    clipShape(lx, size);
    lx.fillStyle = S.outlineColor === '#ffffff' ? '#ffe3f1' : '#ffffff';
    lx.fillRect(0, 0, size, size);
    lx.restore();
  }

  // caption
  if (S.text.trim()) drawText(lx, size, k);

  // outline + shadow
  const out = mk(size, size), ox = ctx2(out);
  const r = S.outline * k;
  let base = layer;
  if (r > 0) {
    const sil = mk(size, size), sx = ctx2(sil);
    sx.drawImage(layer, 0, 0);
    sx.globalCompositeOperation = 'source-in';
    sx.fillStyle = S.outlineColor;
    sx.fillRect(0, 0, size, size);
    cleanAlpha(sil, 0.3, 0.6); // faint pixels must not grow into a halo
    const ring = mk(size, size), rx = ctx2(ring);
    const steps = Math.max(16, Math.ceil(r * 2.2));
    for (let rr of [r, r * 0.5]) {
      for (let a = 0; a < steps; a++) {
        const t = (a / steps) * Math.PI * 2;
        rx.drawImage(sil, Math.cos(t) * rr, Math.sin(t) * rr);
      }
    }
    rx.drawImage(layer, 0, 0);
    base = ring;
  }
  if (S.shadow) {
    ox.shadowColor = 'rgba(0,0,0,0.35)';
    ox.shadowBlur = 10 * k;
    ox.shadowOffsetY = 4 * k;
  }
  ox.drawImage(base, 0, 0);
  return out;
}

function clipShape(x, size) {
  const m = size * 0.1, s = size - m * 2;
  x.beginPath();
  if (S.shape === 'circle') x.arc(size / 2, size / 2, s / 2, 0, Math.PI * 2);
  else roundRect(x, m, m, s, s, s * 0.22);
  x.clip();
}
function roundRect(x, X, Y, w, h, r) {
  x.moveTo(X + r, Y);
  x.arcTo(X + w, Y, X + w, Y + h, r); x.arcTo(X + w, Y + h, X, Y + h, r);
  x.arcTo(X, Y + h, X, Y, r); x.arcTo(X, Y, X + w, Y, r);
  x.closePath();
}

function drawText(x, size, k) {
  const fs = S.textSize * k;
  x.save();
  x.font = `${FONT_WEIGHT[S.font]} ${fs}px ${FONTS[S.font]}`;
  x.textAlign = 'center';
  x.textBaseline = 'middle';
  // shrink to fit width
  const maxW = size * 0.9;
  const tw = x.measureText(S.text).width;
  let f = fs;
  if (tw > maxW) { f = fs * (maxW / tw); x.font = `${FONT_WEIGHT[S.font]} ${f}px ${FONTS[S.font]}`; }
  const y = S.textPos === 'top' ? size * 0.06 + f * 0.6 : S.textPos === 'middle' ? size / 2 : size * 0.94 - f * 0.6;
  x.lineJoin = 'round';
  x.lineWidth = Math.max(3, f * 0.16);
  x.strokeStyle = isLight(S.textColor) ? '#000' : '#fff';
  x.strokeText(S.text, size / 2, y);
  x.fillStyle = S.textColor;
  x.fillText(S.text, size / 2, y);
  x.restore();
}
function isLight(hex) {
  const n = parseInt(hex.slice(1), 16);
  return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) > 150;
}

// ---------- stage (preview) ----------
const stage = $('#stage');
const sctx = stage.getContext('2d');
let animIdx = 0;

function drawStage() {
  if (!S.frames.length) return;
  if (S.animated) { if (!animTimer) tickAnim(); }
  else paintStage(0);
}
function paintStage(i) {
  if (!renderCache[i]) renderCache[i] = render(i, OUT);
  sctx.clearRect(0, 0, OUT, OUT);
  // While brushing, faintly show what was cut away so you can restore it.
  if (S.tool !== 'move') {
    sctx.save();
    sctx.globalAlpha = 0.28;
    sctx.translate(OUT / 2 + S.tf.x, OUT / 2 + S.tf.y);
    sctx.rotate(S.tf.rot);
    sctx.scale(S.tf.scale * (S.tf.flip ? -1 : 1), S.tf.scale);
    sctx.drawImage(S.frames[i].canvas, -S.w / 2, -S.h / 2);
    sctx.restore();
  }
  sctx.drawImage(renderCache[i], 0, 0);
}
function tickAnim() {
  if (!S.animated || !S.frames.length) return;
  animIdx %= S.frames.length;
  paintStage(animIdx);
  const d = S.frames[animIdx].delay;
  animIdx++;
  animTimer = setTimeout(tickAnim, d);
}
function stopAnim() { clearTimeout(animTimer); animTimer = null; }

// ---------- transforms ----------
function contentBounds() {
  // bounding box of visible subject pixels over all frames (source space)
  const n = S.frames.length;
  let x0 = S.w, y0 = S.h, x1 = -1, y1 = -1;
  const step = Math.max(1, Math.floor(Math.max(S.w, S.h) / 256));
  for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 8))) {
    const c = subject(i);
    const d = ctx2(c).getImageData(0, 0, S.w, S.h).data;
    for (let y = 0; y < S.h; y += step) for (let x = 0; x < S.w; x += step) {
      if (d[(y * S.w + x) * 4 + 3] > 40) {
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return { x: 0, y: 0, w: S.w, h: S.h };
  return { x: x0, y: y0, w: x1 - x0 + step, h: y1 - y0 + step };
}
function fitToContent() {
  const b = S.removeBg ? contentBounds() : { x: 0, y: 0, w: S.w, h: S.h };
  const room = OUT - 2 * (Math.max(S.outline, 4) + 18);
  const textRoom = S.text.trim() && S.textPos !== 'middle' ? S.textSize * 0.9 : 0;
  const scale = Math.min(room / b.w, (room - textRoom) / b.h);
  const cx = b.x + b.w / 2 - S.w / 2, cy = b.y + b.h / 2 - S.h / 2;
  S.tf.scale = scale;
  S.tf.rot = 0;
  S.tf.x = -cx * scale * (S.tf.flip ? -1 : 1);
  S.tf.y = -cy * scale + (S.textPos === 'bottom' ? -textRoom / 2 : S.textPos === 'top' ? textRoom / 2 : 0);
  invalidate(false);
}

// ---------- pointer interaction on stage ----------
const pointers = new Map();
let gesture = null;
let lastBrush = null;

function stagePoint(e) {
  const r = stage.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * OUT, y: ((e.clientY - r.top) / r.height) * OUT };
}
function toSource(p) {
  let x = p.x - OUT / 2 - S.tf.x, y = p.y - OUT / 2 - S.tf.y;
  const c = Math.cos(-S.tf.rot), s = Math.sin(-S.tf.rot);
  [x, y] = [x * c - y * s, x * s + y * c];
  x /= S.tf.scale * (S.tf.flip ? -1 : 1); y /= S.tf.scale;
  return { x: x + S.w / 2, y: y + S.h / 2 };
}

stage.addEventListener('pointerdown', (e) => {
  stage.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, stagePoint(e));
  $('#stage-hint').style.opacity = 0;
  if (pointers.size === 2) {
    lastBrush = null;
    const [a, b] = [...pointers.values()];
    gesture = { type: 'pinch', d: Math.hypot(b.x - a.x, b.y - a.y), ang: Math.atan2(b.y - a.y, b.x - a.x),
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, tf: { ...S.tf } };
  } else if (pointers.size === 1) {
    const p = stagePoint(e);
    if (S.tool === 'move') gesture = { type: 'drag', start: p, tf: { ...S.tf } };
    else { pushUndo(); gesture = { type: 'brush' }; lastBrush = null; brushAt(p); }
  }
});
stage.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;
  const p = stagePoint(e);
  pointers.set(e.pointerId, p);
  if (!gesture) return;
  if (gesture.type === 'drag') {
    S.tf.x = gesture.tf.x + p.x - gesture.start.x;
    S.tf.y = gesture.tf.y + p.y - gesture.start.y;
    invalidate(false);
  } else if (gesture.type === 'pinch' && pointers.size >= 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    S.tf.scale = Math.max(0.02, gesture.tf.scale * (d / gesture.d));
    S.tf.rot = gesture.tf.rot + (ang - gesture.ang);
    S.tf.x = gesture.tf.x + mid.x - gesture.mid.x;
    S.tf.y = gesture.tf.y + mid.y - gesture.mid.y;
    invalidate(false);
  } else if (gesture.type === 'brush') {
    brushAt(p);
  }
});
const endPointer = (e) => {
  pointers.delete(e.pointerId);
  if (pointers.size === 0) gesture = null;
  else if (pointers.size === 1 && gesture?.type === 'pinch') {
    // continue as drag with remaining finger (move tool only)
    const p = [...pointers.values()][0];
    gesture = S.tool === 'move' ? { type: 'drag', start: p, tf: { ...S.tf } } : null;
  }
  lastBrush = null;
};
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);
stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.shiftKey) S.tf.rot += e.deltaY * 0.003;
  else S.tf.scale = Math.max(0.02, S.tf.scale * Math.exp(-e.deltaY * 0.0015));
  invalidate(false);
}, { passive: false });

function brushAt(p) {
  const sp = toSource(p);
  const rad = S.brush / S.tf.scale / 2;
  const paint = (c, mode) => {
    const x = ctx2(c);
    x.globalCompositeOperation = mode;
    x.strokeStyle = x.fillStyle = '#000';
    x.lineCap = 'round';
    x.lineWidth = rad * 2;
    x.beginPath();
    if (lastBrush) { x.moveTo(lastBrush.x, lastBrush.y); x.lineTo(sp.x, sp.y); x.stroke(); }
    else { x.arc(sp.x, sp.y, rad, 0, Math.PI * 2); x.fill(); }
    x.globalCompositeOperation = 'source-over';
  };
  if (S.tool === 'erase') { paint(S.erase, 'source-over'); paint(S.restore, 'destination-out'); }
  else { paint(S.erase, 'destination-out'); if (S.removeBg) paint(S.restore, 'source-over'); }
  lastBrush = sp;
  scheduleBrushRender();
}
let brushRaf = 0;
function scheduleBrushRender() {
  if (brushRaf) return;
  brushRaf = requestAnimationFrame(() => {
    brushRaf = 0;
    if (S.animated) { subjCache = []; renderCache = []; }
    else invalidate();
  });
}
function pushUndo() {
  S.undo.push([ctx2(S.erase).getImageData(0, 0, S.w, S.h), ctx2(S.restore).getImageData(0, 0, S.w, S.h)]);
  if (S.undo.length > 15) S.undo.shift();
  $('#btn-undo').disabled = false;
}
function doUndo() {
  const u = S.undo.pop();
  if (!u) return;
  ctx2(S.erase).putImageData(u[0], 0, 0);
  ctx2(S.restore).putImageData(u[1], 0, 0);
  $('#btn-undo').disabled = !S.undo.length;
  invalidate();
}

// ---------- export ----------
const canvasBlob = (c, type) => new Promise((res) => c.toBlob(res, type));

async function makeSticker() {
  stopAnim();
  let blob, ext;
  if (!S.animated) {
    busy('Making your sticker…');
    await nextPaint();
    blob = await canvasBlob(render(0, OUT), 'image/png');
    ext = 'png';
  } else {
    busy('Making animated sticker…', '', 0);
    const { GIFEncoder, quantize, applyPalette } = await import(GIFENC_LIB);
    const gif = GIFEncoder();
    const n = S.frames.length;
    for (let i = 0; i < n; i++) {
      busy('Making animated sticker…', `Frame ${i + 1} of ${n}`, i / n);
      if (i % 4 === 0) await nextPaint();
      const c = render(i, OUT_ANIM);
      const data = ctx2(c).getImageData(0, 0, OUT_ANIM, OUT_ANIM).data;
      const palette = quantize(data, 256, { format: 'rgba4444', oneBitAlpha: true, clearAlpha: true, clearAlphaThreshold: 110 });
      const index = applyPalette(data, palette, 'rgba4444');
      const ti = palette.findIndex((p) => p[3] === 0);
      gif.writeFrame(index, OUT_ANIM, OUT_ANIM, {
        palette, delay: S.frames[i].delay, repeat: 0, dispose: 2,
        transparent: ti >= 0, transparentIndex: Math.max(0, ti),
      });
    }
    gif.finish();
    blob = new Blob([gif.bytes()], { type: 'image/gif' });
    ext = 'gif';
  }
  idle();
  const rec = { id: Date.now() + '-' + Math.random().toString(36).slice(2, 7), blob, ext, created: Date.now() };
  await dbPut(rec).catch(console.warn);
  refreshLibrary();
  openExport(rec);
  drawStage();
}

function openExport(rec) {
  currentExport = rec;
  const url = URL.createObjectURL(rec.blob);
  $('#export-img').src = url;
  const kb = Math.round(rec.blob.size / 1024);
  $('#export-meta').textContent = rec.ext === 'gif' ? `Animated GIF · ${kb} KB` : `Transparent PNG · ${kb} KB`;
  $('#export-howto').open = !localStorage.getItem('seenHowto');
  localStorage.setItem('seenHowto', '1');
  $('#export-sheet').hidden = false;
}
const exportFile = (rec) => new File([rec.blob], `sticker-${rec.id.slice(-5)}.${rec.ext}`, { type: rec.blob.type });

async function shareSticker() {
  const f = exportFile(currentExport);
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    try { await navigator.share({ files: [f] }); } catch (e) { if (e.name !== 'AbortError') toast('Sharing failed'); }
  } else {
    downloadSticker();
    toast('Saved to downloads');
  }
}
async function copySticker() {
  try {
    let blob = currentExport.blob;
    if (blob.type === 'image/gif') {
      // Clipboard can't carry GIFs in most browsers; fall back to sharing.
      return shareSticker();
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast('Copied! Paste it in a chat');
  } catch (e) {
    console.warn(e);
    toast("Copy isn't supported here — use Share");
  }
}
function downloadSticker() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(currentExport.blob);
  a.download = exportFile(currentExport).name;
  document.body.appendChild(a); a.click(); a.remove();
}

// ---------- library (IndexedDB) ----------
let dbP;
function db() {
  return (dbP ||= new Promise((res, rej) => {
    const r = indexedDB.open('sticker-studio', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('stickers', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}
async function dbTx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction('stickers', mode);
    const out = fn(tx.objectStore('stickers'));
    tx.oncomplete = () => res(out?.result);
    tx.onerror = () => rej(tx.error);
  });
}
const dbPut = (rec) => dbTx('readwrite', (s) => s.put(rec));
const dbAll = () => dbTx('readonly', (s) => s.getAll());
const dbDel = (id) => dbTx('readwrite', (s) => s.delete(id));

let libUrls = [];
async function refreshLibrary() {
  let all = [];
  try { all = (await dbAll()) || []; } catch (e) { console.warn(e); }
  all.sort((a, b) => b.created - a.created);
  libUrls.forEach(URL.revokeObjectURL);
  libUrls = [];
  const g = $('#library-grid');
  g.innerHTML = '';
  for (const rec of all) {
    const b = document.createElement('button');
    b.className = 'checker';
    const img = document.createElement('img');
    const u = URL.createObjectURL(rec.blob); libUrls.push(u);
    img.src = u; img.alt = 'Sticker';
    b.appendChild(img);
    if (rec.ext === 'gif') { const s = document.createElement('span'); s.className = 'badge'; s.textContent = 'GIF'; b.appendChild(s); }
    b.onclick = () => openExport(rec);
    b.oncontextmenu = (e) => { e.preventDefault(); deleteSticker(rec); };
    g.appendChild(b);
  }
  $('#library-empty').hidden = all.length > 0;
  $('#library-count').textContent = all.length ? `${all.length} · long-press to delete` : '';
}
let pressT;
$('#library-grid').addEventListener('touchstart', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  pressT = setTimeout(() => btn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })), 600);
}, { passive: true });
['touchend', 'touchmove', 'touchcancel'].forEach((ev) => $('#library-grid').addEventListener(ev, () => clearTimeout(pressT), { passive: true }));
async function deleteSticker(rec) {
  if (!confirm('Delete this sticker?')) return;
  await dbDel(rec.id);
  refreshLibrary();
}

// ---------- controls wiring ----------
function resetEdits() {
  Object.assign(S, {
    removeBg: false, tool: 'move', tf: { x: 0, y: 0, scale: 1, rot: 0, flip: false },
    outline: 12, outlineColor: '#ffffff', shadow: true, shape: 'none',
    text: '', font: 'bubble', textColor: '#ffffff', textSize: 64, textPos: 'bottom',
    bright: 0, contrast: 0, sat: 0,
  });
  $('#btn-undo').disabled = true;
}
function syncControls() {
  $('#opt-removebg').checked = S.removeBg;
  $('#opt-outline').value = S.outline;
  $('#opt-shadow').checked = S.shadow;
  $('#opt-text').value = S.text;
  $('#opt-textsize').value = S.textSize;
  $('#opt-bright').value = S.bright;
  $('#opt-contrast').value = S.contrast;
  $('#opt-sat').value = S.sat;
  $('#opt-brush').value = S.brush;
  setSeg('#tool-seg', 'tool', S.tool);
  setSeg('#shape-seg', 'shape', S.shape);
  setSeg('#font-seg', 'font', S.font);
  setSeg('#textpos-seg', 'pos', S.textPos);
  setSwatch('#outline-colors', S.outlineColor);
  setSwatch('#text-colors', S.textColor);
  setTool(S.tool);
  selectTab('cutout');
}
function setSeg(sel, key, val) {
  $$(sel + ' button').forEach((b) => b.classList.toggle('active', b.dataset[key] === val));
}
function wireSeg(sel, key, fn) {
  $(sel).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    setSeg(sel, key, b.dataset[key]);
    fn(b.dataset[key]);
  });
}
function buildSwatches(sel, onPick) {
  const el = $(sel);
  for (const c of COLORS) {
    const b = document.createElement('button');
    b.style.background = c; b.dataset.color = c; b.setAttribute('aria-label', c);
    b.onclick = () => { setSwatch(sel, c); onPick(c); };
    el.appendChild(b);
  }
  const l = document.createElement('label');
  l.title = 'Custom color';
  const inp = document.createElement('input');
  inp.type = 'color';
  inp.oninput = () => { setSwatch(sel, inp.value); onPick(inp.value); };
  l.appendChild(inp);
  el.appendChild(l);
}
function setSwatch(sel, c) {
  $$(sel + ' button').forEach((b) => b.classList.toggle('active', b.dataset.color === c));
}
function selectTab(t) {
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  $$('.panel').forEach((p) => (p.hidden = p.dataset.panel !== t));
  if (t !== 'cutout' && S.tool !== 'move') { setTool('move'); setSeg('#tool-seg', 'tool', 'move'); }
}
function setTool(t) {
  S.tool = t;
  $('#brush-row').hidden = t === 'move';
  stage.classList.toggle('brush', t !== 'move');
  $('#stage-hint').textContent = t === 'move' ? 'Drag to move · pinch to zoom & rotate'
    : t === 'erase' ? 'Paint over parts to erase them' : 'Paint to bring parts back';
  flashHint();
  invalidate(false);
}
let hintT;
function flashHint() {
  $('#stage-hint').style.opacity = 1;
  clearTimeout(hintT);
  hintT = setTimeout(() => ($('#stage-hint').style.opacity = 0), 3500);
}

function wire() {
  $('#file-input').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) loadFile(f);
  });
  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) loadFile(f); });
  // paste an image from clipboard
  window.addEventListener('paste', (e) => {
    const f = [...(e.clipboardData?.files || [])][0];
    if (f && $('#screen-home').classList.contains('active')) loadFile(f);
  });

  $('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) selectTab(b.dataset.tab); });
  $('#opt-removebg').addEventListener('change', (e) => setRemoveBg(e.target.checked));
  wireSeg('#tool-seg', 'tool', setTool);
  $('#opt-brush').addEventListener('input', (e) => (S.brush = +e.target.value));
  $('#btn-undo').onclick = doUndo;
  $('#btn-fit').onclick = fitToContent;
  $('#btn-reset').onclick = () => {
    const f = S.tf.flip;
    S.tf = { x: 0, y: 0, scale: (OUT - 60) / Math.max(S.w, S.h), rot: 0, flip: f };
    invalidate(false);
  };

  $('#opt-outline').addEventListener('input', (e) => { S.outline = +e.target.value; invalidate(false); });
  buildSwatches('#outline-colors', (c) => { S.outlineColor = c; invalidate(false); });
  $('#opt-shadow').addEventListener('change', (e) => { S.shadow = e.target.checked; invalidate(false); });
  wireSeg('#shape-seg', 'shape', (v) => { S.shape = v; invalidate(false); });

  $('#opt-text').addEventListener('input', (e) => { S.text = e.target.value; invalidate(false); });
  wireSeg('#font-seg', 'font', (v) => { S.font = v; invalidate(false); });
  buildSwatches('#text-colors', (c) => { S.textColor = c; invalidate(false); });
  $('#opt-textsize').addEventListener('input', (e) => { S.textSize = +e.target.value; invalidate(false); });
  wireSeg('#textpos-seg', 'pos', (v) => { S.textPos = v; invalidate(false); });

  for (const [id, key] of [['#opt-bright', 'bright'], ['#opt-contrast', 'contrast'], ['#opt-sat', 'sat']]) {
    $(id).addEventListener('input', (e) => { S[key] = +e.target.value; debouncedInvalidate(); });
  }
  $('#btn-flip').onclick = () => { S.tf.flip = !S.tf.flip; S.tf.x = -S.tf.x; invalidate(false); };
  $('#btn-adjust-reset').onclick = () => {
    S.bright = S.contrast = S.sat = 0;
    $('#opt-bright').value = $('#opt-contrast').value = $('#opt-sat').value = 0;
    invalidate();
  };

  $('#btn-done').onclick = makeSticker;
  $('#btn-cancel').onclick = $('#btn-home').onclick = () => showScreen('home');
  $('#btn-share').onclick = shareSticker;
  $('#btn-copy').onclick = copySticker;
  $('#btn-download').onclick = downloadSticker;
  $('#btn-export-close').onclick = () => ($('#export-sheet').hidden = true);
  $('#btn-help').onclick = () => ($('#help-sheet').hidden = false);
  $('#btn-help-close').onclick = () => ($('#help-sheet').hidden = true);
  for (const id of ['#export-sheet', '#help-sheet']) {
    $(id).addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.hidden = true; });
  }
  const tpl = $('#howto-template');
  for (const el of $$('.howto-body')) el.appendChild(tpl.content.cloneNode(true));
}
let debT;
function debouncedInvalidate() { clearTimeout(debT); debT = setTimeout(() => invalidate(), 60); }

wire();
refreshLibrary();
// Warm up the AI library in the background so the first cutout is faster.
setTimeout(() => bgLib().catch(() => {}), 1500);

// expose for debugging/tests
window.__sticker = { S, loadFile };
