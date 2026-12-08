'use strict';
/*
 * スキャン由来ノイズ(ゴミ点)の候補検出。ブラウザ内だけで動く。
 *
 * 方針(ScanTailorのDespeckleと同系統の「連結成分+近接」方式):
 *   1. 2値化して8近傍の連結成分に分ける。画素単位のメディアンフィルタと違い、
 *      成分を丸ごと残すか消すかを決めるので、正常な文字の線は細らない。
 *   2. 一定以上の大きさの成分を「本文(big)」とみなし、決して消さない。
 *   3. 小さい成分のうち、本文から rescue_dist 以内にあるもの(濁点・文字の切れ端など)は
 *      候補にしない。sure_dist より遠いものは既定で削除ON、その間にあるものは
 *      手書きの句読点である可能性が高いので「要確認」(既定OFF)の候補にする。
 *   4. 小さい成分でも、同程度の大きさの点が両側に並ぶもの(点線・リーダー)は残す。
 *   5. 紙の端(margin以内)に収まる成分や端に接する成分は、大きさによらず候補にする。
 *   6. 極小の成分(tiny_area以下)は位置によらず候補にする。
 */

const DEFAULT_PARAMS = {
  threshold: 128,     // これより暗い画素を黒とみなす
  big_size: 14,       // 外接矩形の長辺がこれ以上なら本文扱い(px, 300dpi基準)
  big_area: 120,      // 面積がこれ以上なら本文扱い
  rescue_dist: 18,    // 本文からこの距離(px)以内の小成分は候補にしない
  sure_dist: 70,      // 本文からこれより遠い小成分は既定で削除ON
  tiny_area: 2,       // この面積以下は位置によらず候補
  dot_min_area: 6,    // 点線の点として扱う最小面積
  dot_gap: 45,        // 点線の点どうしの最大間隔(px)
  margin: 45,         // 紙端からこの幅に収まる成分は候補(0で無効)
};

// 8近傍の連結成分ラベリング(2パス+Union-Find)。labels: 0=背景, 1..n-1
function labelComponents(black, W, H) {
  const labels = new Int32Array(W * H);
  let parent = new Int32Array(1 << 16);
  let next = 1;
  const find = x => {
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
    return x;
  };
  const union = (a, b) => {
    a = find(a); b = find(b);
    if (a !== b) { if (a < b) parent[b] = a; else parent[a] = b; }
  };
  for (let y = 0; y < H; y++) {
    const row = y * W, up = row - W;
    for (let x = 0; x < W; x++) {
      const p = row + x;
      if (!black[p]) continue;
      let l = 0;
      // 左, 左上, 上, 右上
      const nb = [
        x > 0 ? labels[p - 1] : 0,
        y > 0 && x > 0 ? labels[up + x - 1] : 0,
        y > 0 ? labels[up + x] : 0,
        y > 0 && x < W - 1 ? labels[up + x + 1] : 0,
      ];
      for (const v of nb) {
        if (!v) continue;
        if (!l) l = v; else if (v !== l) union(l, v);
      }
      if (!l) {
        if (next >= parent.length) { const np = new Int32Array(parent.length * 2); np.set(parent); parent = np; }
        parent[next] = next; l = next++;
      }
      labels[p] = l;
    }
  }
  // 代表を1..n-1の連番に振り直す(上から順に番号が付く)
  const remap = new Int32Array(next);
  let n = 1;
  for (let i = 1; i < next; i++) {
    const r = find(i);
    if (r === i) remap[i] = n++;
  }
  for (let i = 1; i < next; i++) remap[i] = remap[find(i)];
  for (let p = 0; p < labels.length; p++) if (labels[p]) labels[p] = remap[labels[p]];
  return { labels, n };
}

// 1次元の二乗ユークリッド距離変換(Felzenszwalb & Huttenlocher)
function edt1d(f, n, d, v, z) {
  let k = 0;
  v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let r = v[k];
    let s = ((f[q] + q * q) - (f[r] + r * r)) / (2 * q - 2 * r);
    while (s <= z[k]) {  // z[0] = -Infinity なので k は0未満にならない
      k--; r = v[k];
      s = ((f[q] + q * q) - (f[r] + r * r)) / (2 * q - 2 * r);
    }
    k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const r = v[k];
    d[q] = (q - r) * (q - r) + f[r];
  }
}

// mask(1=対象)の画素からの距離の2乗
function distanceSq(mask, W, H) {
  const INF = 1e20;
  const out = new Float64Array(W * H);
  const N = Math.max(W, H);
  const f = new Float64Array(N), d = new Float64Array(N), v = new Int32Array(N), z = new Float64Array(N + 1);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) f[y] = mask[y * W + x] ? 0 : INF;
    edt1d(f, H, d, v, z);
    for (let y = 0; y < H; y++) out[y * W + x] = d[y];
  }
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) f[x] = out[row + x];
    edt1d(f, W, d, v, z);
    for (let x = 0; x < W; x++) out[row + x] = d[x];
  }
  return out;
}

