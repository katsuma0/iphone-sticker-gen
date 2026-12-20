// Sticker maker: turn a photo into a transparent sticker, in the browser.
// Background removal runs on-device with an in-browser model.

const BG_LIB = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';
const MAX_SRC = 1200;      // longest side of the working image (px)
const MAX_OUT = 1024;      // longest side of the exported sticker (px)
const GIFUCT_LIB = 'https://cdn.jsdelivr.net/npm/gifuct-js@2.1.2/+esm';
const GIFENC_LIB = 'https://cdn.jsdelivr.net/npm/gifenc@1.0.3/dist/gifenc.esm.js';
const MAX_SRC_GIF = 480;   // longest side of GIF frames (px)
const MAX_OUT_GIF = 480;   // longest side of an exported GIF (px)
const MAX_FRAMES = 40;     // more frames means a slower background pass

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const mk = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const ctx2 = (c) => c.getContext('2d', { willReadFrequently: true });
const canvasBlob = (c, type) => new Promise((res) => c.toBlob(res, type));
const nextPaint = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

// ---------- state ----------
const S = {
  frames: [],              // [{ canvas, data, delay, ai, mask }] — one for a photo
  cur: 0,                  // frame being shown
  animated: false,
  playing: true,
  src: null, w: 0, h: 0,   // current frame's canvas, and the size of every frame
  srcData: null,           // current frame's pixels (Uint8ClampedArray)
  ai: null,                // true once the model has run on every frame
  removeBg: true,
  strength: 50,
  mask: null,              // current frame's model alpha after strength is applied
  erase: null,             // canvas: alpha = removed by hand
  restore: null,           // canvas: alpha = added back by hand
  undo: [],
  tool: 'tap-remove',
  brush: 30,
  tolerance: 35,
  outline: false,
  outlineWidth: 10,
  view: { s: 1, x: 0, y: 0 },  // zoom/pan of the preview
};
let comps = [];       // cached composite (canvas) per frame
let currentExport = null;

// ---------- status ----------
function showScreen(name) {
  $$('.screen').forEach((s) => s.classList.toggle('active', s.id === 'screen-' + name));
  if (name === 'home') $('#nav-home').setAttribute('aria-current', 'page');
  else $('#nav-home').removeAttribute('aria-current');
  window.scrollTo(0, 0);
  if (name !== 'editor') stopPlayback();
  if (name === 'editor') requestAnimationFrame(sizeStage);
}
function busy(text, pct = null) {
  $('#status').hidden = false;
  $('#status-text').textContent = text;
  $('#status-bar').hidden = pct == null;
  if (pct != null) $('#status-bar').value = pct;
  $$('.screen').forEach((m) => (m.inert = true));
}
function idle() {
  $('#status').hidden = true;
  $$('.screen').forEach((m) => (m.inert = false));
}
let toastT;
function toast(msg) {
  idle();
  $('#status').hidden = false;
  $('#status-text').textContent = msg;
  $('#status-bar').hidden = true;
  clearTimeout(toastT); toastT = setTimeout(() => ($('#status').hidden = true), 3500);
}
function note(msg) { $('#export-note').textContent = msg; }

// ---------- loading ----------
async function loadFile(file) {
  if (file.type && !file.type.startsWith('image/')) { toast('Please choose a photo or GIF.'); return; }
  stopPlayback();
  let frames;
  try {
    if (file.type === 'image/gif' || /\.gif$/i.test(file.name || '')) {
      busy('Loading GIF…');
      frames = await loadGifFrames(file);
    }
    if (!frames) {
      busy('Loading photo…');
      frames = await loadPhotoFrame(file);
    }
  } catch (e) {
    console.error(e);
    toast("I couldn't open that file.");
    return;
  }
  S.frames = frames;
  S.animated = frames.length > 1;
  S.w = frames[0].canvas.width; S.h = frames[0].canvas.height;
  S.ai = null;
  S.erase = mk(S.w, S.h);
  S.restore = mk(S.w, S.h);
  S.undo = [];
  S.view = { s: 1, x: 0, y: 0 };
  S.playing = true;
  setFrame(0);
  $('#btn-undo').disabled = true;
  $('#btn-play').hidden = !S.animated;
  syncPlayButton();
  idle();
  showScreen('editor');
  sizeStage();
  if (S.removeBg) await runModel();
  rebuildMask();
  startPlayback();
}

