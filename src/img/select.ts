// Object selection. A click grows a colour region locally (instant, free) and
// uses it to seed GrabCut in the sandbox, which returns the object outline.
// If the sandbox cannot be reached the local region is used as it is.
import { canvasToBlob, ctx2d, jpegUnder, makeCanvas, scaled, type Canvas } from './canvas';
import { blur, clampRect, grow, threshold, type Rect } from './mask';

export interface Point {
  x: number;
  y: number;
}

const ANALYSIS_SIDE = 640;

/**
 * Flood fill from a seed by colour distance. Stops at strong local edges so a
 * loose tolerance does not leak through thin gaps. Returns 1 for selected.
 */
export function colorRegion(img: ImageData, sx: number, sy: number, tolerance: number): Uint8Array {
  const { width: w, height: h, data } = img;
  const out = new Uint8Array(w * h);
  sx = Math.max(0, Math.min(w - 1, Math.round(sx)));
  sy = Math.max(0, Math.min(h - 1, Math.round(sy)));
  // Opponent colour space: lightness counts less than chroma, so shading on one object stays together.
  const L = new Float32Array(w * h);
  const A = new Float32Array(w * h);
  const B = new Float32Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const r = data[p], g = data[p + 1], b = data[p + 2];
    L[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    A[i] = r - g;
    B[i] = (r + g) / 2 - b;
  }
  let sl = 0, sa = 0, sb = 0, n = 0;
  for (let y = Math.max(0, sy - 2); y <= Math.min(h - 1, sy + 2); y++)
    for (let x = Math.max(0, sx - 2); x <= Math.min(w - 1, sx + 2); x++) {
      const i = y * w + x;
      sl += L[i]; sa += A[i]; sb += B[i]; n++;
    }
  sl /= n; sa /= n; sb /= n;
  const tol2 = tolerance * tolerance;
  const step2 = tol2 * 0.5;
  const dist = (i: number) => {
    const dl = (L[i] - sl) * 0.6, da = A[i] - sa, db = B[i] - sb;
    return dl * dl + da * da + db * db;
  };
  const stack = new Int32Array(w * h);
  let top = 0;
  const seed = sy * w + sx;
  stack[top++] = seed;
  out[seed] = 1;
  while (top > 0) {
    const i = stack[--top];
    const x = i % w;
    const y = (i - x) / w;
    const visit = (j: number) => {
      if (out[j]) return;
      if (dist(j) > tol2) return;
      const dl = (L[j] - L[i]) * 0.6, da = A[j] - A[i], db = B[j] - B[i];
      if (dl * dl + da * da + db * db > step2) return;
      out[j] = 1;
      stack[top++] = j;
    };
    if (x > 0) visit(i - 1);
    if (x < w - 1) visit(i + 1);
    if (y > 0) visit(i - w);
    if (y < h - 1) visit(i + w);
  }
  return out;
}

