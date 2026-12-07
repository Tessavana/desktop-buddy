const TARGET_W = 160;
const TARGET_H = 128;
const MAGIC = "DBUDY1";
const DEFAULT_API_BASE = "https://desktop-buddy-api.taco-buddy.workers.dev";
/** Exact TFT pixels — no huge desktop canvas that collapses on Send. */
const CANVAS_SCALE = 1;
/** On-screen zoom inside JS Paint (CSS pixels per canvas pixel). */
const DISPLAY_MAG = 3;

const MODES = {
  psst: {
    id: "psst",
    title: "Taco’s Paint — Psst…",
    label: "Psst, Taco…",
    /** Paste as movable/deletable selection after blank open. */
    pasteStickers: [
      { file: "assets/stickers/coffee.png", maxSide: 56, x: 18, y: 36 },
      { file: "assets/templates/note-card.png", maxSide: 96, x: 52, y: 78 },
    ],
  },
  thanks: {
    id: "thanks",
    title: "Taco’s Paint — Appreciation",
    label: "A little appreciation",
    pasteStickers: [
      { file: "assets/stickers/star.png", maxSide: 56, x: 18, y: 20 },
      { file: "assets/stickers/thanks-taco.png", maxSide: 56, x: 96, y: 18 },
      { file: "assets/templates/note-card.png", maxSide: 96, x: 32, y: 78 },
    ],
  },
  tree: {
    id: "tree",
    title: "Taco’s Paint — Christmas Card",
    label: "Decorate Taco’s tree",
    /** Full-canvas B&W line art (colourable); presents already in template. */
    openTemplate: "assets/templates/christmas-card.png",
  },
  artist: {
    id: "artist",
    title: "Taco’s Paint — Free draw",
    label: "I’m an artist",
    pasteStickers: [],
  },
  /** Own top-level mode — blank canvas + portrait stamp picker (not under Artist). */
  portraits: {
    id: "portraits",
    title: "Taco’s Paint — Portraits",
    label: "Portraits",
    pasteStickers: [],
    openPortraits: true,
  },
};

const CLIP_ART = [
  { name: "Coffee", file: "assets/stickers/coffee.png", picker: "assets/stickers/coffee@2x.png" },
  { name: "Heart", file: "assets/stickers/heart.png", picker: "assets/stickers/heart@2x.png" },
  { name: "Star", file: "assets/stickers/star.png", picker: "assets/stickers/star@2x.png" },
  { name: "Ping Pong", file: "assets/stickers/ping-pong.png", picker: "assets/stickers/ping-pong@2x.png" },
];

const drawerName = document.getElementById("drawerName");
const sendBtn = document.getElementById("send");
const clearBtn = document.getElementById("clearCanvas");
const undoBtn = document.getElementById("undoBtn");
const statusEl = document.getElementById("status");
const libraryGrid = document.getElementById("libraryGrid");
const libraryEmpty = document.getElementById("libraryEmpty");
const libraryStatus = document.getElementById("libraryStatus");
const refreshLibraryBtn = document.getElementById("refreshLibrary");
const previewDialog = document.getElementById("previewDialog");
const previewImg = document.getElementById("previewImg");
const previewCaption = document.getElementById("previewCaption");
const paintFrame = document.getElementById("jspaint");
const paintShell = document.querySelector(".paint-shell");
const paintTitle = document.getElementById("paintTitle");
const namePortrait = document.getElementById("namePortrait");
const portraitsBtn = document.getElementById("portraitsBtn");
const portraitsDialog = document.getElementById("portraitsDialog");
const stickersDialog = document.getElementById("stickersDialog");
const portraitsGrid = document.getElementById("portraitsGrid");
const stickersGrid = document.getElementById("stickersGrid");
const portraitsClose = document.getElementById("portraitsClose");
const stickersClose = document.getElementById("stickersClose");
const portraitsDone = document.getElementById("portraitsDone");
const stickersDone = document.getElementById("stickersDone");
const clearStickersBtn = document.getElementById("clearStickersBtn");
const clipGrid = document.getElementById("clipGrid");
const deskPreview = document.getElementById("deskPreview");
const modeButtons = Array.from(document.querySelectorAll(".mode-btn[data-mode]"));

/** @type {{ portraits: any[], stickers: any[], nameToSlug: Record<string,string> } | null} */
let assetManifest = null;
/** Canvas snapshot before sticker stamps (for Clear stickers). */
let preStickerSnapshot = null;
let lastMatchedPortraitSlug = "";
let namePortraitStampSlug = "";
/** @type {keyof typeof MODES} */
let currentMode = "artist";
let paintReady = false;
let deskPreviewTimer = 0;

function apiBase() {
  const raw =
    (typeof window !== "undefined" && typeof window.API_BASE === "string" && window.API_BASE) ||
    DEFAULT_API_BASE;
  return String(raw).trim().replace(/\/$/, "");
}

function setAppStatus(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = kind;
}

function paintWindow() {
  try {
    return paintFrame.contentWindow;
  } catch (_) {
    return null;
  }
}

function paintDocument() {
  try {
    return paintFrame.contentDocument;
  } catch (_) {
    return null;
  }
}

function getMainCanvas() {
  const doc = paintDocument();
  if (!doc) return null;
  return doc.querySelector(".main-canvas");
}

