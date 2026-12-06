// Browser → Modal → B2 upload of one file under a signed link (/api/motion/upload-url → …/upload?key&exp&sig).
// Modal cuts every web request at 150 s and answers a 303 the browser cannot follow, so a big video on a slow line
// (60 MB at 2 Mbps ≈ 4 min) never finished as one POST — it reached 100 % and started again from 0 % forever. A file
// over PART_MIN goes in 8 MB parts (B2 multipart: /upload-start → /upload-part × n → /upload-done): every request is
// short, and a failed part is retried on its own instead of the whole file.

const PART_MIN = 8 * 1024 * 1024;
const PART_TRIES = 5;

type Fail = Error & { retry?: boolean };
const fail = (msg: string, retry: boolean): Fail => Object.assign(new Error(msg), { retry });

/** POST a body with XHR (upload progress) → the JSON answer; a 5xx / 404 / dropped connection is retryable. */
function post(url: string, body: Blob, type: string, onProgress?: (loaded: number) => void, signal?: AbortSignal): Promise<any> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(fail("Upload dibatalkan", false));
    const xhr = new XMLHttpRequest();
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.onabort = () => reject(fail("Upload dibatalkan", false));
    xhr.open("POST", url);
    xhr.setRequestHeader("Content-Type", type);
    if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded); };
    xhr.onload = () => {
      // 404 = that Modal workspace is switched off: another account takes the retry
      const retry = xhr.status >= 500 || xhr.status === 404;
      let j: any = null;
      try { j = JSON.parse(xhr.responseText || "{}"); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && j?.ok !== false) resolve(j ?? {});
      else reject(fail(j?.error || `Upload gagal (${xhr.status})`, retry));
    };
    xhr.onerror = () => reject(fail("Upload gagal — semak sambungan internet.", true));
    xhr.ontimeout = () => reject(fail("Upload gagal — sambungan terlalu perlahan.", true));
    xhr.send(body);
  });
}

const at = (link: string, path: string, q: Record<string, string | number>) => {
  const u = new URL(link);
  u.pathname = path;
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, String(v));
  return u.toString();
};

/** Upload `file` under the signed `link` → its public URL. onProgress(0–100). Throws an Error with .retry. */
export async function uploadToLink(link: string, file: File, onProgress?: (pct: number) => void, signal?: AbortSignal, fallbackType = "video/mp4"): Promise<string> {
  const type = file.type || fallbackType;
  const pct = (n: number) => onProgress?.(Math.min(100, Math.round((n / Math.max(1, file.size)) * 100)));
  if (file.size <= PART_MIN) {
    const j = await post(link, file, type, pct, signal);
    if (!j?.url) throw fail("Upload gagal", true);
    return j.url;
  }
  const start = await post(at(link, "/upload-start", { size: file.size }), new Blob([]), type, undefined, signal);
  const id = String(start?.upload_id || "");
  const size = Number(start?.part) || PART_MIN;
  if (!id) throw fail("Upload gagal (start)", true);
  const parts: { n: number; etag: string }[] = [];
  let done = 0;
  for (let n = 1; (n - 1) * size < file.size; n++) {
    const blob = file.slice((n - 1) * size, n * size);
    for (let k = 1; ; k++) {
      try {
        const j = await post(at(link, "/upload-part", { upload_id: id, n }), blob, "application/octet-stream", (l) => pct(done + l), signal);
        if (!j?.etag) throw fail("Upload gagal (part)", true);
        parts.push({ n, etag: String(j.etag) });
        break;
      } catch (e) {
        if (k >= PART_TRIES || !(e as Fail)?.retry) throw e;
        pct(done);
        await new Promise((r) => setTimeout(r, 1500 * k));
      }
    }
    done += blob.size;
    pct(done);
  }
  for (let k = 1; ; k++) {
    try {
      const r = await fetch(at(link, "/upload-done", { upload_id: id }), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ parts }), signal,
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j?.url) return j.url;
      throw fail(j?.error || `Upload gagal (${r.status})`, r.status >= 500);
    } catch (e) {
      // a fetch() that never reached the server is a TypeError: retry it too
      const retry = !signal?.aborted && ((e as Fail)?.retry ?? e instanceof TypeError);
      if (k >= PART_TRIES || !retry) throw e;
      await new Promise((r) => setTimeout(r, 1500 * k));
    }
  }
}
