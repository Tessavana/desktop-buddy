/**
 * Desktop Buddy API — Cloudflare Worker + R2
 *
 * Auth model:
 * - Upload is open (intentional): anyone with the Pages URL can POST a drawing.
 * - Device read: Authorization Bearer DEVICE_TOKEN + X-Device-Id matching DEVICE_ID.
 * Drawings are private in R2 (not public URLs). Kids never need a GitHub account.
 */

const CORS_HEADERS_BASE = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Device-Id, X-Drawing-Name",
};

function corsHeaders(env) {
  // Default to the GitHub Pages origin. Override with secret ALLOWED_ORIGIN if needed.
  const origin = env.ALLOWED_ORIGIN || "https://tessavana.github.io";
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

async function listDrawings(env, deviceId) {
  const prefix = devicePrefix(deviceId);
  const listed = await env.DRAWINGS.list({ prefix });
  const drawings = (listed.objects || [])
    .filter((o) => o.key.endsWith(".rgb565"))
    .map((o) => {
      const id = o.key.slice(prefix.length).replace(/\.rgb565$/, "");
      return {
        id,
        size: o.size,
        uploaded: o.uploaded,
      };
    })
    .sort((a, b) => new Date(a.uploaded) - new Date(b.uploaded));
  return drawings;
}

async function pruneOld(env, deviceId, keep) {
  const drawings = await listDrawings(env, deviceId);
  const max = Number(keep || env.MAX_DRAWINGS || 50);
  if (drawings.length <= max) return;
  const toDelete = drawings.slice(0, drawings.length - max);
  await Promise.all(
    toDelete.map((d) => env.DRAWINGS.delete(`${devicePrefix(deviceId)}${d.id}.rgb565`))
  );
}

function isValidRgb565(buf) {
  if (!buf || buf.byteLength < 12) return false;
  const u8 = new Uint8Array(buf);
  const magic = String.fromCharCode(...u8.slice(0, 6));
  if (magic !== "DBUDY1") return false;
  const view = new DataView(buf);
  const w = view.getUint16(7, true);
  const h = view.getUint16(9, true);
  if (w === 0 || h === 0 || w > 128 || h > 160) return false;
  const expected = 11 + w * h * 2;
  return buf.byteLength === expected;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    // Health
    if (url.pathname === "/api/health" && request.method === "GET") {
      return json(env, { ok: true, service: "desktop-buddy-api" });
    }

    // Upload (open — no family code; still validates RGB565 payload)
    if (url.pathname === "/api/upload" && request.method === "POST") {
      const deviceId = env.DEVICE_ID;
      const ct = request.headers.get("Content-Type") || "";
      let bytes;
      let name = sanitizeName(request.headers.get("X-Drawing-Name") || "");

      if (ct.includes("multipart/form-data")) {
        const form = await request.formData();
        const file = form.get("file");
        if (!file || typeof file.arrayBuffer !== "function") {
          return json(env, { error: "Missing file" }, 400);
        }
        bytes = await file.arrayBuffer();
        const formName = form.get("name") || form.get("drawingName");
        if (formName) name = sanitizeName(String(formName));
      } else {
        bytes = await request.arrayBuffer();
      }

      if (!isValidRgb565(bytes)) {
        return json(env, { error: "Invalid rgb565 payload" }, 400);
      }

      const id = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
      const key = `${devicePrefix(deviceId)}${id}.rgb565`;
      const customMetadata = {};
      if (name) customMetadata.name = name;
      await env.DRAWINGS.put(key, bytes, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata,
      });
      await pruneOld(env, deviceId, env.MAX_DRAWINGS);
      return json(env, { ok: true, id, deviceId, name: name || undefined });
    }

    // Device list
    const listMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/drawings\/?$/);
    if (listMatch && request.method === "GET") {
      const deviceId = decodeURIComponent(listMatch[1]);
      if (!requireDevice(request, env, deviceId)) return unauthorized(env);
      const drawings = await listDrawings(env, deviceId);
      return json(env, { deviceId, drawings });
    }

    // Device download
    const getMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/drawings\/([^/]+)\/?$/);
    if (getMatch && request.method === "GET") {
      const deviceId = decodeURIComponent(getMatch[1]);
      const id = decodeURIComponent(getMatch[2]);
      if (!requireDevice(request, env, deviceId)) return unauthorized(env);
      const key = `${devicePrefix(deviceId)}${id}.rgb565`;
      const obj = await env.DRAWINGS.get(key);
      if (!obj) return notFound(env);
      const headers = new Headers(corsHeaders(env));
      headers.set("Content-Type", "application/octet-stream");
      headers.set("Cache-Control", "private, max-age=60");
      if (obj.customMetadata?.name) {
        headers.set("X-Drawing-Name", obj.customMetadata.name);
      }
      return new Response(obj.body, { status: 200, headers });
    }

    return json(env, { error: "Not found" }, 404);
  },
};