function focusPaint() {
  try {
    paintFrame.focus();
    paintWindow()?.focus?.();
    const canvas = getMainCanvas();
    canvas?.focus?.();
  } catch (_) {
    /* ignore */
  }
}

function waitForPaintReady(timeoutMs = 45000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const win = paintWindow();
      const canvas = getMainCanvas();
      if (win && win.systemHooks && canvas && canvas.width > 0) {
        resolve({ win, canvas });
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error("Paint took too long to load. Refresh and try again."));
        return;
      }
      requestAnimationFrame(tick);
    };
    tick();
  });
}

function rgb888To565(r, g, b) {
  return ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3);
}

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

/**
 * Downscale with nearest-neighbor, then thicken dark ink so 1px strokes on a 2×
 * canvas still land as visible pixels on the 160×128 ST7735.
 */
function downsampleInkPreserving(sourceCanvas, destW, destH) {
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;
  const srcCtx = sourceCanvas.getContext("2d", { willReadFrequently: true });
  const src = srcCtx.getImageData(0, 0, srcW, srcH).data;

  const dest = document.createElement("canvas");
  dest.width = destW;
  dest.height = destH;
  const dctx = dest.getContext("2d", { willReadFrequently: true });
  const out = dctx.createImageData(destW, destH);
  const dst = out.data;

  const blockW = srcW / destW;
  const blockH = srcH / destH;

  for (let y = 0; y < destH; y++) {
    const y0 = Math.floor(y * blockH);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * blockH));
    for (let x = 0; x < destW; x++) {
      const x0 = Math.floor(x * blockW);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * blockW));

      const cx = Math.min(srcW - 1, Math.floor(x0 + (x1 - x0) / 2));
      const cy = Math.min(srcH - 1, Math.floor(y0 + (y1 - y0) / 2));
      const ci = (cy * srcW + cx) * 4;
      let r = src[ci];
      let g = src[ci + 1];
      let b = src[ci + 2];

      let darkest = 255 * 3;
      let inkR = r;
      let inkG = g;
      let inkB = b;
      let foundInk = false;
      for (let sy = y0; sy < y1 && sy < srcH; sy++) {
        for (let sx = x0; sx < x1 && sx < srcW; sx++) {
          const i = (sy * srcW + sx) * 4;
          const lum = src[i] + src[i + 1] + src[i + 2];
          if (lum < 220 * 3 && lum < darkest) {
            darkest = lum;
            inkR = src[i];
            inkG = src[i + 1];
            inkB = src[i + 2];
            foundInk = true;
          }
        }
      }
      if (foundInk) {
        r = inkR;
        g = inkG;
        b = inkB;
      }

      const o = (y * destW + x) * 4;
      dst[o] = r;
      dst[o + 1] = g;
      dst[o + 2] = b;
      dst[o + 3] = 255;
    }
  }

  dctx.putImageData(out, 0, 0);
  return dest;
}

function buildPayloadCanvases(sourceCanvas) {
  const w = TARGET_W;
  const h = TARGET_H;
  let stage = sourceCanvas;

  const aspectOk =
    sourceCanvas.width * TARGET_H === sourceCanvas.height * TARGET_W ||
    Math.abs(sourceCanvas.width / sourceCanvas.height - TARGET_W / TARGET_H) < 0.001;

  if (sourceCanvas.width === w && sourceCanvas.height === h) {
    stage = sourceCanvas;
  } else if (aspectOk && sourceCanvas.width >= w && sourceCanvas.height >= h) {
    stage = downsampleInkPreserving(sourceCanvas, w, h);
  } else {
    const scale = Math.min(w / sourceCanvas.width, h / sourceCanvas.height);
    const dw = Math.max(1, Math.round(sourceCanvas.width * scale));
    const dh = Math.max(1, Math.round(sourceCanvas.height * scale));
    const x0 = Math.floor((w - dw) / 2);
    const y0 = Math.floor((h - dh) / 2);
    const box = document.createElement("canvas");
    box.width = w;
    box.height = h;
    const bctx = box.getContext("2d", { willReadFrequently: true });
    bctx.fillStyle = "#ffffff";
    bctx.fillRect(0, 0, w, h);
    bctx.imageSmoothingEnabled = false;
    bctx.drawImage(sourceCanvas, 0, 0, sourceCanvas.width, sourceCanvas.height, x0, y0, dw, dh);
    stage = box;
  }

  const sctx = stage.getContext("2d", { willReadFrequently: true });
  const imageData = sctx.getImageData(0, 0, w, h);
  const payload = encodeRgb565(imageData, w, h);

  if (!(payload instanceof ArrayBuffer) || payload.byteLength !== 11 + w * h * 2) {
    throw new Error("rgb565 encode size mismatch");
  }
  const check = new DataView(payload);
  if (
    String.fromCharCode(...new Uint8Array(payload).slice(0, 6)) !== MAGIC ||
    check.getUint16(7, true) !== w ||
    check.getUint16(9, true) !== h
  ) {
    throw new Error("rgb565 encode header mismatch");
  }
  return { payload, previewCanvas: stage, w, h };
}

