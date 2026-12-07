/**
 * Desktop Buddy API — Cloudflare Worker + R2
 *
 * Auth model:
 * - Upload + public gallery are open (intentional).
 * - Device read: Authorization Bearer DEVICE_TOKEN + X-Device-Id matching DEVICE_ID.
 */

const CORS_HEADERS_BASE = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Device-Id, X-Drawing-Name",
};

const PAGES_ORIGIN = "https://tessavana.github.io";

function corsHeaders(env) {
  const origin = env.ALLOWED_ORIGIN || PAGES_ORIGIN;
  return {
    ...CORS_HEADERS_BASE,
    "Access-Control-Allow-Origin": origin,
  };
}

function json(env, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(env),
    },
  });
}

function unauthorized(env, msg = "Unauthorized") {
  return json(env, { error: msg }, 401);
}

function notFound(env) {
  return json(env, { error: "Not found" }, 404);
}

function devicePrefix(deviceId) {
  return `devices/${deviceId}/`;
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const aa = enc.encode(a);
  const bb = enc.encode(b);
  if (aa.length !== bb.length) return false;
  let out = 0;
  for (let i = 0; i < aa.length; i++) out |= aa[i] ^ bb[i];
  return out === 0;
}

function requireDevice(request, env, deviceId) {
  if (deviceId !== env.DEVICE_ID) return false;
  const auth = request.headers.get("Authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  const token = m ? m[1].trim() : "";
  const hdrId = request.headers.get("X-Device-Id") || "";
  return timingSafeEqual(token, env.DEVICE_TOKEN || "") && timingSafeEqual(hdrId, env.DEVICE_ID);
}

function sanitizeName(raw) {
  if (!raw || typeof raw !== "string") return "";
  return raw.trim().slice(0, 40).replace(/[^\w\s.'\-]/gu, "").trim();
}

/**
 * DBUDY1 layout (must match web encode + firmware):
 *   [0..5]  "DBUDY1"
 *   [6]     pad / NUL
 *   [7..8]  width  uint16 LE
 *   [9..10] height uint16 LE
 *   [11..]  RGB565 pixels, length === w * h * 2
 * Accepts any w,h in 1..160 (portrait 128×160 or landscape 160×128).
 */
function rgb565Info(buf) {
  if (!buf || buf.byteLength < 11) {
    return { ok: false, reason: "too short", byteLength: buf ? buf.byteLength : 0 };
  }
  const u8 = new Uint8Array(buf);
  const magic = String.fromCharCode(...u8.slice(0, 6));
  if (magic !== "DBUDY1") {
    return { ok: false, reason: "bad magic", magic, byteLength: buf.byteLength };
  }
  const view = new DataView(buf);
  const w = view.getUint16(7, true);
  const h = view.getUint16(9, true);
  const expected = 11 + w * h * 2;
  if (w === 0 || h === 0 || w > 160 || h > 160) {
    return { ok: false, reason: "dims out of range", w, h, byteLength: buf.byteLength, expected };
  }
  if (buf.byteLength !== expected) {
    return { ok: false, reason: "length mismatch", w, h, byteLength: buf.byteLength, expected };
  }
  return { ok: true, w, h, byteLength: buf.byteLength, expected };
}

function isValidRgb565(buf) {
  return rgb565Info(buf).ok;
}

function isPng(buf) {
  if (!buf || buf.byteLength < 8) return false;
  const u8 = new Uint8Array(buf);
  return (
    u8[0] === 0x89 &&
    u8[1] === 0x50 &&
    u8[2] === 0x4e &&
    u8[3] === 0x47 &&
    u8[4] === 0x0d &&
    u8[5] === 0x0a &&
    u8[6] === 0x1a &&
    u8[7] === 0x0a
  );
}

/* --- Minimal PNG encoder (RGB8) for rgb565 backfill --- */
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
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}

function pngChunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const len = u32be(data.length);
  const body = new Uint8Array(typeBytes.length + data.length);
  body.set(typeBytes, 0);
  body.set(data, typeBytes.length);
  const crc = u32be(crc32(body));
  const out = new Uint8Array(4 + body.length + 4);
  out.set(len, 0);
  out.set(body, 4);
  out.set(crc, 4 + body.length);
  return out;
}

async function deflateZlib(bytes) {
  const cs = new CompressionStream("deflate");
  const stream = new Blob([bytes]).stream().pipeThrough(cs);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function rgb565ToPng(buf) {
  if (!isValidRgb565(buf)) return null;
  const view = new DataView(buf);
  const w = view.getUint16(7, true);
  const h = view.getUint16(9, true);
  const raw = new Uint8Array((w * 3 + 1) * h);
  let o = 0;
  let p = 11;
  for (let y = 0; y < h; y++) {
    raw[o++] = 0; // filter None
    for (let x = 0; x < w; x++) {
      const c = view.getUint16(p, true);
      p += 2;
      raw[o++] = Math.round((((c >> 11) & 0x1f) * 255) / 31);
      raw[o++] = Math.round((((c >> 5) & 0x3f) * 255) / 63);
      raw[o++] = Math.round(((c & 0x1f) * 255) / 31);
    }
  }

  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(w), 0);
  ihdr.set(u32be(h), 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = await deflateZlib(raw);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", compressed), pngChunk("IEND", new Uint8Array(0))];
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

async function listDeviceRgb565(env, deviceId) {
  const prefix = devicePrefix(deviceId);
  const listed = await env.DRAWINGS.list({
    prefix,
    include: ["customMetadata", "httpMetadata"],
  });
  return (listed.objects || []).filter((o) => o.key.endsWith(".rgb565"));
}

async function listDrawingsForDevice(env, deviceId) {
  const prefix = devicePrefix(deviceId);
  const objects = await listDeviceRgb565(env, deviceId);
  return objects
    .map((o) => {
      const id = o.key.slice(prefix.length).replace(/\.rgb565$/, "");
      return {
        id,
        size: o.size,
        uploaded: o.uploaded,
        name: o.customMetadata?.name || "",
      };
    })
    .sort((a, b) => new Date(a.uploaded) - new Date(b.uploaded));
}

async function pruneOld(env, deviceId, keep) {
  const drawings = await listDrawingsForDevice(env, deviceId);
  const max = Number(keep || env.MAX_DRAWINGS || 1000);
  if (drawings.length <= max) return;
  const toDelete = drawings.slice(0, drawings.length - max);
  const prefix = devicePrefix(deviceId);
  await Promise.all(
    toDelete.flatMap((d) => [
      env.DRAWINGS.delete(`${prefix}${d.id}.rgb565`),
      env.DRAWINGS.delete(`${prefix}${d.id}.preview.png`),
    ])
  );
}

/** Delete every rgb565 + preview for a device (gallery wipe). */
async function wipeDeviceDrawings(env, deviceId) {
  const prefix = devicePrefix(deviceId);
  let deleted = 0;
  let cursor;
  do {
    const listed = await env.DRAWINGS.list({ prefix, cursor, limit: 1000 });
    const objects = listed.objects || [];
    if (objects.length) {
      await Promise.all(objects.map((o) => env.DRAWINGS.delete(o.key)));
      deleted += objects.length;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return deleted;
}

async function getOrSynthesizePreview(env, deviceId, id) {
  const prefix = devicePrefix(deviceId);
  const pngKey = `${prefix}${id}.preview.png`;
  const existing = await env.DRAWINGS.get(pngKey);
  if (existing) return { body: existing.body, synthesized: false };

  const rgb = await env.DRAWINGS.get(`${prefix}${id}.rgb565`);
  if (!rgb) return null;
  const bytes = await rgb.arrayBuffer();
  const png = await rgb565ToPng(bytes);
  if (!png) return null;

  // Cache for next time (best-effort)
  try {
    await env.DRAWINGS.put(pngKey, png, {
      httpMetadata: { contentType: "image/png" },
      customMetadata: rgb.customMetadata || {},
    });
  } catch (_) {
    /* ignore cache write failures */
  }
  return { body: png, synthesized: true };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      return json(env, { ok: true, service: "desktop-buddy-api" });
    }

    // Public gallery list
    if (url.pathname === "/api/drawings" && request.method === "GET") {
      const deviceId = env.DEVICE_ID;
      const drawings = await listDrawingsForDevice(env, deviceId);
      const items = drawings
        .slice()
        .reverse()
        .map((d) => ({
          id: d.id,
          name: d.name || "untitled",
          uploaded: d.uploaded,
          previewUrl: `/api/drawings/${encodeURIComponent(d.id)}/preview`,
        }));
      return json(env, { deviceId, drawings: items });
    }

    // Public preview PNG (stored or synthesized from rgb565)
    const previewMatch = url.pathname.match(/^\/api\/drawings\/([^/]+)\/preview\/?$/);
    if (previewMatch && request.method === "GET") {
      const deviceId = env.DEVICE_ID;
      const id = decodeURIComponent(previewMatch[1]);
      if (!/^[a-z0-9-]+$/i.test(id)) return notFound(env);
      const preview = await getOrSynthesizePreview(env, deviceId, id);
      if (!preview) return notFound(env);
      const headers = new Headers(corsHeaders(env));
      headers.set("Content-Type", "image/png");
      headers.set("Cache-Control", preview.synthesized ? "public, max-age=60" : "public, max-age=300");
      return new Response(preview.body, { status: 200, headers });
    }

    // Upload: multipart preferred (rgb565 + optional PNG preview)
    if (url.pathname === "/api/upload" && request.method === "POST") {
      const deviceId = env.DEVICE_ID;
      const ct = request.headers.get("Content-Type") || "";
      let bytes;
      let previewBytes = null;
      let name = sanitizeName(request.headers.get("X-Drawing-Name") || "");

      if (ct.includes("multipart/form-data")) {
        const form = await request.formData();
        const file = form.get("file") || form.get("drawing");
        if (!file || typeof file.arrayBuffer !== "function") {
          return json(env, { error: "Missing file" }, 400);
        }
        bytes = await file.arrayBuffer();
        const formName = form.get("name") || form.get("drawingName");
        if (formName) name = sanitizeName(String(formName));
        const preview = form.get("preview");
        if (preview && typeof preview.arrayBuffer === "function") {
          previewBytes = await preview.arrayBuffer();
        }
      } else {
        bytes = await request.arrayBuffer();
      }

      const check = rgb565Info(bytes);
      if (!check.ok) {
        return json(
          env,
          {
            error: "Invalid rgb565 payload",
            detail: check,
          },
          400
        );
      }
      if (previewBytes && !isPng(previewBytes)) {
        // If client sent a bad preview, synthesize instead of failing the upload
        previewBytes = null;
      }
      if (previewBytes && previewBytes.byteLength > 400_000) {
        previewBytes = null;
      }
      if (!previewBytes) {
        previewBytes = await rgb565ToPng(bytes);
      }

      const id = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
      const prefix = devicePrefix(deviceId);
      const customMetadata = {};
      if (name) customMetadata.name = name;

      await env.DRAWINGS.put(`${prefix}${id}.rgb565`, bytes, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata,
      });

      if (previewBytes) {
        await env.DRAWINGS.put(`${prefix}${id}.preview.png`, previewBytes, {
          httpMetadata: { contentType: "image/png" },
          customMetadata,
        });
      }

      await pruneOld(env, deviceId, env.MAX_DRAWINGS);
      return json(env, {
        ok: true,
        id,
        deviceId,
        name: name || undefined,
        previewUrl: `/api/drawings/${encodeURIComponent(id)}/preview`,
      });
    }

    // Wipe all drawings for the device (auth). Used to clear legacy formats.
    // DELETE /api/drawings  OR  DELETE /api/devices/:id/drawings
    if (url.pathname === "/api/drawings" && request.method === "DELETE") {
      const deviceId = env.DEVICE_ID;
      if (!requireDevice(request, env, deviceId)) return unauthorized(env);
      const deleted = await wipeDeviceDrawings(env, deviceId);
      return json(env, { ok: true, deviceId, deleted });
    }

    // Device list (auth) + wipe (auth DELETE)
    const listMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/drawings\/?$/);
    if (listMatch && request.method === "GET") {
      const deviceId = decodeURIComponent(listMatch[1]);
      if (!requireDevice(request, env, deviceId)) return unauthorized(env);
      const drawings = await listDrawingsForDevice(env, deviceId);
      return json(env, { deviceId, drawings });
    }
    if (listMatch && request.method === "DELETE") {
      const deviceId = decodeURIComponent(listMatch[1]);
      if (!requireDevice(request, env, deviceId)) return unauthorized(env);
      const deleted = await wipeDeviceDrawings(env, deviceId);
      return json(env, { ok: true, deviceId, deleted });
    }

    // Device download (auth)
    const getMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/drawings\/([^/]+)\/?$/);
    if (getMatch && request.method === "GET") {
      const deviceId = decodeURIComponent(getMatch[1]);
      const id = decodeURIComponent(getMatch[2]);
      if (!requireDevice(request, env, deviceId)) return unauthorized(env);
      if (!/^[a-z0-9-]+$/i.test(id)) return notFound(env);
      const key = `${devicePrefix(deviceId)}${id}.rgb565`;
      const obj = await env.DRAWINGS.get(key);
      if (!obj) return notFound(env);
      const headers = new Headers(corsHeaders(env));
      headers.set("Content-Type", "application/octet-stream");
      headers.set("Cache-Control", "private, max-age=60");
      if (obj.customMetadata?.name) {
        headers.set("X-Drawing-Name", obj.customMetadata.name);
      }
      // Help clients bound reads
      if (typeof obj.size === "number") {
        headers.set("Content-Length", String(obj.size));
      }
      return new Response(obj.body, { status: 200, headers });
    }

    return json(env, { error: "Not found" }, 404);
  },
};
