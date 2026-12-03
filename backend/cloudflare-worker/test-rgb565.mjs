/**
 * Local checks for DBUDY1 encode/validate (no Cloudflare login needed).
 * Run: node test-rgb565.mjs
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const workerSrc = readFileSync(join(__dirname, "src/worker.js"), "utf8");

const helperSrc = workerSrc.match(
  /function rgb565Info[\s\S]*?function isValidRgb565\(buf\) \{\n  return rgb565Info\(buf\)\.ok;\n\}/
)?.[0];
if (!helperSrc) {
  console.error("Could not extract rgb565Info from worker.js");
  process.exit(1);
}
const fn = new Function(`${helperSrc}; return { rgb565Info, isValidRgb565 };`);
const { rgb565Info, isValidRgb565 } = fn();

function encode(w, h, fill = 0xf800) {
  const expected = 11 + Math.max(0, w) * Math.max(0, h) * 2;
  const buf = new ArrayBuffer(Math.max(expected, 11));
  const u8 = new Uint8Array(buf);
  const view = new DataView(buf);
  const magic = "DBUDY1";
  for (let i = 0; i < 6; i++) u8[i] = magic.charCodeAt(i);
  u8[6] = 0;
  view.setUint16(7, w, true);
  view.setUint16(9, h, true);
  for (let i = 11; i + 1 < buf.byteLength; i += 2) view.setUint16(i, fill, true);
  return buf;
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const cases = [
  [160, 128, true],
  [128, 160, true],
  [128, 128, true],
  [1, 1, true],
  [161, 128, false],
  [160, 161, false],
  [0, 128, false],
];

for (const [w, h, ok] of cases) {
  const payload = encode(w, h);
  const info = rgb565Info(payload);
  assert(info.ok === ok, `${w}×${h} expected ok=${ok} got ${JSON.stringify(info)}`);
  console.log(`ok  ${w}×${h} → ${info.ok ? "accept" : "reject (" + info.reason + ")"}`);
}

{
  const buf = encode(160, 128);
  new Uint8Array(buf)[0] = 0x41;
  assert(!isValidRgb565(buf), "bad magic should fail");
  console.log("ok  bad magic → reject");
}

{
  const buf = encode(160, 128).slice(0, 100);
  assert(!isValidRgb565(buf), "truncated should fail");
  console.log("ok  truncated → reject");
}

{
  const buf = encode(160, 128);
  assert(buf.byteLength === 11 + 160 * 128 * 2, "byte length");
  assert(isValidRgb565(buf), "160×128 must pass repo validator");
  console.log("ok  web landscape 160×128 payload passes");
}

console.log("\nAll local rgb565 checks passed.");