function canvasToPngBlob(sourceCanvas) {
  return new Promise((resolve, reject) => {
    if (sourceCanvas.toBlob) {
      sourceCanvas.toBlob((blob) => {
        if (blob) {
          resolve(blob);
          return;
        }
        try {
          const dataUrl = sourceCanvas.toDataURL("image/png");
          fetch(dataUrl).then((r) => r.blob()).then(resolve).catch(reject);
        } catch (err) {
          reject(err);
        }
      }, "image/png");
      return;
    }
    try {
      const dataUrl = sourceCanvas.toDataURL("image/png");
      fetch(dataUrl).then((r) => r.blob()).then(resolve).catch(reject);
    } catch (err) {
      reject(err);
    }
  });
}

function formatWhen(iso) {
  try {
    return new Date(iso).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
  } catch (_) {
    return iso || "";
  }
}

async function loadLibrary() {
  const base = apiBase();
  libraryStatus.textContent = "Loading gallery…";
  libraryEmpty.classList.add("hidden");
  try {
    const res = await fetch(`${base}/api/drawings`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 404) {
        throw new Error(
          "Gallery API missing — deploy Worker: cd backend/cloudflare-worker && git pull && npx wrangler deploy"
        );
      }
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const drawings = data.drawings || [];
    libraryGrid.innerHTML = "";
    if (!drawings.length) {
      libraryEmpty.classList.remove("hidden");
      libraryStatus.textContent = "";
      return;
    }
    for (const d of drawings) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "library-card";
      const previewPath = d.previewUrl?.startsWith("http")
        ? d.previewUrl
        : `${base}${d.previewUrl || `/api/drawings/${encodeURIComponent(d.id)}/preview`}`;
      const previewSrc = `${previewPath}${previewPath.includes("?") ? "&" : "?"}t=${Date.now()}`;
      btn.innerHTML = `
        <img src="${previewSrc}" alt="Drawing by ${d.name || "someone"}" loading="lazy" />
        <span class="lib-name"></span>
        <span class="lib-date"></span>
      `;
      btn.querySelector(".lib-name").textContent = d.name || "untitled";
      btn.querySelector(".lib-date").textContent = formatWhen(d.uploaded);
      btn.querySelector("img").addEventListener("error", (ev) => {
        ev.target.replaceWith(
          Object.assign(document.createElement("div"), {
            className: "lib-missing",
            textContent: "No preview",
            style:
              "aspect-ratio:160/128;display:grid;place-items:center;background:#fff;border:1px solid #000;font-size:10px;",
          })
        );
      });
      btn.addEventListener("click", () => {
        previewImg.src = previewSrc;
        previewImg.alt = d.name || "Drawing";
        previewCaption.textContent = `${d.name || "untitled"} · ${formatWhen(d.uploaded)}`;
        previewDialog.showModal();
      });
      libraryGrid.appendChild(btn);
    }
    libraryStatus.textContent = `${drawings.length} drawing${drawings.length === 1 ? "" : "s"}`;
  } catch (err) {
    console.error(err);
    libraryGrid.innerHTML = "";
    libraryEmpty.classList.add("hidden");
    libraryStatus.textContent =
      err.message || "Could not load gallery (is the Worker deployed with /api/drawings?).";
  }
}

async function sendDrawing() {
  const base = apiBase();
  if (!base) {
    setAppStatus("API base URL missing.", "error");
    return;
  }

  const name = drawerName.value.trim();
  if (!name) {
    setAppStatus("Enter a name first.", "error");
    drawerName.focus();
    return;
  }

  const canvas = getMainCanvas();
  if (!canvas) {
    setAppStatus("Paint is still loading…", "error");
    return;
  }

  // Commit any floating selection before encode.
  try {
    paintWindow()?.deselect?.();
  } catch (_) {
    /* ignore */
  }

  let built;
  try {
    built = buildPayloadCanvases(canvas);
  } catch (err) {
    setAppStatus(err.message || "Encode failed", "error");
    return;
  }
  const { payload, previewCanvas } = built;

  let previewBlob;
  try {
    previewBlob = await canvasToPngBlob(previewCanvas);
  } catch (err) {
    setAppStatus(err.message || "Preview failed", "error");
    return;
  }

  if (!previewBlob || previewBlob.size < 32) {
    setAppStatus("Could not build PNG preview.", "error");
    return;
  }

  const form = new FormData();
  form.append("file", new Blob([payload], { type: "application/octet-stream" }), "drawing.rgb565");
  form.append("preview", previewBlob, "preview.png");
  form.append("name", name);

  sendBtn.disabled = true;
  setAppStatus("Sending to Taco…");

  try {
    const res = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers: {
        "X-Drawing-Name": name,
      },
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = data.detail ? ` (${data.detail})` : "";
      if (res.status === 400 && /rgb565/i.test(String(data.error || ""))) {
        throw new Error(
          `Invalid rgb565 payload${detail}. Worker may be stale — redeploy: cd backend/cloudflare-worker && npx wrangler deploy`
        );
      }
      throw new Error((data.error || `HTTP ${res.status}`) + detail);
    }
    const previewNote = data.previewUrl ? "" : " (Worker will synthesize preview)";
    setAppStatus(`Sent! Thanks, ${name}${previewNote}`, "ok");
    updateDeskPreview(true);
    try {
      await loadLibrary();
    } catch (_) {
      /* loadLibrary already reports gallery errors */
    }
  } catch (err) {
    console.error(err);
    setAppStatus(err.message || "Upload failed", "error");
  } finally {
    sendBtn.disabled = false;
  }
}