function dottedLineMembers(small, cx, cy, area, p) {
  const ids = small.filter(i => area[i] >= p.dot_min_area);
  const keep = new Set();
  if (ids.length < 3) return keep;
  const near = ids.map(i => {
    const list = [];
    for (const j of ids) {
      if (j === i) continue;
      const dx = cx[j] - cx[i], dy = cy[j] - cy[i], dist = Math.hypot(dx, dy);
      if (dist > 0 && dist <= p.dot_gap) list.push({ j, dx: dx / dist, dy: dy / dist });
    }
    return list;
  });
  ids.forEach((i, a) => {
    const nb = near[a].filter(o => area[o.j] / area[i] >= 0.33 && area[o.j] / area[i] <= 3.0);
    if (nb.length < 2) return;
    // 反対向きの近傍が1組でもあれば、直線上に並んでいるとみなす
    for (let s = 0; s < nb.length; s++)
      for (let t = s + 1; t < nb.length; t++)
        if (nb[s].dx * nb[t].dx + nb[s].dy * nb[t].dy < -0.85) { keep.add(i); return; }
  });
  // 点線の端の点(片側にしか近傍がない)も、保護された点に隣接していれば保護
  ids.forEach((i, a) => {
    if (!keep.has(i) && near[a].some(o => keep.has(o.j))) keep.add(i);
  });
  return keep;
}

/*
 * gray: Uint8Array (W*H)
 * 戻り値: { labels, comps: [{id,x,y,w,h,area,reason}] (index=id), defaultOn: [id] }
 */
function analyze(gray, W, H, params) {
  const p = { ...DEFAULT_PARAMS, ...params };
  const black = new Uint8Array(W * H);
  for (let i = 0; i < black.length; i++) black[i] = gray[i] < p.threshold ? 1 : 0;
  const { labels, n } = labelComponents(black, W, H);

  const area = new Int32Array(n), x0 = new Int32Array(n).fill(W), y0 = new Int32Array(n).fill(H);
  const x1 = new Int32Array(n).fill(-1), y1 = new Int32Array(n).fill(-1);
  const sx = new Float64Array(n), sy = new Float64Array(n);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const l = labels[y * W + x];
      if (!l) continue;
      area[l]++; sx[l] += x; sy[l] += y;
      if (x < x0[l]) x0[l] = x; if (x > x1[l]) x1[l] = x;
      if (y < y0[l]) y0[l] = y; if (y > y1[l]) y1[l] = y;
    }
  }
  const bw = i => x1[i] - x0[i] + 1, bh = i => y1[i] - y0[i] + 1;
  const isBig = new Uint8Array(n), border = new Uint8Array(n);
  const cx = new Float64Array(n), cy = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    cx[i] = sx[i] / area[i]; cy[i] = sy[i] / area[i];
    isBig[i] = (Math.max(bw(i), bh(i)) >= p.big_size || area[i] >= p.big_area) ? 1 : 0;
    if (p.margin > 0) {
      const m = p.margin;
      const inMargin = x1[i] + 1 <= m || y1[i] + 1 <= m || x0[i] >= W - m || y0[i] >= H - m;
      const touches = x0[i] === 0 || y0[i] === 0 || x1[i] === W - 1 || y1[i] === H - 1;
      border[i] = inMargin || touches ? 1 : 0;
    }
  }

  // 本文(=紙端以外のbig)までの距離。各成分の画素の最小値をとる
  const bigMask = new Uint8Array(W * H);
  for (let q = 0; q < labels.length; q++) { const l = labels[q]; if (l && isBig[l] && !border[l]) bigMask[q] = 1; }
  const dsq = distanceSq(bigMask, W, H);
  const minD = new Float64Array(n).fill(Infinity);
  for (let q = 0; q < labels.length; q++) { const l = labels[q]; if (l && dsq[q] < minD[l]) minD[l] = dsq[q]; }

  const small = [];
  for (let i = 1; i < n; i++) if (!isBig[i]) small.push(i);
  const dotted = dottedLineMembers(small, cx, cy, area, p);

  const comps = [null], defaultOn = [];
  const r2 = p.rescue_dist * p.rescue_dist, s2 = p.sure_dist * p.sure_dist;
  for (let i = 1; i < n; i++) {
    let reason = '';
    if (border[i]) reason = 'border';
    else if (!isBig[i]) {
      if (area[i] <= p.tiny_area) reason = 'tiny';
      else if (dotted.has(i)) reason = '';
      else if (minD[i] > s2) reason = 'isolated';
      else if (minD[i] > r2) reason = 'near_text';
    }
    comps.push({ id: i, x: x0[i], y: y0[i], w: bw(i), h: bh(i), area: area[i], reason });
    if (reason === 'border' || reason === 'tiny' || reason === 'isolated') defaultOn.push(i);
  }
  return { labels, comps, defaultOn, params: p };
}
