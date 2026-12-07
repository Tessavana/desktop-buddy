#!/usr/bin/env python3
"""Slice office portrait + taco/design sticker sheets into clean 1-bit web assets.

Source sheets live in the Project store (not committed). Re-run when art changes:
  python3 scripts/slice-stickers.py /path/to/stickers/

Processing goals (readable at 160×128):
  - Correct irregular grids (7-across portrait sheets)
  - Auto polarity (ink-on-paper vs sticker-on-black)
  - Otsu threshold → solid 1-bit ink
  - Denoise isolated pixels, close thin gaps, optional thicken
  - Content-aware crop + transparent background
  - Crisp NEAREST resize to 64 / 128 (@2x)
"""

from __future__ import annotations

import json
import re
import sys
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
    """Return Otsu threshold for uint8 grayscale."""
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


def remove_small_components(mask: np.ndarray, min_size: int) -> np.ndarray:
    """Drop tiny connected components (4-connected)."""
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


def to_clean_ink(rgba: Image.Image, *, thicken: int = 1, min_component: int = 12) -> Image.Image:
    """Return RGBA with solid black ink on transparent background."""
    rgb = rgba.convert("RGB")
    arr = np.asarray(rgb, dtype=np.float32)
    # Luma
    gray = (0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]).astype(np.uint8)

    # Autocontrast-ish stretch
    lo, hi = np.percentile(gray, [2, 98])
    if hi <= lo:
        lo, hi = 0, 255
    stretched = np.clip((gray.astype(np.float32) - lo) * (255.0 / (hi - lo)), 0, 255).astype(np.uint8)

    thr = otsu_threshold(stretched)
    mean = float(stretched.mean())
    # Ink is the darker side when mean is high (paper), lighter side when mean is low (dark sticker sheet).
    if mean >= 128:
        ink = stretched < thr
    else:
        # Sticker sheets: prefer the silhouette / outline mass.
        # Use darker-than-threshold after invert-equivalent: ink = bright OR very dark edges.
        # Simpler: invert then treat as paper.
        inv = 255 - stretched
        thr_inv = otsu_threshold(inv)
        ink = inv < thr_inv

    # Clean morphology
    ink = binary_open(ink, 1)
    ink = binary_close(ink, 1)
    ink = remove_small_components(ink, min_component)
    for _ in range(max(0, thicken)):
        ink = binary_dilate(ink)

    # If almost empty, fall back to harder threshold on original gray
    if ink.mean() < 0.01:
        ink = gray < 160
        ink = binary_close(ink, 1)
        ink = remove_small_components(ink, max(4, min_component // 2))
        for _ in range(max(0, thicken)):
            ink = binary_dilate(ink)

    x0, y0, x1, y1 = content_bbox(ink, pad=3)
    ink = ink[y0:y1, x0:x1]
    if ink.size == 0:
        ink = np.zeros((8, 8), dtype=bool)

    h, w = ink.shape
    out = np.zeros((h, w, 4), dtype=np.uint8)
    # Solid black ink; transparent elsewhere
    out[ink, 0:3] = 0
    out[ink, 3] = 255
    return Image.fromarray(out, "RGBA")


def fit_square(img: Image.Image, size: int) -> Image.Image:
    """Nearest-neighbor fit into size×size with transparent padding."""
    img = img.convert("RGBA")
    w, h = img.size
    if w == 0 or h == 0:
        blank = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        return blank
    scale = min(size / w, size / h)
    nw = max(1, int(round(w * scale)))
    nh = max(1, int(round(h * scale)))
    # Scale at integer steps when possible for sharper 1-bit
    resized = img.resize((nw, nh), Image.Resampling.NEAREST)
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.paste(resized, ((size - nw) // 2, (size - nh) // 2), resized)
    return canvas


def save_pair(img: Image.Image, dest_stem: Path, size: int = 64, *, thicken: int = 1):
    dest_stem.parent.mkdir(parents=True, exist_ok=True)
    clean = to_clean_ink(
        img,
        thicken=thicken,
        min_component=max(6, img.width * img.height // 12000),
    )
    small = fit_square(clean, size)
    small.save(dest_stem.with_suffix(".png"), optimize=True)
    big = fit_square(clean, size * 2)
    big.save(Path(str(dest_stem) + "@2x.png"), optimize=True)


def iter_cells(img: Image.Image, cols: int, rows: int, labels: list[str], *, face_ratio: float):
    w, h = img.size
    for i, label in enumerate(labels):
        if not label:
            continue
        r, c = i // cols, i % cols
        if r >= rows:
            break
        x0, y0 = int(c * w / cols), int(r * h / rows)
        x1, y1 = int((c + 1) * w / cols), int((r + 1) * h / rows)
        # Inset slightly to avoid grid seams
        inset_x = max(1, int((x1 - x0) * 0.02))
        inset_y = max(1, int((y1 - y0) * 0.02))
        cell = img.crop((x0 + inset_x, y0 + inset_y, x1 - inset_x, y1 - inset_y))
        face_h = max(8, int(cell.height * face_ratio))
        # Also trim a little bottom padding above name
        face = cell.crop((0, 0, cell.width, face_h))
        yield label, face


def main() -> int:
    src = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
    if not src.is_dir():
        print(f"usage: {sys.argv[0]} /path/to/stickers/", file=sys.stderr)
        return 2

    portraits_dir = OUT / "portraits"
    stickers_dir = OUT / "stickers"
    portraits_dir.mkdir(parents=True, exist_ok=True)
    stickers_dir.mkdir(parents=True, exist_ok=True)

    # Clear old outputs so renamed/removed labels don't linger
    for p in portraits_dir.glob("*.png"):
        p.unlink()
    for p in stickers_dir.glob("*.png"):
        p.unlink()

    portraits: list[dict] = []
    stickers: list[dict] = []
    name_to_slug: dict[str, str] = {}

    sheets = [
        ("portraits-1.png", 7, 3, PORTRAIT_1, 0.72),
        ("portraits-2.png", 7, 3, PORTRAIT_2, 0.72),
        ("portraits-3.png", 3, 3, PORTRAIT_3, 0.70),
    ]
    for fname, cols, rows, labels, ratio in sheets:
        path = src / fname
        if not path.exists() or not labels:
            print(f"skip missing {fname}")
            continue
        img = Image.open(path)
        for label, face in iter_cells(img, cols, rows, labels, face_ratio=ratio):
            slug = slugify(label)
            save_pair(face, portraits_dir / slug, size=64, thicken=1)
            entry = {
                "name": label if label != "Andre" else "André",
                "slug": slug,
                "file": f"assets/portraits/{slug}.png",
                "picker": f"assets/portraits/{slug}@2x.png",
            }
            portraits.append(entry)
            display = entry["name"]
            for alt in {display.lower(), label.lower(), slug.replace("-", " "), slug}:
                name_to_slug[alt] = slug
        print(f"{fname}: {len(labels)} portraits")

    taco_path = src / "taco-stickers.png"
    if taco_path.exists():
        img = Image.open(taco_path)
        for label, cell in iter_cells(img, 5, 4, TACO_STICKERS, face_ratio=1.0):
            slug = slugify(label)
            save_pair(cell, stickers_dir / slug, size=64, thicken=2)
            stickers.append(
                {
                    "name": label,
                    "slug": slug,
                    "file": f"assets/stickers/{slug}.png",
                    "picker": f"assets/stickers/{slug}@2x.png",
                    "pack": "taco",
                }
            )
        print(f"taco-stickers: {len(TACO_STICKERS)}")

    design_path = src / "design-stickers.png"
    if design_path.exists():
        img = Image.open(design_path)
        for label, cell in iter_cells(img, 2, 2, DESIGN_STICKERS, face_ratio=1.0):
            slug = slugify(label)
            save_pair(cell, stickers_dir / slug, size=64, thicken=2)
            stickers.append(
                {
                    "name": label,
                    "slug": slug,
                    "file": f"assets/stickers/{slug}.png",
                    "picker": f"assets/stickers/{slug}@2x.png",
                    "pack": "design",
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
