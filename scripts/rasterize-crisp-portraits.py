#!/usr/bin/env python3
"""Rasterize black-ink portrait SVGs into hard-edged PNGs (no polarity invert).

Paints black path rects onto a transparent canvas (skips white background
rects). No Cairo anti-alias — nearest-neighbor @1× and @2× outputs.

Framing: letterbox the FULL SVG viewBox into the output frame. Do NOT
content-crop or cover-crop (those chop faces / invent framing).

Slug/name mapping comes from each SVG <title> (and known short-slug aliases)
so web asset names stay stable while source files keep full person names.

    python3 scripts/rasterize-crisp-portraits.py
    python3 scripts/rasterize-crisp-portraits.py "SVG/portraits-svg 3"
"""

from __future__ import annotations

import json
import re
import sys
import unicodedata
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SVG_DIR = ROOT / "web" / "assets" / "svg" / "portraits"
PNG_DIR = ROOT / "web" / "assets" / "portraits"
MANIFEST = ROOT / "web" / "assets" / "manifest.json"

RECT_RE = re.compile(
    r"M\s*(-?\d+)\s+(-?\d+)\s*h\s*(-?\d+)\s*v\s*(-?\d+)\s*h\s*(-?\d+)\s*z?",
    re.I,
)

# Stable short slugs used by the Paint UI / name matching.
KNOWN_SLUGS: dict[str, str] = {
    "alicia ville": "alicia",
    "alinda van der gaag": "alinda",
    "baptiste sene": "baptiste",
    "baptiste sené": "baptiste",
    "chiapei lai": "chiapei",
    "chris-ryan houngbedji": "chris-ryan",
    "chris ryan houngbedji": "chris-ryan",
    "daphne menheere": "daphne",
    "elisabet calabuig": "elisabet",
    "eric van dorst": "eric",
    "erik vlemmix": "erik",
    "frank van der blom": "frank",
    "gabriel hohenstein": "gabriel",
    "ingeborg van den hurk": "ingeborg",
    "isabelle laros": "isabelle",
    "jan-geert munneke": "jan-geert",
    "jan geert munneke": "jan-geert",
    "jeroen kanters": "jeroen",
    "jeroen van den brink": "jeroen-vdb",
    "joris van de weyer": "joris",
    "julia rodriguez": "julia-rodriguez",
    "júlia rodríguez": "julia-rodriguez",
    "karin dulker": "karin",
    "karin dülker": "karin",
    "lennie van der velden": "lennie",
    "malena buis": "malena",
    "manuel reale": "manuel",
    "marine kerdafrec": "marine",
    "monique smets-marcelis": "monique",
    "monique smets marcelis": "monique",
    "nicolas schmitt": "nicolas",
    "noud claassen": "noud",
    "randy bos": "randy",
    "remy magnee": "remy",
    "rik van reijen": "rik",
    "rina strydom": "rina",
    "robert fienieg": "robert",
    "rodolfo rangel": "rodolfo",
    "ronald te vruchte": "ronald",
    "sander dirks": "sander",
    "sanne wortelboer": "sanne",
    "shun-fa yang": "shun-fa",
    "shun fa yang": "shun-fa",
    "silvy brindaban": "silvy",
    "sjoerd hoyinck": "sjoerd",
    "sophie laude": "sophie",
    "srushti gore": "srushti",
    "taco dietvorst": "taco",
    "tessa van abkoude": "tessa",
    "teun van wetten": "teun",
    "willemijn van grinsven": "willemijn",
}


