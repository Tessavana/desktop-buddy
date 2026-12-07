# Portrait SVG sources

High-resolution crisp pixel-path portraits used to regenerate Classic/Mac/DOS picker assets.

- `portraits-svg 3/` — individual colleague portraits (black ink paths; white = paper).
- `Asset 1.svg` — optional master sheet from design (add when available).

Source of truth: Tessa’s `portraits-svg 3.zip` (black-line SVGs, not inverted).

Regenerate web PNGs by letterboxing the full SVG viewBox (no content/cover crop, no polarity invert):

```bash
python3 scripts/rasterize-crisp-portraits.py "SVG/portraits-svg 3"
```

The Paint picker embeds the SVG thumbs; stamps still use the crisp PNGs.

Do not commit secrets here.