/** Exact buddy framebuffer — 160×128 ST7735. */
function preferredCanvasSize() {
  return {
    w: TARGET_W * CANVAS_SCALE,
    h: TARGET_H * CANVAS_SCALE,
  };
}

function makeBlankBuddyFile(size) {
  const { w, h } = size || preferredCanvasSize();
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  return new Promise((resolve, reject) => {
    c.toBlob((blob) => {
      if (!blob) {
        reject(new Error("Could not create blank picture"));
        return;
      }
      resolve(new File([blob], "untitled.png", { type: "image/png" }));
    }, "image/png");
  });
}

function openBuddyFile(win, file) {
  // Mode switches must discard without jspaint's "Save changes?" dialog.
  if (typeof win.taco_open_from_file === "function") {
    win.taco_open_from_file(file);
    return;
  }
  if (typeof win.open_from_file !== "function") {
    throw new Error("Paint open API missing");
  }
  win.open_from_file(file);
}

async function openBlankBuddy(win, size) {
  const file = await makeBlankBuddyFile(size);
  openBuddyFile(win, file);
}

async function openImageAsBuddy(win, relPath, fileName) {
  const res = await fetch(resolveAssetUrl(relPath), { cache: "no-cache" });
  if (!res.ok) throw new Error(`Could not load template (${res.status})`);
  const blob = await res.blob();
  const file = new File([blob], fileName || "template.png", { type: blob.type || "image/png" });
  openBuddyFile(win, file);
}

function paintUndo() {
  const win = paintWindow();
  if (!win) {
    setAppStatus("Paint is still loading…", "error");
    return;
  }
  try {
    if (typeof win.undo === "function") {
      win.undo();
      focusPaint();
      updateDeskPreview();
      return;
    }
  } catch (err) {
    console.warn(err);
  }
  setAppStatus("Undo unavailable — tap the canvas, then try again.", "error");
}

function pageDirectoryUrl() {
  const u = new URL(window.location.href);
  const baseEl = document.querySelector("base[href]");
  if (baseEl?.href) return new URL(baseEl.href);
  if (/\.html?$/i.test(u.pathname)) {
    u.pathname = u.pathname.replace(/[^/]+$/, "");
  } else if (!u.pathname.endsWith("/")) {
    u.pathname += "/";
  }
  return u;
}

