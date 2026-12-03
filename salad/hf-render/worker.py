"""SaladCloud A/B test worker (2026-12-03): renders ONE kept Modal job with HyperFrames, exactly as
modal_motion.py's _render_hf does (page → plan → chunks → assemble → loudness), but every chunk inside this one
container (N at a time) instead of fanned out over Modal hf_chunk containers.

Input (environment variables, set on the Salad container group — never storage keys):
  JOB_URL         public URL of a .tar.gz of the kept Modal job folder (has hf_render.json = {comp, props})
  PUT_VIDEO_URL   presigned PUT URL for the finished mp4
  PUT_REPORT_URL  presigned PUT URL for the timing report (JSON)
  CHUNK_PARALLEL  chunks rendered at once (default 2)
After the upload the process sleeps, so the instance is not restarted; the test stops the group.
"""
import json
import math
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

NODE22 = "/opt/node22"
HF_DIR = "/app/motion-hf"
MOTION_DIR = "/app/motion"
HF_MAX_CHUNKS = 32
HF_MIN_CHUNK_SEC = 3
LOUDNORM = "loudnorm=I=-14:TP=-1.5:LRA=11"
_LOCAL_URL = re.compile(r"http://127\.0\.0\.1:\d+/([^\"?#\\]+)")

T0 = time.time()
report: dict = {"t_process_start": T0, "timings": {}, "chunks": []}


def log(*a):
    print(f"[{time.time() - T0:7.1f}s]", *a, flush=True)


def hf_env() -> dict:
    return {**os.environ, "PATH": f"{NODE22}/bin:" + os.environ.get("PATH", "")}


def hf_node(args: list, what: str, timeout: int = 900) -> dict:
    r = subprocess.run([f"{NODE22}/bin/node", *args], capture_output=True, text=True, timeout=timeout, env=hf_env(), cwd=HF_DIR)
    lines = [ln for ln in r.stdout.splitlines() if ln.startswith("{")]
    try:
        j = json.loads(lines[-1]) if lines else {}
    except ValueError:
        j = {}
    if r.returncode != 0 or not j.get("ok"):
        raise RuntimeError(f"{what} failed: " + str(j.get("error") or (r.stdout + r.stderr)[-1200:])[:1500])
    return j


def run(cmd: list, what: str, timeout: int = 600) -> None:
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError(f"{what} failed: {(r.stdout + r.stderr)[-600:]}")


def chunk_frames(total: int) -> int:
    return 30 * max(HF_MIN_CHUNK_SEC, math.ceil(total / (30 * HF_MAX_CHUNKS)))


def loudnorm_inplace(out: Path) -> None:
    tmp = out.with_name(out.stem + "_ln.mp4")
    af = LOUDNORM
    try:
        r = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(out), "-vn", "-af", LOUDNORM + ":print_format=json", "-f", "null", "-"],
                           capture_output=True, text=True, timeout=300)
        m = json.loads(r.stderr[r.stderr.rindex("{"):r.stderr.rindex("}") + 1])
        if float(m["input_i"]) > -60:
            gain = max(-20.0, min(20.0, -14.0 - float(m["input_i"])))
            af = f"volume={gain:.2f}dB,alimiter=limit=0.79:attack=5:release=60:level=0,aresample=48000"
    except Exception as e:  # noqa: BLE001
        log("loudnorm measure failed (single pass):", str(e)[:160])
    run(["ffmpeg", "-v", "error", "-y", "-i", str(out), "-map", "0:v", "-map", "0:a", "-c:v", "copy", "-af", af,
         "-ar", "48000", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(tmp)], "loudnorm", 300)
    tmp.replace(out)


def put(url: str, path_or_bytes, ctype: str) -> None:
    data = path_or_bytes.read_bytes() if isinstance(path_or_bytes, Path) else path_or_bytes
    req = urllib.request.Request(url, data=data, method="PUT", headers={"Content-Type": ctype})
    with urllib.request.urlopen(req, timeout=600) as r:
        if r.status >= 300:
            raise RuntimeError(f"upload HTTP {r.status}")


def machine() -> dict:
    info = {"cpu_count": os.cpu_count()}
    try:
        for ln in Path("/proc/cpuinfo").read_text().splitlines():
            if ln.startswith("model name"):
                info["cpu_model"] = ln.split(":", 1)[1].strip()
                break
        for ln in Path("/proc/meminfo").read_text().splitlines():
            if ln.startswith("MemTotal"):
                info["mem_gb"] = round(int(ln.split()[1]) / 1024 / 1024, 1)
    except Exception:  # noqa: BLE001
        pass
    return info


