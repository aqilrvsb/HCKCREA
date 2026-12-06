"""Tiru Gaya type bench (2026-12-06) — dev only, never deployed: measures the TYPE in reference frames.

Every word on screen is found with Tesseract (word boxes), then matched against the renderer's fonts by shape: the
same word is drawn in every font variant the MotionRef composition can use and the closest one wins (ink aspect +
mask overlap). Font size (canvas px) and colours are read off the pixels. The vision model names fonts badly
(serif captions → "Patrick Hand", Archivo → "Bebas"); this measures them instead.

    MODAL_PROFILE=aithitechsolution py -m modal run modal_typebench.py --frames a.png,b.png
"""
import json
import os
from pathlib import Path

import modal

app = modal.App("peninglab-typebench")

# key, Google family, weight, italic — every face the MotionRef composition can draw (lib/motion-ref.ts REF_FONTS)
REF_FONT_VARIANTS = [
    ("archivo", "Archivo Black", 400, 0), ("inter", "Inter", 900, 0), ("inter", "Inter", 700, 0),
    ("montserrat", "Montserrat", 900, 0), ("poppins", "Poppins", 800, 0), ("anton", "Anton", 400, 0),
    ("bebas", "Bebas Neue", 400, 0), ("oswald", "Oswald", 600, 0), ("instrument", "Instrument Serif", 400, 0),
    ("instrument", "Instrument Serif", 400, 1), ("playfair", "Playfair Display", 800, 0),
    ("playfair", "Playfair Display", 700, 1), ("playfair", "Playfair Display", 500, 1),
    ("dmserif", "DM Serif Display", 400, 0), ("dmserif", "DM Serif Display", 400, 1), ("mono", "JetBrains Mono", 500, 0),
    ("caveat", "Caveat", 700, 0), ("marker", "Permanent Marker", 400, 0), ("hand", "Patrick Hand", 400, 0),
    ("fredoka", "Fredoka", 700, 0), ("bangers", "Bangers", 400, 0),
]
REF_FONT_DIR = "/ref-fonts"


def _fetch_ref_fonts():
    """Build step: one TrueType file per variant from Google Fonts (a non-browser client gets TTF), + index.json."""
    import io
    import re

    import requests
    from fontTools.ttLib import TTFont
    os.makedirs(REF_FONT_DIR, exist_ok=True)
    index = []
    for key, fam, w, it in REF_FONT_VARIANTS:
        css = requests.get(f"https://fonts.googleapis.com/css2?family={fam.replace(' ', '+')}:ital,wght@{it},{w}",
                           timeout=60, headers={"User-Agent": "curl/8"}).text
        blocks = re.findall(r"@font-face\s*\{([^}]*)\}", css)
        pick = next((b for b in blocks if "U+0000-00FF" in b), blocks[-1] if blocks else "")
        url = re.search(r"url\((https://[^)]+)\)", pick).group(1)
        data = requests.get(url, timeout=60).content
        f = TTFont(io.BytesIO(data))
        f.flavor = None
        name = f"{key}-{w}-{it}.ttf"
        f.save(os.path.join(REF_FONT_DIR, name))
        index.append({"key": key, "w": w, "i": it, "file": name, "var": "fvar" in f})
    Path(REF_FONT_DIR, "index.json").write_text(json.dumps(index))
    print("fonts:", len(index))


image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("tesseract-ocr")
    .pip_install("pillow==10.4.0", "numpy<2", "fonttools==4.55.0", "brotli==1.1.0", "requests==2.31.0")
    .run_function(_fetch_ref_fonts)
)


def _load_fonts():
    from PIL import ImageFont
    out = []
    for v in json.loads(Path(REF_FONT_DIR, "index.json").read_text()):
        path = os.path.join(REF_FONT_DIR, v["file"])

        def mk(size, v=v, path=path):
            f = ImageFont.truetype(path, size)
            if v["var"]:
                try:
                    axes = f.get_variation_axes()
                    f.set_variation_by_axes([v["w"] if str(a.get("name", b"")).lower().find("weight") >= 0 or a.get("minimum", 0) >= 100
                                             else a.get("default", 0) for a in axes])
                except Exception:  # noqa: BLE001
                    pass
            return f
        out.append({**v, "mk": mk})
    return out


def _ink(gray):
    """Text mask of a word crop: Otsu threshold, the polarity whose border is background."""
    import numpy as np
    g = gray.astype(np.float32)
    hist, _ = np.histogram(g, 256, (0, 256))
    tot, sum_all = g.size, float((np.arange(256) * hist).sum())
    wb = sb = 0.0
    best, th = -1.0, 128
    for t in range(256):
        wb += hist[t]
        if wb == 0 or wb == tot:
            continue
        sb += t * hist[t]
        mb, mf = sb / wb, (sum_all - sb) / (tot - wb)
        between = wb * (tot - wb) * (mb - mf) ** 2
        if between > best:
            best, th = between, t
    m = g > th
    border = np.concatenate([m[0], m[-1], m[:, 0], m[:, -1]])
    if border.mean() > 0.5:
        m = ~m
    return m


