'use strict';
// 画面の操作。画像はブラウザの中だけで処理し、結果はダウンロードで受け取る。

const $ = id => document.getElementById(id);
const PARAM_LABELS = {
  threshold: '2値化しきい値 (これより暗い画素が黒)',
  big_size: '本文とみなす大きさ (長辺px)',
  big_area: '本文とみなす面積 (px)',
  rescue_dist: '本文からこの距離以内は候補外 (px)',
  sure_dist: 'これより遠い点は初期状態で削除 (px)',
  tiny_area: 'この面積以下は常に削除候補 (px)',
  dot_min_area: '点線の点とみなす最小面積 (px)',
  dot_gap: '点線の点の最大間隔 (px)',
  margin: '紙端の帯の幅 (px, 0で無効)',
};
const REASON_LABELS = {
  isolated: '孤立点', border: '紙端', tiny: '極小点', near_text: '要確認(本文の近く)', manual: '手動追加',
};

// items: 追加した画像ごとの状態 {file, name, dpi, params, on:Set|null, manual:Set, saved, dirty}
const S = {
  items: [], page: -1,
  bitmap: null, gray: null, W: 0, H: 0,
  labels: null, comps: [], cand: [], on: new Set(), defaultOn: [],
  ovl: null, focus: -1,
  scale: 1, tx: 0, ty: 0, hide: false, busy: false,
};

const viewer = $('viewer'), stage = $('stage');
const bc = $('base'), ovc = $('overlay'), mkc = $('mark');
const bctx = bc.getContext('2d'), octx = ovc.getContext('2d'), mctx = mkc.getContext('2d');
const cur = () => S.items[S.page];

function toast(msg, ms = 1800) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.tm); toast.tm = setTimeout(() => t.classList.remove('show'), ms);
}

function busy(v) { S.busy = v; $('loading').classList.toggle('show', v); }
const nextFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));

function updateSaveButton() {
  const it = cur();
  const dirty = it && it.dirty;
  $('save').classList.toggle('dirty', !!dirty);
  $('save').textContent = dirty && it.saved ? 'このページをもう一度ダウンロード' : 'このページをダウンロード';
  const done = it && it.saved && !dirty;
  const allDone = S.items.length > 0 && S.items.every(x => x.saved && !x.dirty);
  $('saveinfo').classList.toggle('done', !!done);
  $('saveinfo').textContent = !it ? ''
    : allDone ? '✓ 全部のページのダウンロードが終わりました。'
    : done ? (S.page < S.items.length - 1 ? '✓ ダウンロードしました。「次 ▶」を押して、次のページに進んでください。' : '✓ ダウンロードしました。')
    : it.saved ? 'ダウンロードしたあとで点を切り替えています。もう一度ダウンロードしてください。'
    : 'このページはまだダウンロードしていません。';
}

function markDirty() { cur().dirty = true; updateSaveButton(); refreshList(); }

const outName = name => name.replace(/\.[^.]+$/, '') + '_clean.png';

// ---------- 画像の追加 ----------

async function addFiles(files) {
  const imgs = [...files].filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|tiff?|bmp)$/i.test(f.name));
  if (!imgs.length) { toast('画像ファイル(JPEG や PNG など)を選んでください'); return; }
  imgs.sort((a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true }));
  const first = S.items.length;
  for (const f of imgs) {
    if (S.items.some(it => it.name === f.name && it.file.size === f.size)) continue;  // 同じ画像は二重に追加しない
    S.items.push({ file: f, name: f.name, dpi: null, params: { ...DEFAULT_PARAMS }, on: null, manual: new Set(), saved: false, dirty: false });
  }
  refreshList();
  $('empty').classList.add('hide');
  if (S.items.length > first) await loadPage(first);
}

function refreshList() {
  const sel = $('page');
  sel.innerHTML = '';
  S.items.forEach((it, i) => {
    const o = document.createElement('option');
    o.value = i;
    o.textContent = (it.saved && !it.dirty ? '✓ ' : '　 ') + it.name;
    sel.appendChild(o);
  });
  sel.value = S.page;
}

