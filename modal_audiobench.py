"""CLIPPER audio-engine tuning bench (2026-12-04) — an ephemeral app, never deployed, production untouched.

Runs clipper-asd/audio_intel.py (the GPU engine behind clip_audio) on ONE source, once per variant, each in a fresh
L4 container (so model loads count like production), and reports per variant: wall / stage timings, the CPU the
container really used, its memory peak, an estimated bill, and how far its output is from the production variant
(word error rate for the transcript, time-weighted speaker agreement for the diarization).

    MODAL_PROFILE=aqilzace1234 py -m modal run modal_audiobench.py --url <public media URL> [--lang ms] [--hint "title"]
"""
import json
import os
import subprocess
import tempfile
import time
from pathlib import Path

import modal
import modal_motion as mm

app = modal.App("peninglab-audiobench")
image = mm.audio_image.add_local_python_source("modal_motion")
L4, CPU_PRICE, MEM_PRICE = 0.000206, 0.0000131, 0.00000222  # $/s L4, $/physical core/s, $/GiB/s (2026-12-03)

# (name, stages, opts) — "prod_*" are what clip_analyze runs today (two containers side by side)
VARIANTS = [
    ("prod_main", ["asr", "align", "events", "energy"], {}),
    ("prod_diar", ["diar"], {}),
    ("diar_b64", ["diar"], {"diar_batch": 64}),
    ("diar_b128", ["diar"], {"diar_batch": 128}),
    ("asr_beam1", ["asr", "align", "events", "energy"], {"beam_size": 1}),
    ("asr_b32", ["asr", "align", "events", "energy"], {"batch_size": 32}),
]


def _cpu_now() -> float:
    try:
        for ln in open("/sys/fs/cgroup/cpu.stat"):
            if ln.startswith("usage_usec"):
                return int(ln.split()[1]) / 1e6
    except Exception:  # noqa: BLE001
        pass
    import resource
    s, c = resource.getrusage(resource.RUSAGE_SELF), resource.getrusage(resource.RUSAGE_CHILDREN)
    return s.ru_utime + s.ru_stime + c.ru_utime + c.ru_stime


def _mem_peak() -> float | None:
    for f in ("/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory.max_usage_in_bytes"):
        try:
            return round(int(open(f).read()) / 2 ** 30, 2)
        except Exception:  # noqa: BLE001
            pass
    return None


def _engine(url: str, lang: str, hint: str, stages: list, opts: dict, name: str) -> dict:
    import sys
    import urllib.request
    t_boot, u0 = time.time(), _cpu_now()
    if "/app/clipper-asd" not in sys.path:
        sys.path.insert(0, "/app/clipper-asd")
    import audio_intel
    d = Path(tempfile.mkdtemp(prefix="ab_"))
    src = d / "src.mp4"
    urllib.request.urlretrieve(url, src)
    wav = d / "a16.wav"
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(src), "-vn", "-ac", "1", "-ar", "16000",
                    "-c:a", "pcm_s16le", str(wav)], check=True)
    t0, u1 = time.time(), _cpu_now()
    res = audio_intel.run(str(wav), language=lang or None, hint=hint or None, stages=tuple(stages), **opts)
    t1, u2 = time.time(), _cpu_now()
    gpu = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True).stdout.strip()
    run_s, cpu_s = t1 - t0, u2 - u1
    return {"name": name, "stages": stages, "opts": opts, "gpu": gpu, "prep_s": round(t0 - t_boot, 1), "run_s": round(run_s, 1),
            "cpu_cores_avg": round(cpu_s / max(run_s, 1e-6) / 2, 2),  # physical cores (Modal bills 1 core = 2 vCPU)
            "mem_peak_gib": _mem_peak(), "timing": res.get("timing"), "notes": (res.get("notes") or [])[:4],
            "language": res.get("language"), "words": res.get("words") or [], "turns": res.get("turns") or [],
            "duration": res.get("duration")}


@app.function(image=image, gpu="L4", cpu=(2.0, 8.0), memory=(8192, 16384), timeout=3600,
              secrets=[modal.Secret.from_name("lh-hf")], scaledown_window=2)
def engine(url: str, lang: str, hint: str, stages: list, opts: dict, name: str) -> dict:
    """The request clip_audio had until 2026-12-04 (2 cores + 8 GiB)."""
    return _engine(url, lang, hint, stages, opts, name)


@app.function(image=image, gpu="L4", cpu=(1.0, 8.0), memory=(4096, 16384), timeout=3600,
              secrets=[modal.Secret.from_name("lh-hf")], scaledown_window=2)
def engine_lean(url: str, lang: str, hint: str, stages: list, opts: dict, name: str) -> dict:
    """clip_audio's request since 2026-12-04 (1 core + 4 GiB, same limits)."""
    return _engine(url, lang, hint, stages, opts, name)


