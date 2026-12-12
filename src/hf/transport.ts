// Moves pixels between the page and Higgsfield storage.
//
// Each direction first tries the plain web way (fetch the result URL, PUT to
// the presigned URL). That works in an ordinary page but is blocked by the
// Claude artifact CSP, so on failure it switches to the sandbox helper for the
// rest of the session.
import { blobBytes, blobToCanvas, ctx2d, makeCanvas, type Canvas } from '../img/canvas';
import { HfError } from './bridge';
import { b64url, bytesToBase64, matchImage, nativeImagesOk, pool, putBytes, readOut, run, sawNativeImage, transportInfo, type Out } from './sandbox';
import { confirm, exec, okUrl, presign } from './tools';

type Progress = (text: string) => void;

const direct = { down: null as boolean | null, up: null as boolean | null };

export function transportState() {
  return {
    down: direct.down === true ? 'doğrudan' : direct.down === false ? transportInfo.down : 'bilinmiyor',
    up: direct.up === true ? 'doğrudan' : direct.up === false ? transportInfo.up : 'bilinmiyor',
  };
}

/** True when result URLs can be used straight in <img>/<video> elements. */
export function directLoads(): boolean | null {
  return direct.down;
}

/** Hosts that send CORS headers, so a failed fetch means the page itself is walled in. */
const HF_HOST = /(^|\.)(cloudfront\.net|higgsfield\.ai)$/;

async function tryDirect(url: string): Promise<Blob | null> {
  if (direct.down === false) return null;
  let known = false;
  try {
    const u = new URL(url);
    known = HF_HOST.test(u.hostname) || u.hostname === '127.0.0.1';
  } catch {
    return null;
  }
  // A Higgsfield file that cannot be fetched means the page cannot reach outside hosts
  // at all. It is asked twice before deciding, so one dropped request does not settle it.
  // A stranger's URL may just lack CORS headers, so it decides nothing.
  for (let attempt = 0; attempt < (known && direct.down === null ? 2 : 1); attempt++) {
    try {
      const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
      // An answer of any kind proves the host is reachable from here.
      if (known) direct.down = true;
      return res.ok ? await res.blob() : null;
    } catch {
      /* try again or give up below */
    }
  }
  if (known && direct.down === null) direct.down = false;
  return null;
}

export interface Downloaded {
  canvas: Canvas;
  fullW: number;
  fullH: number;
}

/** Fetches an image as a canvas no larger than `maxSide`, keeping transparency. */
export async function downloadImage(url: string, maxSide: number, onProgress?: Progress): Promise<Downloaded> {
  if (!okUrl(url)) throw new HfError('tool_error', 'Yalnızca https adresleri açılabilir.');
  const blob = await tryDirect(url);
  if (blob) return blobToCanvas(blob, maxSide);
  onProgress?.('Görsel getiriliyor');
  const rid = nativeImagesOk() ? newRid() : null;
  const { header, first, images } = await run(
    rid ? ['get', b64url(url), Math.round(maxSide), 90, rid] : ['get', b64url(url), Math.round(maxSide), 90],
    undefined,
    120,
    rid ? [`mercek/r/${rid}_0.jpg`] : undefined,
  );
  const outs = header.outs ?? [];
  if (!outs.length) throw new HfError('bad_response');
  if (rid && Array.isArray(header.strips) && header.strips.length) {
    const native = await nativeStrips(rid, header, images[0], onProgress).catch(() => null);
    if (native) return { canvas: native, fullW: Number(header.fw) || native.width, fullH: Number(header.fh) || native.height };
  }
  const total = outs.reduce((n, o) => n + o.n, 0);
  let base = 0;
  const report = (done: number) => onProgress?.(total > 1 ? `Görsel getiriliyor (${base + done}/${total})` : 'Görsel getiriliyor');
  const colorBytes = await readOut(outs[0], first, report);
  base += outs[0].n;
  const color = await blobToCanvas(new Blob([colorBytes as BlobPart], { type: 'image/jpeg' }));
  let canvas = color.canvas;
  if (header.alpha && outs[1]) {
    const alphaBytes = await readOut(outs[1], null, report);
    const alpha = await blobToCanvas(new Blob([alphaBytes as BlobPart], { type: 'image/png' }));
    canvas = mergeAlpha(color.canvas, alpha.canvas);
  }
  return { canvas, fullW: Number(header.fw) || canvas.width, fullH: Number(header.fh) || canvas.height };
}

function newRid(): string {
  const a = new Uint8Array(10);
  crypto.getRandomValues(a);
  return 'r' + [...a].map((b) => (b % 36).toString(36)).join('');
}