function resolveAssetUrl(relPath) {
  const rel = String(relPath || "").replace(/^\//, "");
  return new URL(rel, pageDirectoryUrl()).href;
}

function normalizeNameKey(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ");
}

async function loadAssetManifest() {
  if (assetManifest) return assetManifest;
  const res = await fetch(resolveAssetUrl("assets/manifest.json"), { cache: "no-cache" });
  if (!res.ok) throw new Error(`Could not load stickers (${res.status})`);
  assetManifest = await res.json();
  return assetManifest;
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load ${src}`));
    img.src = src;
  });
}

/**
 * Fit sticker bitmaps without fractional scaling (keeps pixel art crisp).
 * Slightly over maxSide is preferred over a soft downscale.
 */
function nnFitDims(sw, sh, maxSide) {
  const srcW = Math.max(1, sw | 0);
  const srcH = Math.max(1, sh | 0);
  const longest = Math.max(srcW, srcH);
  const softCap = Math.max(maxSide || 48, 56);
  if (longest <= softCap) {
    return { dw: srcW, dh: srcH };
  }
  const n = Math.max(1, Math.ceil(longest / softCap));
  return {
    dw: Math.max(1, Math.floor(srcW / n)),
    dh: Math.max(1, Math.floor(srcH / n)),
  };
}

/** Nearest-neighbor blit into a fresh canvas (never enables smoothing). */
function rasterizeImageNearest(img, dw, dh) {
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  const tile = document.createElement("canvas");
  tile.width = dw;
  tile.height = dh;
  const tctx = tile.getContext("2d", { alpha: true });
  tctx.imageSmoothingEnabled = false;
  if (typeof tctx.imageSmoothingQuality === "string") {
    tctx.imageSmoothingQuality = "low";
  }
  if (dw === sw && dh === sh) {
    tctx.drawImage(img, 0, 0);
  } else {
    // Explicit integer sampling — avoids browser quirks with non-1 scales.
    const src = document.createElement("canvas");
    src.width = sw;
    src.height = sh;
    const sctx = src.getContext("2d", { willReadFrequently: true });
    sctx.imageSmoothingEnabled = false;
    sctx.drawImage(img, 0, 0);
    const srcData = sctx.getImageData(0, 0, sw, sh).data;
    const out = tctx.createImageData(dw, dh);
    for (let y = 0; y < dh; y++) {
      const sy = Math.min(sh - 1, Math.floor(((y + 0.5) * sh) / dh));
      for (let x = 0; x < dw; x++) {
        const sx = Math.min(sw - 1, Math.floor(((x + 0.5) * sw) / dw));
        const si = (sy * sw + sx) * 4;
        const di = (y * dw + x) * 4;
        out.data[di] = srcData[si];
        out.data[di + 1] = srcData[si + 1];
        out.data[di + 2] = srcData[si + 2];
        out.data[di + 3] = srcData[si + 3];
      }
    }
    tctx.putImageData(out, 0, 0);
  }
  return tile;
}

function capturePreStickerSnapshot() {
  if (preStickerSnapshot) return;
  const canvas = getMainCanvas();
  if (!canvas) return;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  preStickerSnapshot = ctx.getImageData(0, 0, canvas.width, canvas.height);
}

/** Paste image as a floating selection so it stays editable / removable. */
async function pasteAssetAsSelection(fileRel, opts = {}) {
  const win = paintWindow();
  const canvas = getMainCanvas();
  if (!win || !canvas) {
    setAppStatus("Paint is still loading…", "error");
    return false;
  }
  if (typeof win.paste !== "function") {
    // Fallback: stamp baked-in if paste API missing.
    return stampAssetFile(fileRel, opts);
  }

  // Commit any prior floating stamp and stay "saved" so a second portrait
  // never opens jspaint's Save changes? → Save As dialog.
  try {
    if (typeof win.taco_prepare_stamp === "function") {
      win.taco_prepare_stamp();
    } else {
      win.deselect?.();
      win.taco_mark_saved?.();
    }
  } catch (_) {
    /* ignore */
  }
  dismissPaintSavePrompt(win);

  const img = await loadImage(resolveAssetUrl(fileRel));
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  const { dw, dh } = nnFitDims(sw, sh, opts.maxSide || 48);
  const tile = rasterizeImageNearest(img, dw, dh);

  if (opts.trackStickers !== false) {
    capturePreStickerSnapshot();
  }

  try {
    win.taco_set_transparent_mode?.(true);
    win.taco_mark_saved?.();
    win.paste(tile);
    win.taco_mark_saved?.();
  } catch (err) {
    console.warn(err);
    return stampOntoCanvas(img, opts);
  }

  // Nudge selection if coordinates requested (paste lands at scroll origin).
  try {
    if (typeof opts.x === "number" && typeof opts.y === "number") {
      const x = Math.max(0, Math.min(canvas.width - dw, opts.x));
      const y = Math.max(0, Math.min(canvas.height - dh, opts.y));
      if (typeof win.taco_nudge_selection === "function") {
        win.taco_nudge_selection(x, y);
      }
    }
  } catch (err) {
    console.warn("Could not position paste selection", err);
  }

  focusPaint();
  updateDeskPreview();
  return true;
}

function stampOntoCanvas(img, opts = {}) {
  const canvas = getMainCanvas();
  const win = paintWindow();
  if (!canvas || !win) {
    setAppStatus("Paint is still loading…", "error");
    return false;
  }

  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  const { dw, dh } = nnFitDims(sw, sh, opts.maxSide || 48);
  const tile = rasterizeImageNearest(img, dw, dh);
  let x = opts.x;
  let y = opts.y;
  if (typeof x !== "number") x = Math.floor((canvas.width - dw) / 2);
  if (typeof y !== "number") y = Math.floor((canvas.height - dh) / 2);
  x = Math.max(0, Math.min(canvas.width - dw, x));
  y = Math.max(0, Math.min(canvas.height - dh, y));

  if (opts.trackStickers !== false) {
    capturePreStickerSnapshot();
  }

  const apply = () => {
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tile, x, y);
  };

  try {
    if (typeof win.undoable === "function") {
      win.undoable({ name: opts.label || "Stamp" }, apply);
    } else {
      apply();
    }
  } catch (err) {
    console.warn(err);
    apply();
  }
  focusPaint();
  updateDeskPreview();
  return true;
}

async function stampAssetFile(fileRel, opts = {}) {
  const img = await loadImage(resolveAssetUrl(fileRel));
  return stampOntoCanvas(img, opts);
}

function findPortraitBySlug(slug) {
  if (!assetManifest) return null;
  return assetManifest.portraits.find((p) => p.slug === slug) || null;
}

function matchPortraitForName(rawName) {
  if (!assetManifest) return null;
  const key = normalizeNameKey(rawName);
  if (!key) return null;
  const map = assetManifest.nameToSlug || {};
  let slug = map[key];
  if (!slug) {
    const compact = key.replace(/[\s-]+/g, "");
    for (const [k, v] of Object.entries(map)) {
      if (k.replace(/[\s-]+/g, "") === compact) {
        slug = v;
        break;
      }
    }
  }
  if (!slug) return null;
  return findPortraitBySlug(slug);
}

function updateNamePortraitBadge() {
  const match = matchPortraitForName(drawerName.value);
  if (!match) {
    lastMatchedPortraitSlug = "";
    namePortrait?.classList.add("hidden");
    namePortrait?.removeAttribute("src");
    namePortrait?.removeAttribute("title");
    return null;
  }
  lastMatchedPortraitSlug = match.slug;
  if (namePortrait) {
    namePortrait.src = resolveAssetUrl(match.svg || match.picker || match.file);
    namePortrait.alt = match.name;
    namePortrait.title = `${match.name} — click to stamp`;
    namePortrait.classList.remove("hidden");
  }
  return match;
}

async function maybeStampNamePortrait({ force = false } = {}) {
  const match = updateNamePortraitBadge();
  if (!match) {
    namePortraitStampSlug = "";
    return;
  }
  if (!force && namePortraitStampSlug === match.slug) return;
  try {
    await pasteAssetAsSelection(match.file, {
      label: `Portrait ${match.name}`,
      maxSide: 64,
      x: 4,
      y: 4,
      trackStickers: true,
    });
    namePortraitStampSlug = match.slug;
    setAppStatus(`Portrait: ${match.name}`);
  } catch (err) {
    console.warn(err);
    setAppStatus(err.message || "Could not stamp portrait", "error");
  }
}

function fillPackGrid(container, items, onPick, { preferSvg = false } = {}) {
  if (!container) return;
  container.replaceChildren();
  for (const item of items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pack-card";
    btn.title = item.name;
    const img = document.createElement("img");
    // Portraits: prefer the source SVG in the picker (black ink on white).
    // Stamps still use crisp PNG via item.file — canvas paste stays nearest-neighbor.
    const thumb = preferSvg && item.svg ? item.svg : item.picker || item.file;
    img.src = resolveAssetUrl(thumb);
    img.alt = item.name;
    img.width = 72;
    img.height = 72;
    img.loading = "lazy";
    const label = document.createElement("span");
    label.textContent = item.name;
    btn.append(img, label);
    btn.addEventListener("click", () => onPick(item));
    container.appendChild(btn);
  }
}

async function fillClipArtGrid() {
  if (!clipGrid) return;
  clipGrid.replaceChildren();

  /** Full sticker pack in a scrollable list; fall back to curated CLIP_ART. */
  let items = CLIP_ART;
  try {
    const man = await loadAssetManifest();
    if (Array.isArray(man.stickers) && man.stickers.length) {
      items = man.stickers;
    }
  } catch (err) {
    console.warn("clip art: using built-in list", err);
  }

  for (const item of items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "clip-card";
    btn.title = `Place ${item.name}`;
    const img = document.createElement("img");
    img.src = resolveAssetUrl(item.picker || item.file);
    img.alt = item.name;
    img.width = 48;
    img.height = 48;
    img.loading = "lazy";
    const label = document.createElement("span");
    label.textContent = item.name;
    btn.append(img, label);
    btn.addEventListener("click", async () => {
      try {
        const canvas = getMainCanvas();
        const jitterX = Math.floor(Math.random() * 20) - 10;
        const jitterY = Math.floor(Math.random() * 16) - 8;
        const maxSide = item.pack === "design" ? 56 : 52;
        const dw = maxSide;
        const x = canvas ? Math.floor((canvas.width - dw) / 2) + jitterX : undefined;
        const y = canvas ? Math.floor((canvas.height - dw) / 2) + jitterY : undefined;
        await pasteAssetAsSelection(item.file, {
          label: `Clip ${item.name}`,
          maxSide,
          x,
          y,
          trackStickers: true,
        });
        setAppStatus(`${item.name} placed — move or Delete to remove`);
      } catch (err) {
        console.warn(err);
        setAppStatus(err.message || "Could not place clip art", "error");
      }
    });
    clipGrid.appendChild(btn);
  }
}

async function openPortraitsPicker() {
  try {
    const man = await loadAssetManifest();
    fillPackGrid(
      portraitsGrid,
      man.portraits,
      async (item) => {
        try {
          await pasteAssetAsSelection(item.file, {
            label: `Portrait ${item.name}`,
            maxSide: 64,
            trackStickers: true,
          });
          // Keep the picker open so a second portrait stamps without re-entering
          // the mode (which used to hit Save changes? → Save As).
          setAppStatus(`Stamped ${item.name} — pick another or Done`);
        } catch (err) {
          console.warn(err);
          setAppStatus(err.message || "Stamp failed", "error");
        }
      },
      { preferSvg: true }
    );
    portraitsDialog?.showModal();
  } catch (err) {
    console.warn(err);
    setAppStatus(err.message || "Could not open portraits", "error");
  }
}

async function openStickersPicker() {
  try {
    const man = await loadAssetManifest();
    fillPackGrid(stickersGrid, man.stickers, async (item) => {
      try {
        const jitterX = Math.floor(Math.random() * 24) - 12;
        const jitterY = Math.floor(Math.random() * 20) - 10;
        const canvas = getMainCanvas();
        const maxSide = item.pack === "design" ? 56 : 52;
        const dw = maxSide;
        const x = canvas ? Math.floor((canvas.width - dw) / 2) + jitterX : undefined;
        const y = canvas ? Math.floor((canvas.height - dw) / 2) + jitterY : undefined;
        await pasteAssetAsSelection(item.file, {
          label: `Sticker ${item.name}`,
          maxSide,
          x,
          y,
          trackStickers: true,
        });
        setAppStatus(`Sticker: ${item.name}`);
      } catch (err) {
        console.warn(err);
        setAppStatus(err.message || "Stamp failed", "error");
      }
    });
    stickersDialog?.showModal();
  } catch (err) {
    console.warn(err);
    setAppStatus(err.message || "Could not open stickers", "error");
  }
}

function clearStickersLayer() {
  const canvas = getMainCanvas();
  const win = paintWindow();
  if (!canvas || !win) {
    setAppStatus("Paint is still loading…", "error");
    return;
  }
  if (!preStickerSnapshot) {
    setAppStatus("No stickers to clear.");
    return;
  }
  const snap = preStickerSnapshot;
  const apply = () => {
    const ctx = canvas.getContext("2d");
    ctx.putImageData(snap, 0, 0);
  };
  try {
    win.deselect?.();
    if (typeof win.undoable === "function") {
      win.undoable({ name: "Clear stickers" }, apply);
    } else {
      apply();
    }
  } catch (err) {
    console.warn(err);
    apply();
  }
  preStickerSnapshot = null;
  namePortraitStampSlug = "";
  setAppStatus("Stickers cleared.");
  focusPaint();
  updateDeskPreview(true);
}

/** Magnification that keeps the full 160×128 canvas visible in `.paint-shell`. */
function computeDisplayMag() {
  const shell = document.querySelector(".paint-shell");
  if (!shell) return DISPLAY_MAG;
  // JS Paint chrome inside the iframe (tool column + palette/status).
  const chromeX = 58;
  const chromeY = 78;
  const availW = Math.max(TARGET_W, shell.clientWidth - chromeX);
  const availH = Math.max(TARGET_H, shell.clientHeight - chromeY);
  const magW = Math.floor(availW / TARGET_W);
  const magH = Math.floor(availH / TARGET_H);
  return Math.max(1, Math.min(DISPLAY_MAG, magW, magH));
}

function updatePaintCaption(mag = computeDisplayMag()) {
  const caption = document.querySelector(".paint-caption");
  if (!caption) return;
  caption.innerHTML = `Buddy pixels <strong>${TARGET_W}×${TARGET_H}</strong> · shown ~${mag}× · starter art is editable / removable`;
}

function forceBuddyView(win = paintWindow()) {
  if (!win) return;
  const mag = computeDisplayMag();
  try {
    if (typeof win.set_magnification === "function") {
      win.set_magnification(mag);
    }
  } catch (err) {
    console.warn("Could not set paint magnification", err);
  }
  // Keep 160×128 fully in view — no canvas-area scrollbars.
  try {
    const doc = paintDocument();
    const area = doc?.querySelector?.(".canvas-area");
    if (area) {
      area.scrollLeft = 0;
      area.scrollTop = 0;
      area.style.overflow = "hidden";
    }
  } catch (_) {
    /* ignore */
  }
  updatePaintCaption(mag);
}

let paintResizeTimer = 0;
window.addEventListener("resize", () => {
  window.clearTimeout(paintResizeTimer);
  paintResizeTimer = window.setTimeout(() => {
    if (!paintReady) return;
    forceBuddyView();
  }, 120);
});

function updateModeSelectionUi(modeId) {
  for (const btn of modeButtons) {
    const selected = btn.dataset.mode === modeId;
    btn.setAttribute("aria-selected", selected ? "true" : "false");
  }
  const mode = MODES[modeId];
  if (paintTitle && mode) {
    paintTitle.textContent = mode.title;
  }
}

/** Dismiss leftover jspaint "Save changes?" / Save As boxes if still open. */
function dismissPaintSavePrompt(win) {
  try {
    win?.taco_mark_saved?.();
  } catch (_) {
    /* ignore */
  }
  try {
    const doc = paintDocument();
    if (!doc) return;
    const buttons = Array.from(doc.querySelectorAll("button, .window-button, .button"));
    // Prefer Discard/No so we never fall through into Save As.
    const discardBtn = buttons.find((b) => /^(no|discard)$/i.test((b.textContent || "").trim()));
    if (discardBtn) {
      discardBtn.click();
      return;
    }
    const cancelBtn = buttons.find((b) => /^cancel$/i.test((b.textContent || "").trim()));
    if (cancelBtn) cancelBtn.click();
  } catch (_) {
    /* ignore */
  }
}

async function waitForBuddyCanvas(timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const canvas = getMainCanvas();
    if (canvas && canvas.width === TARGET_W && canvas.height === TARGET_H) {
      return canvas;
    }
    // Template may temporarily differ until open settles; accept any sized canvas after open.
    if (canvas && canvas.width > 0 && canvas.height > 0 && Date.now() - start > 250) {
      return canvas;
    }
    await new Promise((r) => requestAnimationFrame(r));
  }
  return getMainCanvas();
}

async function applyMode(modeId, { announce = true } = {}) {
  const mode = MODES[modeId] || MODES.artist;
  currentMode = mode.id;
  updateModeSelectionUi(currentMode);

  const win = paintWindow();
  if (!win || !paintReady) {
    setAppStatus("Paint is still loading…", "error");
    return;
  }

  preStickerSnapshot = null;
  namePortraitStampSlug = "";
  dismissPaintSavePrompt(win);

  try {
    if (mode.openTemplate) {
      await openImageAsBuddy(win, mode.openTemplate, `${mode.id}.png`);
    } else {
      await openBlankBuddy(win, preferredCanvasSize());
    }
    await waitForBuddyCanvas();
    // open_from_* resets mag to jspaint default asynchronously — fit after it settles.
    await new Promise((r) => setTimeout(r, 60));
    forceBuddyView(win);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    forceBuddyView(win);

    const pastes = mode.pasteStickers || [];
    for (const item of pastes) {
      await pasteAssetAsSelection(item.file, {
        maxSide: item.maxSide,
        x: item.x,
        y: item.y,
        trackStickers: true,
        label: `Mode ${mode.label}`,
      });
      // Commit previous selection so next paste doesn't replace it.
      try {
        win.deselect?.();
      } catch (_) {
        /* ignore */
      }
      await new Promise((r) => setTimeout(r, 40));
    }

    forceBuddyView(win);
    focusPaint();
    updateDeskPreview(true);
    if (mode.openPortraits) {
      await openPortraitsPicker();
    }
    if (announce) {
      setAppStatus(
        mode.openPortraits
          ? "Portraits — pick a face to stamp, or draw freely."
          : `${mode.label} — edit freely; Delete removes a selection.`
      );
    }
  } catch (err) {
    console.warn(err);
    setAppStatus(err.message || "Could not load mode", "error");
  }
}

function updateDeskPreview(force = false) {
  if (!deskPreview) return;
  const canvas = getMainCanvas();
  if (!canvas) return;
  const ctx = deskPreview.getContext("2d");
  if (!ctx) return;
  ctx.imageSmoothingEnabled = false;
  // Stretch paint canvas to fill the entire desk preview — no white margins.
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, deskPreview.width, deskPreview.height);
  try {
    ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, 0, 0, deskPreview.width, deskPreview.height);
  } catch (_) {
    /* cross-origin or mid-load */
  }
  if (!force && !deskPreviewTimer) {
    deskPreviewTimer = window.setInterval(() => updateDeskPreview(true), 700);
  }
}

function isTypingTarget(el) {
  if (!el || !(el instanceof Element)) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  return false;
}

window.addEventListener(
  "keydown",
  (e) => {
    if (isTypingTarget(e.target)) return;
    const win = paintWindow();
    if (!win) return;

    // Delete / Backspace removes the floating selection (portrait / sticker object).
    if (e.key === "Delete" || e.key === "Backspace") {
      try {
        if (typeof win.delete_selection === "function") {
          e.preventDefault();
          e.stopPropagation();
          win.delete_selection();
          focusPaint();
          updateDeskPreview();
          setAppStatus("Selection removed.");
          return;
        }
      } catch (err) {
        console.warn(err);
      }
    }

    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = e.key.toUpperCase();
    if (k !== "Z" && k !== "Y") return;
    e.preventDefault();
    e.stopPropagation();
    try {
      if (k === "Y" || (k === "Z" && e.shiftKey)) {
        if (typeof win.redo === "function") win.redo();
      } else if (typeof win.undo === "function") {
        win.undo();
      }
      focusPaint();
      updateDeskPreview();
    } catch (err) {
      console.warn(err);
    }
  },
  true
);

paintShell?.addEventListener("pointerdown", () => {
  setTimeout(focusPaint, 0);
});

for (const btn of modeButtons) {
  btn.addEventListener("click", () => {
    const modeId = btn.dataset.mode;
    if (!modeId) return;
    // Portraits is its own mode: re-click opens the stamp picker only — do not
    // wipe the canvas / trip Save As when stamping another face.
    if (modeId === currentMode && modeId === "portraits") {
      openPortraitsPicker();
      return;
    }
    if (modeId === currentMode) {
      // Re-click reloads the starter template.
      applyMode(modeId);
      return;
    }
    applyMode(modeId);
  });
}

sendBtn.addEventListener("click", () => {
  sendDrawing();
});
clearBtn.addEventListener("click", () => {
  applyMode(currentMode);
});
undoBtn.addEventListener("click", () => {
  paintUndo();
});
refreshLibraryBtn.addEventListener("click", () => {
  loadLibrary();
});

portraitsBtn?.addEventListener("click", () => {
  openPortraitsPicker();
});
portraitsClose?.addEventListener("click", () => portraitsDialog?.close());
stickersClose?.addEventListener("click", () => stickersDialog?.close());
portraitsDone?.addEventListener("click", () => portraitsDialog?.close());
stickersDone?.addEventListener("click", () => stickersDialog?.close());
clearStickersBtn?.addEventListener("click", () => {
  clearStickersLayer();
});
document.getElementById("clearStickersToolbar")?.addEventListener("click", () => {
  clearStickersLayer();
});

let nameMatchTimer = 0;
drawerName?.addEventListener("input", () => {
  updateNamePortraitBadge();
  window.clearTimeout(nameMatchTimer);
  nameMatchTimer = window.setTimeout(() => {
    maybeStampNamePortrait({ force: false });
  }, 450);
});
drawerName?.addEventListener("change", () => {
  maybeStampNamePortrait({ force: false });
});
namePortrait?.addEventListener("click", () => {
  maybeStampNamePortrait({ force: true });
});

fillClipArtGrid();
updateModeSelectionUi(currentMode);
setAppStatus("Loading Paint…");
waitForPaintReady()
  .then(async ({ win }) => {
    paintReady = true;
    forceBuddyView(win);
    try {
      await loadAssetManifest();
      updateNamePortraitBadge();
    } catch (err) {
      console.warn("Sticker pack unavailable", err);
    }
    await applyMode("tree", { announce: false });
    focusPaint();
    updateDeskPreview(true);
    setAppStatus("Ready — pick a mode, decorate, Send to Taco.");
  })
  .catch((err) => {
    console.error(err);
    setAppStatus(err.message || "Paint failed to load", "error");
  });

loadLibrary();
