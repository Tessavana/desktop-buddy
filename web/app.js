const TARGET_W = 160;
const TARGET_H = 128;
const MAGIC = "DBUDY1";
const DEFAULT_API_BASE = "https://desktop-buddy-api.taco-buddy.workers.dev";
/** Exact TFT pixels — no huge desktop canvas that collapses on Send. */
const CANVAS_SCALE = 1;
/** On-screen zoom inside JS Paint (CSS pixels per canvas pixel). */
const DISPLAY_MAG = 3;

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
const closeHint = document.getElementById("closeHint");
const namePortrait = document.getElementById("namePortrait");
const portraitsBtn = document.getElementById("portraitsBtn");
const stickersBtn = document.getElementById("stickersBtn");
const portraitsDialog = document.getElementById("portraitsDialog");
const stickersDialog = document.getElementById("stickersDialog");
const portraitsGrid = document.getElementById("portraitsGrid");
const stickersGrid = document.getElementById("stickersGrid");
const portraitsClose = document.getElementById("portraitsClose");
const stickersClose = document.getElementById("stickersClose");
const portraitsDone = document.getElementById("portraitsDone");
const stickersDone = document.getElementById("stickersDone");
const clearStickersBtn = document.getElementById("clearStickersBtn");

/** @type {{ portraits: any[], stickers: any[], nameToSlug: Record<string,string> } | null} */
let assetManifest = null;
/** Canvas snapshot before sticker stamps (for Clear stickers). */
let preStickerSnapshot = null;
let lastMatchedPortraitSlug = "";
let namePortraitStampSlug = "";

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

      // Nearest center sample
      const cx = Math.min(srcW - 1, Math.floor(x0 + (x1 - x0) / 2));
      const cy = Math.min(srcH - 1, Math.floor(y0 + (y1 - y0) / 2));
      const ci = (cy * srcW + cx) * 4;
      let r = src[ci];
      let g = src[ci + 1];
      let b = src[ci + 2];

      // Keep any non-white ink in the source block (thin strokes survive TFT).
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

  // Exact aspect (integer multiple) → crisp scale; otherwise letterbox into 160×128.
  const aspectOk =
    sourceCanvas.width * TARGET_H === sourceCanvas.height * TARGET_W ||
    Math.abs(sourceCanvas.width / sourceCanvas.height - TARGET_W / TARGET_H) < 0.001;

  if (sourceCanvas.width === w && sourceCanvas.height === h) {
    stage = sourceCanvas;
  } else if (aspectOk && sourceCanvas.width >= w && sourceCanvas.height >= h) {
    stage = downsampleInkPreserving(sourceCanvas, w, h);
  } else {
    // Letterbox into exact buddy size with nearest-neighbor (no fractional bleed).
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

  let built;
  try {
    built = buildPayloadCanvases(canvas);
  } catch (err) {
    setAppStatus(err.message || "Encode failed", "error");
    return;
  }
  const { payload, previewCanvas, w, h } = built;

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

async function openBlankBuddy(win, size) {
  if (typeof win.open_from_file !== "function") {
    throw new Error("Paint open API missing");
  }
  const file = await makeBlankBuddyFile(size);
  win.open_from_file(file);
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
      return;
    }
  } catch (err) {
    console.warn(err);
  }
  setAppStatus("Undo unavailable — tap the canvas, then try again.", "error");
}

async function resetDrawing() {
  const win = paintWindow();
  if (!win) {
    setAppStatus("Paint is still loading…", "error");
    return;
  }
  preStickerSnapshot = null;
  namePortraitStampSlug = "";
  try {
    await openBlankBuddy(win);
    setAppStatus("Drawing reset.");
    focusPaint();
  } catch (err) {
    console.warn(err);
    const canvas = getMainCanvas();
    if (!canvas) {
      setAppStatus("Could not reset drawing.", "error");
      return;
    }
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    setAppStatus("Canvas cleared.");
    focusPaint();
  }
}