$('add').onclick = () => $('file').click();
$('file').onchange = e => { addFiles(e.target.files); e.target.value = ''; };

let dragDepth = 0;
window.addEventListener('dragenter', e => { if (e.dataTransfer.types.includes('Files')) { dragDepth++; $('drop').classList.add('show'); } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').classList.remove('show'); } });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0; $('drop').classList.remove('show');
  if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
});

// ---------- ページの読み込みと解析 ----------

function stashCurrent() {
  const it = cur();
  if (!it || !S.labels) return;
  it.on = new Set(S.on);
}

async function loadPage(i, newParams = null) {
  if (S.busy || i < 0 || i >= S.items.length) return;
  stashCurrent();
  busy(true);
  await nextFrame();
  try {
    S.page = i;
    const it = cur();
    if (newParams) { it.params = newParams; it.on = null; it.manual = new Set(); it.dirty = false; }
    if (!S.bitmap || S.bitmapFor !== it) {
      const buf = await it.file.arrayBuffer();
      it.dpi = it.dpi || readDpi(buf) || [300, 300];
      S.bitmap = await createImageBitmap(new Blob([buf]));
      S.bitmapFor = it;
      S.W = S.bitmap.width; S.H = S.bitmap.height;
      const c = new OffscreenCanvas(S.W, S.H), cx = c.getContext('2d', { willReadFrequently: true });
      cx.drawImage(S.bitmap, 0, 0);
      const d = cx.getImageData(0, 0, S.W, S.H).data;
      S.gray = new Uint8Array(S.W * S.H);
      for (let p = 0, q = 0; p < S.gray.length; p++, q += 4) S.gray[p] = (d[q] * 299 + d[q + 1] * 587 + d[q + 2] * 114 + 500) / 1000;
    }
    const r = analyze(S.gray, S.W, S.H, it.params);
    S.labels = r.labels; S.defaultOn = r.defaultOn;
    S.comps = r.comps;
    S.cand = [];
    for (let k = 1; k < S.comps.length; k++) if (S.comps[k].reason) S.cand.push(k);
    for (const id of it.manual) { S.comps[id].reason = 'manual'; S.cand.push(id); }
    sortCand();
    S.on = new Set(it.on ?? r.defaultOn);

    for (const el of [bc, ovc, mkc]) { el.width = S.W; el.height = S.H; el.style.width = S.W + 'px'; el.style.height = S.H + 'px'; }
    S.ovl = octx.createImageData(S.W, S.H);
    S.binary = null;
    S.focus = -1;
    writeParams(it.params);
    drawBase(); paintAll(); drawMarks(); updateStats(); updateSaveButton(); refreshList();
    fit();
  } catch (e) {
    console.error(e);
    alert(`「${cur()?.name}」を読み込めませんでした: ${e.message || e}`);
  } finally {
    busy(false);
  }
}

function sortCand() {
  S.cand.sort((a, b) => {
    const A = S.comps[a], B = S.comps[b];
    return (A.y + A.h / 2) - (B.y + B.h / 2) || A.x - B.x;
  });
}

// ---------- 描画 ----------

function drawBase() {
  if ($('preview').checked) {
    if (!S.binary) {
      S.binary = new ImageData(S.W, S.H);
      const d = S.binary.data;
      for (let p = 0, q = 0; p < S.labels.length; p++, q += 4) {
        const v = S.labels[p] ? 0 : 255;
        d[q] = d[q + 1] = d[q + 2] = v; d[q + 3] = 255;
      }
    }
    bctx.putImageData(S.binary, 0, 0);
  } else {
    bctx.drawImage(S.bitmap, 0, 0);
  }
}

function colorFor(id) {
  const c = S.comps[id];
  if (!c || !c.reason) return null;
  const preview = $('preview').checked;
  if (S.on.has(id)) return preview ? [255, 255, 255, 255] : [235, 0, 0, 255];
  return preview ? null : [10, 108, 255, 255];
}