def _wer(ref: list, hyp: list) -> float:
    import difflib
    a = [str(w["w"]).lower().strip(".,!?…") for w in ref]
    b = [str(w["w"]).lower().strip(".,!?…") for w in hyp]
    sm = difflib.SequenceMatcher(a=a, b=b, autojunk=False)
    same = sum(blk.size for blk in sm.get_matching_blocks())
    return round(1 - same / max(1, len(a)), 4)


def _time_err(ref: list, hyp: list) -> float | None:
    """Median |Δstart| (s) over the words both transcripts share (same text, matched in order)."""
    import difflib
    a = [str(w["w"]).lower() for w in ref]
    b = [str(w["w"]).lower() for w in hyp]
    sm = difflib.SequenceMatcher(a=a, b=b, autojunk=False)
    d = sorted(abs(ref[blk.a + k]["t"] - hyp[blk.b + k]["t"]) for blk in sm.get_matching_blocks() for k in range(blk.size))
    return round(d[len(d) // 2], 3) if d else None


def _agree(ref: list, hyp: list, dur: float) -> float:
    """Share of speech time (10 ms grid) where both diarizations name the same speaker, after the best label mapping."""
    import itertools
    step = 0.01
    n = int(dur / step) + 1

    def grid(turns):
        g = [None] * n
        for t in turns:
            for i in range(int(t["s"] / step), min(n, int(t["e"] / step))):
                g[i] = t["spk"]
        return g
    ga, gb = grid(ref), grid(hyp)
    la = sorted({x for x in ga if x}), sorted({x for x in gb if x})
    pairs = {}
    for x, y in zip(ga, gb):
        if x or y:
            pairs[(x, y)] = pairs.get((x, y), 0) + 1
    tot = sum(pairs.values()) or 1
    best = 0
    small, big = (la[0], la[1]) if len(la[0]) <= len(la[1]) else (la[1], la[0])
    for perm in itertools.permutations(big, len(small)) if len(big) <= 7 else [big[:len(small)]]:
        m = dict(zip(small, perm))
        if small is la[0]:
            hit = sum(c for (x, y), c in pairs.items() if x and m.get(x) == y)
        else:
            hit = sum(c for (x, y), c in pairs.items() if y and m.get(y) == x)
        best = max(best, hit)
    return round(best / tot, 4)


@app.local_entrypoint()
def main(url: str, lang: str = "ms", hint: str = "", only: str = "", lean: int = 0):
    if lean:  # the request A/B: production stages, old vs new request, `lean` rounds each
        picks = [(f"{n}_{tag}{k}", st, op, fn) for k in range(1, lean + 1) for n, st, op in VARIANTS[:2]
                 for tag, fn in (("req2c", engine), ("req1c", engine_lean))]
    else:
        picks = [(n, st, op, engine) for n, st, op in VARIANTS if not only or n in only.split(",")]
    calls = [(name, fn.spawn(url, lang, hint, stages, opts, name)) for name, stages, opts, fn in picks]
    out = {}
    for name, c in calls:
        try:
            out[name] = c.get(timeout=3600)
        except Exception as e:  # noqa: BLE001
            out[name] = {"name": name, "error": str(e)[:300]}
    bm = "prod_main_req2c1" if lean else "prod_main"
    bd = "prod_diar_req2c1" if lean else "prod_diar"
    base_w, base_t = out.get(bm, {}).get("words") or [], out.get(bd, {}).get("turns") or []
    dur = float(out.get(bm, {}).get("duration") or out.get(bd, {}).get("duration") or 0)
    rows = []
    for name, r in out.items():
        if r.get("error"):
            rows.append({"name": name, "error": r["error"]})
            continue
        req_c, req_m = (1.0, 4.0) if "req1c" in name else (2.0, 8.0)
        bill = r["run_s"] * (L4 + max(req_c, r["cpu_cores_avg"]) * CPU_PRICE + max(req_m, r["mem_peak_gib"] or 0) * MEM_PRICE)
        row = {k: r[k] for k in ("name", "gpu", "prep_s", "run_s", "cpu_cores_avg", "mem_peak_gib", "timing", "notes")}
        row["bill_run_usd"] = round(bill, 4)
        row["n_words"], row["n_turns"] = len(r["words"]), len(r["turns"])
        row["speakers"] = sorted({t["spk"] for t in r["turns"]})
        if r["words"] and base_w and name != bm:
            row["wer_vs_prod"], row["start_err_s_vs_prod"] = _wer(base_w, r["words"]), _time_err(base_w, r["words"])
        if r["turns"] and base_t and name != bd and dur:
            row["speaker_agree_vs_prod"] = _agree(base_t, r["turns"], dur)
        rows.append(row)
    print(json.dumps({"url_tail": url[-60:], "duration_s": dur, "rows": rows}, indent=1, ensure_ascii=False))
    Path(os.environ.get("AB_OUT") or "audiobench_result.json").write_text(json.dumps({"rows": rows, "out": out}, ensure_ascii=False), encoding="utf-8")