/**
 * Collects a picture the helper wrote as native image bands (r/<rid>_<k>.jpg, plus
 * r/<rid>_a.png for transparency). The first band came with the get call; the rest
 * are asked for in calls that each stay under the tool's 512 KiB image limit.
 * Returns null when any band is missing or damaged, so the caller reads text chunks.
 * A mask the helper could not write as a native image is read as text chunks here.
 */
async function nativeStrips(rid: string, header: Record<string, any>, firstImg: { data: string } | undefined, onProgress?: Progress): Promise<Canvas | null> {
  const strips = header.strips as [number, number, string][];
  const files = strips.map(([, bytes, sha], k) => ({ path: `mercek/r/${rid}_${k}.jpg`, bytes, sha, type: 'image/jpeg' }));
  // A transparency mask too large for a native image is read as text chunks below.
  const nativeAlpha = !!header.alpha && !!header.apng;
  if (nativeAlpha) files.push({ path: `mercek/r/${rid}_a.png`, bytes: Number(header.apng), sha: header.apngsha, type: 'image/png' });
  const got: (Uint8Array | null)[] = files.map(() => null);
  got[0] = await matchImage(firstImg, files[0].bytes, files[0].sha);
  if (!got[0]) return null;
  sawNativeImage();
  // Group the remaining files into calls of at most four images and 500 KiB.
  const groups: number[][] = [];
  for (let i = 1; i < files.length; i++) {
    const g = groups[groups.length - 1];
    if (g && g.length < 4 && g.reduce((n, j) => n + files[j].bytes, 0) + files[i].bytes <= 500 * 1024) g.push(i);
    else groups.push([i]);
  }
  let done = 1;
  const report = () => onProgress?.(files.length > 1 ? `Görsel getiriliyor (${done}/${files.length})` : 'Görsel getiriliyor');
  report();
  await pool(
    2,
    groups.map((g) => async () => {
      const r = await exec('true', { imagePaths: g.map((i) => files[i].path) });
      await Promise.all(g.map(async (i, n) => (got[i] = await matchImage(r.images[n], files[i].bytes, files[i].sha))));
      done += g.length;
      report();
    }),
  );
  if (got.some((b) => !b)) return null;
  const w = Number(header.w);
  const h = Number(header.h);
  const canvas = makeCanvas(w, h);
  const ctx = ctx2d(canvas, true);
  let y = 0;
  for (let k = 0; k < strips.length; k++) {
    const part = await blobToCanvas(new Blob([got[k] as BlobPart], { type: 'image/jpeg' }));
    ctx.drawImage(part.canvas, 0, y);
    y += strips[k][0];
  }
  if (!header.alpha) return canvas;
  const outs = header.outs as Out[];
  if (!nativeAlpha && !outs[1]) return null;
  const alphaBytes = nativeAlpha ? got[files.length - 1]! : await readOut(outs[1], null);
  const alpha = await blobToCanvas(new Blob([alphaBytes as BlobPart], { type: 'image/png' }));
  return mergeAlpha(canvas, alpha.canvas);
}

function mergeAlpha(color: Canvas, alpha: Canvas): Canvas {
  const w = color.width;
  const h = color.height;
  const out = makeCanvas(w, h);
  const octx = ctx2d(out, true);
  octx.drawImage(color, 0, 0);
  const img = octx.getImageData(0, 0, w, h);
  const a = makeCanvas(w, h);
  const actx = ctx2d(a, true);
  actx.drawImage(alpha, 0, 0, w, h);
  const ad = actx.getImageData(0, 0, w, h).data;
  for (let i = 0; i < ad.length; i += 4) img.data[i + 3] = ad[i];
  octx.putImageData(img, 0, 0);
  return out;
}

const uploads = new Map<string, Promise<string>>();

/**
 * Uploads a blob to the viewer's Higgsfield library and returns its media id.
 * `key` dedupes repeated uploads of the same pixels within a session.
 */
export function uploadImage(blob: Blob, filename: string, key?: string, onProgress?: Progress): Promise<string> {
  if (key && uploads.has(key)) return uploads.get(key)!;
  const p = (async () => {
    onProgress?.('Görsel yükleniyor');
    const pre = await presign(filename, blob.type || 'image/png');
    let done = false;
    if (direct.up !== false) {
      try {
        const res = await fetch(pre.uploadUrl, { method: 'PUT', headers: { 'Content-Type': pre.contentType }, body: blob });
        if (res.ok) {
          direct.up = true;
          done = true;
        } else if (direct.up === true) throw new HfError('tool_error', `Yükleme başarısız (HTTP ${res.status}).`);
        else direct.up = false;
      } catch (e) {
        if (e instanceof HfError) throw e;
        direct.up = false;
      }
    }
    if (!done) {
      await putBytes(await blobBytes(blob), pre.contentType, pre.uploadUrl, (d, t) => onProgress?.(t > 1 ? `Görsel yükleniyor (${d}/${t})` : 'Görsel yükleniyor'));
    }
    await confirm(pre.mediaId, 'image');
    return pre.mediaId;
  })();
  if (key) {
    uploads.set(key, p);
    p.catch(() => uploads.delete(key));
  }
  return p;
}

