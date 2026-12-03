const TARGET_W = 160;
const TARGET_H = 128;
const MAGIC = "DBUDY1";
const DEFAULT_API_BASE = "https://desktop-buddy-api.taco-buddy.workers.dev";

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

function buildPayloadCanvases(sourceCanvas) {
  // Always emit exact buddy framebuffer size (160×128). Letterbox into it.
  const w = TARGET_W;
  const h = TARGET_H;
  const { w: dw, h: dh } = fitContain(sourceCanvas.width, sourceCanvas.height, w, h);
  const off = document.createElement("canvas");
  off.width = w;
  off.height = h;
  const octx = off.getContext("2d", { willReadFrequently: true });
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, w, h);
  const x0 = Math.floor((w - dw) / 2);
  const y0 = Math.floor((h - dh) / 2);
  octx.drawImage(sourceCanvas, 0, 0, sourceCanvas.width, sourceCanvas.height, x0, y0, dw, dh);
  const imageData = octx.getImageData(0, 0, w, h);
  const payload = encodeRgb565(imageData, w, h);
  // Guard: DBUDY1 + pad + LE dims + exact length (matches Worker isValidRgb565).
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
  return { payload, previewCanvas: off, w, h };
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
              "aspect-ratio:5/4;display:grid;place-items:center;background:#fff;border:1px inset #808080;font-size:10px;color:#808080;",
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

  const { payload, previewCanvas, w, h } = buildPayloadCanvases(canvas);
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
      const detail = data.detail ? ` (${data.detail.reason || ""}${data.detail.w ? ` ${data.detail.w}×${data.detail.h}` : ""})` : "";
      let msg = data.error || `HTTP ${res.status}`;
      if (String(msg).includes("Invalid rgb565")) {
        msg += detail || "";
        msg += " — Worker may need redeploy for 160×128 landscape.";
      }
      throw new Error(msg);
    }
    const previewNote = data.previewUrl ? "" : " (Worker will synthesize preview)";
    setAppStatus(`Sent to Taco! Thanks, ${name} (${w}×${h})${previewNote}`, "ok");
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

/** Size the document to nearly fill the iframe (less grey letterbox). */
function preferredCanvasSize() {
  const rect = paintFrame.getBoundingClientRect();
  // Leave room for toolbox (~56), color box (~48), menus (~28), status (~22)
  const w = Math.max(TARGET_W, Math.floor(rect.width - 72));
  const h = Math.max(TARGET_H, Math.floor(rect.height - 110));
  return {
    w: Math.min(Math.max(w, TARGET_W), 1400),
    h: Math.min(Math.max(h, TARGET_H), 1000),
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

async function ensureBuddyCanvas(win) {
  try {
    await openBlankBuddy(win, preferredCanvasSize());
  } catch (err) {
    console.warn("Could not size canvas to shell", err);
  }
}

function isTypingTarget(el) {
  if (!el || !(el instanceof Element)) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  return false;
}

// Parent-page Ctrl/Cmd+Z must reach jspaint (iframe focus often lost after Name field).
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
  // Keep keyboard shortcuts going to Paint after interacting with the shell.
  setTimeout(focusPaint, 0);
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

setAppStatus("Loading Paint…");
waitForPaintReady()
  .then(async ({ win }) => {
    await ensureBuddyCanvas(win);
    focusPaint();
    setAppStatus("Ready — Undo / Reset / Send to Taco when done.");
  })
  .catch((err) => {
    console.error(err);
    setAppStatus(err.message || "Paint failed to load", "error");
  });

loadLibrary();