def fold_key(s: str) -> str:
    """Lowercase + strip accents for slug lookup."""
    norm = unicodedata.normalize("NFKD", s)
    ascii_only = "".join(ch for ch in norm if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", ascii_only).strip().lower()


def parse_viewbox(text: str) -> tuple[int, int, int, int]:
    m = re.search(r'viewBox\s*=\s*"([^"]+)"', text)
    if not m:
        raise ValueError("missing viewBox")
    parts = [float(x) for x in m.group(1).replace(",", " ").split()]
    return int(parts[0]), int(parts[1]), int(parts[2]), int(parts[3])


def parse_title(text: str, fallback: str) -> str:
    m = re.search(r"<title>([^<]+)</title>", text)
    if m:
        return m.group(1).strip()
    m = re.search(r'aria-label="([^"]+)"', text)
    if m:
        return m.group(1).strip()
    return fallback


def parse_color(s: str) -> tuple[int, int, int, int]:
    s = s.strip().lower()
    if s == "black" or s == "#000" or s == "#000000":
        return (0, 0, 0, 255)
    if s == "white" or s == "#fff" or s == "#ffffff":
        return (255, 255, 255, 255)
    if s.startswith("#") and len(s) == 7:
        return tuple(int(s[i : i + 2], 16) for i in (1, 3, 5)) + (255,)  # type: ignore[return-value]
    raise ValueError(f"unsupported color {s}")


def paint_svg(text: str) -> np.ndarray:
    """Paint black ink paths on the SVG viewBox (no crop). Skip white fills."""
    ox, oy, vw, vh = parse_viewbox(text)
    canvas = np.zeros((max(1, vh), max(1, vw), 4), dtype=np.uint8)
    for m in re.finditer(r"<path\s+([^>]+)/?>", text):
        attrs = m.group(1)
        fm = re.search(r'fill="([^"]+)"', attrs)
        dm = re.search(r'd="([^"]+)"', attrs)
        if not fm or not dm:
            continue
        try:
            color = parse_color(fm.group(1))
        except ValueError:
            continue
        if color[0] > 200 and color[1] > 200 and color[2] > 200:
            continue
        for r in RECT_RE.finditer(dm.group(1)):
            x, y, w, h, _w2 = map(int, r.groups())
            if w < 0:
                x, w = x + w, -w
            if h < 0:
                y, h = y + h, -h
            if w <= 0 or h <= 0:
                continue
            x0, y0 = x - ox, y - oy
            x1, y1 = x0 + w, y0 + h
            if x1 <= 0 or y1 <= 0 or x0 >= vw or y0 >= vh:
                continue
            xs, ys = max(0, x0), max(0, y0)
            xe, ye = min(vw, x1), min(vh, y1)
            canvas[ys:ye, xs:xe] = (0, 0, 0, 255)
    return canvas


# Wider than tall — buddy-canvas vibe; letterbox keeps full faces.
OUT_W = 80
OUT_H = 64


def letterbox(arr: np.ndarray, out_w: int = OUT_W, out_h: int = OUT_H) -> Image.Image:
    """Fit the FULL viewBox into the frame (contain). Never crop ink."""
    im = Image.fromarray(arr, "RGBA")
    w, h = im.size
    if w == 0 or h == 0:
        return Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
    scale = min(out_w / w, out_h / h)
    nw = max(1, int(round(w * scale)))
    nh = max(1, int(round(h * scale)))
    resized = im.resize((nw, nh), Image.Resampling.NEAREST)
    canvas = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
    canvas.paste(resized, ((out_w - nw) // 2, (out_h - nh) // 2), resized)
    return canvas


def slug_for(title: str, filename_stem: str) -> str:
    key = fold_key(title)
    if key in KNOWN_SLUGS:
        return KNOWN_SLUGS[key]
    # First-name style fallback from known map by matching start.
    first = key.split(" ")[0]
    for k, slug in KNOWN_SLUGS.items():
        if k == first or k.startswith(first + " "):
            return slug
    # Last resort: first token of filename before surname noise.
    stem_key = fold_key(filename_stem.replace("-", " "))
    if stem_key in KNOWN_SLUGS:
        return KNOWN_SLUGS[stem_key]
    return re.sub(r"[^a-z0-9]+", "-", fold_key(title)).strip("-")


def rasterize_one(svg: Path, stem: str, title: str) -> dict:
    text = svg.read_text()
    painted = paint_svg(text)
    opaque = float((painted[..., 3] > 0).mean()) if painted.size else 0.0
    if opaque < 0.005:
        raise ValueError(f"{svg.name}: no black ink painted")
    im = letterbox(painted, OUT_W, OUT_H)
    PNG_DIR.mkdir(parents=True, exist_ok=True)
    im.save(PNG_DIR / f"{stem}.png", optimize=True)
    im.resize((OUT_W * 2, OUT_H * 2), Image.Resampling.NEAREST).save(
        PNG_DIR / f"{stem}@2x.png", optimize=True
    )
    dest_svg = SVG_DIR / f"{stem}.svg"
    SVG_DIR.mkdir(parents=True, exist_ok=True)
    dest_svg.write_text(text)
    print(
        f"{stem}: opaque={opaque:.1%} viewBox={painted.shape[1]}x{painted.shape[0]} "
        f"→ {OUT_W}x{OUT_H} letterbox from {svg.name} ({title})"
    )
    return {
        "name": title,
        "slug": stem,
        "file": f"assets/portraits/{stem}.png",
        "picker": f"assets/portraits/{stem}@2x.png",
        "svg": f"assets/svg/portraits/{stem}.svg",
    }


def build_name_to_slug(portraits: list[dict]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for p in portraits:
        slug = p["slug"]
        name = p["name"]
        mapping[fold_key(name)] = slug
        mapping[slug] = slug
        mapping[fold_key(slug.replace("-", " "))] = slug
        first = fold_key(name).split(" ")[0]
        # Prefer unambiguous first-name bindings; skip collisions.
        if first and first not in mapping:
            mapping[first] = slug
        # Accent-stripped variants already via fold_key.
    # Explicit aliases that differ from titles.
    mapping.setdefault("baptiste sene", "baptiste")
    mapping.setdefault("julia rodriguez", "julia-rodriguez")
    mapping.setdefault("julia", "julia-rodriguez")
    mapping.setdefault("karin dulker", "karin")
    mapping.setdefault("jeroen van den brink", "jeroen-vdb")
    return mapping


def update_manifest(portraits: list[dict]) -> None:
    data = json.loads(MANIFEST.read_text()) if MANIFEST.exists() else {}
    stickers = data.get("stickers", [])
    # Drop old portrait nameToSlug keys; rebuild from current set + keep sticker keys.
    old_map = data.get("nameToSlug", {})
    portrait_slugs = {p["slug"] for p in portraits}
    kept = {
        k: v
        for k, v in old_map.items()
        if v not in portrait_slugs and not str(v).startswith("assets/portraits")
    }
    # If a key pointed at a portrait slug, drop it (rebuilt below).
    kept = {k: v for k, v in kept.items() if v not in portrait_slugs}
    name_to_slug = {**kept, **build_name_to_slug(portraits)}
    out = {
        "portraits": sorted(portraits, key=lambda p: fold_key(p["name"])),
        "stickers": stickers,
        "nameToSlug": dict(sorted(name_to_slug.items(), key=lambda kv: kv[0])),
    }
    MANIFEST.write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n")
    print(f"manifest: {len(out['portraits'])} portraits, {len(out['stickers'])} stickers")


def main() -> int:
    extras = [Path(p) for p in sys.argv[1:]]
    sources: list[Path] = []
    # Prefer explicit dirs (e.g. SVG/portraits-svg 3) over web copies when given.
    if not extras and SVG_DIR.is_dir():
        sources.extend(sorted(SVG_DIR.glob("*.svg")))
    for extra in extras:
        if extra.is_file() and extra.suffix.lower() == ".svg":
            sources.append(extra)
        elif extra.is_dir():
            sources.extend(sorted(extra.glob("*.svg")))
    if not sources:
        print(f"no SVGs in args or {SVG_DIR}", file=sys.stderr)
        return 1

    by_slug: dict[str, tuple[Path, str]] = {}
    for path in sources:
        title = parse_title(path.read_text(), path.stem.replace("-", " ").title())
        slug = slug_for(title, path.stem)
        by_slug[slug] = (path, title)

    portraits: list[dict] = []
    for slug, (path, title) in sorted(by_slug.items(), key=lambda kv: fold_key(kv[1][1])):
        try:
            portraits.append(rasterize_one(path, slug, title))
        except Exception as exc:  # noqa: BLE001
            print(f"FAIL {slug}: {exc}", file=sys.stderr)
    if not portraits:
        return 1
    update_manifest(portraits)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