export interface Sheet {
  canvas: Canvas;
  cols: number;
  cell: number;
  /** Per URL: null when it failed, else [fullW, fullH, thumbW, thumbH]. */
  items: (number[] | null)[];
}

/** One contact sheet for many thumbnails, used when the page cannot load URLs itself. */
export async function thumbSheet(urls: string[], cell = 150): Promise<Sheet> {
  // With a request id the helper also writes the sheet where this same call can return it as an image.
  const rid = nativeImagesOk() ? newRid() : null;
  const { header, first, images } = await run(
    rid ? ['sheet', b64url(JSON.stringify(urls)), cell, rid] : ['sheet', b64url(JSON.stringify(urls)), cell],
    undefined,
    120,
    rid ? [`mercek/r/${rid}.jpg`] : undefined,
  );
  const out = header.outs![0];
  let bytes = rid ? await matchImage(images[0], out.bytes, out.sha) : null;
  if (bytes) sawNativeImage();
  else bytes = await readOut(out, first);
  const { canvas } = await blobToCanvas(new Blob([bytes as BlobPart], { type: 'image/jpeg' }));
  return { canvas, cols: Number(header.cols), cell: Number(header.cell), items: header.items ?? [] };
}

export interface VideoPreview {
  /** Playable source: the original URL when the page can load it, else a small local copy. */
  src: string;
  poster?: string;
  reduced: boolean;
  duration?: number;
  w?: number;
  h?: number;
  audio?: boolean;
}

/** Makes a video playable in the page. Outside the artifact it is the original file. */
export async function videoPreview(url: string, onProgress?: Progress): Promise<VideoPreview> {
  if (direct.down !== false) {
    const ok = await new Promise<boolean>((resolve) => {
      const v = document.createElement('video');
      const finish = (r: boolean) => {
        v.removeAttribute('src');
        v.load();
        resolve(r);
      };
      v.preload = 'metadata';
      v.onloadedmetadata = () => finish(true);
      v.onerror = () => finish(false);
      setTimeout(() => finish(false), 8000);
      v.src = url;
    });
    if (ok) return { src: url, reduced: false };
  }
  onProgress?.('Önizleme hazırlanıyor');
  const { header, first } = await run(['video', b64url(url), 900], undefined, 120);
  const outs = header.outs!;
  const posterBytes = await readOut(outs[0], first);
  const videoBytes = await readOut(outs[1], null, (d, t) => onProgress?.(`Önizleme indiriliyor (${d}/${t})`));
  return {
    src: URL.createObjectURL(new Blob([videoBytes as BlobPart], { type: 'video/mp4' })),
    poster: URL.createObjectURL(new Blob([posterBytes as BlobPart], { type: 'image/jpeg' })),
    reduced: true,
    duration: Number(header.duration) || undefined,
    w: Number(header.fw) || undefined,
    h: Number(header.fh) || undefined,
    audio: !!header.audio,
  };
}

/** A single frame of a video as an image ("last" for the final frame). */
export async function videoFrame(url: string, at: number | 'last', maxSide: number): Promise<Downloaded> {
  const { header, first } = await run(['frame', b64url(url), at === 'last' ? 'last' : at.toFixed(2), Math.round(maxSide)], undefined, 120);
  const bytes = await readOut(header.outs![0], first);
  const { canvas } = await blobToCanvas(new Blob([bytes as BlobPart], { type: 'image/jpeg' }));
  return { canvas, fullW: Number(header.fw) || canvas.width, fullH: Number(header.fh) || canvas.height };
}

export interface GrabCutResult {
  mask: Canvas;
  area: number;
}

/** Object segmentation in the sandbox (OpenCV GrabCut). One call per selection. */
export async function grabCut(imageJpeg: Blob, seedPng: Blob): Promise<GrabCutResult> {
  const stdin = bytesToBase64(await blobBytes(imageJpeg)) + '\n' + bytesToBase64(await blobBytes(seedPng));
  if (stdin.length > 120000) throw new HfError('tool_error', 'Seçim alanı buluta gönderilemeyecek kadar büyük.');
  const { header, first } = await run(['grabcut'], stdin, 90);
  const bytes = await readOut(header.outs![0], first);
  const { canvas } = await blobToCanvas(new Blob([bytes as BlobPart], { type: 'image/png' }));
  // The helper returns a grey image (white = object); masks here live in the alpha channel.
  const ctx = ctx2d(canvas, true);
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i + 3] = img.data[i];
    img.data[i] = img.data[i + 1] = img.data[i + 2] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return { mask: canvas, area: Number(header.area) || 0 };
}
