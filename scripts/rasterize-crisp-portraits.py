#!/usr/bin/env python3
"""Rasterize crispEdges pixel-path portrait SVGs into hard-edged PNGs.

Paints black path rects onto a transparent canvas (skips white background
rects). No Cairo anti-alias — nearest-neighbor @1× and @2× outputs.

Every portrait is framed the same way: crop to ink, then letterbox into a
square where the content's longest side fills FILL_RATIO of the canvas
(equal margin on all sides). That keeps full heads visible at a consistent
visual scale in the picker and on the stamp.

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

# Content's longest side occupies this fraction of the output square.
# 0.55 → ~22.5% transparent margin on each side so hair/chin that sit on the
# SVG viewBox edge still read as "full face" in picker thumbs (not edge-flush).
FILL_RATIO = 0.55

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
    """Paint black ink paths only; skip white fills (bg / face paper).

    Uses the union of the SVG viewBox and all black-path rects as the canvas
    so ink that sits on (or slightly past) the viewBox edge is not clipped
    before framing.
    """
    ox, oy, vw, vh = parse_viewbox(text)
    # Collect black ink rects in absolute SVG coords first.
    rects: list[tuple[int, int, int, int]] = []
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
            if w <= 0 or h <= 0:
                continue
            rects.append((x, y, x + w, y + h))
    if not rects:
        return np.zeros((max(1, vh), max(1, vw), 4), dtype=np.uint8)
    min_x = min(ox, min(r[0] for r in rects))
    min_y = min(oy, min(r[1] for r in rects))
    max_x = max(ox + vw, max(r[2] for r in rects))
    max_y = max(oy + vh, max(r[3] for r in rects))
    # 1px safety pad so edge-touching ink isn't flush in the paint buffer.
    min_x -= 1
    min_y -= 1
    max_x += 1
    max_y += 1
    cw, ch = max_x - min_x, max_y - min_y
    canvas = np.zeros((ch, cw, 4), dtype=np.uint8)
    for x0, y0, x1, y1 in rects:
        xs, ys = x0 - min_x, y0 - min_y
        xe, ye = x1 - min_x, y1 - min_y
        canvas[ys:ye, xs:xe] = (0, 0, 0, 255)
    return canvas


def content_crop(arr: np.ndarray, pad: int = 0) -> np.ndarray:
    alpha = arr[..., 3] > 0
    if not alpha.any():
        return arr
    ys, xs = np.where(alpha)
    y0, y1 = max(0, int(ys.min()) - pad), min(arr.shape[0], int(ys.max()) + 1 + pad)
    x0, x1 = max(0, int(xs.min()) - pad), min(arr.shape[1], int(xs.max()) + 1 + pad)
    return arr[y0:y1, x0:x1]


def frame_ink_square(
    arr: np.ndarray,
    size: int,
    *,
    fill_ratio: float = FILL_RATIO,
) -> Image.Image:
    """Crop to ink and letterbox into size×size with equal margin.

    The content's longest side fills ``fill_ratio`` of the square so every
    portrait has the same relative scale and breathing room.
    """
    cropped = content_crop(arr, pad=0)
    im = Image.fromarray(cropped, "RGBA")
    w, h = im.size
    if w == 0 or h == 0:
        return Image.new("RGBA", (size, size), (0, 0, 0, 0))
    fill_ratio = max(0.4, min(0.92, float(fill_ratio)))
    inner = max(1, int(round(size * fill_ratio)))
    scale = min(inner / w, inner / h)
    nw = max(1, int(round(w * scale)))
    nh = max(1, int(round(h * scale)))
    resized = im.resize((nw, nh), Image.Resampling.NEAREST)
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.paste(resized, ((size - nw) // 2, (size - nh) // 2), resized)
    return canvas


# Back-compat alias used by ad-hoc scripts / sheet re-pad.
def fit_square(arr: np.ndarray, size: int, *, margin: float | None = None) -> Image.Image:
    if margin is None:
        return frame_ink_square(arr, size)
    fill = max(0.4, min(0.92, 1.0 - 2.0 * float(margin)))
    return frame_ink_square(arr, size, fill_ratio=fill)


def rasterize_one(svg: Path, stem: str) -> None:
    painted = paint_svg(svg.read_text())
    opaque = float((painted[..., 3] > 0).mean()) if painted.size else 0.0
    if opaque < 0.005:
        raise ValueError(f"{svg.name}: no black ink painted")
    im = frame_ink_square(painted, 64, fill_ratio=FILL_RATIO)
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
    # Report final margin in pixels for verification.
    a = np.array(im)
    ink = a[..., 3] > 0
    ys, xs = np.where(ink)
    top, bot = int(ys.min()), 63 - int(ys.max())
    left, right = int(xs.min()), 63 - int(xs.max())
    print(
        f"{stem}: opaque={opaque:.1%} frame margins TBLR="
        f"{top},{bot},{left},{right} from {svg.name}"
    )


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
