#!/usr/bin/env python3
# Test image and video generator for the mock backend. Every output is stamped
# "TEST" so it can never be mistaken for a real model result.
import hashlib
import json
import math
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFilter, ImageFont

spec = json.load(sys.stdin)
params = spec["params"]
inputs = spec["inputs"]
prompt = str(params.get("prompt") or "")

RATIOS = {"1:1": 1, "3:2": 1.5, "2:3": 2 / 3, "4:3": 4 / 3, "3:4": 0.75, "4:5": 0.8, "5:4": 1.25, "9:16": 9 / 16,
          "16:9": 16 / 9, "21:9": 21 / 9, "4:1": 4, "1:4": 0.25, "8:1": 8, "1:8": 0.125}
AREA = {"1k": 1.0e6, "2k": 4.0e6, "4k": 1.6e7, "8k": 3.2e7}


def font(size):
    for path in ("/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf"):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            pass
    return ImageFont.load_default()


def tint_of(text):
    h = hashlib.sha1(text.encode()).digest()
    return (80 + h[0] % 150, 80 + h[1] % 150, 80 + h[2] % 150)


def image():
    refs = inputs.get("image_references") or []
    base = Image.open(refs[0]).convert("RGBA") if refs else None
    ratio = params.get("aspect_ratio") or "auto"
    r = RATIOS.get(ratio) or ((base.width / base.height) if base else 4 / 3)
    area = AREA.get(params.get("resolution") or "1k", 1.0e6)
    w = int(round(math.sqrt(area * r) / 16) * 16)
    h = int(round(w / r / 16) * 16)
    if base is None:
        base = Image.new("RGBA", (w, h), tint_of(prompt) + (255,))
    base = base.resize((w, h), Image.LANCZOS)
    out = base.copy()
    masks = inputs.get("mask") or []
    stamp = "TEST"
    if masks:
        mask = Image.open(masks[0]).convert("L").resize((w, h), Image.LANCZOS)
        fill = base.filter(ImageFilter.GaussianBlur(max(8, w // 40)))
        overlay = Image.new("RGBA", (w, h), tint_of(prompt) + (120,))
        fill = Image.alpha_composite(fill, overlay)
        d = ImageDraw.Draw(fill)
        step = max(14, w // 60)
        for x in range(-h, w, step):
            d.line([(x, 0), (x + h, h)], fill=(255, 255, 255, 70), width=2)
        # Like a real model, nudge the untouched part a little: two pixels of
        # shift and a slight tone drift, which the editor has to undo.
        shifted = Image.new("RGBA", (w, h))
        shifted.paste(base, (2, 1))
        shifted.paste(base.crop((0, 0, 2, h)), (0, 0))
        shifted = Image.eval(shifted, lambda v: min(255, v + 3))
        out = Image.composite(fill, shifted, mask)
        out.putalpha(255)
    elif params.get("background") == "transparent":
        alpha = Image.new("L", (w, h), 0)
        # Two separate shapes, so splitting a cutout into several objects can be exercised.
        ImageDraw.Draw(alpha).ellipse([w * 0.28, h * 0.2, w * 0.66, h * 0.92], fill=255)
        ImageDraw.Draw(alpha).ellipse([w * 0.74, h * 0.45, w * 0.94, h * 0.9], fill=255)
        alpha = alpha.filter(ImageFilter.GaussianBlur(2))
        if "every distinct" in prompt:
            # Like a real model, redraw the objects with other colours; the editor must then go back to the photo's own pixels.
            out = Image.eval(out.convert("L").convert("RGBA"), lambda v: min(255, v + 40))
        out.putalpha(alpha)
        stamp = ""
    else:
        overlay = Image.new("RGBA", (w, h), tint_of(prompt) + (70,))
        out = Image.alpha_composite(out, overlay)
        stamp = "TEST  " + prompt[:60]
    if stamp:
        d = ImageDraw.Draw(out)
        f = font(max(14, w // 48))
        box = d.textbbox((0, 0), stamp, font=f)
        d.rectangle([10, h - (box[3] - box[1]) - 26, 26 + box[2] - box[0], h - 10], fill=(0, 0, 0, 170))
        d.text((18, h - (box[3] - box[1]) - 20), stamp, font=f, fill=(255, 255, 255, 255))
    fmt = params.get("output_format") or "png"
    if fmt == "jpg":
        out.convert("RGB").save(spec["out"], "JPEG", quality=92)
    else:
        out.save(spec["out"], "PNG")
    print(json.dumps({"w": w, "h": h}))


def video():
    dur = max(2, min(6, int(params.get("duration") or 5)))
    height = {"480p": 480, "720p": 720, "1080p": 1080}.get(params.get("resolution") or "720p", 720)
    start = (inputs.get("start_image") or [None])[0]
    refs = inputs.get("video_references") or []
    args = ["ffmpeg", "-y", "-v", "error"]
    if refs:
        # Edits and extensions: reuse the clip, tinted, so the result is visibly a new file.
        args += ["-i", refs[0]]
        vf = "hue=h=40,scale=-2:%d" % height
    elif start:
        args += ["-loop", "1", "-i", start]
        vf = "scale=-2:%d,zoompan=z='min(zoom+0.0012,1.25)':d=%d:s=%dx%d:fps=24" % (height * 2, dur * 24, int(height * 4 / 3 / 2) * 2, height)
    else:
        args += ["-f", "lavfi", "-i", "testsrc=size=%dx%d:rate=24" % (int(height * 16 / 9 / 2) * 2, height)]
        vf = "null"
    audio = params.get("generate_audio") is not False
    if audio:
        args += ["-f", "lavfi", "-i", "sine=frequency=330:sample_rate=44100"]
    args += ["-map", "0:v:0", "-vf", vf]
    if audio:
        args += ["-map", "1:a:0", "-c:a", "aac", "-b:a", "64k"]
    args += ["-t", str(dur), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", spec["out"]]
    r = subprocess.run(args, capture_output=True, text=True)
    if r.returncode != 0:
        sys.stderr.write(r.stderr)
        sys.exit(1)
    print(json.dumps({"w": 0, "h": height}))


if spec["kind"] == "video":
    video()
else:
    image()