function pageDirectoryUrl() {
  const u = new URL(window.location.href);
  // Honor <base> when present (GitHub project Pages).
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

function capturePreStickerSnapshot() {
  if (preStickerSnapshot) return;
  const canvas = getMainCanvas();
  if (!canvas) return;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  preStickerSnapshot = ctx.getImageData(0, 0, canvas.width, canvas.height);
}

function stampOntoCanvas(img, opts = {}) {
  const canvas = getMainCanvas();
  const win = paintWindow();
  if (!canvas || !win) {
    setAppStatus("Paint is still loading…", "error");
    return false;
  }

  const maxSide = opts.maxSide || 48;
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height, 1));
  const dw = Math.max(8, Math.round((img.naturalWidth || img.width) * scale));
  const dh = Math.max(8, Math.round((img.naturalHeight || img.height) * scale));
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
    ctx.drawImage(img, x, y, dw, dh);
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
    // Also try collapsing spaces/hyphens: "jan geert" / "jan-geert"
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
    namePortrait.src = resolveAssetUrl(match.picker || match.file);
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
    await stampAssetFile(match.file, {
      label: `Portrait ${match.name}`,
      maxSide: 40,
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

function fillPackGrid(container, items, onPick) {
  if (!container) return;
  container.replaceChildren();
  for (const item of items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pack-card";
    btn.title = item.name;
    const img = document.createElement("img");
    img.src = resolveAssetUrl(item.picker || item.file);
    img.alt = item.name;
    img.width = 48;
    img.height = 48;
    img.loading = "lazy";
    const label = document.createElement("span");
    label.textContent = item.name;
    btn.append(img, label);
    btn.addEventListener("click", () => onPick(item));
    container.appendChild(btn);
  }
}

async function openPortraitsPicker() {
  try {
    const man = await loadAssetManifest();
    fillPackGrid(portraitsGrid, man.portraits, async (item) => {
      try {
        await stampAssetFile(item.file, {
          label: `Portrait ${item.name}`,
          maxSide: 48,
          trackStickers: true,
        });
        setAppStatus(`Stamped ${item.name}`);
        portraitsDialog?.close();
      } catch (err) {
        console.warn(err);
        setAppStatus(err.message || "Stamp failed", "error");
      }
    });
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
        const maxSide = item.pack === "design" ? 44 : 40;
        const scale = Math.min(1, maxSide / 64);
        const dw = Math.round(48 * scale);
        const x = canvas ? Math.floor((canvas.width - dw) / 2) + jitterX : undefined;
        const y = canvas ? Math.floor((canvas.height - dw) / 2) + jitterY : undefined;
        await stampAssetFile(item.file, {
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
}

function forceBuddyView(win) {
  try {
    // Prefer public hooks; fall back to globals if present.
    if (typeof win.set_magnification === "function") {
      win.set_magnification(DISPLAY_MAG);
    }
  } catch (err) {
    console.warn("Could not set paint magnification", err);
  }
}

async function ensureBuddyCanvas(win) {
  try {
    await openBlankBuddy(win, preferredCanvasSize());
    forceBuddyView(win);
  } catch (err) {
    console.warn("Could not size canvas to buddy pixels", err);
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
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = e.key.toUpperCase();
    if (k !== "Z" && k !== "Y") return;
    const win = paintWindow();
    if (!win) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      if (k === "Y" || (k === "Z" && e.shiftKey)) {
        if (typeof win.redo === "function") win.redo();
      } else if (typeof win.undo === "function") {
        win.undo();
      }
      focusPaint();
    } catch (err) {
      console.warn(err);
    }
  },
  true
);

paintShell?.addEventListener("pointerdown", () => {
  setTimeout(focusPaint, 0);
});

closeHint?.addEventListener("click", () => {
  setAppStatus("Close box is decorative — keep drawing!");
});

sendBtn.addEventListener("click", () => {
  sendDrawing();
});
clearBtn.addEventListener("click", () => {
  resetDrawing();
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
stickersBtn?.addEventListener("click", () => {
  openStickersPicker();
});
portraitsClose?.addEventListener("click", () => portraitsDialog?.close());
stickersClose?.addEventListener("click", () => stickersDialog?.close());
portraitsDone?.addEventListener("click", () => portraitsDialog?.close());
stickersDone?.addEventListener("click", () => stickersDialog?.close());
clearStickersBtn?.addEventListener("click", () => {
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

setAppStatus("Loading Paint…");
waitForPaintReady()
  .then(async ({ win }) => {
    await ensureBuddyCanvas(win);
    try {
      await loadAssetManifest();
      updateNamePortraitBadge();
    } catch (err) {
      console.warn("Sticker pack unavailable", err);
    }
    focusPaint();
    setAppStatus("Ready — 160×128 · Portraits & Taco stickers available.");
  })
  .catch((err) => {
    console.error(err);
    setAppStatus(err.message || "Paint failed to load", "error");
  });

loadLibrary();