function regionBox(region: Uint8Array, w: number, h: number): Rect | null {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (region[y * w + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

function regionToMask(region: Uint8Array, w: number, h: number): Canvas {
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = 255;
    img.data[i * 4 + 3] = region[i] ? 255 : 0;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/** Scales a small mask up to document size with a clean edge. */
function upscaleMask(small: Canvas, docW: number, docH: number, rect: Rect): Canvas {
  const out = makeCanvas(docW, docH);
  const ctx = ctx2d(out);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(small, rect.x, rect.y, rect.w, rect.h);
  const k = rect.w / small.width;
  return k > 1.5 ? threshold(blur(out, k * 0.6), 127) : out;
}

export type Segmenter = (imageJpeg: Blob, seedPng: Blob) => Promise<{ mask: Canvas }>;

export interface SmartResult {
  mask: Canvas;
  /** False when only the local colour region was used. */
  refined: boolean;
}

/**
 * Selects the object under a click, or inside a dragged box.
 * `flat` is the flattened document.
 */
export async function smartSelect(flat: Canvas, target: Point | Rect, tolerance: number, segment: Segmenter | null): Promise<SmartResult> {
  const W = flat.width;
  const H = flat.height;
  const k = Math.min(1, ANALYSIS_SIDE / Math.max(W, H));
  const small = scaled(flat, W * k, H * k);
  const sw = small.width;
  const sh = small.height;
  let roi: Rect; // in document pixels
  let localMask: Canvas | null = null;
  let region: Uint8Array | null = null;
  const isBox = 'w' in target;

  if (isBox) {
    roi = clampRect(target, W, H);
  } else {
    const img = ctx2d(small, true).getImageData(0, 0, sw, sh);
    region = colorRegion(img, target.x * k, target.y * k, tolerance);
    const box = regionBox(region, sw, sh)!;
    localMask = upscaleMask(regionToMask(region, sw, sh), W, H, { x: 0, y: 0, w: W, h: H });
    // Room around the colour region so GrabCut can see what the background looks like.
    const mx = Math.max(24, box.w * 0.45);
    const my = Math.max(24, box.h * 0.45);
    roi = clampRect({ x: (box.x - mx) / k, y: (box.y - my) / k, w: (box.w + 2 * mx) / k, h: (box.h + 2 * my) / k }, W, H);
  }
  if (!segment) {
    if (localMask) return { mask: localMask, refined: false };
    throw new Error('Kutu ile seçim için Higgsfield bağlantısı gerekiyor.');
  }

  // Crop sent for segmentation, at most 768 px on its long side.
  const ck = Math.min(1, 768 / Math.max(roi.w, roi.h));
  const cw = Math.max(8, Math.round(roi.w * ck));
  const ch = Math.max(8, Math.round(roi.h * ck));
  const crop = makeCanvas(cw, ch);
  const cctx = ctx2d(crop);
  cctx.fillStyle = '#fff';
  cctx.fillRect(0, 0, cw, ch);
  cctx.imageSmoothingQuality = 'high';
  cctx.drawImage(flat, roi.x, roi.y, roi.w, roi.h, 0, 0, cw, ch);

  // Seed levels read by the helper: 0 sure background, 64 probably background,
  // 192 probably object, 255 surely object.
  const seed = makeCanvas(cw, ch);
  const sctx = ctx2d(seed, true);
  const simg = sctx.createImageData(cw, ch);
  const sd = simg.data;
  const border = Math.max(2, Math.round(Math.min(cw, ch) * 0.02));
  // A side that sits on the image edge may cut through the object, so it is not assumed to be background.
  const edge = { l: roi.x > 0, t: roi.y > 0, r: roi.x + roi.w < W, b: roi.y + roi.h < H };
  const anyFree = edge.l || edge.t || edge.r || edge.b;
  for (let y = 0; y < ch; y++)
    for (let x = 0; x < cw; x++) {
      let v = isBox ? 192 : 64;
      const onBorder = (edge.l && x < border) || (edge.r && x >= cw - border) || (edge.t && y < border) || (edge.b && y >= ch - border);
      if (region) {
        const rx = Math.min(sw - 1, Math.floor((roi.x + (x + 0.5) / ck) * k));
        const ry = Math.min(sh - 1, Math.floor((roi.y + (y + 0.5) / ck) * k));
        if (region[ry * sw + rx]) v = 192;
        else if (onBorder) v = 0;
      } else if (onBorder) v = 0;
      // A box that covers the whole photo has no free side; its rim is then the best guess for background.
      else if (isBox && !anyFree && (x < border || x >= cw - border || y < border || y >= ch - border)) v = 64;
      const p = (y * cw + x) * 4;
      sd[p] = sd[p + 1] = sd[p + 2] = v;
      sd[p + 3] = 255;
    }
  sctx.putImageData(simg, 0, 0);
  if (!isBox) {
    // The spot that was clicked is the one thing known for sure.
    const px = ((target as Point).x - roi.x) * ck;
    const py = ((target as Point).y - roi.y) * ck;
    sctx.fillStyle = '#fff';
    sctx.beginPath();
    sctx.arc(px, py, Math.max(3, Math.min(cw, ch) * 0.025), 0, Math.PI * 2);
    sctx.fill();
  } else {
    sctx.fillStyle = '#fff';
    sctx.fillRect(cw * 0.42, ch * 0.42, cw * 0.16, ch * 0.16);
  }

  try {
    const { blob } = await jpegUnder(crop, 62000, 0.85);
    const seedBlob = await canvasToBlob(seed, 'image/png');
    const res = await segment(blob, seedBlob);
    return { mask: upscaleMask(res.mask, W, H, roi), refined: true };
  } catch (e) {
    if (localMask) return { mask: localMask, refined: false };
    throw e;
  }
}

const alphaOf = (c: Canvas) => ctx2d(c, true).getImageData(0, 0, c.width, c.height).data;

/**
 * Fits a rough object mask to the object's real edges in the photo, with
 * GrabCut seeded from the rough mask. `rough` is a crop that sits at `at` in
 * the photo; `others` is the photo-sized mask of every object, so a neighbour is
 * never taken into this one. Returns the fitted mask as a crop, or null when the outcome strays
 * too far from the rough mask to be trusted.
 */
export async function snapToPhoto(photo: Canvas, rough: Canvas, at: Rect, segment: Segmenter, others?: Canvas): Promise<{ rect: Rect; mask: Canvas } | null> {
  const margin = Math.round(Math.max(16, Math.max(at.w, at.h) * 0.08));
  const roi = clampRect({ x: at.x - margin, y: at.y - margin, w: at.w + 2 * margin, h: at.h + 2 * margin }, photo.width, photo.height);
  const ck = Math.min(1, ANALYSIS_SIDE / Math.max(roi.w, roi.h));
  const cw = Math.max(8, Math.round(roi.w * ck));
  const ch = Math.max(8, Math.round(roi.h * ck));
  const crop = makeCanvas(cw, ch);
  const cctx = ctx2d(crop);
  cctx.fillStyle = '#fff';
  cctx.fillRect(0, 0, cw, ch);
  cctx.imageSmoothingQuality = 'high';
  cctx.drawImage(photo, roi.x, roi.y, roi.w, roi.h, 0, 0, cw, ch);
  const own = makeCanvas(cw, ch);
  const octx = ctx2d(own, true);
  octx.imageSmoothingQuality = 'high';
  octx.drawImage(rough, (at.x - roi.x) * ck, (at.y - roi.y) * ck, at.w * ck, at.h * ck);

  // Seed levels read by the helper: well inside the rough mask is surely the object,
  // the rest of it probably is, a ring around it probably is not, anything further out surely is not.
  const side = Math.min(cw, ch);
  const inside = alphaOf(grow(own, -Math.max(2, side * 0.04)));
  const around = alphaOf(grow(own, Math.max(3, side * 0.05)));
  const mine = alphaOf(own);
  let taken: Uint8ClampedArray | null = null;
  if (others) {
    const o = makeCanvas(cw, ch);
    ctx2d(o, true).drawImage(others, roi.x, roi.y, roi.w, roi.h, 0, 0, cw, ch);
    taken = alphaOf(o);
  }
  const seed = makeCanvas(cw, ch);
  const sctx = ctx2d(seed, true);
  const simg = sctx.createImageData(cw, ch);
  for (let p = 0; p < simg.data.length; p += 4) {
    // What belongs to another object is surely not this one.
    const foreign = taken != null && taken[p + 3] > 128 && mine[p + 3] <= 128;
    const v = foreign ? 0 : inside[p + 3] > 128 ? 255 : mine[p + 3] > 128 ? 192 : around[p + 3] > 128 ? 64 : 0;
    simg.data[p] = simg.data[p + 1] = simg.data[p + 2] = v;
    simg.data[p + 3] = 255;
  }
  sctx.putImageData(simg, 0, 0);

  const { blob } = await jpegUnder(crop, 62000, 0.85);
  const res = await segment(blob, await canvasToBlob(seed, 'image/png'));
  const got = makeCanvas(cw, ch);
  const gctx = ctx2d(got, true);
  gctx.imageSmoothingQuality = 'high';
  gctx.drawImage(res.mask, 0, 0, cw, ch);
  const fitted = alphaOf(got);
  let both = 0;
  let either = 0;
  let rough1 = 0;
  for (let p = 3; p < fitted.length; p += 4) {
    const a = fitted[p] > 128;
    const b = mine[p] > 128;
    if (a && b) both++;
    if (a || b) either++;
    if (b) rough1++;
  }
  // Trusted only when it keeps nearly all of the rough mask and does not wander off it.
  if (!either || both / either < 0.6 || both / rough1 < 0.85) return null;

  const out = makeCanvas(roi.w, roi.h);
  const outCtx = ctx2d(out);
  outCtx.imageSmoothingQuality = 'high';
  outCtx.drawImage(got, 0, 0, roi.w, roi.h);
  const up = roi.w / cw;
  return { rect: roi, mask: up > 1.5 ? threshold(blur(out, up * 0.6), 127) : out };
}
