"""Tiru Gaya dev bench (2026-12-06) — an ephemeral app, never deployed, production untouched.

Prepares one video the way the Edit Video job does (normalise 1080x1920 / 30 fps, face track, Whisper words) and,
with --matte, cuts the speaker out over the whole length with the DEPLOYED matte_windows (10-s windows side by side,
as the Tiru Gaya render does). Everything lands in --out (video.mp4, prep.json, cut_<k>.webm) for the local
composition harness (motion-hf/dev/ref-harness).

    MODAL_PROFILE=aithitechsolution py -m modal run modal_refbench.py --out <dir> (--url <public mp4> | --file <local mp4>) [--matte] [--lang ms]
"""
import json
import time
from pathlib import Path

import modal
import modal_motion as mm

app = modal.App("peninglab-refbench")
image = mm.hf_render_image.add_local_python_source("modal_motion")


@app.function(image=image, cpu=(2.0, 8.0), memory=(4096, 16384), timeout=1800, secrets=mm.SECRETS, volumes={mm.JOBS_ROOT: mm.JOBS})
def prep(url: str, job: str, lang: str = "ms", data: bytes = b"") -> dict:
    d = Path(mm.JOBS_ROOT) / job
    d.mkdir(parents=True, exist_ok=True)
    if data:
        src = d / "src_video.mp4"
        src.write_bytes(data)
    else:
        src = mm._download(url, d / "src_video")
    info = mm._probe(src)
    vid = mm._normalise(src, d / "video.mp4", info, 180.0, None)
    dur = mm._probe(vid)["duration"]
    faces = mm._faces(vid)
    words = mm._transcribe(src, lang or None, vad=True, keep_fillers=False) if info.get("audio") else []
    mm.JOBS.commit()
    return {"dur": dur, "faces": faces, "words": words, "video": vid.read_bytes()}


@app.local_entrypoint()
def main(out: str, url: str = "", file: str = "", matte: bool = False, lang: str = "ms", win: int = 300):
    o = Path(out)
    o.mkdir(parents=True, exist_ok=True)
    job = f"refdev-{int(time.time())}"
    t0 = time.time()
    r = prep.remote(url, job, lang, Path(file).read_bytes() if file else b"")
    (o / "video.mp4").write_bytes(r.pop("video"))
    print(f"prep {time.time() - t0:.1f}s dur {r['dur']:.2f} faces {len(r['faces'])} words {len(r['words'])}")
    cuts = []
    if matte:
        total = int(r["dur"] * 30)
        wins = [[a, min(total, a + win)] for a in range(0, total, win)]
        fn = modal.Function.from_name("peninglab-motion", "matte_windows")
        t1 = time.time()
        for k, res in enumerate(fn.map([job] * len(wins), [[w] for w in wins])):
            blob = (res[0] or {}).get("webm") or b""
            (o / f"cut_{k}.webm").write_bytes(blob)
            cuts.append({"src": f"cut_{k}.webm", "s": wins[k][0] / 30, "e": wins[k][1] / 30, "top": res[0].get("top"), "bytes": len(blob)})
        print(f"matte {len(wins)} windows in {time.time() - t1:.1f}s")
    (o / "prep.json").write_text(json.dumps({**r, "cutouts": cuts, "job": job}, ensure_ascii=False), encoding="utf-8")