function paintComp(id, putNow = true) {
  const c = S.comps[id]; if (!c) return;
  const col = colorFor(id), d = S.ovl.data, L = S.labels;
  for (let y = c.y; y < c.y + c.h; y++) {
    for (let x = c.x; x < c.x + c.w; x++) {
      const p = y * S.W + x;
      if (L[p] !== id) continue;
      const q = p * 4;
      if (col) { d[q] = col[0]; d[q + 1] = col[1]; d[q + 2] = col[2]; d[q + 3] = col[3]; } else d[q + 3] = 0;
    }
  }
  if (putNow) octx.putImageData(S.ovl, 0, 0, c.x, c.y, c.w, c.h);
}

function paintAll() {
  S.ovl.data.fill(0);
  for (const id of S.cand) paintComp(id, false);
  octx.putImageData(S.ovl, 0, 0);
}

function drawMarks() {
  mctx.clearRect(0, 0, S.W, S.H);
  if (!S.labels || !$('markers').checked || $('preview').checked) return;
  const lw = Math.max(2, 2.5 / S.scale);
  for (const id of S.cand) {
    const c = S.comps[id];
    // 極小点は数が多いので、「極小点も丸で囲む」をオフにすると丸を描かない(色は付く)
    if (c.reason === 'tiny' && !$('tiny-markers').checked && S.cand[S.focus] !== id) continue;
    const r = Math.max(c.w, c.h) / 2 + Math.max(8, 10 / S.scale);
    const on = S.on.has(id);
    mctx.beginPath();
    mctx.lineWidth = lw;
    mctx.strokeStyle = on ? 'rgba(235,0,0,.85)' : 'rgba(10,108,255,.85)';
    mctx.setLineDash(on ? [] : [lw * 2, lw * 2]);
    mctx.arc(c.x + c.w / 2, c.y + c.h / 2, r, 0, Math.PI * 2);
    mctx.stroke();
  }
  if (S.focus >= 0) {
    const c = S.comps[S.cand[S.focus]];
    if (c) {
      mctx.setLineDash([]);
      mctx.lineWidth = lw * 1.5;
      mctx.strokeStyle = '#ffb000';
      const pad = Math.max(c.w, c.h) / 2 + Math.max(16, 22 / S.scale);
      mctx.strokeRect(c.x + c.w / 2 - pad, c.y + c.h / 2 - pad, pad * 2, pad * 2);
    }
  }
}

function updateStats() {
  const cnt = {}, on = {};
  for (const id of S.cand) {
    const r = S.comps[id].reason;
    cnt[r] = (cnt[r] || 0) + 1;
    if (S.on.has(id)) on[r] = (on[r] || 0) + 1;
  }
  let html = '<table>';
  for (const r of ['isolated', 'border', 'tiny', 'near_text', 'manual']) {
    if (!cnt[r]) continue;
    html += `<tr><td>${REASON_LABELS[r]}</td><td><span class="red">${on[r] || 0}</span> / ${cnt[r]}</td></tr>`;
  }
  html += `<tr><td><b>消す / 候補</b></td><td><b class="red">${S.on.size}</b> / ${S.cand.length}</td></tr></table>`;
  $('stats-detail').innerHTML = html;
  $('stats').innerHTML = S.on.size ? `このページでは <b class="red">${S.on.size}</b> 個の点を消します。` : 'このページで消す点はありません。';
}

function setOn(ids, value) {
  let changed = false;
  for (const id of ids) {
    if (S.on.has(id) === value) continue;
    value ? S.on.add(id) : S.on.delete(id);
    paintComp(id); changed = true;
  }
  if (changed) { drawMarks(); updateStats(); markDirty(); }
}

// ---------- 表示位置 ----------

function applyTransform() {
  stage.style.transform = `translate(${S.tx}px, ${S.ty}px) scale(${S.scale})`;
  viewer.classList.toggle('zoomed', S.scale >= 2);
}

function fit() {
  if (!S.W) return;
  const vw = viewer.clientWidth, vh = viewer.clientHeight;
  S.scale = Math.min(vw / S.W, vh / S.H) * 0.98;
  S.tx = (vw - S.W * S.scale) / 2; S.ty = (vh - S.H * S.scale) / 2;
  applyTransform(); drawMarks();
}

