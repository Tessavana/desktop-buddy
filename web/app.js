const TARGET_W = 128;
const TARGET_H = 160;
const MAGIC = "DBUDY1";

const els = {
  uploadCode: document.getElementById("uploadCode"),
  apiBase: document.getElementById("apiBase"),
  file: document.getElementById("file"),
  drop: document.getElementById("drop"),
  dropLabel: document.getElementById("dropLabel"),
  preview: document.getElementById("preview"),
  send: document.getElementById("send"),
  status: document.getElementById("status"),
};

let payload = null;

function setStatus(text, kind = "") {
  els.status.textContent = text;
  els.status.className = kind;
}

function loadSettings() {
  els.uploadCode.value = localStorage.getItem("db_upload_code") || "";
  els.apiBase.value = localStorage.getItem("db_api_base") || "";
}

function saveSettings() {
  localStorage.setItem("db_upload_code", els.uploadCode.value.trim());
  localStorage.setItem("db_api_base", els.apiBase.value.trim().replace(/\/$/, ""));
}

function fitContain(srcW, srcH, maxW, maxH) {
  const scale = Math.min(maxW / srcW, maxH / srcH);
  return {
    w: Math.max(1, Math.round(srcW * scale)),
    h: Math.max(1, Math.round(srcH * scale)),
  };
}

function rgb888To565(r, g, b) {
  return ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3);
}

/**
 * Pack: magic(7 incl NUL-ish padding) + w:u16le + h:u16le + pixels RGB565 LE
 * Layout matches firmware DRAWING_MAGIC "DBUDY1" + 1 pad byte.
 */
function encodeRgb565(imageData, w, h) {
  const pixels = imageData.data;
  const out = new ArrayBuffer(11 + w * h * 2);
  const u8 = new Uint8Array(out);
  const view = new DataView(out);
  for (let i = 0; i < MAGIC.length; i++) u8[i] = MAGIC.charCodeAt(i);
  u8[6] = 0;
  view.setUint16(7, w, true);
  view.setUint16(9, h, true);
  let o = 11;
  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    const c = rgb888To565(pixels[p], pixels[p + 1], pixels[p + 2]);
    view.setUint16(o, c, true);
    o += 2;
  }
  return out;
}

async function processFile(file) {
  setStatus("Preparing image…");
  const bitmap = await createImageBitmap(file);
  const { w, h } = fitContain(bitmap.width, bitmap.height, TARGET_W, TARGET_H);

  const off = document.createElement("canvas");
  off.width = w;
  off.height = h;
  const ctx = off.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  const imageData = ctx.getImageData(0, 0, w, h);
  payload = encodeRgb565(imageData, w, h);

  const pctx = els.preview.getContext("2d");
  pctx.fillStyle = "#000";
  pctx.fillRect(0, 0, TARGET_W, TARGET_H);
  const x = Math.floor((TARGET_W - w) / 2);
  const y = Math.floor((TARGET_H - h) / 2);
  pctx.drawImage(off, x, y);

  els.dropLabel.textContent = file.name || "Image ready";
  els.send.disabled = false;
  setStatus(`Ready (${w}×${h}, ${(payload.byteLength / 1024).toFixed(1)} KB)`);
}

els.drop.addEventListener("click", () => els.file.click());
els.file.addEventListener("change", async () => {
  const file = els.file.files?.[0];
  if (!file) return;
  try {
    await processFile(file);
  } catch (err) {
    console.error(err);
    setStatus("Could not read that image.", "error");
    els.send.disabled = true;
    payload = null;
  }
});

els.send.addEventListener("click", async () => {
  saveSettings();
  const code = els.uploadCode.value.trim();
  const base = els.apiBase.value.trim().replace(/\/$/, "");
  if (!code || !base) {
    setStatus("Enter upload code and API URL.", "error");
    return;
  }
  if (!payload) {
    setStatus("Choose an image first.", "error");
    return;
  }

  els.send.disabled = true;
  setStatus("Uploading…");
  try {
    const res = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Upload-Code": code,
      },
      body: payload,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    setStatus(`Sent! id ${data.id}`, "ok");
  } catch (err) {
    console.error(err);
    setStatus(err.message || "Upload failed", "error");
  } finally {
    els.send.disabled = !payload;
  }
});

["change", "blur"].forEach((ev) => {
  els.uploadCode.addEventListener(ev, saveSettings);
  els.apiBase.addEventListener(ev, saveSettings);
});

loadSettings();
