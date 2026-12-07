# Portrait SVG sources

High-resolution crisp pixel-path portraits used to regenerate Classic/Mac/DOS picker assets.

- `portraits-svg 3/` — individual colleague portraits (black ink paths; white = paper).
- `Asset 1.svg` — optional master sheet from design (add when available).

Regenerate web PNGs (full SVG viewBox — no content crop):

```bash
python3 scripts/rasterize-crisp-portraits.py "SVG/portraits-svg 3"
```

Do not commit secrets here.
