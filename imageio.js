'use strict';
// 画像の読み書き: 解像度(dpi)の読み取りと、1bit白黒PNGの書き出し

// JPEG(JFIF)とPNG(pHYs)から解像度を読む。読めなければ null
function readDpi(buf) {
  const b = new Uint8Array(buf);
  const dv = new DataView(buf);
  if (b[0] === 0xFF && b[1] === 0xD8) {               // JPEG
    let i = 2;
    while (i + 4 < b.length && b[i] === 0xFF) {
      const marker = b[i + 1], len = dv.getUint16(i + 2);
      if (marker === 0xE0 && String.fromCharCode(...b.slice(i + 4, i + 9)) === 'JFIF\0') {
        const units = b[i + 11], xd = dv.getUint16(i + 12), yd = dv.getUint16(i + 14);
        if (units === 1 && xd > 1) return [xd, yd];
        if (units === 2 && xd > 1) return [Math.round(xd * 2.54), Math.round(yd * 2.54)];
      }
      if (marker === 0xDA) break;                    // 画像データの開始
      i += 2 + len;
    }
  } else if (b[0] === 0x89 && b[1] === 0x50) {        // PNG
    let i = 8;
    while (i + 12 <= b.length) {
      const len = dv.getUint32(i), type = String.fromCharCode(...b.slice(i + 4, i + 8));
      if (type === 'pHYs' && b[i + 16] === 1) {
        return [Math.round(dv.getUint32(i + 8) * 0.0254), Math.round(dv.getUint32(i + 12) * 0.0254)];
      }
      if (type === 'IDAT') break;
      i += 12 + len;
    }
  }
  return null;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

async function zlibCompress(data) {
  const cs = new CompressionStream('deflate');  // zlib形式(PNGのIDATと同じ)
  const stream = new Blob([data]).stream().pipeThrough(cs);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// black: Uint8Array(W*H), 1=黒。1bitグレースケールPNGのBlobを返す
async function encodePng1bit(black, W, H, dpi) {
  const rowBytes = Math.ceil(W / 8);
  const raw = new Uint8Array((rowBytes + 1) * H);
  for (let y = 0; y < H; y++) {
    const o = y * (rowBytes + 1);
    raw[o] = 0;  // フィルタなし
    for (let x = 0; x < W; x++) {
      if (!black[y * W + x]) raw[o + 1 + (x >> 3)] |= 0x80 >> (x & 7);  // 1=白
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W); dv.setUint32(4, H);
  ihdr[8] = 1; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;  // 1bit, グレースケール
  const phys = new Uint8Array(9);
  const pv = new DataView(phys.buffer);
  pv.setUint32(0, Math.round(dpi[0] / 0.0254)); pv.setUint32(4, Math.round(dpi[1] / 0.0254)); phys[8] = 1;
  const sig = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  const idat = await zlibCompress(raw);
  return new Blob([sig, pngChunk('IHDR', ihdr), pngChunk('pHYs', phys), pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0))], { type: 'image/png' });
}