function makeFrame(canvas, delay) {
  return { canvas, delay, data: ctx2(canvas).getImageData(0, 0, canvas.width, canvas.height).data, ai: null, mask: mk(canvas.width, canvas.height) };
}
function setFrame(i) {
  S.cur = i;
  const f = S.frames[i];
  S.src = f.canvas; S.srcData = f.data; S.mask = f.mask;
}

async function loadPhotoFrame(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    try {
      bmp = await new Promise((res, rej) => {
        const img = new Image();
        img.onload = () => res(img);
        img.onerror = rej;
        img.src = URL.createObjectURL(file);
      });
    } catch {
      throw new Error('unreadable image');
    }
  }
  const [w, h] = fitSize(bmp.width, bmp.height, MAX_SRC);
  const c = mk(w, h);
  ctx2(c).drawImage(bmp, 0, 0, w, h);
  return [makeFrame(c, 100)];
}
function fitSize(w, h, max) {
  const k = Math.min(1, max / Math.max(w, h));
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
}

// Decode every GIF frame onto a full canvas, honouring disposal. Returns null for a still GIF.
async function loadGifFrames(file) {
  const { parseGIF, decompressFrames } = await import(GIFUCT_LIB);
  const gif = parseGIF(await file.arrayBuffer());
  const raw = decompressFrames(gif, true);
  if (raw.length < 2) return null;
  const W = gif.lsd.width, H = gif.lsd.height;
  const full = mk(W, H), fx = ctx2(full);
  const patch = mk(1, 1), px = ctx2(patch);
  const [w, h] = fitSize(W, H, MAX_SRC_GIF);
  let list = [], prev = null, saved = null;
  for (const f of raw) {
    if (prev?.disposalType === 2) fx.clearRect(prev.dims.left, prev.dims.top, prev.dims.width, prev.dims.height);
    else if (prev?.disposalType === 3 && saved) fx.putImageData(saved, 0, 0);
    saved = f.disposalType === 3 ? fx.getImageData(0, 0, W, H) : null;
    patch.width = f.dims.width; patch.height = f.dims.height;
    px.putImageData(new ImageData(f.patch, f.dims.width, f.dims.height), 0, 0);
    fx.drawImage(patch, f.dims.left, f.dims.top);
    const c = mk(w, h);
    ctx2(c).drawImage(full, 0, 0, w, h);
    list.push({ canvas: c, delay: Math.max(20, f.delay || 100) });
    prev = f;
  }
  // Keep the frame count manageable; dropped frames add their time to the one kept.
  if (list.length > MAX_FRAMES) {
    const step = list.length / MAX_FRAMES, out = [];
    for (let i = 0; i < MAX_FRAMES; i++) {
      const a = Math.floor(i * step), b = Math.floor((i + 1) * step);
      let d = 0;
      for (let j = a; j < b; j++) d += list[j].delay;
      out.push({ canvas: list[a].canvas, delay: d });
    }
    list = out;
  }
  return list.map((f) => makeFrame(f.canvas, f.delay));
}

// ---------- playback (GIFs) ----------
let playT = null;
function startPlayback() {
  stopPlayback();
  if (!S.animated || !S.playing) return;
  const tick = () => {
    setFrame((S.cur + 1) % S.frames.length);
    drawStage();
    playT = setTimeout(tick, S.frames[S.cur].delay);
  };
  playT = setTimeout(tick, S.frames[S.cur].delay);
}
function stopPlayback() { clearTimeout(playT); playT = null; }
function syncPlayButton() { $('#btn-play').textContent = S.playing ? 'Pause' : 'Play'; }

// ---------- background removal ----------
let bgLibPromise;
const bgLib = () => (bgLibPromise ||= import(BG_LIB));
let useGpu = !!navigator.gpu;

