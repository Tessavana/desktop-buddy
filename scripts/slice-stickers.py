#!/usr/bin/env python3
"""Slice office portrait + taco/design sticker sheets into web/assets/.

Source sheets live in the Project store (not committed). Re-run when art changes:
  python3 scripts/slice-stickers.py /path/to/stickers/
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "web" / "assets"

# Sheet 1: 4×4, known label order (left→right, top→bottom)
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
]

# Sheet 2: 4×7 (28 cells; last may be empty) — labels read from name strips
PORTRAIT_2 = [
    "Julia",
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

# Sheet 3: leftover / overflow names if present (optional empty)
PORTRAIT_3: list[str] = []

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


def crop_grid(img: Image.Image, cols: int, rows: int, labels: list[str], *, face_ratio: float = 0.78):
    w, h = img.size
    cw, ch = w / cols, h / rows
    out = []
    for i, label in enumerate(labels):
        if not label:
            continue
        r, c = divmod(i, cols) if False else (i // cols, i % cols)
        if r >= rows:
            break
        x0, y0 = int(c * cw), int(r * ch)
        x1, y1 = int((c + 1) * cw), int((r + 1) * ch)
        cell = img.crop((x0, y0, x1, y1))
        # Drop name strip under face when present
        face_h = max(8, int(cell.height * face_ratio))
        face = cell.crop((0, 0, cell.width, face_h))
        out.append((label, face))
    return out


def save_pair(img: Image.Image, dest_stem: Path, size: int = 64):
    dest_stem.parent.mkdir(parents=True, exist_ok=True)
    rgba = img.convert("RGBA")
    small = rgba.resize((size, size), Image.Resampling.NEAREST)
    small.save(dest_stem.with_suffix(".png"))
    big = rgba.resize((size * 2, size * 2), Image.Resampling.NEAREST)
    big.save(Path(str(dest_stem) + "@2x.png"))


def main() -> int:
    src = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
    if not src.is_dir():
        print(f"usage: {sys.argv[0]} /path/to/stickers/", file=sys.stderr)
        return 2

    portraits_dir = OUT / "portraits"
    stickers_dir = OUT / "stickers"
    portraits_dir.mkdir(parents=True, exist_ok=True)
    stickers_dir.mkdir(parents=True, exist_ok=True)

    portraits: list[dict] = []
    stickers: list[dict] = []
    name_to_slug: dict[str, str] = {}

    sheets = [
        ("portraits-1.png", 4, 4, PORTRAIT_1, 0.78),
        ("portraits-2.png", 4, 7, PORTRAIT_2, 0.78),
        ("portraits-3.png", 4, 4, PORTRAIT_3, 0.78),
    ]
    for fname, cols, rows, labels, ratio in sheets:
        path = src / fname
        if not path.exists() or not labels:
            continue
        img = Image.open(path)
        for label, face in crop_grid(img, cols, rows, labels, face_ratio=ratio):
            slug = slugify(label)
            save_pair(face, portraits_dir / slug)
            entry = {
                "name": label,
                "slug": slug,
                "file": f"assets/portraits/{slug}.png",
                "picker": f"assets/portraits/{slug}@2x.png",
            }
            portraits.append(entry)
            name_to_slug[label.lower()] = slug
            # Aliases
            for alt in {label.lower(), slug.replace("-", " "), slug}:
                name_to_slug[alt] = slug

    # Taco pack — typically 5×4
    taco_path = src / "taco-stickers.png"
    if taco_path.exists():
        img = Image.open(taco_path)
        for label, cell in crop_grid(img, 5, 4, TACO_STICKERS, face_ratio=1.0):
            slug = slugify(label)
            save_pair(cell, stickers_dir / slug)
            stickers.append(
                {
                    "name": label,
                    "slug": slug,
                    "file": f"assets/stickers/{slug}.png",
                    "picker": f"assets/stickers/{slug}@2x.png",
                    "pack": "taco",
                }
            )

    design_path = src / "design-stickers.png"
    if design_path.exists():
        img = Image.open(design_path)
        # 2×2 design icons
        for label, cell in crop_grid(img, 2, 2, DESIGN_STICKERS, face_ratio=1.0):
            slug = slugify(label)
            save_pair(cell, stickers_dir / slug)
            stickers.append(
                {
                    "name": label,
                    "slug": slug,
                    "file": f"assets/stickers/{slug}.png",
                    "picker": f"assets/stickers/{slug}@2x.png",
                    "pack": "design",
                }
            )

    # Extra aliases
    name_to_slug.setdefault("andré", name_to_slug.get("andre", "andre"))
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