def main() -> None:
    T = report["timings"]
    report["machine"] = machine()
    log("machine", report["machine"])
    par = max(1, int(os.environ.get("CHUNK_PARALLEL", "2")))
    work = Path(tempfile.mkdtemp(prefix="job_"))

    t = time.time()
    tgz = work / "job.tar.gz"
    urllib.request.urlretrieve(os.environ["JOB_URL"], tgz)
    report["job_mb"] = round(tgz.stat().st_size / 1e6, 1)
    with tarfile.open(tgz) as tf:
        tf.extractall(work / "job")
    tgz.unlink()
    d = next(p.parent for p in (work / "job").rglob("hf_render.json"))
    hr = json.loads((d / "hf_render.json").read_text(encoding="utf-8"))
    comp, props = hr["comp"], hr["props"]
    T["download"] = round(time.time() - t, 1)
    log("job", d.name, "comp", comp, f"{report['job_mb']} MB")

    total = int(props["durationInFrames"])
    size = chunk_frames(total)
    proj = Path(tempfile.mkdtemp(prefix="hfproj_"))
    plan = Path(tempfile.mkdtemp(prefix="hfplan_")) / "plan"
    chunks_dir = Path(tempfile.mkdtemp(prefix="hfchunks_"))
    out = work / "out.mp4"

    t = time.time()
    blob = json.dumps(props, ensure_ascii=False)
    for name in sorted(set(_LOCAL_URL.findall(blob))):
        src = d / name
        if src.is_file():
            shutil.copy2(src, proj / name)
    (proj / "props.json").write_text(blob, encoding="utf-8")
    page = hf_node([f"{HF_DIR}/build/laju-page.mjs", str(proj), comp, f"{MOTION_DIR}/public"], "page", 300)
    music = _LOCAL_URL.search(str(props.get("music") or ""))
    if music and (proj / music.group(1)).is_file():
        bed, tmp_bed = proj / music.group(1), proj / ("faded_" + music.group(1))
        dur_s = total / 30.0
        run(["ffmpeg", "-v", "error", "-y", "-i", str(bed), "-af",
             f"afade=t=in:d=0.8,afade=t=out:st={max(0.0, dur_s - 1.7):.2f}:d=1.7", str(tmp_bed)], "music fade", 120)
        tmp_bed.replace(bed)
    T["page"] = round(time.time() - t, 1)

    t = time.time()
    pinfo = hf_node([f"{HF_DIR}/build/dist.mjs", "plan", str(proj), str(plan), str(size)], "plan", 600)
    count = int(pinfo["chunkCount"])
    T["plan"] = round(time.time() - t, 1)
    log(f"plan: {count} chunks of {size} frames ({total} frames)")

    t = time.time()

    def one(i: int) -> str:
        c0 = time.time()
        p = chunks_dir / f"c{i:02d}.mp4"
        info = hf_node([f"{HF_DIR}/build/dist.mjs", "chunk", str(plan), str(i), str(p)], f"chunk {i}", 600)
        report["chunks"].append({"i": i, "sec": round(time.time() - c0, 1), "capture_ms": info.get("capture"), "encode_ms": info.get("encode")})
        log(f"chunk {i} done in {time.time() - c0:.1f}s")
        return str(p)

    with ThreadPoolExecutor(max_workers=par) as ex:
        paths = list(ex.map(one, range(count)))
    T["chunks"] = round(time.time() - t, 1)

    t = time.time()
    hf_node([f"{HF_DIR}/build/dist.mjs", "assemble", str(plan), str(out), *paths], "assemble", 600)
    loudnorm_inplace(out)
    T["assemble"] = round(time.time() - t, 1)
    T["render_total"] = round(T["page"] + T["plan"] + T["chunks"] + T["assemble"], 1)

    t = time.time()
    put(os.environ["PUT_VIDEO_URL"], out, "video/mp4")
    T["upload"] = round(time.time() - t, 1)
    report.update({"ok": True, "comp": comp, "frames": total, "chunk_count": count, "chunk_parallel": par,
                   "page_media": page.get("media"), "t_done": time.time(), "video_mb": round(out.stat().st_size / 1e6, 1)})
    log("DONE", json.dumps(T))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001
        report.update({"ok": False, "error": str(e)[:2000]})
        log("FAILED", str(e)[:600])
    try:
        put(os.environ["PUT_REPORT_URL"], json.dumps(report).encode(), "application/json")
        log("report uploaded")
    except Exception as e:  # noqa: BLE001
        log("report upload failed:", str(e)[:300])
    while True:  # keep the instance up (no restart loop); the test stops the container group
        time.sleep(3600)
