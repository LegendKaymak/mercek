#!/usr/bin/env python3
# Mercek sandbox helper.
#
# A Claude artifact cannot fetch Higgsfield result URLs or PUT to presigned
# upload URLs (the artifact CSP blocks every outside request), so image bytes
# travel through sandbox_exec instead. This script runs inside the viewer's own
# Higgsfield cloud sandbox and does the byte moving and the pixel work that
# needs OpenCV or ffmpeg.
#
# Output protocol: one JSON header line, then (optionally) the first base64
# chunk of the first output. The tool truncates stdout somewhere between 20,000
# and 27,000 characters (measured in December 2026), so every call stays under
# 20,000 with the header included; larger outputs are written to o/<id>.b64 and
# read with `part`.
import base64
import hashlib
import io
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.join(os.path.expanduser("~"), "mercek")
CHUNK = 17000
# Only the local test harness sets this, and it only ever opens loopback addresses.
ALLOW_HTTP = os.environ.get("MERCEK_ALLOW_HTTP") == "1"
LOCAL_HTTP = "http://127.0.0.1:"
# No URL globbing, and no following a redirect off https (file://, gopher:// and the like).
CURL = ["curl", "--globoff", "--max-redirs", "5"] + ["--proto", "=http,https" if ALLOW_HTTP else "=https", "--proto-redir", "=http,https" if ALLOW_HTTP else "=https"]


def fail(msg, code=1):
    print(json.dumps({"ok": False, "error": msg}))
    sys.exit(code)


def d(name):
    p = os.path.join(ROOT, name)
    os.makedirs(p, exist_ok=True)
    return p


def unb64(s):
    s = s.strip().replace("-", "+").replace("_", "/")
    return base64.b64decode(s + "=" * (-len(s) % 4))


def url_arg(s):
    url = unb64(s).decode("utf-8")
    if ok_url(url):
        return url
    fail("unsupported url")


def ok_url(url):
    return url.startswith("https://") or (ALLOW_HTTP and url.startswith(LOCAL_HTTP))


def safe_id(s):
    if not s or any(c not in "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-" for c in s):
        fail("bad id")
    return s


def part(path):
    # Two calls can fetch the same address at once (the thumbnails and the open of one image).
    # Each writes to a file of its own, so neither can rename the other's away.
    return "%s.%d_%d.part" % (path, os.getpid(), time.time_ns())


def fetch(url):
    path = os.path.join(d("c"), hashlib.sha1(url.encode()).hexdigest())
    if not os.path.exists(path) or os.path.getsize(path) == 0:
        tmp = part(path)
        r = subprocess.run(
            CURL + ["-fsSL", "--max-time", "90", "--max-filesize", "200000000", "-o", tmp, url],
            capture_output=True, text=True,
        )
        if r.returncode != 0:
            fail("download failed: " + (r.stderr.strip() or str(r.returncode)))
        os.replace(tmp, path)
    return path


