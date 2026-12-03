const TARGET_W = 128;
const TARGET_H = 160;
const MAGIC = "DBUDY1";
// Pages deploy bump (re-trigger after Actions artifact race).

const COLORS = [
  "#000000", "#808080", "#800000", "#808000", "#008000", "#008080", "#000080",
  "#800080", "#808040", "#004040", "#0080ff", "#004080", "#8000ff", "#804000",
  "#ffffff", "#c0c0c0", "#ff0000", "#ffff00", "#00ff00", "#00ffff", "#0000ff",
  "#ff00ff", "#ffff80", "#00ff80", "#80ffff", "#8080ff", "#ff0080", "#ff8040",
];

const HELP = {
  "select-free": "Drags a free-form selection area around part of the picture.",
  "select-rect": "Drags a rectangular selection area.",
  eraser: "Erases an area of the picture using the selected background color.",
  fill: "Fills an area with the selected drawing color.",
  eyedropper: "Picks up a color from the picture for drawing.",
  zoom: "Changes the magnification.",
  pencil: "Draws a free-form line one pixel wide.",
  brush: "Draws using a brush with the selected shape and size.",
  spray: "Draws using an airbrush of the selected size.",
  text: "Inserts text into the picture.",
  line: "Draws a straight line with the selected line width.",
  curve: "Draws a curved line.",
  rect: "Draws a rectangle with the selected fill style.",
  polygon: "Draws a polygon with the selected fill style.",
  ellipse: "Draws an ellipse with the selected fill style.",
  roundrect: "Draws a rounded rectangle.",
};

const LIVE_TOOLS = new Set([
  "pencil", "brush", "eraser", "fill", "eyedropper", "spray", "line", "rect", "ellipse",
]);

const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d", { willReadFrequently: true });
const paletteEl = document.getElementById("palette");
const fgSwatch = document.getElementById("fgSwatch");
const bgSwatch = document.getElementById("bgSwatch");
const drawerName = document.getElementById("drawerName");
const sendBtn = document.getElementById("send");
const clearBtn = document.getElementById("clearCanvas");
const statusEl = document.getElementById("status");
const statusHelp = document.getElementById("statusHelp");
const statusCoords = document.getElementById("statusCoords");
const statusSize = document.getElementById("statusSize");
const libraryGrid = document.getElementById("libraryGrid");
const libraryEmpty = document.getElementById("libraryEmpty");
const libraryStatus = document.getElementById("libraryStatus");
const refreshLibraryBtn = document.getElementById("refreshLibrary");
const previewDialog = document.getElementById("previewDialog");
const previewImg = document.getElementById("previewImg");
const previewCaption = document.getElementById("previewCaption");
const toolButtons = [...document.querySelectorAll(".tool[data-tool]")];
const sizeButtons = [...document.querySelectorAll(".opt-line")];

let tool = "pencil";
let color = "#000000";
let bgColor = "#ffffff";
let lineSize = 1;
let drawing = false;
let lastX = 0;
let lastY = 0;
let startX = 0;
let startY = 0;
let snapshot = null;

const DEFAULT_API_BASE = "https://desktop-buddy-api.taco-buddy.workers.dev";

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

function setHelp(toolName) {
  statusHelp.textContent = HELP[toolName] || "For Help, click Help Topics on the Help Menu.";
}

function clearCanvas() {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}

function selectTool(next) {
  tool = next;
  toolButtons.forEach((btn) => {
    const on = btn.dataset.tool === tool;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
  });
  setHelp(tool);
  if (!LIVE_TOOLS.has(tool)) {
    setAppStatus("That tool is for looks — try Pencil, Brush, Eraser, or Fill.");
  } else {
    setAppStatus("");
  }
}

function selectSize(size) {
  lineSize = Number(size) || 1;
  sizeButtons.forEach((el) => {
    el.classList.toggle("active", Number(el.dataset.size) === lineSize);
  });
}

function pointerPos(e) {
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  return {
    x: (e.clientX - rect.left) * scaleX,
    y: (e.clientY - rect.top) * scaleY,
  };
}

function strokeWidth() {
  if (tool === "brush") return 4 + lineSize * 3;
  if (tool === "eraser") return 8 + lineSize * 4;
  if (tool === "spray") return 8 + lineSize * 4;
  if (tool === "line" || tool === "rect" || tool === "ellipse") return lineSize;
  return Math.max(1, lineSize);
}

function strokeStyle() {
  return tool === "eraser" ? bgColor : color;
}

