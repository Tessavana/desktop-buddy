#!/usr/bin/env python3
"""Rasterize crispEdges pixel-path sticker SVGs into hard-edged PNGs.

These SVGs are already 1×1 path rects (from the taco sticker sheet). CairoSVG
anti-aliases them; this painter fills each rect onto a bitmap with no AA.

  python3 scripts/rasterize-crisp-stickers.py
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SVG_DIR = ROOT / "web" / "assets" / "svg" / "stickers"
PNG_DIR = ROOT / "web" / "assets" / "stickers"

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
    s = s.strip()
    if s.startswith("#") and len(s) == 7:
        return tuple(int(s[i : i + 2], 16) for i in (1, 3, 5)) + (255,)  # type: ignore[return-value]
    raise ValueError(f"unsupported color {s}")


def paint_svg(text: str) -> np.ndarray:
    ox, oy, vw, vh = parse_viewbox(text)
    canvas = np.zeros((vh, vw, 4), dtype=np.uint8)
    for m in re.finditer(r"<path\s+([^>]+)/?>", text):
        attrs = m.group(1)
        fm = re.search(r'fill="([^"]+)"', attrs)
        dm = re.search(r'd="([^"]+)"', attrs)
        if not fm or not dm:
            continue
        color = parse_color(fm.group(1))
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
            canvas[ys:ye, xs:xe] = color
    return canvas


def content_crop(arr: np.ndarray) -> np.ndarray:
    alpha = arr[..., 3] > 0
    if not alpha.any():
        return arr
    ys, xs = np.where(alpha)
    y0, y1 = max(0, int(ys.min()) - 1), min(arr.shape[0], int(ys.max()) + 2)
    x0, x1 = max(0, int(xs.min()) - 1), min(arr.shape[1], int(xs.max()) + 2)
    return arr[y0:y1, x0:x1]


def main() -> int:
    if not SVG_DIR.is_dir():
        print(f"missing {SVG_DIR}", file=sys.stderr)
        return 1
    PNG_DIR.mkdir(parents=True, exist_ok=True)
    for svg in sorted(SVG_DIR.glob("*.svg")):
        arr = content_crop(paint_svg(svg.read_text()))
        im = Image.fromarray(arr, "RGBA")
        im.save(PNG_DIR / f"{svg.stem}.png", optimize=True)
        im.resize((im.width * 2, im.height * 2), Image.NEAREST).save(
            PNG_DIR / f"{svg.stem}@2x.png", optimize=True
        )
        print(f"{svg.stem}: {im.size}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