function zoomAt(f, cx, cy) {
  const ns = Math.min(16, Math.max(0.05, S.scale * f));
  S.tx = cx - (cx - S.tx) * ns / S.scale;
  S.ty = cy - (cy - S.ty) * ns / S.scale;
  S.scale = ns; applyTransform();
  clearTimeout(zoomAt.tm); zoomAt.tm = setTimeout(drawMarks, 80);
}

function centerOn(c, scale = 1.5) {
  S.scale = Math.max(S.scale, scale);
  S.tx = viewer.clientWidth / 2 - (c.x + c.w / 2) * S.scale;
  S.ty = viewer.clientHeight / 2 - (c.y + c.h / 2) * S.scale;
  applyTransform(); drawMarks();
}

function toImage(ev) {
  const r = viewer.getBoundingClientRect();
  return [(ev.clientX - r.left - S.tx) / S.scale, (ev.clientY - r.top - S.ty) / S.scale];
}

// ---------- 操作 ----------

function labelAtXY(ix, iy) {
  const x = Math.floor(ix), y = Math.floor(iy);
  return x >= 0 && y >= 0 && x < S.W && y < S.H ? S.labels[y * S.W + x] : 0;
}

// 小さい点は狙いにくいので、クリック位置から画面上でこの距離(px)以内の点も拾う
const HIT_RADIUS = 24;

function hit(ix, iy) {
  const id = labelAtXY(ix, iy);
  if (id && S.comps[id].reason) return id;
  const tol = HIT_RADIUS / S.scale;
  let best = 0, bd = Infinity;
  for (const cid of S.cand) {
    const k = S.comps[cid];
    const dx = Math.max(k.x - ix, 0, ix - (k.x + k.w)), dy = Math.max(k.y - iy, 0, iy - (k.y + k.h));
    const dd = Math.hypot(dx, dy);
    if (dd <= tol && dd < bd) { bd = dd; best = cid; }
  }
  return best;
}

// Ctrl+クリック用: 候補でない点も含めて、近くの黒い塊を拾う。
// 少しずれて押したときに本文の文字を拾わないよう、離れた位置からは本文の大きさの塊を拾わない。
function hitAny(ix, iy) {
  const id = labelAtXY(ix, iy);
  if (id) return id;
  const p = cur().params;
  const isText = c => Math.max(c.w, c.h) >= p.big_size || c.area >= p.big_area;
  const tol = Math.min(HIT_RADIUS / S.scale, 200);
  const x0 = Math.max(0, Math.floor(ix - tol)), x1 = Math.min(S.W - 1, Math.ceil(ix + tol));
  const y0 = Math.max(0, Math.floor(iy - tol)), y1 = Math.min(S.H - 1, Math.ceil(iy + tol));
  let best = 0, bd = tol * tol;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const l = S.labels[y * S.W + x];
      if (!l) continue;
      const dd = (x + 0.5 - ix) ** 2 + (y + 0.5 - iy) ** 2;
      if (dd <= bd && (S.comps[l].reason || !isText(S.comps[l]))) { bd = dd; best = l; }
    }
  }
  return best;
}

function toggleManual(ix, iy) {
  const id = hitAny(ix, iy);
  if (!id) { toast('黒い点の近くで、Ctrl キーを押しながらクリックしてください'); return; }
  const c = S.comps[id], it = cur();
  if (c.reason === 'manual') {
    S.on.delete(id); paintComp(id); c.reason = ''; paintComp(id);
    S.cand = S.cand.filter(v => v !== id); it.manual.delete(id);
  } else if (!c.reason) {
    c.reason = 'manual'; S.cand.push(id); sortCand(); it.manual.add(id);
    S.on.add(id); paintComp(id);
  } else {
    setOn([id], !S.on.has(id)); return;
  }
  drawMarks(); updateStats(); markDirty();
}