async function runModel() {
  busy('Removing background… (the first time also downloads the model)', 0);
  stopPlayback();
  try {
    const { removeBackground } = await bgLib();
    const config = {
      model: 'isnet_fp16',
      device: useGpu ? 'gpu' : 'cpu',
      output: { format: 'image/png', quality: 1 },
      progress: (key, cur, total) => {
        if (key.startsWith('fetch') && total) busy('Downloading the background model (first time only)…', cur / total);
      },
    };
    const n = S.frames.length;
    for (let fi = 0; fi < n; fi++) {
      const f = S.frames[fi];
      if (f.ai) continue;
      if (n > 1) busy(`Removing background… frame ${fi + 1} of ${n}.`, fi / n);
      await nextPaint();
      const blob = await canvasBlob(f.canvas, 'image/png');
      let res;
      try {
        res = await removeBackground(blob, config);
      } catch (e) {
        if (config.device !== 'gpu') throw e;
        useGpu = false; config.device = 'cpu';
        res = await removeBackground(blob, config);
      }
      const bmp = await createImageBitmap(res);
      const c = mk(S.w, S.h), x = ctx2(c);
      x.drawImage(bmp, 0, 0, S.w, S.h);
      const d = x.getImageData(0, 0, S.w, S.h).data;
      f.ai = new Uint8Array(S.w * S.h);
      for (let i = 0; i < f.ai.length; i++) f.ai[i] = d[i * 4 + 3];
    }
    S.ai = true;
    idle();
  } catch (e) {
    console.error(e);
    S.removeBg = false;
    $('#opt-removebg').checked = false;
    syncVisibility();
    toast("Background removal didn't work. Check your connection, or use the tap and draw tools.");
  }
}

// Turn the model's soft alpha into a mask, using the strength slider as the cut-off.
function rebuildMask() {
  for (const f of S.frames) buildFrameMask(f);
  invalidate();
}
function buildFrameMask(f) {
  const x = ctx2(f.mask);
  const img = x.createImageData(S.w, S.h), d = img.data;
  if (!S.removeBg || !f.ai) {
    for (let i = 3; i < d.length; i += 4) d[i] = 255;
  } else {
    const c = 0.03 + (S.strength / 100) * 0.94;  // centre of the cut-off, 0..1
    const lo = Math.max(0, c - 0.12) * 255, hi = Math.min(1, c + 0.12) * 255;
    const span = hi - lo || 1;
    for (let i = 0; i < f.ai.length; i++) {
      const a = f.ai[i];
      let v;
      if (a <= lo) v = 0;
      else if (a >= hi) v = 255;
      else { const t = (a - lo) / span; v = 255 * t * t * (3 - 2 * t); }
      d[i * 4 + 3] = v;
    }
  }
  x.putImageData(img, 0, 0);
}

// ---------- composite ----------
function invalidate() { comps = []; drawStage(); }

// Hand edits (erase/restore) apply to every frame.
function composite(i = S.cur) {
  if (comps[i]) return comps[i];
  const f = S.frames[i];
  const c = mk(S.w, S.h), x = ctx2(c);
  const m = mk(S.w, S.h), mx = ctx2(m);
  mx.drawImage(f.mask, 0, 0);
  mx.drawImage(S.restore, 0, 0);
  x.drawImage(f.canvas, 0, 0);
  x.globalCompositeOperation = 'destination-in';
  x.drawImage(m, 0, 0);
  x.globalCompositeOperation = 'destination-out';
  x.drawImage(S.erase, 0, 0);
  x.globalCompositeOperation = 'source-over';
  comps[i] = c;
  return c;
}

