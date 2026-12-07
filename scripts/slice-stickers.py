#!/usr/bin/env python3
"""Slice office portrait + taco/design sticker sheets into web assets.

Source sheets live in the Project store (not committed). Re-run when art changes:
  python3 scripts/slice-stickers.py /path/to/stickers/

Outputs (under web/assets/):
  - portraits/*.png (+ @2x) — clean 1-bit ink on transparent
  - stickers/*.png (+ @2x) — color stickers, gray sheet bg keyed out
  - svg/portraits/*.svg + svg/stickers/*.svg — potrace vector silhouettes
  - manifest.json

Do NOT hand-redraw icons — only slice/clean/vectorize from the sheets.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "web" / "assets"

# Sheet 1: black ink on light paper — 7 columns × 3 rows (17 faces)
PORTRAIT_1 = [
    "Jeroen",
    "Daphne",
    "Ronald",
    "Taco",
    "Robert",
    "Gabriel",
    "Silvy",
    "Sophie",
    "Rodolfo",
    "Joris",
    "Randy",
    "Elisabet",
    "Sanne",
    "Baptiste",
    "Remy",
    "Teun",
    "Julia",
]

# Sheet 2: sticker-style (dark heads) — 7 × 3 (18 faces)
PORTRAIT_2 = [
    "Sander",
    "Ryan",
    "Bino",
    "Frank",
    "Debora",
    "Korine",
    "Sitore",
    "Sandra",
    "Tessa",
    "Erik",
    "Maur",
    "Nicolas",
    "Gerbrand",
    "Andre",
    "Lennie",
    "Glenda",
    "Riti",
    "Stephen-Ed",
]

# Sheet 3: sticker-style leftover — 3 × 3
PORTRAIT_3 = [
    "Eric",
    "Alicia",
    "Jan-Geert",
    "Manuel",
    "Isabelle",
    "Marine",
    "Willemijn",
    "Malena",
    "Srushti",
]

TACO_STICKERS = [
    "Coffee",
    "Coffee?",
    "Heart",
    "Thanks Taco",
    "Ping Pong",
    "Note",
    "Taco",
    "Computer",
    "Lunch",
    "Table Football",
    "Sketchbook",
    "Plant",
    "Christmas Tree",
    "Office",
    "AH Walk",
    "Pinterest",
    "Rhino",
    "CAD",
    "Design",
    "Star",
]

# design-stickers.png is a single horizontal row of 4 (not 2×2)
DESIGN_STICKERS = [
    "3D Printer",
    "Prototyping",
    "Sketching",
    "Materials",
]


def slugify(name: str) -> str:
    s = name.strip().lower()
    s = s.replace("?", "-q")
    s = re.sub(r"[^a-z0-9]+", "-", s)
    return s.strip("-") or "item"


def otsu_threshold(gray: np.ndarray) -> int:
    hist = np.bincount(gray.ravel(), minlength=256).astype(np.float64)
    total = gray.size
    if total == 0:
        return 128
    sum_total = np.dot(np.arange(256), hist)
    sum_b = 0.0
    w_b = 0.0
    max_var = -1.0
    threshold = 128
    for t in range(256):
        w_b += hist[t]
        if w_b == 0:
            continue
        w_f = total - w_b
        if w_f == 0:
            break
        sum_b += t * hist[t]
        m_b = sum_b / w_b
        m_f = (sum_total - sum_b) / w_f
        var = w_b * w_f * (m_b - m_f) ** 2
        if var > max_var:
            max_var = var
            threshold = t
    return int(threshold)


def binary_dilate(mask: np.ndarray) -> np.ndarray:
    pad = np.pad(mask.astype(np.uint8), 1, mode="constant")
    acc = np.zeros_like(pad)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            acc = np.maximum(acc, np.roll(np.roll(pad, dy, 0), dx, 1))
    return acc[1:-1, 1:-1].astype(bool)


def binary_erode(mask: np.ndarray) -> np.ndarray:
    pad = np.pad(mask.astype(np.uint8), 1, mode="constant", constant_values=1)
    acc = np.ones_like(pad)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            acc = np.minimum(acc, np.roll(np.roll(pad, dy, 0), dx, 1))
    return acc[1:-1, 1:-1].astype(bool)


def binary_open(mask: np.ndarray, iterations: int = 1) -> np.ndarray:
    out = mask
    for _ in range(iterations):
        out = binary_erode(out)
        out = binary_dilate(out)
    return out


def binary_close(mask: np.ndarray, iterations: int = 1) -> np.ndarray:
    out = mask
    for _ in range(iterations):
        out = binary_dilate(out)
        out = binary_erode(out)
    return out


def remove_small_components(mask: np.ndarray, min_size: int) -> np.ndarray:
    h, w = mask.shape
    visited = np.zeros_like(mask, dtype=bool)
    out = np.zeros_like(mask, dtype=bool)
    for y in range(h):
        for x in range(w):
            if not mask[y, x] or visited[y, x]:
                continue
            stack = [(y, x)]
            visited[y, x] = True
            comp = []
            while stack:
                cy, cx = stack.pop()
                comp.append((cy, cx))
                for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                    if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not visited[ny, nx]:
                        visited[ny, nx] = True
                        stack.append((ny, nx))
            if len(comp) >= min_size:
                for cy, cx in comp:
                    out[cy, cx] = True
    return out


def content_bbox(mask: np.ndarray, pad: int = 2) -> tuple[int, int, int, int]:
    ys, xs = np.where(mask)
    if len(xs) == 0:
        h, w = mask.shape
        return 0, 0, w, h
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    h, w = mask.shape
    return max(0, x0 - pad), max(0, y0 - pad), min(w, x1 + pad), min(h, y1 + pad)


def largest_component(mask: np.ndarray) -> np.ndarray:
    """Return a boolean mask containing only the largest connected True component."""
    h, w = mask.shape
    visited = np.zeros_like(mask, dtype=bool)
    best: list[tuple[int, int]] = []
    for y in range(h):
        for x in range(w):
            if not mask[y, x] or visited[y, x]:
                continue
            stack = [(y, x)]
            visited[y, x] = True
            comp: list[tuple[int, int]] = []
            while stack:
                cy, cx = stack.pop()
                comp.append((cy, cx))
                for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                    if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not visited[ny, nx]:
                        visited[ny, nx] = True
                        stack.append((ny, nx))
            if len(comp) > len(best):
                best = comp
    out = np.zeros_like(mask, dtype=bool)
    for cy, cx in best:
        out[cy, cx] = True
    return out


def to_clean_ink(rgba: Image.Image, *, thicken: int = 1, min_component: int = 12) -> Image.Image:
    """Return RGBA with solid black ink on transparent background.

    Light paper sheets: dark pixels are ink (classic black line / fill art).
    Dark sticker sheets (white face on black): keep the face transparent and
    take dark pixels near the face as ink (hair + features). Also keep light
    non-face detail (hair outlines) as ink. Never treat the whole white face
    fill as ink — that produced film-negative silhouettes.
    """
    rgb = rgba.convert("RGB")
    arr = np.asarray(rgb, dtype=np.float32)
    gray = (0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]).astype(np.uint8)

    lo, hi = np.percentile(gray, [2, 98])
    if hi <= lo:
        lo, hi = 0, 255
    stretched = np.clip((gray.astype(np.float32) - lo) * (255.0 / (hi - lo)), 0, 255).astype(np.uint8)

    thr = otsu_threshold(stretched)
    mean = float(stretched.mean())
    if mean >= 128:
        ink = stretched < thr
    else:
        light = stretched >= thr
        dark = ~light
        face = largest_component(light)
        if face.mean() < 0.005:
            # Empty face — fall back to dark ink only (not inverted fill).
            ink = dark
        else:
            # Grow face enough to capture surrounding hair that matches the bg.
            grow = max(6, min(face.shape) // 12)
            portrait_mask = face
            for _ in range(grow):
                portrait_mask = binary_dilate(portrait_mask)
            face_core = binary_dilate(face)  # slight grow so face AA isn't "line" ink
            ink_dark = dark & portrait_mask
            ink_light_detail = light & portrait_mask & ~face_core
            ink = ink_dark | ink_light_detail

    # Light clean only — avoid heavy close that re-fills face holes.
    ink = binary_open(ink, 1)
    ink = remove_small_components(ink, min_component)
    for _ in range(max(0, thicken)):
        ink = binary_dilate(ink)

    if ink.mean() < 0.01:
        ink = gray < 160
        ink = binary_open(ink, 1)
        ink = remove_small_components(ink, max(4, min_component // 2))
        for _ in range(max(0, thicken)):
            ink = binary_dilate(ink)

    x0, y0, x1, y1 = content_bbox(ink, pad=3)
    ink = ink[y0:y1, x0:x1]
    if ink.size == 0:
        ink = np.zeros((8, 8), dtype=bool)

    h, w = ink.shape
    out = np.zeros((h, w, 4), dtype=np.uint8)
    out[ink, 0:3] = 0
    out[ink, 3] = 255
    return Image.fromarray(out, "RGBA")


def fit_square(img: Image.Image, size: int, *, fill_ratio: float = 0.55) -> Image.Image:
    """Letterbox into size×size; content's longest side fills ``fill_ratio``."""
    img = img.convert("RGBA")
    arr = np.asarray(img)
    alpha = arr[..., 3] > 0
    if alpha.any():
        ys, xs = np.where(alpha)
        img = img.crop((int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1))
    w, h = img.size
    if w == 0 or h == 0:
        return Image.new("RGBA", (size, size), (0, 0, 0, 0))
    fill_ratio = max(0.4, min(0.92, float(fill_ratio)))
    inner = max(1, int(round(size * fill_ratio)))
    scale = min(inner / w, inner / h)
    nw = max(1, int(round(w * scale)))
    nh = max(1, int(round(h * scale)))
    resized = img.resize((nw, nh), Image.Resampling.NEAREST)
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.paste(resized, ((size - nw) // 2, (size - nh) // 2), resized)
    return canvas


def remove_near_gray_bg(rgba: Image.Image, tol: float = 32) -> Image.Image:
    """Key out flat gray sticker-sheet background; keep colored + black outline."""
    arr = np.asarray(rgba.convert("RGBA"), dtype=np.int16)
    r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]
    corners = np.concatenate(
        [
            arr[0:8, 0:8].reshape(-1, 4),
            arr[0:8, -8:].reshape(-1, 4),
            arr[-8:, 0:8].reshape(-1, 4),
            arr[-8:, -8:].reshape(-1, 4),
        ],
        axis=0,
    )
    bg = np.median(corners[:, :3], axis=0)
    dist = np.sqrt(((arr[..., :3] - bg) ** 2).sum(axis=-1))
    grayish = (np.abs(r - g) + np.abs(g - b) + np.abs(r - b)) < 22
    near_bg = dist < tol
    luma = 0.299 * r + 0.587 * g + 0.114 * b
    ink_black = luma < 45
    sat = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
    keep = (~(near_bg & grayish)) | ink_black | (sat > 22)
    out = arr.astype(np.uint8).copy()
    out[~keep, 3] = 0
    return Image.fromarray(out, "RGBA")


def strip_bottom_label(rgba: Image.Image) -> Image.Image:
    """Drop the name caption under each sticker using a density gap heuristic."""
    arr = np.asarray(rgba.convert("RGBA"))
    alpha = arr[..., 3] > 10
    if not alpha.any():
        return rgba
    row_density = alpha.mean(axis=1)
    h = len(row_density)
    # Search mid→bottom for a low-density gap separating icon from label.
    search_from = int(h * 0.40)
    gap_thresh = max(0.012, float(row_density.max()) * 0.06)
    cut = h
    in_gap = False
    gap_start = None
    for y in range(search_from, h):
        if row_density[y] <= gap_thresh:
            if not in_gap:
                in_gap = True
                gap_start = y
        else:
            if in_gap and gap_start is not None and (y - gap_start) >= 2:
                # Content resumes after a gap → treat as label if icon kept ≥50%.
                if gap_start >= int(h * 0.48):
                    cut = gap_start
                    break
            in_gap = False
            gap_start = None
    # Trailing empty rows after icon with no resume still OK to keep.
    if cut == h and in_gap and gap_start is not None and gap_start >= int(h * 0.48):
        cut = gap_start
    # Fallback: trim a bottom text band of unsaturated dark ink.
    if cut == h:
        bottom = arr[int(h * 0.78) :]
        if bottom.size:
            br, bgc, bb, ba = bottom[..., 0], bottom[..., 1], bottom[..., 2], bottom[..., 3]
            dark = (ba > 10) & ((0.299 * br + 0.587 * bgc + 0.114 * bb) < 90)
            sat = np.maximum(np.maximum(br, bgc), bb) - np.minimum(np.minimum(br, bgc), bb)
            textish = dark & (sat < 30)
            if textish.mean() > 0.015:
                cut = int(h * 0.78)
    cropped = arr[:cut]
    alpha = cropped[..., 3] > 10
    if not alpha.any():
        return Image.fromarray(cropped, "RGBA")
    ys, xs = np.where(alpha)
    y0, y1 = max(0, ys.min() - 2), min(cropped.shape[0], ys.max() + 3)
    x0, x1 = max(0, xs.min() - 2), min(cropped.shape[1], xs.max() + 3)
    return Image.fromarray(cropped[y0:y1, x0:x1], "RGBA")


def potrace_svg(mask_img: Image.Image, dest: Path, size: int = 64) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    big = fit_square(mask_img, 256)
    arr = np.asarray(big.convert("RGBA"))
    ink = arr[..., 3] > 128
    h, w = ink.shape
    with tempfile.NamedTemporaryFile(suffix=".pbm", delete=False) as f:
        pbm = Path(f.name)
    lines = ["P1", f"{w} {h}"]
    for y in range(h):
        lines.append(" ".join("1" if ink[y, x] else "0" for x in range(w)))
    pbm.write_text("\n".join(lines))
    svg_tmp = pbm.with_suffix(".svg")
    try:
        subprocess.run(["potrace", "-s", "-o", str(svg_tmp), str(pbm)], check=True, capture_output=True)
        svg = svg_tmp.read_text()
        svg = re.sub(r'width="[^"]*"', f'width="{size}"', svg, count=1)
        svg = re.sub(r'height="[^"]*"', f'height="{size}"', svg, count=1)
        dest.write_text(svg)
    finally:
        pbm.unlink(missing_ok=True)
        svg_tmp.unlink(missing_ok=True)


def save_color_sticker(img: Image.Image, stem: Path, size: int = 64) -> None:
    stem.parent.mkdir(parents=True, exist_ok=True)
    cut = remove_near_gray_bg(img.convert("RGBA"))
    cut = strip_bottom_label(cut)
    small = fit_square(cut, size)
    small.save(stem.with_suffix(".png"), optimize=True)
    fit_square(cut, size * 2).save(Path(str(stem) + "@2x.png"), optimize=True)
    ink = to_clean_ink(cut, thicken=1, min_component=8)
    potrace_svg(ink, OUT / "svg" / "stickers" / (stem.name + ".svg"), size=size)


def save_portrait(img: Image.Image, stem: Path, size: int = 64, thicken: int = 2) -> None:
    stem.parent.mkdir(parents=True, exist_ok=True)
    clean = to_clean_ink(
        img,
        thicken=thicken,
        min_component=max(8, img.width * img.height // 8000),
    )
    if np.asarray(clean)[..., 3].mean() < 0.08:
        clean = to_clean_ink(img, thicken=thicken + 2, min_component=4)
    fit_square(clean, size).save(stem.with_suffix(".png"), optimize=True)
    fit_square(clean, size * 2).save(Path(str(stem) + "@2x.png"), optimize=True)
    potrace_svg(clean, OUT / "svg" / "portraits" / (stem.name + ".svg"), size=size)


def iter_cells(img: Image.Image, cols: int, rows: int, labels: list[str]):
    """Yield full cells (icon + label); callers strip labels."""
    w, h = img.size
    for i, label in enumerate(labels):
        if not label:
            continue
        r, c = i // cols, i % cols
        if r >= rows:
            break
        x0, y0 = int(c * w / cols), int(r * h / rows)
        x1, y1 = int((c + 1) * w / cols), int((r + 1) * h / rows)
        inset_x = max(2, int((x1 - x0) * 0.025))
        inset_y = max(2, int((y1 - y0) * 0.025))
        yield label, img.crop((x0 + inset_x, y0 + inset_y, x1 - inset_x, y1 - inset_y))


def iter_portrait_faces(img: Image.Image, cols: int, rows: int, labels: list[str], face_ratio: float):
    for label, cell in iter_cells(img, cols, rows, labels):
        face_h = max(8, int(cell.height * face_ratio))
        yield label, cell.crop((0, 0, cell.width, face_h))


def main() -> int:
    src = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
    if not src.is_dir():
        print(f"usage: {sys.argv[0]} /path/to/stickers/", file=sys.stderr)
        return 2

    portraits_dir = OUT / "portraits"
    stickers_dir = OUT / "stickers"
    svg_portraits = OUT / "svg" / "portraits"
    svg_stickers = OUT / "svg" / "stickers"
    for d in (portraits_dir, stickers_dir, svg_portraits, svg_stickers):
        d.mkdir(parents=True, exist_ok=True)
        for p in d.glob("*"):
            if p.is_file():
                p.unlink()

    portraits: list[dict] = []
    stickers: list[dict] = []
    name_to_slug: dict[str, str] = {}

    # face_ratio keeps most of the cell (head + shoulders); tight values
    # previously clipped chins. Framing margin is applied in fit_square.
    sheets = [
        ("portraits-1.png", 7, 3, PORTRAIT_1, 0.88),
        ("portraits-2.png", 7, 3, PORTRAIT_2, 0.88),
        ("portraits-3.png", 3, 3, PORTRAIT_3, 0.86),
    ]
    for fname, cols, rows, labels, ratio in sheets:
        path = src / fname
        if not path.exists() or not labels:
            print(f"skip missing {fname}")
            continue
        img = Image.open(path)
        for label, face in iter_portrait_faces(img, cols, rows, labels, ratio):
            slug = slugify(label)
            save_portrait(face, portraits_dir / slug, size=64, thicken=2)
            entry = {
                "name": label if label != "Andre" else "André",
                "slug": slug,
                "file": f"assets/portraits/{slug}.png",
                "picker": f"assets/portraits/{slug}@2x.png",
                "svg": f"assets/svg/portraits/{slug}.svg",
            }
            portraits.append(entry)
            display = entry["name"]
            for alt in {display.lower(), label.lower(), slug.replace("-", " "), slug}:
                name_to_slug[alt] = slug
        print(f"{fname}: {len(labels)} portraits")

    taco_path = src / "taco-stickers.png"
    if taco_path.exists():
        img = Image.open(taco_path)
        for label, cell in iter_cells(img, 5, 4, TACO_STICKERS):
            slug = slugify(label)
            save_color_sticker(cell, stickers_dir / slug)
            stickers.append(
                {
                    "name": label,
                    "slug": slug,
                    "file": f"assets/stickers/{slug}.png",
                    "picker": f"assets/stickers/{slug}@2x.png",
                    "pack": "taco",
                    "svg": f"assets/svg/stickers/{slug}.svg",
                }
            )
        print(f"taco-stickers: {len(TACO_STICKERS)}")

    design_path = src / "design-stickers.png"
    if design_path.exists():
        img = Image.open(design_path)
        # Single horizontal row of four design icons
        for label, cell in iter_cells(img, 4, 1, DESIGN_STICKERS):
            slug = slugify(label)
            save_color_sticker(cell, stickers_dir / slug)
            stickers.append(
                {
                    "name": label,
                    "slug": slug,
                    "file": f"assets/stickers/{slug}.png",
                    "picker": f"assets/stickers/{slug}@2x.png",
                    "pack": "design",
                    "svg": f"assets/svg/stickers/{slug}.svg",
                }
            )
        print(f"design-stickers: {len(DESIGN_STICKERS)}")

    name_to_slug.setdefault("andré", name_to_slug.get("andre", "andre"))
    name_to_slug.setdefault("andre", name_to_slug.get("andre", "andre"))
    name_to_slug.setdefault("elizabeth", name_to_slug.get("elisabet", "elisabet"))
    name_to_slug.setdefault("jan geert", "jan-geert")
    name_to_slug.setdefault("stephen ed", "stephen-ed")
    name_to_slug.setdefault("stephen", "stephen-ed")

    manifest = {
        "portraits": portraits,
        "stickers": stickers,
        "nameToSlug": name_to_slug,
    }
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Wrote {len(portraits)} portraits, {len(stickers)} stickers → {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