let drag = null;
viewer.addEventListener('mousedown', ev => {
  if (ev.button !== 0 || !S.labels) return;
  const mode = ev.shiftKey ? 'on' : ev.altKey ? 'off' : 'pan';
  drag = { mode, sx: ev.clientX, sy: ev.clientY, tx: S.tx, ty: S.ty, moved: false, ctrl: ev.ctrlKey };
  if (mode === 'pan') viewer.classList.add('panning');
  ev.preventDefault();
});
window.addEventListener('mousemove', ev => {
  if (!drag) {
    if (S.labels && viewer.contains(ev.target)) {
      const [ix, iy] = toImage(ev);
      viewer.classList.toggle('hot', !!(ev.ctrlKey ? hitAny(ix, iy) : hit(ix, iy)));
    }
    return;
  }
  const dx = ev.clientX - drag.sx, dy = ev.clientY - drag.sy;
  if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
  if (drag.mode === 'pan') {
    S.tx = drag.tx + dx; S.ty = drag.ty + dy; applyTransform();
  } else {
    const r = viewer.getBoundingClientRect(), sel = $('sel');
    sel.style.display = 'block';
    sel.classList.toggle('off', drag.mode === 'off');
    sel.style.left = Math.min(drag.sx, ev.clientX) - r.left + 'px';
    sel.style.top = Math.min(drag.sy, ev.clientY) - r.top + 'px';
    sel.style.width = Math.abs(dx) + 'px'; sel.style.height = Math.abs(dy) + 'px';
  }
});
window.addEventListener('mouseup', ev => {
  if (!drag) return;
  const d = drag; drag = null;
  viewer.classList.remove('panning');
  $('sel').style.display = 'none';
  if (d.mode !== 'pan' && d.moved) {
    const [x0, y0] = toImage({ clientX: Math.min(d.sx, ev.clientX), clientY: Math.min(d.sy, ev.clientY) });
    const [x1, y1] = toImage({ clientX: Math.max(d.sx, ev.clientX), clientY: Math.max(d.sy, ev.clientY) });
    const ids = S.cand.filter(id => {
      const c = S.comps[id], cx = c.x + c.w / 2, cy = c.y + c.h / 2;
      return cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1;
    });
    setOn(ids, d.mode === 'on');
    toast(`${ids.length} 個の点を${d.mode === 'on' ? '赤(消す)' : '青(残す)'}にしました`);
    return;
  }
  if (d.moved) { drawMarks(); return; }
  const [ix, iy] = toImage(ev);
  if (d.ctrl) { toggleManual(ix, iy); return; }
  const id = hit(ix, iy);
  if (id) {
    setOn([id], !S.on.has(id));
    S.focus = S.cand.indexOf(id); drawMarks();
  }
});
viewer.addEventListener('wheel', ev => {
  ev.preventDefault();
  if (!S.labels) return;
  const r = viewer.getBoundingClientRect();
  zoomAt(Math.exp(-ev.deltaY * 0.0015), ev.clientX - r.left, ev.clientY - r.top);
}, { passive: false });
window.addEventListener('resize', () => drawMarks());

function moveFocus(step, filter = null) {
  const n = S.cand.length; if (!n) return;
  let i = S.focus;
  for (let k = 0; k < n; k++) {
    i = (i + step + n) % n;
    if (!filter || filter(S.comps[S.cand[i]])) { S.focus = i; centerOn(S.comps[S.cand[i]]); return; }
  }
  toast('その種類の点はありません');
}

async function save() {
  const it = cur();
  if (!it || S.busy) return;
  busy(true);
  await nextFrame();
  try {
    const black = new Uint8Array(S.W * S.H);
    for (let p = 0; p < black.length; p++) { const l = S.labels[p]; if (l && !S.on.has(l)) black[p] = 1; }
    const blob = await encodePng1bit(black, S.W, S.H, it.dpi);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = outName(it.name);
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    it.saved = true; it.dirty = false; it.on = new Set(S.on);
    updateSaveButton(); refreshList();
    toast(`「${a.download}」として保存しました`);
  } catch (e) {
    console.error(e); alert('書き出しに失敗しました: ' + (e.message || e));
  } finally {
    busy(false);
  }
}