def store(data):
    b = base64.b64encode(data).decode()
    oid = hashlib.sha1(data).hexdigest()[:20]
    with open(os.path.join(d("o"), oid + ".b64"), "w") as f:
        f.write(b)
    # A raw copy with an image extension lets the tool return it as a native
    # image (image_paths), which is one call instead of many text chunks.
    ext = "jpg" if data[:2] == b"\xff\xd8" else "png" if data[:4] == b"\x89PNG" else "bin"
    if ext != "bin":
        with open(os.path.join(d("o"), oid + "." + ext), "wb") as f:
            f.write(data)
    return {"id": oid, "ext": ext, "len": len(b), "n": max(1, -(-len(b) // CHUNK)), "bytes": len(data),
            "sha": hashlib.sha256(data).hexdigest()}, b


def prune():
    # Outputs are only needed for the few seconds the page reads them; downloads are kept a little longer.
    now = time.time()
    for name, age in (("o", 3600), ("u", 3600), ("t", 3600), ("r", 600), ("c", 6 * 3600)):
        p = d(name)
        for f in os.listdir(p):
            fp = os.path.join(p, f)
            try:
                if now - os.path.getmtime(fp) > age:
                    os.remove(fp)
            except OSError:
                pass


def temp(ext):
    # A fresh name per call, so a failed run can never hand back an older file.
    return os.path.join(d("t"), "%d_%d.%s" % (os.getpid(), time.time_ns(), ext))


def emit(meta, blobs):
    prune()
    outs = []
    first = ""
    for i, data in enumerate(blobs):
        o, b = store(data)
        outs.append(o)
        if i == 0:
            first = b[:CHUNK]
    meta = dict(meta, ok=True, outs=outs)
    sys.stdout.write(json.dumps(meta) + "\n" + first)


def open_image(path):
    import warnings
    from PIL import Image, ImageOps
    # Room for an 8K square result and no more; anything larger is refused instead of filling the memory.
    Image.MAX_IMAGE_PIXELS = 70_000_000
    warnings.simplefilter("error", Image.DecompressionBombWarning)
    # Only the common photo formats: the rarely used decoders are where parser bugs live.
    im = Image.open(path, formats=["JPEG", "PNG", "WEBP", "GIF", "BMP", "TIFF"])
    im = ImageOps.exif_transpose(im)
    return im


def encode_image(im, maxside, quality, sized=None):
    # sized, when a list, receives the resized image so callers need not resize again.
    from PIL import Image
    fw, fh = im.size
    has_alpha = im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info)
    im = im.convert("RGBA" if has_alpha else "RGB")
    if max(fw, fh) > maxside:
        s = maxside / max(fw, fh)
        im = im.resize((max(1, round(fw * s)), max(1, round(fh * s))), Image.LANCZOS)
    if sized is not None:
        sized.append(im)
    blobs = []
    buf = io.BytesIO()
    im.convert("RGB").save(buf, "JPEG", quality=quality, subsampling=0 if quality >= 90 else 2)
    blobs.append(buf.getvalue())
    if has_alpha:
        a = im.getchannel("A")
        if a.getextrema() == (255, 255):
            has_alpha = False
        else:
            buf = io.BytesIO()
            a.save(buf, "PNG", optimize=True)
            blobs.append(buf.getvalue())
    return {"w": im.size[0], "h": im.size[1], "fw": fw, "fh": fh, "alpha": has_alpha}, blobs


def cmd_info(_):
    info = {"ok": True, "python": sys.version.split()[0]}
    for mod in ("PIL", "numpy", "cv2"):
        try:
            m = __import__(mod)
            info[mod] = getattr(m, "__version__", "yes")
        except Exception:
            info[mod] = None
    for tool in ("ffmpeg", "ffprobe", "curl"):
        info[tool] = subprocess.run(["sh", "-c", "command -v " + tool], capture_output=True).returncode == 0
    print(json.dumps(info))


# The test harness lowers this to make a small picture span several bands; it can only go down.
NATIVE_MAX = min(480 * 1024, int(os.environ.get("MERCEK_NATIVE_MAX") or 480 * 1024))


def write_strips(im, quality, rid, whole):
    # The tool returns at most 512 KiB of native images per call, so the picture is
    # cut into horizontal bands that each fit, saved as r/<RID>_<k>.jpg. Band heights
    # are multiples of 16 so every band starts on a JPEG block row and no seam shows.
    if len(whole) <= NATIVE_MAX:
        datas = [(im.size[1], whole)]
    else:
        datas = split_strips(im.convert("RGB"), quality, -(-len(whole) * 6 // (NATIVE_MAX * 5)))
        if datas is None:
            return None
    strips = []
    for i, (bh, data) in enumerate(datas):
        with open(os.path.join(d("r"), "%s_%d.jpg" % (rid, i)), "wb") as f:
            f.write(data)
        # The page checks each returned band against this digest, not just its length.
        strips.append([bh, len(data), hashlib.sha256(data).hexdigest()])
    return strips


def split_strips(im, quality, k):
    # Starts from an estimate of the band count and doubles it until every band fits.
    w, h = im.size
    while True:
        band = -(-h // k)
        band = -(-band // 16) * 16
        datas = []
        for y in range(0, h, band):
            buf = io.BytesIO()
            im.crop((0, y, w, min(h, y + band))).save(buf, "JPEG", quality=quality, subsampling=0 if quality >= 90 else 2)
            if buf.tell() > NATIVE_MAX:
                break
            datas.append((min(h, y + band) - y, buf.getvalue()))
        else:
            break
        if band <= 16:
            return None
        k *= 2
    return datas


def cmd_get(a):
    # get URL MAXSIDE QUALITY [RID] : with RID the picture is also written as native
    # image bands under r/ (see write_strips), the first of which the page asks the
    # same call to return.
    path = fetch(url_arg(a[0]))
    try:
        im = open_image(path)
    except Exception as e:
        fail("not an image: " + str(e))
    rid = safe_id(a[3]) if len(a) > 3 else None
    sized = []
    meta, blobs = encode_image(im, int(a[1]), int(a[2]), sized)
    if rid:
        strips = write_strips(sized[0], int(a[2]), rid, blobs[0])
        if strips:
            meta["strips"] = strips
            if meta["alpha"] and len(blobs) > 1 and len(blobs[1]) <= NATIVE_MAX:
                with open(os.path.join(d("r"), rid + "_a.png"), "wb") as f:
                    f.write(blobs[1])
                meta["apng"] = len(blobs[1])
                meta["apngsha"] = hashlib.sha256(blobs[1]).hexdigest()
    emit(meta, blobs)


def cmd_part(a):
    p = os.path.join(d("o"), safe_id(a[0]) + ".b64")
    if not os.path.exists(p):
        fail("missing output", 3)
    i = int(a[1])
    with open(p) as f:
        f.seek(i * CHUNK)
        sys.stdout.write(f.read(CHUNK))


def cmd_chunk(a):
    data = "".join(sys.stdin.read().split())
    with open(os.path.join(d("u"), safe_id(a[0]) + "." + str(int(a[1]))), "w") as f:
        f.write(data)
    print(json.dumps({"ok": True, "len": len(data)}))


def put_bytes(data, ctype, url):
    path = os.path.join(d("u"), hashlib.sha1(data).hexdigest() + ".bin")
    with open(path, "wb") as f:
        f.write(data)
    r = subprocess.run(
        CURL + ["-sS", "--max-time", "100", "-X", "PUT", "-H", "Content-Type: " + ctype.replace("\r", "").replace("\n", ""),
         "--upload-file", path, "-o", os.devnull, "-w", "%{http_code}", url],
        capture_output=True, text=True,
    )
    os.remove(path)
    status = int(r.stdout.strip() or 0)
    print(json.dumps({"ok": 200 <= status < 300, "status": status, "size": len(data), "error": r.stderr.strip()[:300]}))


def cmd_put(a):
    # put UID N CTYPE URL  (chunks were stored with `chunk`)
    uid, n = safe_id(a[0]), int(a[1])
    parts = []
    for i in range(n):
        p = os.path.join(d("u"), uid + "." + str(i))
        if not os.path.exists(p):
            fail("missing chunk %d" % i, 3)
        with open(p) as f:
            parts.append(f.read())
    for i in range(n):
        os.remove(os.path.join(d("u"), uid + "." + str(i)))
    put_bytes(unb64("".join(parts)), unb64(a[2]).decode(), url_arg(a[3]))


def cmd_putinline(a):
    # putinline CTYPE URL  (base64 body on stdin)
    put_bytes(unb64("".join(sys.stdin.read().split())), unb64(a[0]).decode(), url_arg(a[1]))


def cmd_grabcut(_):
    # stdin: line 1 = JPEG (base64), line 2 = seed PNG (base64, mode L):
    # 0 sure background, 64 probable background, 192 probable foreground, 255 sure foreground.
    import numpy as np
    import cv2
    lines = sys.stdin.read().split()
    if len(lines) < 2:
        fail("need image and seed")
    img = cv2.imdecode(np.frombuffer(unb64(lines[0]), np.uint8), cv2.IMREAD_COLOR)
    seed = cv2.imdecode(np.frombuffer(unb64(lines[1]), np.uint8), cv2.IMREAD_GRAYSCALE)
    if img is None or seed is None:
        fail("decode failed")
    h, w = img.shape[:2]
    if seed.shape[:2] != (h, w):
        seed = cv2.resize(seed, (w, h), interpolation=cv2.INTER_NEAREST)
    mask = np.full((h, w), cv2.GC_BGD, np.uint8)
    mask[seed >= 32] = cv2.GC_PR_BGD
    mask[seed >= 128] = cv2.GC_PR_FGD
    mask[seed >= 224] = cv2.GC_FGD
    if not (mask == cv2.GC_FGD).any() and not (mask == cv2.GC_PR_FGD).any():
        fail("empty seed")
    bgd = np.zeros((1, 65), np.float64)
    fgd = np.zeros((1, 65), np.float64)
    try:
        cv2.grabCut(img, mask, None, bgd, fgd, 5, cv2.GC_INIT_WITH_MASK)
    except cv2.error as e:
        fail("grabcut failed: " + str(e).splitlines()[-1][:200])
    fg = ((mask == cv2.GC_FGD) | (mask == cv2.GC_PR_FGD)).astype(np.uint8)
    # Keep only the parts connected to the sure-foreground seed.
    n, labels = cv2.connectedComponents(fg, connectivity=8)
    sure = seed >= 224
    if n > 2 and sure.any():
        keep = np.unique(labels[sure])
        keep = keep[keep != 0]
        fg = np.isin(labels, keep).astype(np.uint8)
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    fg = cv2.morphologyEx(fg, cv2.MORPH_CLOSE, k)
    fg = cv2.morphologyEx(fg, cv2.MORPH_OPEN, k)
    out = cv2.GaussianBlur(fg * 255, (0, 0), 0.8)
    ok, png = cv2.imencode(".png", out, [cv2.IMWRITE_PNG_COMPRESSION, 9])
    emit({"w": w, "h": h, "area": int(fg.sum())}, [png.tobytes()])


def cmd_sheet(a):
    # sheet URLS_JSON CELL [RID] : contact sheet of thumbnails, one JPEG. With RID the
    # JPEG is also written to r/<RID>.jpg, a path the page knows before the call, so
    # the same call can return it as a native image and no second call is needed.
    from PIL import Image
    urls = json.loads(unb64(a[0]).decode())
    cell = int(a[1])
    rid = safe_id(a[2]) if len(a) > 2 else None
    if len(urls) > 60:
        fail("too many")

    def one(u):
        try:
            if not ok_url(u):
                return None
            path = os.path.join(d("c"), hashlib.sha1(u.encode()).hexdigest())
            if not os.path.exists(path) or os.path.getsize(path) == 0:
                tmp = part(path)
                r = subprocess.run(CURL + ["-fsSL", "--max-time", "30", "--max-filesize", "60000000", "-o", tmp, u],
                                   capture_output=True)
                if r.returncode != 0:
                    return None
                os.replace(tmp, path)
            im = open_image(path)
            im.draft("RGB", (cell * 2, cell * 2))
            im = im.convert("RGB")
            size = im.size
            # Fill the cell, cropping the longer side, so the grid has no empty bands.
            s = cell / min(size)
            im = im.resize((max(cell, round(size[0] * s)), max(cell, round(size[1] * s))), Image.LANCZOS)
            x, y = (im.size[0] - cell) // 2, (im.size[1] - cell) // 2
            return im.crop((x, y, x + cell, y + cell)), size
        except Exception:
            return None

    with ThreadPoolExecutor(8) as ex:
        res = list(ex.map(one, urls))
    cols = min(6, max(1, len(urls)))
    rows = -(-len(urls) // cols)
    sheet = Image.new("RGB", (cols * cell, rows * cell), (24, 24, 26))
    items = []
    for i, r in enumerate(res):
        if r is None:
            items.append(None)
            continue
        im, size = r
        x = (i % cols) * cell + (cell - im.size[0]) // 2
        y = (i // cols) * cell + (cell - im.size[1]) // 2
        sheet.paste(im, (x, y))
        items.append([size[0], size[1], im.size[0], im.size[1]])
    # The tool returns native images of at most 512 KiB in all, so keep the sheet below that.
    for quality in (78, 68, 58, 48):
        buf = io.BytesIO()
        sheet.save(buf, "JPEG", quality=quality)
        if buf.tell() <= 480 * 1024:
            break
    data = buf.getvalue()
    if rid and len(data) <= 480 * 1024:
        with open(os.path.join(d("r"), rid + ".jpg"), "wb") as f:
            f.write(data)
    emit({"cols": cols, "cell": cell, "items": items}, [data])


# One local file in a plain video container: a crafted playlist inside a download
# must not make ffmpeg fetch anything or pull in other files.
INPUT_ONLY = ["-protocol_whitelist", "file", "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm"]
FFMPEG = ["ffmpeg", "-y", "-v", "error"] + INPUT_ONLY


def probe(path):
    r = subprocess.run(["ffprobe", "-v", "error"] + INPUT_ONLY + ["-print_format", "json", "-show_format", "-show_streams", path],
                       capture_output=True, text=True)
    if r.returncode != 0:
        fail("not a video")
    j = json.loads(r.stdout)
    v = next((s for s in j["streams"] if s["codec_type"] == "video"), None)
    if v is None:
        fail("no video stream")
    return {
        "duration": float(j["format"].get("duration") or 0),
        "fw": int(v["width"]), "fh": int(v["height"]),
        "audio": any(s["codec_type"] == "audio" for s in j["streams"]),
        "size": int(j["format"].get("size") or 0),
    }


def cmd_video(a):
    # video URL MAXKB : poster frame + a small preview the page can play
    path = fetch(url_arg(a[0]))
    maxkb = int(a[1])
    info = probe(path)
    dur = max(info["duration"], 0.5)
    poster = temp("jpg")
    r = subprocess.run(FFMPEG + ["-i", path, "-frames:v", "1", "-vf",
                                 "scale='min(960,iw)':-2", "-q:v", "4", poster], capture_output=True, text=True)
    if r.returncode != 0 or not os.path.exists(poster):
        fail("poster failed: " + r.stderr.strip()[-300:])
    out = temp("mp4")
    abr = 32 if info["audio"] else 0
    vbr = max(60, int(maxkb * 8 / dur) - abr)
    side = 480 if vbr >= 250 else 360
    args = FFMPEG + ["-i", path, "-vf", "scale='min(%d,iw)':-2,fps=20" % side,
            "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-profile:v", "baseline",
            "-b:v", "%dk" % vbr, "-maxrate", "%dk" % int(vbr * 1.3), "-bufsize", "%dk" % (vbr * 2),
            "-movflags", "+faststart"]
    args += ["-c:a", "aac", "-b:a", "%dk" % abr, "-ac", "1"] if info["audio"] else ["-an"]
    r = subprocess.run(args + [out], capture_output=True, text=True)
    if r.returncode != 0 or not os.path.exists(out):
        fail("transcode failed: " + r.stderr.strip()[-300:])
    blobs = []
    for p in (poster, out):
        with open(p, "rb") as f:
            blobs.append(f.read())
        os.remove(p)
    emit(info, blobs)


def cmd_frame(a):
    # frame URL SECONDS MAXSIDE : one video frame as JPEG ("last" for the final frame)
    path = fetch(url_arg(a[0]))
    info = probe(path)
    t = max(0.0, info["duration"] - 0.08) if a[1] == "last" else float(a[1])
    out = temp("png")
    r = subprocess.run(FFMPEG + ["-ss", "%.3f" % t, "-i", path, "-frames:v", "1", out],
                       capture_output=True, text=True)
    if r.returncode != 0 or not os.path.exists(out):
        fail("frame failed")
    meta, blobs = encode_image(open_image(out), int(a[2]), 92)
    os.remove(out)
    emit(meta, blobs)


COMMANDS = {
    "info": cmd_info, "get": cmd_get, "part": cmd_part, "chunk": cmd_chunk, "put": cmd_put,
    "putinline": cmd_putinline, "grabcut": cmd_grabcut, "sheet": cmd_sheet, "video": cmd_video,
    "frame": cmd_frame,
}

if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        fail("unknown command", 2)
    try:
        COMMANDS[sys.argv[1]](sys.argv[2:])
    except SystemExit:
        raise
    except Exception as e:  # report instead of a bare traceback the page cannot parse
        fail(type(e).__name__ + ": " + str(e)[:300])
