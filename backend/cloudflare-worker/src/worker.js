/**
 * Desktop Buddy API — Cloudflare Worker + R2
 *
 * Auth model:
 * - Upload + public gallery are open (intentional).
 * - Device read: Authorization Bearer DEVICE_TOKEN + X-Device-Id matching DEVICE_ID.
 */

const CORS_HEADERS_BASE = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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
  const max = Number(keep || env.MAX_DRAWINGS || 50);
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

    // Public preview PNG
    const previewMatch = url.pathname.match(/^\/api\/drawings\/([^/]+)\/preview\/?$/);
    if (previewMatch && request.method === "GET") {
      const deviceId = env.DEVICE_ID;
      const id = decodeURIComponent(previewMatch[1]);
      if (!/^[a-z0-9-]+$/i.test(id)) return notFound(env);
      const key = `${devicePrefix(deviceId)}${id}.preview.png`;
      const obj = await env.DRAWINGS.get(key);
      if (!obj) return notFound(env);
      const headers = new Headers(corsHeaders(env));
      headers.set("Content-Type", "image/png");
      headers.set("Cache-Control", "public, max-age=300");
      return new Response(obj.body, { status: 200, headers });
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

      if (!isValidRgb565(bytes)) {
        return json(env, { error: "Invalid rgb565 payload" }, 400);
      }
      if (previewBytes && !isPng(previewBytes)) {
        return json(env, { error: "Preview must be PNG" }, 400);
      }
      if (previewBytes && previewBytes.byteLength > 400_000) {
        return json(env, { error: "Preview too large" }, 400);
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
        previewUrl: previewBytes
          ? `/api/drawings/${encodeURIComponent(id)}/preview`
          : undefined,
      });
    }

    // Device list (auth)
    const listMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/drawings\/?$/);
    if (listMatch && request.method === "GET") {
      const deviceId = decodeURIComponent(listMatch[1]);
      if (!requireDevice(request, env, deviceId)) return unauthorized(env);
      const drawings = await listDrawingsForDevice(env, deviceId);
      return json(env, { deviceId, drawings });
    }

    // Device download (auth)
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
