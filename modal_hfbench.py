"""HyperFrames render tuning bench (2026-12-03) — an ephemeral app, never deployed, production untouched.

Re-renders ONE kept Motion / CLIPPER job (settings.debug_keep → hf_render.json on the jobs Volume) the way
modal_motion._render_hf does (page → plan → chunks fanned out → assemble → loudness), once per configuration
(seconds per chunk × CPU request / limit of the chunk containers), and reports per configuration: wall time of the
chunk phase, every chunk's boot / render time, the CPU it really used, its memory peak, an estimated bill, and the
SSIM of the result against the production render of the same job.

    MODAL_PROFILE=aqilzace1234 py -m modal run modal_hfbench.py --job <job folder on peninglab-motion-jobs>
"""
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

import modal
import modal_motion as mm

app = modal.App("peninglab-hfbench")
image = mm.hf_render_image.add_local_python_source("modal_motion")
JOBS, J = mm.JOBS, mm.JOBS_ROOT
CPU_PRICE, MEM_PRICE = 0.0000131, 0.00000222  # $/physical core/s, $/GiB/s (modal.com/pricing, 2026-12-03)


def _cpu_now() -> float:
    """CPU seconds this container has used so far (cgroup v2), else this process + its reaped children."""
    import resource  # Linux only (the file is also imported on Windows by `modal run`)
    try:
        for ln in open("/sys/fs/cgroup/cpu.stat"):
            if ln.startswith("usage_usec"):
                return int(ln.split()[1]) / 1e6
    except Exception:  # noqa: BLE001
        pass
    s, c = resource.getrusage(resource.RUSAGE_SELF), resource.getrusage(resource.RUSAGE_CHILDREN)
    return s.ru_utime + s.ru_stime + c.ru_utime + c.ru_stime


def _chunk(plan_dir: str, idx: int) -> dict:
    t_start, u0 = time.time(), _cpu_now()
    JOBS.reload()
    plan = Path(tempfile.mkdtemp(prefix="bplan_"))
    shutil.copytree(Path(J) / plan_dir, plan, dirs_exist_ok=True)
    out = Path(tempfile.gettempdir()) / f"bc_{idx:02d}.mp4"
    t1 = time.time()
    info = mm._hf_node([f"{mm.HF_DIR}/build/dist.mjs", "chunk", str(plan), str(idx), str(out)], f"chunk {idx}", 600)
    t2, u1 = time.time(), _cpu_now()
    peak = None
    for f in ("/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory.max_usage_in_bytes"):
        try:
            peak = round(int(open(f).read()) / 2 ** 30, 2)
            break
        except Exception:  # noqa: BLE001
            pass
    if peak is None:
        import resource
        peak = round(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / 2 ** 20, 2)  # KiB → GiB (largest child)
    return {"idx": idx, "t_start": t_start, "t_end": t2, "copy": round(t1 - t_start, 1), "render": round(t2 - t1, 1),
            "cpu_s": round(u1 - u0, 1), "mem_gib": peak, "capture_ms": info.get("capture"), "data": out.read_bytes()}


KW = dict(image=image, timeout=900, volumes={J: JOBS}, scaledown_window=2)


@app.function(cpu=4.0, memory=(4096, 8192), **KW)
def chunk_c4(plan_dir: str, idx: int) -> dict:
    return _chunk(plan_dir, idx)


@app.function(cpu=(1.0, 4.0), memory=(2048, 8192), **KW)
def chunk_c1to4(plan_dir: str, idx: int) -> dict:
    return _chunk(plan_dir, idx)


@app.function(cpu=2.0, memory=(4096, 8192), **KW)
def chunk_c2(plan_dir: str, idx: int) -> dict:
    return _chunk(plan_dir, idx)


@app.function(cpu=8.0, memory=(4096, 8192), **KW)
def chunk_c8(plan_dir: str, idx: int) -> dict:
    return _chunk(plan_dir, idx)


@app.function(cpu=(1.0, 8.0), memory=(2048, 8192), **KW)
def chunk_c1to8(plan_dir: str, idx: int) -> dict:
    return _chunk(plan_dir, idx)


@app.function(cpu=(0.5, 4.0), memory=(1536, 8192), **KW)
def chunk_c05to4(plan_dir: str, idx: int) -> dict:
    return _chunk(plan_dir, idx)


