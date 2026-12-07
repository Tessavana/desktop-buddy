#!/usr/bin/env python3
"""Rasterize crispEdges pixel-path portrait SVGs into hard-edged PNGs.

Paints black path rects onto a transparent canvas (skips white background
rects). No Cairo anti-alias — nearest-neighbor @1× and @2× outputs.

Framing: keep the SVG viewBox as designed — letterbox the full canvas into
the output square. Do NOT content-crop to ink (that was cutting faces).

  python3 scripts/rasterize-crisp-portraits.py
  python3 scripts/rasterize-crisp-portraits.py "SVG/portraits-svg 3"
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


# Wider than tall — matches buddy canvas vibe and avoids empty side bars
# that square letterboxing left on portrait-oriented SVG viewBoxes.
OUT_W = 80
OUT_H = 64


def content_crop(arr: np.ndarray, pad: int = 0) -> np.ndarray:
    """Trim empty transparent margin. pad=0 avoids reintroducing side gutters."""
    alpha = arr[..., 3] > 0
    if not alpha.any():
        return arr
    ys, xs = np.where(alpha)
    y0 = max(0, int(ys.min()) - pad)
    y1 = min(arr.shape[0], int(ys.max()) + 1 + pad)
    x0 = max(0, int(xs.min()) - pad)
    x1 = min(arr.shape[1], int(xs.max()) + 1 + pad)
    return arr[y0:y1, x0:x1]


def fit_cover(arr: np.ndarray, out_w: int = OUT_W, out_h: int = OUT_H) -> Image.Image:
    """Scale ink to fully cover the wider frame (no empty side bars)."""
    cropped = content_crop(arr, pad=0)
    im = Image.fromarray(cropped, "RGBA")
    w, h = im.size
    if w == 0 or h == 0:
        return Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
    # Cover the wider frame so L/R aren't empty transparent gutters.
    scale = max(out_w / w, out_h / h)
    nw = max(1, int(round(w * scale)))
    nh = max(1, int(round(h * scale)))
    resized = im.resize((nw, nh), Image.Resampling.NEAREST)
    canvas = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
    canvas.paste(resized, ((out_w - nw) // 2, (out_h - nh) // 2), resized)
    return canvas


# Back-compat for callers that still pass ndarray + optional margin.
def fit_square(arr: np.ndarray, size: int, *, margin: float | None = None) -> Image.Image:
    del margin
    # Keep a square API for stickers/scripts; portraits use fit_cover via rasterize_one.
    return fit_cover(arr, size, size)


def letterbox_square(arr: np.ndarray, size: int) -> Image.Image:
    return fit_cover(arr, size, size)


def rasterize_one(svg: Path, stem: str) -> None:
    painted = paint_svg(svg.read_text())
    opaque = float((painted[..., 3] > 0).mean()) if painted.size else 0.0
    if opaque < 0.005:
        raise ValueError(f"{svg.name}: no black ink painted")
    im = fit_cover(painted, OUT_W, OUT_H)
    PNG_DIR.mkdir(parents=True, exist_ok=True)
    im.save(PNG_DIR / f"{stem}.png", optimize=True)
    im.resize((OUT_W * 2, OUT_H * 2), Image.Resampling.NEAREST).save(
        PNG_DIR / f"{stem}@2x.png", optimize=True
    )
    dest_svg = SVG_DIR / f"{stem}.svg"
    if svg.resolve() != dest_svg.resolve():
        SVG_DIR.mkdir(parents=True, exist_ok=True)
        dest_svg.write_text(svg.read_text())
    print(
        f"{stem}: opaque={opaque:.1%} viewBox={painted.shape[1]}x{painted.shape[0]} "
        f"→ {OUT_W}x{OUT_H} from {svg.name}"
    )


def main() -> int:
    extras = [Path(p) for p in sys.argv[1:]]
    sources: list[tuple[Path, str]] = []
    # Prefer explicit dirs (e.g. SVG/portraits-svg 3) over web copies when given.
    if not extras and SVG_DIR.is_dir():
        for svg in sorted(SVG_DIR.glob("*.svg")):
            sources.append((svg, svg.stem))
    for extra in extras:
        if extra.is_file() and extra.suffix.lower() == ".svg":
            sources.append((extra, extra.stem))
        elif extra.is_dir():
            for svg in sorted(extra.glob("*.svg")):
                sources.append((svg, svg.stem))
    if not sources:
        print(f"no SVGs in args or {SVG_DIR}", file=sys.stderr)
        return 1
    by_stem: dict[str, Path] = {}
    for path, stem in sources:
        by_stem[stem] = path
    for stem, path in sorted(by_stem.items()):
        try:
            rasterize_one(path, stem)
        except Exception as exc:  # noqa: BLE001
            print(f"FAIL {stem}: {exc}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
