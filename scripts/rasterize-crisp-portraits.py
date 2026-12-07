#!/usr/bin/env python3
"""Rasterize crispEdges pixel-path portrait SVGs into hard-edged PNGs.

Paints black path rects onto a transparent canvas (skips white background
rects). No Cairo anti-alias — nearest-neighbor @1× and @2× outputs.

  python3 scripts/rasterize-crisp-portraits.py
  python3 scripts/rasterize-crisp-portraits.py /path/to/extra-svg-dir
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SVG_DIR = ROOT / "web" / "assets" / "svg" / "portraits"
PNG_DIR = ROOT / "web" / "assets" / "portraits"

RECT_RE = re.compile(
    r"M\s*(-?\d+)\s+(-?\d+)\s*h\s*(-?\d+)\s*v\s*(-?\d+)\s*h\s*(-?\d+)\s*z?",
    re.I,
)


def parse_viewbox(text: str) -> tuple[int, int, int, int]:
    m = re.search(r'viewBox\s*=\s*"([^"]+)"', text)
    if not m:
        raise ValueError("missing viewBox")
    parts = [float(x) for x in m.group(1).replace(",", " ").split()]
    return int(parts[0]), int(parts[1]), int(parts[2]), int(parts[3])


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
    """Paint black ink paths only; skip white fills (bg / face paper)."""
    ox, oy, vw, vh = parse_viewbox(text)
    canvas = np.zeros((vh, vw, 4), dtype=np.uint8)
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
        # Skip white / near-white (paper). Only black ink becomes opaque pixels.
        if color[0] > 200 and color[1] > 200 and color[2] > 200:
            continue
        for r in RECT_RE.finditer(dm.group(1)):
            x, y, w, h, _w2 = map(int, r.groups())
            if w < 0:
                x, w = x + w, -w
            if h < 0:
                y, h = y + h, -h
            x0, y0 = x - ox, y - oy
            x1, y1 = x0 + w, y0 + h
            if x1 <= 0 or y1 <= 0 or x0 >= vw or y0 >= vh:
                continue
            xs, ys = max(0, x0), max(0, y0)
            xe, ye = min(vw, x1), min(vh, y1)
            canvas[ys:ye, xs:xe] = (0, 0, 0, 255)
    return canvas


def content_crop(arr: np.ndarray, pad: int = 1) -> np.ndarray:
    alpha = arr[..., 3] > 0
    if not alpha.any():
        return arr
    ys, xs = np.where(alpha)
    y0, y1 = max(0, int(ys.min()) - pad), min(arr.shape[0], int(ys.max()) + 1 + pad)
    x0, x1 = max(0, int(xs.min()) - pad), min(arr.shape[1], int(xs.max()) + 1 + pad)
    return arr[y0:y1, x0:x1]


def fit_square(arr: np.ndarray, size: int, *, margin: float = 0.12) -> Image.Image:
    """Letterbox into size×size with margin so faces aren't clipped at the edge."""
    im = Image.fromarray(arr, "RGBA")
    w, h = im.size
    if w == 0 or h == 0:
        return Image.new("RGBA", (size, size), (0, 0, 0, 0))
    inner = max(1, int(round(size * (1.0 - 2.0 * margin))))
    scale = min(inner / w, inner / h)
    nw = max(1, int(round(w * scale)))
    nh = max(1, int(round(h * scale)))
    resized = im.resize((nw, nh), Image.Resampling.NEAREST)
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.paste(resized, ((size - nw) // 2, (size - nh) // 2), resized)
    return canvas


def rasterize_one(svg: Path, stem: str) -> None:
    # Keep the SVG viewBox framing (designed margins). Only trim empty
    # exterior if the viewBox is huge; always letterbox with margin so
    # hair/chin aren't flush against the PNG edge in picker/stamps.
    painted = paint_svg(svg.read_text())
    opaque = float((painted[..., 3] > 0).mean()) if painted.size else 0.0
    if opaque < 0.005:
        raise ValueError(f"{svg.name}: no black ink painted")
    # Light crop only when >35% of the canvas is empty border.
    h, w = painted.shape[:2]
    cropped = content_crop(painted, pad=max(4, min(h, w) // 20))
    ch, cw = cropped.shape[:2]
    if ch * cw < 0.65 * h * w:
        arr = cropped
    else:
        arr = painted
    im = fit_square(arr, 64, margin=0.10)
    PNG_DIR.mkdir(parents=True, exist_ok=True)
    im.save(PNG_DIR / f"{stem}.png", optimize=True)
    im.resize((128, 128), Image.Resampling.NEAREST).save(
        PNG_DIR / f"{stem}@2x.png", optimize=True
    )
    # Keep a slug-named SVG copy in the web tree when source lives elsewhere.
    dest_svg = SVG_DIR / f"{stem}.svg"
    if svg.resolve() != dest_svg.resolve():
        SVG_DIR.mkdir(parents=True, exist_ok=True)
        dest_svg.write_text(svg.read_text())
    print(f"{stem}: opaque={opaque:.1%} from {svg.name}")


def main() -> int:
    extras = [Path(p) for p in sys.argv[1:]]
    sources: list[tuple[Path, str]] = []
    if SVG_DIR.is_dir():
        for svg in sorted(SVG_DIR.glob("*.svg")):
            sources.append((svg, svg.stem))
    for extra in extras:
        if extra.is_file() and extra.suffix.lower() == ".svg":
            sources.append((extra, extra.stem))
        elif extra.is_dir():
            for svg in sorted(extra.glob("*.svg")):
                sources.append((svg, svg.stem))
    if not sources:
        print(f"no SVGs in {SVG_DIR} or args", file=sys.stderr)
        return 1
    # Last write wins per stem (extras can override).
    by_stem: dict[str, Path] = {}
    for path, stem in sources:
        by_stem[stem] = path
    for stem, path in sorted(by_stem.items()):
        try:
            rasterize_one(path, stem)
        except Exception as exc:  # noqa: BLE001 — report and continue
            print(f"FAIL {stem}: {exc}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