// ---------- パラメータ ----------

function buildParams() {
  const box = $('params'); box.innerHTML = '';
  for (const k of Object.keys(PARAM_LABELS)) {
    const l = document.createElement('label');
    l.innerHTML = `<span>${PARAM_LABELS[k]}</span><input type="number" min="0" id="p-${k}">`;
    box.appendChild(l);
  }
  writeParams(DEFAULT_PARAMS);
}
function readParams() {
  const p = {};
  for (const k of Object.keys(PARAM_LABELS)) {
    const v = parseInt($('p-' + k).value, 10);
    p[k] = Number.isFinite(v) ? v : DEFAULT_PARAMS[k];
  }
  return p;
}
function writeParams(p) { for (const k of Object.keys(PARAM_LABELS)) $('p-' + k).value = p[k]; }

// ---------- ボタンとキー ----------

$('page').addEventListener('change', e => loadPage(+e.target.value));
$('prev').onclick = () => loadPage(S.page - 1);
$('next').onclick = () => loadPage(S.page + 1);
$('cand-next').onclick = () => moveFocus(1);
$('cand-prev').onclick = () => moveFocus(-1);
const isReview = c => c.reason === 'near_text';
$('review-next').onclick = () => moveFocus(1, isReview);
$('review-prev').onclick = () => moveFocus(-1, isReview);
$('markers').onchange = drawMarks;
$('tiny-markers').onchange = drawMarks;
$('preview').onchange = () => { if (!S.labels) return; drawBase(); paintAll(); drawMarks(); };
$('all-on').onclick = () => S.labels && setOn(S.cand, true);
$('reset').onclick = () => {
  if (!S.labels) return;
  const it = cur();
  for (const id of [...it.manual]) { S.comps[id].reason = ''; }
  it.manual = new Set();
  S.cand = S.cand.filter(id => S.comps[id].reason);
  S.on = new Set(S.defaultOn);
  paintAll(); drawMarks(); updateStats(); markDirty();
};
$('save').onclick = save;
$('redetect').onclick = () => {
  if (!cur()) return;
  if (cur().dirty && !confirm('このページで切り替えた点を最初の状態に戻して、再検出しますか？')) return;
  loadPage(S.page, readParams());
};

window.addEventListener('keydown', ev => {
  const k = ev.key.toLowerCase();
  if (ev.ctrlKey && k === 's') { ev.preventDefault(); save(); return; }
  if (ev.target.tagName === 'INPUT' || ev.target.tagName === 'SELECT' || !S.labels) return;
  if (k === 'tab') { ev.preventDefault(); moveFocus(ev.shiftKey ? -1 : 1); }
  else if (k === 'r') moveFocus(ev.shiftKey ? -1 : 1, isReview);
  else if (k === ' ' && S.focus >= 0) { ev.preventDefault(); const id = S.cand[S.focus]; setOn([id], !S.on.has(id)); }
  else if (k === 'n') $('next').click();
  else if (k === 'p') $('prev').click();
  else if (k === 'f') { $('preview').checked = !$('preview').checked; $('preview').onchange(); }
  else if (k === 'm') { $('markers').checked = !$('markers').checked; drawMarks(); }
  else if (k === 't') { $('tiny-markers').checked = !$('tiny-markers').checked; drawMarks(); }
  else if (k === '0') fit();
  else if (k === '1') zoomAt(1 / S.scale, viewer.clientWidth / 2, viewer.clientHeight / 2);
  else if (k === 'h' && !S.hide) { S.hide = true; ovc.style.visibility = mkc.style.visibility = 'hidden'; }
});
window.addEventListener('keyup', ev => {
  if (ev.key.toLowerCase() === 'h') { S.hide = false; ovc.style.visibility = mkc.style.visibility = 'visible'; }
});
window.addEventListener('beforeunload', ev => {
  stashCurrent();
  if (S.items.some(it => it.dirty || (!it.saved && it.on !== null))) { ev.preventDefault(); ev.returnValue = ''; }
});

buildParams();
