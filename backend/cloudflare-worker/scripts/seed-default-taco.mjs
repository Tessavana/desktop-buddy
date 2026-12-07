#!/usr/bin/env node
/**
 * Generate an MS-Paint-style taco (exact 160×128 DBUDY1) and upload it.
 *
 * Usage (from repo root or this folder):
 *   node backend/cloudflare-worker/scripts/seed-default-taco.mjs
 *
 * Env:
 *   API_BASE   default https://desktop-buddy-api.taco-buddy.workers.dev
 *   NAME       default "Drawn to Taco"
 */

const TARGET_W = 160;
const TARGET_H = 128;
const MAGIC = "DBUDY1";
const API_BASE = (process.env.API_BASE || "https://desktop-buddy-api.taco-buddy.workers.dev").replace(
  /\/$/,
  ""
);
const NAME = process.env.NAME || "Drawn to Taco";

function rgb888To565(r, g, b) {
  return ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3);
}

function makePixels() {
  // Flat white canvas
  const px = new Uint8Array(TARGET_W * TARGET_H * 3);
  for (let i = 0; i < px.length; i += 3) {
    px[i] = 255;
    px[i + 1] = 255;
    px[i + 2] = 255;
  }

  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= TARGET_W || y >= TARGET_H) return;
    const o = (y * TARGET_W + x) * 3;
    px[o] = r;
    px[o + 1] = g;
    px[o + 2] = b;
  };

  const fillCircle = (cx, cy, rad, r, g, b) => {
    const r2 = rad * rad;
    for (let y = -rad; y <= rad; y++) {
      for (let x = -rad; x <= rad; x++) {
        if (x * x + y * y <= r2) set(cx + x, cy + y, r, g, b);
      }
    }
  };

  const fillEllipse = (cx, cy, rx, ry, r, g, b) => {
    for (let y = -ry; y <= ry; y++) {
      for (let x = -rx; x <= rx; x++) {
        if ((x * x) / (rx * rx) + (y * y) / (ry * ry) <= 1) set(cx + x, cy + y, r, g, b);
      }
    }
  };

  const thickLine = (x0, y0, x1, y1, t, r, g, b) => {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const steps = Math.max(Math.abs(dx), Math.abs(dy), 1);
    for (let i = 0; i <= steps; i++) {
      const x = Math.round(x0 + (dx * i) / steps);
      const y = Math.round(y0 + (dy * i) / steps);
      fillCircle(x, y, t, r, g, b);
    }
  };

  // Shell (yellow crescent-ish)
  fillEllipse(80, 78, 62, 38, 255, 200, 40);
  fillEllipse(80, 92, 54, 28, 255, 255, 255); // bite the bottom → open taco

  // Meat
  fillEllipse(80, 70, 48, 14, 150, 75, 30);

  // Lettuce zigzags (thick green)
  for (let i = 0; i < 7; i++) {
    const x = 40 + i * 12;
    thickLine(x, 58, x + 6, 50, 2, 40, 170, 50);
    thickLine(x + 6, 50, x + 12, 58, 2, 40, 170, 50);
  }

  // Tomato chunks
  fillCircle(52, 66, 4, 220, 40, 40);
  fillCircle(78, 62, 5, 220, 40, 40);
  fillCircle(104, 66, 4, 220, 40, 40);

  // Cheese drips
  thickLine(60, 72, 58, 88, 2, 255, 220, 60);
  thickLine(90, 72, 94, 90, 2, 255, 220, 60);

  // Outline shell (black, thick)
  for (let a = Math.PI; a <= 2 * Math.PI; a += 0.02) {
    const x = Math.round(80 + Math.cos(a) * 62);
    const y = Math.round(78 + Math.sin(a) * 38);
    fillCircle(x, y, 2, 0, 0, 0);
  }

  // Tiny smile on shell
  thickLine(68, 86, 80, 90, 2, 0, 0, 0);
  thickLine(80, 90, 92, 86, 2, 0, 0, 0);

  return px;
}

function encodeRgb565(px) {
  const out = new ArrayBuffer(11 + TARGET_W * TARGET_H * 2);
  const u8 = new Uint8Array(out);
  const view = new DataView(out);
  for (let i = 0; i < MAGIC.length; i++) u8[i] = MAGIC.charCodeAt(i);
  u8[6] = 0;
  view.setUint16(7, TARGET_W, true);
  view.setUint16(9, TARGET_H, true);
  let o = 11;
  for (let i = 0; i < TARGET_W * TARGET_H; i++) {
    const p = i * 3;
    view.setUint16(o, rgb888To565(px[p], px[p + 1], px[p + 2]), true);
    o += 2;
  }
  return out;
}

/* Minimal PNG encoder (RGB8) — mirrors Worker helper */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u32be(n) {
  return Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type);
  const body = Buffer.concat([typeBytes, data]);
  const crc = u32be(crc32(body));
  return Buffer.concat([u32be(data.length), body, crc]);
}

async function deflateZlib(bytes) {
  const { deflateSync } = await import("node:zlib");
  return deflateSync(bytes);
}

async function rgbToPng(px) {
  const raw = Buffer.alloc((TARGET_W * 3 + 1) * TARGET_H);
  let o = 0;
  for (let y = 0; y < TARGET_H; y++) {
    raw[o++] = 0;
    for (let x = 0; x < TARGET_W; x++) {
      const i = (y * TARGET_W + x) * 3;
      raw[o++] = px[i];
      raw[o++] = px[i + 1];
      raw[o++] = px[i + 2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(TARGET_W, 0);
  ihdr.writeUInt32BE(TARGET_H, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const compressed = await deflateZlib(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function main() {
  const px = makePixels();
  const rgb565 = encodeRgb565(px);
  const png = await rgbToPng(px);

  const form = new FormData();
  form.append("file", new Blob([rgb565], { type: "application/octet-stream" }), "taco.rgb565");
  form.append("preview", new Blob([png], { type: "image/png" }), "taco.png");
  form.append("name", NAME);

  const res = await fetch(`${API_BASE}/api/upload`, {
    method: "POST",
    headers: { "X-Drawing-Name": NAME },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("Seed upload failed:", res.status, data);
    process.exit(1);
  }
  console.log("Seeded default taco:", data.id || data);
  console.log(`Preview: ${API_BASE}${data.previewUrl || ""}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
