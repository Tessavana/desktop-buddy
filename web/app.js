const TARGET_W = 128;
const TARGET_H = 160;
const MAGIC = "DBUDY1";

const COLORS = [
  "#000000", "#808080", "#800000", "#808000", "#008000", "#008080", "#000080",
  "#800080", "#808040", "#004040", "#0080ff", "#004080", "#8000ff", "#804000",
  "#ffffff", "#c0c0c0", "#ff0000", "#ffff00", "#00ff00", "#00ffff", "#0000ff",
  "#ff00ff", "#ffff80", "#00ff80", "#80ffff", "#8080ff", "#ff0080", "#ff8040",
];

const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d", { willReadFrequently: true });
const paletteEl = document.getElementById("palette");
const fgSwatch = document.getElementById("fgSwatch");
const bgSwatch = document.getElementById("bgSwatch");
const drawerName = document.getElementById("drawerName");
const sendBtn = document.getElementById("send");
const statusEl = document.getElementById("status");
const toolButtons = [...document.querySelectorAll(".tool[data-tool]")];

let tool = "pencil";
let color = "#000000";
let bgColor = "#ffffff";
let drawing = false;
let lastX = 0;
let lastY = 0;

function setStatus(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = kind;
}

function clearCanvas() {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}

function selectTool(next) {
  if (next === "clear") {
    clearCanvas();
    setStatus("Canvas cleared");
    return;
  }
  tool = next;
  toolButtons.forEach((btn) => {
    const on = btn.dataset.tool === tool;
    btn.classList.toggle("active", on);
    if (btn.dataset.tool !== "clear") btn.setAttribute("aria-pressed", on ? "true" : "false");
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
  if (tool === "brush") return 10;
  if (tool === "eraser") return 16;
  return 2;
}

function strokeStyle() {
  return tool === "eraser" ? "#ffffff" : color;
}

function paintLine(x0, y0, x1, y1) {
  ctx.strokeStyle = strokeStyle();
  ctx.lineWidth = strokeWidth();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
}

function hexToRgb(hex) {
  const n = hex.replace("#", "");
  const v = parseInt(n.length === 3
    ? n.split("").map((c) => c + c).join("")
    : n, 16);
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

function onPointerDown(e) {
  e.preventDefault();
  canvas.setPointerCapture?.(e.pointerId);
  const { x, y } = pointerPos(e);
  if (tool === "fill") {
    floodFill(x, y, color);
    return;
  }
  drawing = true;
  lastX = x;
  lastY = y;
  paintLine(x, y, x, y);
}

function onPointerMove(e) {
  if (!drawing) return;
  e.preventDefault();
  const { x, y } = pointerPos(e);
  paintLine(lastX, lastY, x, y);
  lastX = x;
  lastY = y;
}

function onPointerUp(e) {
  if (!drawing) return;
  drawing = false;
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

/**
 * Pack: magic "DBUDY1" + pad + w:u16le + h:u16le + pixels RGB565 LE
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

function buildPayload() {
  const { w, h } = fitContain(canvas.width, canvas.height, TARGET_W, TARGET_H);
  const off = document.createElement("canvas");
  off.width = w;
  off.height = h;
  const octx = off.getContext("2d", { willReadFrequently: true });
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, w, h);
  octx.drawImage(canvas, 0, 0, w, h);
  const imageData = octx.getImageData(0, 0, w, h);
  return { payload: encodeRgb565(imageData, w, h), w, h };
}

function apiBase() {
  const raw = (typeof API_BASE === "string" && API_BASE) || "";
  return raw.trim().replace(/\/$/, "");
}

async function sendDrawing() {
  const base = apiBase();
  if (!base || base.includes("PLACEHOLDER")) {
    setStatus("Set API_BASE in web/config.js to your Worker URL.", "error");
    return;
  }

  const name = drawerName.value.trim();
  if (!name) {
    setStatus("Enter a name first.", "error");
    drawerName.focus();
    return;
  }

  const { payload, w, h } = buildPayload();
  sendBtn.disabled = true;
  setStatus("Sending…");

  try {
    const res = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Drawing-Name": name,
      },
      body: payload,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    setStatus(`Sent! Thanks, ${name} (${w}×${h})`, "ok");
  } catch (err) {
    console.error(err);
    setStatus(err.message || "Upload failed", "error");
  } finally {
    sendBtn.disabled = false;
  }
}

// Palette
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
  paletteEl.appendChild(btn);
});

fgSwatch.style.background = color;
bgSwatch.style.background = bgColor;

toolButtons.forEach((btn) => {
  btn.addEventListener("click", () => selectTool(btn.dataset.tool));
});

canvas.addEventListener("pointerdown", onPointerDown);
canvas.addEventListener("pointermove", onPointerMove);
canvas.addEventListener("pointerup", onPointerUp);
canvas.addEventListener("pointercancel", onPointerUp);
canvas.addEventListener("pointerleave", onPointerUp);

sendBtn.addEventListener("click", sendDrawing);

clearCanvas();
selectTool("pencil");
setStatus("Draw something, enter your name, then Send.");