# the speaker cut-out (matte_windows) on one GPU type each: the same job, the same frame windows
matte_image = mm.matte_image.add_local_python_source("modal_motion")
MW = dict(image=matte_image, cpu=(2.0, 8.0), memory=(8192, 16384), timeout=900, volumes={J: JOBS}, scaledown_window=2)


def _matte(job: str, windows: list) -> dict:
    t0 = time.time()
    out = mm.matte_windows.local(job, windows)
    return {"sec": round(time.time() - t0, 1), "frames": sum(int(b) - int(a) for a, b in windows),
            "ok": all(o.get("webm") for o in out), "kb": [round(len(o.get("webm") or b"") / 1024) for o in out]}


@app.function(gpu="L4", **MW)
def matte_l4(job: str, windows: list) -> dict:
    return _matte(job, windows)


@app.function(gpu="L40S", **MW)
def matte_l40s(job: str, windows: list) -> dict:
    return _matte(job, windows)


FNS = {"c05to4": (chunk_c05to4, 0.5, 1.5), "c4": (chunk_c4, 4.0, 4.0), "c1to4": (chunk_c1to4, 1.0, 2.0), "c2": (chunk_c2, 2.0, 4.0),
       "c8": (chunk_c8, 8.0, 4.0), "c1to8": (chunk_c1to8, 1.0, 2.0)}  # fn, CPU request (cores), memory request (GiB)


def _ssim(a: Path, b: Path) -> float | None:
    r = subprocess.run(["ffmpeg", "-i", str(a), "-i", str(b), "-lavfi", "[0:v][1:v]ssim", "-f", "null", "-"],
                       capture_output=True, text=True, timeout=300)
    m = [ln for ln in r.stderr.splitlines() if "SSIM" in ln and "All:" in ln]
    try:
        return float(m[-1].split("All:")[1].split()[0]) if m else None
    except ValueError:
        return None