function subjectBounds(c) {
  const d = ctx2(c).getImageData(0, 0, c.width, c.height).data;
  let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1;
  for (let y = 0; y < c.height; y++) {
    for (let x = 0; x < c.width; x++) {
      if (d[(y * c.width + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// Draw a solid outline of radius r around everything visible in `layer`.
function withOutline(layer, r) {
  const w = layer.width, h = layer.height;
  const sil = mk(w, h), sx = ctx2(sil);
  sx.drawImage(layer, 0, 0);
  sx.globalCompositeOperation = 'source-in';
  sx.fillStyle = 'white';
  sx.fillRect(0, 0, w, h);
  // faint pixels must not grow into a halo
  const img = sx.getImageData(0, 0, w, h), d = img.data;
  for (let i = 3; i < d.length; i += 4) d[i] = d[i] < 60 ? 0 : d[i] > 150 ? 255 : (d[i] - 60) * 2.83;
  sx.putImageData(img, 0, 0);
  const out = mk(w, h), ox = ctx2(out);
  const steps = Math.max(16, Math.ceil(r * 2));
  for (const rr of [r, r * 0.5]) {
    for (let a = 0; a < steps; a++) {
      const t = (a / steps) * Math.PI * 2;
      ox.drawImage(sil, Math.cos(t) * rr, Math.sin(t) * rr);
    }
  }
  ox.drawImage(layer, 0, 0);
  return out;
}
// Outline radius in source pixels, relative to the subject size.
function outlineRadius(b) {
  const size = b ? Math.max(b.w, b.h) : Math.max(S.w, S.h);
  return (S.outlineWidth / 512) * size;
}

// ---------- preview ----------
const stage = $('#stage');
const sctx = stage.getContext('2d');
let dpr = 1, baseK = 1;   // baseK: stage px per source px at zoom 1

function sizeStage() {
  if (!S.src) return;
  const wrap = $('#stage-wrap');
  const maxW = wrap.clientWidth || 320;
  const maxH = Math.max(240, window.innerHeight * 0.62);
  let cw = maxW, ch = (maxW * S.h) / S.w;
  if (ch > maxH) { ch = maxH; cw = (maxH * S.w) / S.h; }
  dpr = window.devicePixelRatio || 1;
  stage.style.width = cw + 'px';
  stage.style.height = ch + 'px';
  stage.width = Math.round(cw * dpr);
  stage.height = Math.round(ch * dpr);
  baseK = stage.width / S.w;
  clampView();
  drawStage();
}

const outlined = new WeakMap();  // composite -> { wd, c }
function drawStage() {
  if (!S.src) return;
  const v = S.view, k = baseK * v.s;
  sctx.setTransform(1, 0, 0, 1, 0, 0);
  sctx.clearRect(0, 0, stage.width, stage.height);
  sctx.setTransform(k, 0, 0, k, v.x, v.y);
  sctx.imageSmoothingQuality = 'high';
  // While adding back, show the removed parts faintly so you can see what to tap.
  if (S.tool.endsWith('add')) {
    sctx.globalAlpha = 0.3;
    sctx.drawImage(S.src, 0, 0);
    sctx.globalAlpha = 1;
  }
  let layer = composite();
  if (S.outline) {
    let o = outlined.get(layer);
    if (!o || o.wd !== S.outlineWidth) {
      o = { wd: S.outlineWidth, c: withOutline(layer, outlineRadius(subjectBounds(layer))) };
      outlined.set(layer, o);
    }
    layer = o.c;
  }
  sctx.drawImage(layer, 0, 0);
  $('#btn-zoom-reset').hidden = v.s <= 1.01;
}

function clampView() {
  const v = S.view;
  v.s = Math.min(8, Math.max(1, v.s));
  const W = stage.width, H = stage.height;
  const iw = S.w * baseK * v.s, ih = S.h * baseK * v.s;
  v.x = Math.min(0, Math.max(W - iw, v.x));
  v.y = Math.min(0, Math.max(H - ih, v.y));
}

// ---------- pointer input ----------
const pointers = new Map();
let gesture = null;

function stagePoint(e) {
  const r = stage.getBoundingClientRect();
  return { x: (e.clientX - r.left) * dpr, y: (e.clientY - r.top) * dpr };
}
function toSource(p) {
  const k = baseK * S.view.s;
  return { x: (p.x - S.view.x) / k, y: (p.y - S.view.y) / k };
}

stage.addEventListener('pointerdown', (e) => {
  if (!S.src) return;
  stage.setPointerCapture(e.pointerId);
  const p = stagePoint(e);
  pointers.set(e.pointerId, p);
  if (pointers.size === 2) {
    // second finger: switch to zoom, and cancel any stroke the first finger started
    if (gesture?.type === 'draw' && gesture.started) doUndo();
    const [a, b] = [...pointers.values()];
    gesture = {
      type: 'pinch', d: Math.hypot(b.x - a.x, b.y - a.y) || 1,
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, view: { ...S.view },
    };
  } else if (pointers.size === 1) {
    if (S.tool.startsWith('draw')) {
      pushUndo();
      gesture = { type: 'draw', started: true, last: null };
      drawAt(p);
    } else {
      gesture = { type: 'tap', start: p, moved: false, view: { ...S.view } };
    }
  }
});
stage.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;
  const p = stagePoint(e);
  pointers.set(e.pointerId, p);
  if (!gesture) return;
  if (gesture.type === 'pinch' && pointers.size >= 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const g = gesture.view;
    const s = Math.min(8, Math.max(1, g.s * (d / gesture.d)));
    const srcMid = { x: (gesture.mid.x - g.x) / (baseK * g.s), y: (gesture.mid.y - g.y) / (baseK * g.s) };
    S.view = { s, x: mid.x - srcMid.x * baseK * s, y: mid.y - srcMid.y * baseK * s };
    clampView();
    drawStage();
  } else if (gesture.type === 'tap') {
    // one finger drag pans when zoomed in; a tap stays a tap
    const dx = p.x - gesture.start.x, dy = p.y - gesture.start.y;
    if (Math.hypot(dx, dy) > 10 * dpr) gesture.moved = true;
    if (gesture.moved && S.view.s > 1.01) {
      S.view.x = gesture.view.x + dx;
      S.view.y = gesture.view.y + dy;
      clampView();
      drawStage();
    }
  } else if (gesture.type === 'draw') {
    drawAt(p);
  }
});
function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (gesture?.type === 'tap' && !gesture.moved && pointers.size === 0) tapAt(gesture.start);
  if (pointers.size === 0) gesture = null;
  else if (gesture?.type === 'pinch') gesture = null; // wait for all fingers to lift
}
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', (e) => { pointers.delete(e.pointerId); if (!pointers.size) gesture = null; });
stage.addEventListener('wheel', (e) => {
  if (!S.src) return;
  e.preventDefault();
  const p = stagePoint(e);
  const sp = toSource(p);
  const s = Math.min(8, Math.max(1, S.view.s * Math.exp(-e.deltaY * 0.0015)));
  S.view = { s, x: p.x - sp.x * baseK * s, y: p.y - sp.y * baseK * s };
  clampView();
  drawStage();
}, { passive: false });

// ---------- draw tools ----------
function drawAt(p) {
  const sp = toSource(p);
  const rad = (S.brush * dpr) / (baseK * S.view.s) / 2;
  const paint = (c, mode) => {
    const x = ctx2(c);
    x.globalCompositeOperation = mode;
    x.strokeStyle = x.fillStyle = 'black';
    x.lineCap = 'round';
    x.lineWidth = rad * 2;
    x.beginPath();
    if (gesture.last) { x.moveTo(gesture.last.x, gesture.last.y); x.lineTo(sp.x, sp.y); x.stroke(); }
    else { x.arc(sp.x, sp.y, rad, 0, Math.PI * 2); x.fill(); }
    x.globalCompositeOperation = 'source-over';
  };
  if (S.tool === 'draw-remove') { paint(S.erase, 'source-over'); paint(S.restore, 'destination-out'); }
  else { paint(S.erase, 'destination-out'); paint(S.restore, 'source-over'); }
  gesture.last = sp;
  scheduleRender();
}
let raf = 0;
function scheduleRender() {
  if (raf) return;
  raf = requestAnimationFrame(() => { raf = 0; invalidate(); });
}

// ---------- tap tools: remove or add back a chunk of similar colour ----------
function tapAt(p) {
  const sp = toSource(p);
  const sx = Math.floor(sp.x), sy = Math.floor(sp.y);
  if (sx < 0 || sy < 0 || sx >= S.w || sy >= S.h) return;
  const remove = S.tool === 'tap-remove';
  const vis = ctx2(composite()).getImageData(0, 0, S.w, S.h).data;
  const seedVisible = vis[(sy * S.w + sx) * 4 + 3] > 20;
  if (remove && !seedVisible) return toast('That part is already removed.');
  if (!remove && vis[(sy * S.w + sx) * 4 + 3] > 235) return toast('That part is already showing.');
  const eligible = remove ? (i) => vis[i * 4 + 3] > 20 : (i) => vis[i * 4 + 3] <= 235;
  const region = floodFill(sx, sy, S.tolerance, eligible);
  if (remove) dilate(region, S.w, S.h); // take the fringe with it
  pushUndo();
  applyRegion(region, remove);
  invalidate();
}

function floodFill(sx, sy, tolerance, eligible) {
  const w = S.w, h = S.h, d = S.srcData;
  const out = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const s0 = (sy * w + sx) * 4;
  const r0 = d[s0], g0 = d[s0 + 1], b0 = d[s0 + 2];
  const t2 = (tolerance * 2.2) ** 2 * 3;
  const similar = (i) => {
    const q = i * 4, dr = d[q] - r0, dg = d[q + 1] - g0, db = d[q + 2] - b0;
    return dr * dr + dg * dg + db * db <= t2;
  };
  let sp = 0;
  const seed = sy * w + sx;
  out[seed] = 1; stack[sp++] = seed;
  while (sp) {
    const i = stack[--sp], x = i % w;
    const n = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w];
    for (const j of n) {
      if (j < 0 || j >= w * h || out[j]) continue;
      if (eligible(j) && similar(j)) { out[j] = 1; stack[sp++] = j; }
    }
  }
  return out;
}
function dilate(region, w, h) {
  const copy = region.slice();
  for (let i = 0; i < copy.length; i++) {
    if (!copy[i]) continue;
    const x = i % w;
    if (x > 0) region[i - 1] = 1;
    if (x < w - 1) region[i + 1] = 1;
    if (i >= w) region[i - w] = 1;
    if (i < w * (h - 1)) region[i + w] = 1;
  }
}
function applyRegion(region, remove) {
  const ex = ctx2(S.erase), rx = ctx2(S.restore);
  const e = ex.getImageData(0, 0, S.w, S.h), r = rx.getImageData(0, 0, S.w, S.h);
  for (let i = 0; i < region.length; i++) {
    if (!region[i]) continue;
    e.data[i * 4 + 3] = remove ? 255 : 0;
    r.data[i * 4 + 3] = remove ? 0 : 255;
  }
  ex.putImageData(e, 0, 0);
  rx.putImageData(r, 0, 0);
}

// ---------- undo ----------
function pushUndo() {
  S.undo.push([ctx2(S.erase).getImageData(0, 0, S.w, S.h), ctx2(S.restore).getImageData(0, 0, S.w, S.h)]);
  if (S.undo.length > 20) S.undo.shift();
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
async function makeSticker() {
  if (S.animated) return makeGifSticker();
  busy('Making your sticker…');
  await nextPaint();
  const layer = composite();
  const b = subjectBounds(layer);
  if (!b) { toast('Nothing is left to make a sticker from. Use undo or add some back.'); return; }
  const r = S.outline ? outlineRadius(b) : 0;
  const pad = Math.ceil(r + 2);
  let out = mk(b.w + pad * 2, b.h + pad * 2);
  ctx2(out).drawImage(layer, b.x, b.y, b.w, b.h, pad, pad, b.w, b.h);
  if (S.outline) out = withOutline(out, r);
  const k = Math.min(1, MAX_OUT / Math.max(out.width, out.height));
  if (k < 1) {
    const s = mk(Math.round(out.width * k), Math.round(out.height * k));
    const sx = ctx2(s); sx.imageSmoothingQuality = 'high';
    sx.drawImage(out, 0, 0, s.width, s.height);
    out = s;
  }
  const blob = await canvasBlob(out, 'image/png');
  idle();
  const rec = { id: Date.now() + '-' + Math.random().toString(36).slice(2, 7), blob, ext: 'png', created: Date.now() };
  await dbPut(rec).catch(console.warn);
  refreshLibrary();
  openExport(rec);
}

// Same crop and outline for every frame, so the animation does not jump.
async function makeGifSticker() {
  stopPlayback();
  busy('Making animated sticker…', 0);
  await nextPaint();
  const n = S.frames.length;
  let u = null;
  for (let i = 0; i < n; i++) {
    const b = subjectBounds(composite(i));
    if (!b) continue;
    if (!u) u = { ...b };
    else {
      const x1 = Math.max(u.x + u.w, b.x + b.w), y1 = Math.max(u.y + u.h, b.y + b.h);
      u.x = Math.min(u.x, b.x); u.y = Math.min(u.y, b.y); u.w = x1 - u.x; u.h = y1 - u.y;
    }
  }
  if (!u) { toast('Nothing is left to make a sticker from. Use undo or add some back.'); startPlayback(); return; }
  const r = S.outline ? outlineRadius(u) : 0;
  const pad = Math.ceil(r + 2);
  const cw = u.w + pad * 2, ch = u.h + pad * 2;
  const k = Math.min(1, MAX_OUT_GIF / Math.max(cw, ch));
  const ow = Math.max(1, Math.round(cw * k)), oh = Math.max(1, Math.round(ch * k));
  const { GIFEncoder, quantize, applyPalette } = await import(GIFENC_LIB);
  const gif = GIFEncoder();
  for (let i = 0; i < n; i++) {
    busy(`Making animated sticker… frame ${i + 1} of ${n}.`, i / n);
    if (i % 4 === 0) await nextPaint();
    let fr = mk(cw, ch);
    ctx2(fr).drawImage(composite(i), u.x, u.y, u.w, u.h, pad, pad, u.w, u.h);
    if (S.outline) fr = withOutline(fr, r);
    const o = mk(ow, oh), ox = ctx2(o);
    ox.imageSmoothingQuality = 'high';
    ox.drawImage(fr, 0, 0, ow, oh);
    const data = ox.getImageData(0, 0, ow, oh).data;
    // GIF transparency is on or off per pixel, so cut soft edges at half opacity.
    const palette = quantize(data, 256, { format: 'rgba4444', oneBitAlpha: true, clearAlpha: true, clearAlphaThreshold: 127 });
    const index = applyPalette(data, palette, 'rgba4444');
    const ti = palette.findIndex((c) => c[3] === 0);
    gif.writeFrame(index, ow, oh, {
      palette, delay: S.frames[i].delay, repeat: 0, dispose: 2,
      transparent: ti >= 0, transparentIndex: Math.max(0, ti),
    });
  }
  gif.finish();
  const blob = new Blob([gif.bytes()], { type: 'image/gif' });
  idle();
  const rec = { id: Date.now() + '-' + Math.random().toString(36).slice(2, 7), blob, ext: 'gif', created: Date.now() };
  await dbPut(rec).catch(console.warn);
  refreshLibrary();
  openExport(rec);
}

function openExport(rec) {
  stopPlayback();
  currentExport = rec;
  const url = URL.createObjectURL(rec.blob);
  $('#export-img').src = url;
  const kb = Math.round(rec.blob.size / 1024);
  $('#export-meta').textContent = rec.ext === 'gif' ? `Animated GIF with a transparent background, ${kb} KB` : `Transparent PNG, ${kb} KB`;
  note('');
  $('#btn-edit-again').hidden = !S.src;
  showScreen('export');
}
const exportFile = (rec) => new File([rec.blob], `sticker-${rec.id.slice(-5)}.${rec.ext}`, { type: rec.blob.type });

async function shareSticker() {
  const f = exportFile(currentExport);
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    try { await navigator.share({ files: [f] }); } catch (e) { if (e.name !== 'AbortError') note('Sharing failed.'); }
  } else {
    downloadSticker();
    note('Saved to your downloads.');
  }
}
async function copySticker() {
  try {
    let blob = currentExport.blob;
    // Browsers can't put a GIF on the clipboard; sharing keeps the animation.
    if (blob.type === 'image/gif') return shareSticker();
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    note('Copied. Paste it into a chat.');
  } catch (e) {
    console.warn(e);
    note("Copy isn't supported in this browser. Use save or share instead.");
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
    if (rec.ext === 'gif') { const t = document.createElement('span'); t.className = 'badge'; t.textContent = 'GIF'; b.appendChild(t); }
    b.onclick = () => openExport(rec);
    b.oncontextmenu = (e) => { e.preventDefault(); deleteSticker(rec); };
    g.appendChild(b);
  }
  $('#library-empty').hidden = all.length > 0;
  $('#library-count').textContent = all.length ? `${all.length} saved. Long-press (or right-click) a sticker to delete it.` : '';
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


// ---------- controls ----------
const HINTS = {
  'tap-remove': 'Tap a part of the picture to remove it. Pinch to zoom.',
  'tap-add': 'Tap a faded part to bring it back. Pinch to zoom.',
  'draw-remove': 'Draw over what you want to remove. Use two fingers to zoom.',
  'draw-add': 'Draw over what you want back. Use two fingers to zoom.',
};
function setTool(t) {
  S.tool = t;
  $$('#tool-seg button, #tool-seg-2 button').forEach((b) => {
    const on = b.dataset.tool === t;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on);
  });
  $('#stage-hint').textContent = HINTS[t];
  stage.classList.toggle('draw', t.startsWith('draw'));
  syncVisibility();
  drawStage();
}
function syncVisibility() {
  $('#strength-row').hidden = !S.removeBg;
  $('#tolerance-row').hidden = !S.tool.startsWith('tap');
  $('#brush-row').hidden = !S.tool.startsWith('draw');
  $('#outline-row').hidden = !S.outline;
}

function wire() {
  $('#file-input').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) loadFile(f);
  });
  $('#btn-pick').onclick = () => $('#file-input').click();
  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) loadFile(f); });
  window.addEventListener('paste', (e) => {
    const f = [...(e.clipboardData?.files || [])][0];
    if (f && $('#screen-home').classList.contains('active')) loadFile(f);
  });

  $('#opt-removebg').addEventListener('change', async (e) => {
    S.removeBg = e.target.checked;
    syncVisibility();
    if (S.removeBg && !S.ai) await runModel();
    rebuildMask();
    startPlayback();
  });
  let strT;
  $('#opt-strength').addEventListener('input', (e) => {
    S.strength = +e.target.value;
    clearTimeout(strT); strT = setTimeout(rebuildMask, 40);
  });
  $$('#tool-seg button, #tool-seg-2 button').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));
  $('#opt-tolerance').addEventListener('input', (e) => (S.tolerance = +e.target.value));
  $('#opt-brush').addEventListener('input', (e) => (S.brush = +e.target.value));
  $('#btn-undo').onclick = doUndo;
  $('#btn-zoom-reset').onclick = () => { S.view = { s: 1, x: 0, y: 0 }; drawStage(); };
  $('#btn-clear-edits').onclick = () => {
    pushUndo();
    ctx2(S.erase).clearRect(0, 0, S.w, S.h);
    ctx2(S.restore).clearRect(0, 0, S.w, S.h);
    invalidate();
  };
  $('#opt-outline').addEventListener('change', (e) => { S.outline = e.target.checked; syncVisibility(); drawStage(); });
  $('#opt-outline-width').addEventListener('input', (e) => { S.outlineWidth = +e.target.value; drawStage(); });

  $('#btn-done').onclick = makeSticker;
  $('#btn-cancel').onclick = $('#btn-another').onclick = () => { stopPlayback(); showScreen('home'); };
  $('#btn-edit-again').onclick = () => { showScreen('editor'); startPlayback(); };
  $('#btn-play').onclick = () => { S.playing = !S.playing; syncPlayButton(); if (S.playing) startPlayback(); else stopPlayback(); };
  $('#btn-share').onclick = shareSticker;
  $('#btn-copy').onclick = copySticker;
  $('#btn-download').onclick = downloadSticker;
  $('#nav-home').onclick = (e) => { e.preventDefault(); showScreen('home'); };
  for (const id of ['#nav-library', '#nav-help']) {
    $(id).onclick = (e) => {
      e.preventDefault();
      showScreen('home');
      document.querySelector($(id).getAttribute('href')).scrollIntoView();
    };
  }
  window.addEventListener('resize', () => { if ($('#screen-editor').classList.contains('active')) sizeStage(); });
  const tpl = $('#howto-template');
  for (const el of $$('.howto-body')) el.appendChild(tpl.content.cloneNode(true));
  syncVisibility();
}

wire();
refreshLibrary();
// Start loading the background model code early so the first cutout is quicker.
setTimeout(() => bgLib().catch(() => {}), 1500);

window.__sticker = { S, loadFile };