def _trim(m):
    import numpy as np
    ys, xs = np.nonzero(m)
    if not len(ys):
        return None, None
    return m[ys.min():ys.max() + 1, xs.min():xs.max() + 1], (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)


def _render_mask(font, text):
    import numpy as np
    from PIL import Image, ImageDraw
    l, t, r, b = font.getbbox(text)
    im = Image.new("L", (r - l + 20, b - t + 20), 0)
    ImageDraw.Draw(im).text((10 - l, 10 - t), text, fill=255, font=font)
    m, _ = _trim(np.asarray(im) > 127)
    return m


def _match(mask, text, fonts, cache):
    """Best font variant for one word's ink mask → (variant, score, size at which the ink height matches)."""
    import numpy as np
    from PIL import Image
    H, W = mask.shape
    best = None
    for v in fonts:
        k = (v["file"], text)
        if k not in cache:
            f = v["mk"](100)
            cache[k] = _render_mask(f, text)
        rm = cache[k]
        if rm is None:
            continue
        rh, rw = rm.shape
        d_ar = abs(np.log((W / H) / (rw / rh)))
        rs = np.asarray(Image.fromarray((rm * 255).astype(np.uint8)).resize((W, H), Image.BILINEAR)) > 127
        inter, union = np.logical_and(rs, mask).sum(), np.logical_or(rs, mask).sum()
        iou = inter / union if union else 0.0
        score = iou - 0.8 * d_ar
        if best is None or score > best[1]:
            best = (v, score, round(100 * H / rh))
    return best


def type_facts_img(img, fonts) -> list:
    """Every word in a 1080×1920 frame: text, box, matched font / weight / italic, size px, text + background colour."""
    import subprocess
    import tempfile

    import numpy as np
    from PIL import Image, ImageOps
    words = []
    rgb = np.asarray(img.convert("RGB"))
    gray_img = img.convert("L")
    for inv in (False, True):
        src = ImageOps.invert(gray_img) if inv else gray_img
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tf:
            src.save(tf.name)
        tsv = subprocess.run(["tesseract", tf.name, "-", "--psm", "11", "tsv"], capture_output=True, text=True).stdout
        for row in tsv.splitlines()[1:]:
            c = row.split("\t")
            if len(c) < 12 or not c[11].strip():
                continue
            conf, txt = float(c[10]), c[11].strip()
            x, y, w, h = map(int, c[6:10])
            if conf < 55 or h < 14 or not any(ch.isalnum() for ch in txt):
                continue
            if any(abs(x - o["x"]) < 6 and abs(y - o["y"]) < 6 for o in words):
                continue
            words.append({"text": txt, "x": x, "y": y, "w": w, "h": h, "conf": conf})
    cache: dict = {}
    out = []
    for wd in words:
        x0, y0 = max(0, wd["x"] - 3), max(0, wd["y"] - 3)
        x1, y1 = min(rgb.shape[1], wd["x"] + wd["w"] + 3), min(rgb.shape[0], wd["y"] + wd["h"] + 3)
        crop = rgb[y0:y1, x0:x1]
        m = _ink(np.asarray(Image.fromarray(crop).convert("L")))
        tm, box = _trim(m)
        if tm is None or tm.shape[0] < 10:
            continue
        best = _match(tm, wd["text"], fonts, cache)
        if not best:
            continue
        v, score, size = best
        fg = np.median(crop[m], axis=0) if m.any() else np.array([0, 0, 0])
        bg = np.median(crop[~m], axis=0) if (~m).any() else np.array([255, 255, 255])
        hexc = lambda a: "#%02X%02X%02X" % tuple(int(q) for q in a)  # noqa: E731
        out.append({"text": wd["text"], "x": x0 + box[0], "y": y0 + box[1], "w": box[2] - box[0], "h": box[3] - box[1],
                    "font": v["key"], "wt": v["w"], "i": v["i"], "size": size, "c": hexc(fg), "bg": hexc(bg),
                    "score": round(float(score), 3), "conf": wd["conf"]})
    return out


@app.function(image=image, cpu=4.0, memory=4096, timeout=600)
def type_facts(frames: list) -> list:
    import io

    from PIL import Image
    fonts = _load_fonts()
    return [type_facts_img(Image.open(io.BytesIO(b)), fonts) for b in frames]


@app.local_entrypoint()
def main(frames: str):
    blobs = [Path(f).read_bytes() for f in frames.split(",")]
    res = type_facts.remote(blobs)
    for f, words in zip(frames.split(","), res):
        print("==", Path(f).name)
        for w in sorted(words, key=lambda w: (w["y"] // 40, w["x"])):
            print(f"  {w['text'][:28]:28s} {w['font']:11s} {w['wt']} i{w['i']} size {w['size']:4d} y {w['y']:4d} x {w['x']:4d} {w['c']} on {w['bg']} s={w['score']}")