function paintLine(x0, y0, x1, y1) {
  ctx.strokeStyle = strokeStyle();
  ctx.lineWidth = strokeWidth();
  ctx.lineCap = tool === "pencil" ? "butt" : "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
}

function sprayAt(x, y) {
  const radius = strokeWidth();
  ctx.fillStyle = color;
  for (let i = 0; i < 18; i++) {
    const a = Math.random() * Math.PI * 2;
    const r = Math.random() * radius;
    ctx.fillRect(Math.round(x + Math.cos(a) * r), Math.round(y + Math.sin(a) * r), 1, 1);
  }
}

function pickColor(x, y) {
  const px = Math.max(0, Math.min(canvas.width - 1, Math.floor(x)));
  const py = Math.max(0, Math.min(canvas.height - 1, Math.floor(y)));
  const data = ctx.getImageData(px, py, 1, 1).data;
  const hex =
    "#" + [data[0], data[1], data[2]].map((v) => v.toString(16).padStart(2, "0")).join("");
  color = hex;
  fgSwatch.style.background = hex;
}

function hexToRgb(hex) {
  const n = hex.replace("#", "");
  const v = parseInt(n.length === 3 ? n.split("").map((c) => c + c).join("") : n, 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

function colorsMatch(a, b) {
  return a.r === b.r && a.g === b.g && a.b === b.b;
}

function floodFill(sx, sy, fillHex) {
  const fill = hexToRgb(fillHex);
  const { width, height } = canvas;
  const image = ctx.getImageData(0, 0, width, height);
  const data = image.data;
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  if (x0 < 0 || y0 < 0 || x0 >= width || y0 >= height) return;

  const idx = (x0 + y0 * width) * 4;
  const target = { r: data[idx], g: data[idx + 1], b: data[idx + 2] };
  if (colorsMatch(target, fill)) return;

  const stack = [[x0, y0]];
  const seen = new Uint8Array(width * height);

  while (stack.length) {
    const [x, y] = stack.pop();
    const i = x + y * width;
    if (seen[i]) continue;
    seen[i] = 1;
    const p = i * 4;
    if (!colorsMatch({ r: data[p], g: data[p + 1], b: data[p + 2] }, target)) continue;
    data[p] = fill.r;
    data[p + 1] = fill.g;
    data[p + 2] = fill.b;
    data[p + 3] = 255;
    if (x > 0) stack.push([x - 1, y]);
    if (x + 1 < width) stack.push([x + 1, y]);
    if (y > 0) stack.push([x, y - 1]);
    if (y + 1 < height) stack.push([x, y + 1]);
  }

  ctx.putImageData(image, 0, 0);
}

function saveSnapshot() {
  snapshot = ctx.getImageData(0, 0, canvas.width, canvas.height);
}

function restoreSnapshot() {
  if (snapshot) ctx.putImageData(snapshot, 0, 0);
}

function drawShapePreview(x, y) {
  restoreSnapshot();
  ctx.strokeStyle = color;
  ctx.lineWidth = strokeWidth();
  ctx.lineCap = "butt";
  if (tool === "line") {
    ctx.beginPath();
    ctx.moveTo(startX, startY);
    ctx.lineTo(x, y);
    ctx.stroke();
  } else if (tool === "rect") {
    ctx.strokeRect(
      Math.min(startX, x),
      Math.min(startY, y),
      Math.abs(x - startX),
      Math.abs(y - startY)
    );
  } else if (tool === "ellipse") {
    const rx = Math.abs(x - startX) / 2;
    const ry = Math.abs(y - startY) / 2;
    const cx = (startX + x) / 2;
    const cy = (startY + y) / 2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, Math.max(rx, 0.5), Math.max(ry, 0.5), 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  statusSize.textContent = `${Math.round(Math.abs(x - startX))} x ${Math.round(Math.abs(y - startY))}`;
}

function onPointerDown(e) {
  if (e.pointerType === "touch" && e.isPrimary === false) return;
  e.preventDefault();
  canvas.setPointerCapture?.(e.pointerId);
  const { x, y } = pointerPos(e);
  statusCoords.textContent = `${Math.round(x)}, ${Math.round(y)}`;

  if (!LIVE_TOOLS.has(tool)) return;

  if (tool === "fill") {
    floodFill(x, y, color);
    return;
  }
  if (tool === "eyedropper") {
    pickColor(x, y);
    selectTool("pencil");
    return;
  }

  drawing = true;
  lastX = x;
  lastY = y;
  startX = x;
  startY = y;

  if (tool === "line" || tool === "rect" || tool === "ellipse") {
    saveSnapshot();
    return;
  }
  if (tool === "spray") {
    sprayAt(x, y);
    return;
  }
  paintLine(x, y, x, y);
}

function onPointerMove(e) {
  const { x, y } = pointerPos(e);
  statusCoords.textContent = `${Math.round(x)}, ${Math.round(y)}`;
  if (!drawing) return;
  e.preventDefault();

  if (tool === "line" || tool === "rect" || tool === "ellipse") {
    drawShapePreview(x, y);
    return;
  }
  if (tool === "spray") {
    sprayAt(x, y);
    lastX = x;
    lastY = y;
    return;
  }
  paintLine(lastX, lastY, x, y);
  lastX = x;
  lastY = y;
}

function onPointerUp(e) {
  if (!drawing) return;
  drawing = false;
  const { x, y } = pointerPos(e);
  if (tool === "line" || tool === "rect" || tool === "ellipse") {
    drawShapePreview(x, y);
    snapshot = null;
  }
  statusSize.textContent = "";
  try {
    canvas.releasePointerCapture?.(e.pointerId);
  } catch (_) {
    /* ignore */
  }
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

function buildPayloadCanvases() {
  const { w, h } = fitContain(canvas.width, canvas.height, TARGET_W, TARGET_H);
  const off = document.createElement("canvas");
  off.width = w;
  off.height = h;
  const octx = off.getContext("2d", { willReadFrequently: true });
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, w, h);
  octx.drawImage(canvas, 0, 0, w, h);
  const imageData = octx.getImageData(0, 0, w, h);
  return { payload: encodeRgb565(imageData, w, h), previewCanvas: off, w, h };
}

function canvasToPngBlob(sourceCanvas) {
  return new Promise((resolve, reject) => {
    if (sourceCanvas.toBlob) {
      sourceCanvas.toBlob((blob) => {
        if (blob) {
          resolve(blob);
          return;
        }
        // Fallback for picky browsers
        try {
          const dataUrl = sourceCanvas.toDataURL("image/png");
          fetch(dataUrl)
            .then((r) => r.blob())
            .then(resolve)
            .catch(reject);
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
        ev.target.replaceWith(Object.assign(document.createElement("div"), {
          className: "lib-missing",
          textContent: "No preview",
          style: "aspect-ratio:4/5;display:grid;place-items:center;background:#fff;border:1px inset #808080;font-size:10px;color:#808080;",
        }));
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

  const { payload, previewCanvas, w, h } = buildPayloadCanvases();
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
  setAppStatus("Sending…");

  try {
    const res = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers: {
        "X-Drawing-Name": name,
      },
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    const previewNote = data.previewUrl ? "" : " (Worker will synthesize preview)";
    setAppStatus(`Sent! Thanks, ${name} (${w}×${h})${previewNote}`, "ok");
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

COLORS.forEach((hex) => {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "color";
  btn.style.background = hex;
  btn.title = hex;
  btn.setAttribute("aria-label", `Color ${hex}`);
  btn.addEventListener("click", () => {
    color = hex;
    fgSwatch.style.background = hex;
  });
  btn.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    bgColor = hex;
    bgSwatch.style.background = hex;
  });
  let pressTimer = null;
  btn.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") return;
    pressTimer = setTimeout(() => {
      bgColor = hex;
      bgSwatch.style.background = hex;
      pressTimer = null;
    }, 450);
  });
  ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => {
    btn.addEventListener(ev, () => {
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
    });
  });
  paletteEl.appendChild(btn);
});

fgSwatch.style.background = color;
bgSwatch.style.background = bgColor;

toolButtons.forEach((btn) => {
  btn.addEventListener("click", () => selectTool(btn.dataset.tool));
  btn.addEventListener("mouseenter", () => setHelp(btn.dataset.tool));
});

sizeButtons.forEach((el) => {
  el.addEventListener("click", () => selectSize(el.dataset.size));
});

canvas.addEventListener("pointerdown", onPointerDown);
canvas.addEventListener("pointermove", onPointerMove);
canvas.addEventListener("pointerup", onPointerUp);
canvas.addEventListener("pointercancel", onPointerUp);
canvas.addEventListener("pointerleave", (e) => {
  if (drawing) onPointerUp(e);
  statusCoords.textContent = "";
});

sendBtn.addEventListener("click", sendDrawing);
clearBtn.addEventListener("click", () => {
  clearCanvas();
  setAppStatus("Canvas cleared");
});
refreshLibraryBtn.addEventListener("click", () => loadLibrary());

clearCanvas();
selectTool("pencil");
selectSize(1);
setAppStatus("Draw something, enter your name, then Send.");
loadLibrary();