@app.function(image=image, cpu=(2.0, 8.0), memory=(4096, 16384), timeout=3600, volumes={J: JOBS})
def bench(job: str, configs: list) -> list:
    d = Path(J) / job
    hr = json.loads((d / "hf_render.json").read_text(encoding="utf-8"))
    comp, props = hr["comp"], hr["props"]
    prod = d / "out.mp4"
    plans: dict = {}
    results = []
    for cfg in configs:
        sec, (fn, req, mem_req) = cfg["sec"], FNS[cfg["fn"]]
        if sec not in plans:
            proj = Path(tempfile.mkdtemp(prefix="bproj_"))
            mm._hf_project(props, d, comp, proj)
            plan = Path(tempfile.mkdtemp(prefix="bplanl_")) / "plan"
            t = time.time()
            pinfo = mm._hf_node([f"{mm.HF_DIR}/build/dist.mjs", "plan", str(proj), str(plan), str(30 * sec)], "plan", 600)
            pdir = f"_bench/{job}/s{sec}"
            shutil.rmtree(Path(J) / pdir, ignore_errors=True)
            shutil.copytree(plan, Path(J) / pdir)
            JOBS.commit()
            plans[sec] = (pdir, int(pinfo["chunkCount"]), plan, round(time.time() - t, 1))
        pdir, count, plan, plan_sec = plans[sec]
        time.sleep(15)  # earlier containers scale down: every configuration starts cold, like a client's burst
        t0 = time.time()
        res = [c.get() for c in [fn.spawn(pdir, i) for i in range(count)]]
        chunks_wall = round(time.time() - t0, 1)
        tmp = Path(tempfile.mkdtemp(prefix="basm_"))
        paths = []
        for r in sorted(res, key=lambda r: r["idx"]):
            p = tmp / f"c{r['idx']:02d}.mp4"
            p.write_bytes(r.pop("data"))
            paths.append(str(p))
        out = tmp / "out.mp4"
        t1 = time.time()
        mm._hf_node([f"{mm.HF_DIR}/build/dist.mjs", "assemble", str(plan), str(out), *paths], "assemble", 600)
        mm._loudnorm_inplace(out)
        asm = round(time.time() - t1, 1)
        # the bill of the chunk containers: CPU at max(request, used) while running, the request while booting
        # (~2 s import) and through the production idle tail (IDLE_CHUNK s); memory at max(request, peak)
        boot_bill = 2.0
        def cost(idle: float) -> float:
            c = 0.0
            for r in res:
                run = r["t_end"] - r["t_start"]
                used_cores = r["cpu_s"] / 2.0  # cgroup / rusage count vCPU-seconds; Modal bills physical cores (2 vCPU)
                c += CPU_PRICE * (max(req * run, used_cores) + req * (boot_bill + idle))
                c += MEM_PRICE * max(mem_req, r["mem_gib"] or 0) * (run + boot_bill + idle)
            return round(c, 4)
        runs = sorted(r["t_end"] - r["t_start"] for r in res)
        boots = sorted(r["t_start"] - t0 for r in res)
        results.append({
            "name": cfg["name"], "sec_per_chunk": sec, "chunks": count, "fn": cfg["fn"], "cpu_req": req,
            "plan_s": plan_sec, "chunks_wall_s": chunks_wall, "assemble_s": asm,
            "render_total_s": round(plan_sec + chunks_wall + asm, 1),
            "chunk_run_median_s": round(runs[len(runs) // 2], 1), "chunk_run_max_s": round(runs[-1], 1),
            "boot_median_s": round(boots[len(boots) // 2], 1), "boot_max_s": round(boots[-1], 1),
            "cpu_used_cores_avg": round(sum(r["cpu_s"] for r in res) / 2.0 / max(1e-6, sum(r["t_end"] - r["t_start"] for r in res)), 2),
            "mem_peak_gib_max": max((r["mem_gib"] or 0) for r in res),
            "cost_chunks_idle10": cost(10.0), "cost_chunks_idle2": cost(2.0),
            "ssim_vs_prod": _ssim(prod, out) if prod.is_file() else None,
        })
        print(json.dumps(results[-1]), flush=True)
    shutil.rmtree(Path(J) / "_bench" / job, ignore_errors=True)
    JOBS.commit()
    return results


@app.local_entrypoint()
def main(job: str, set: str = "full"):
    if set == "r2":  # round 2: chunk 1 core vs 0.5 core (alternated, same load) + matte on L4 vs L40S (twice each)
        b1 = {"name": "B 3s, request 1 (limit 4)", "sec": 3, "fn": "c1to4"}
        b05 = {"name": "B05 3s, request 0.5 (limit 4)", "sec": 3, "fn": "c05to4"}
        res = bench.remote(job, [b1, b05, b1, b05])
        print("=== RESULTS ===")
        for r in res:
            print(json.dumps(r))
        windows = [[30, 210], [420, 600]]  # two 6-s windows of the clip (360 frames)
        for name, fn in (("L4", matte_l4), ("L40S", matte_l40s), ("L4", matte_l4), ("L40S", matte_l40s)):
            r = fn.remote(job, windows)
            price = {"L4": 0.000206, "L40S": 0.000553}[name]
            print(json.dumps({"matte_gpu": name, **r, "gpu_cost": round(r["sec"] * price, 5)}))
        return
    if set == "abc2":  # A / B / C alternated twice: every setting sees the same platform load
        a = {"name": "A prod: 3s, 4 cores", "sec": 3, "fn": "c4"}
        b = {"name": "B 3s, request 1 (limit 4)", "sec": 3, "fn": "c1to4"}
        c = {"name": "C 3s, 2 cores", "sec": 3, "fn": "c2"}
        res = bench.remote(job, [a, b, c, a, b, c])
        print("=== RESULTS ===")
        for r in res:
            print(json.dumps(r))
        return
    configs = [
        {"name": "A prod: 3s chunks, 4 cores", "sec": 3, "fn": "c4"},
        {"name": "B 3s, request 1 core (limit 4)", "sec": 3, "fn": "c1to4"},
        {"name": "C 3s, 2 cores", "sec": 3, "fn": "c2"},
        {"name": "D 3s, 8 cores", "sec": 3, "fn": "c8"},
        {"name": "E 6s chunks, 4 cores", "sec": 6, "fn": "c4"},
        {"name": "F 6s, request 1 core (limit 8)", "sec": 6, "fn": "c1to8"},
    ]
    res = bench.remote(job, configs)
    print("\n=== RESULTS ===")
    for r in res:
        print(json.dumps(r))
