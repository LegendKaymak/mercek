// Small canvas helpers shared by the pixel code.

export type Canvas = HTMLCanvasElement;

export function makeCanvas(w: number, h: number): Canvas {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

export function ctx2d(c: Canvas, readback = false): CanvasRenderingContext2D {
  const ctx = c.getContext('2d', readback ? { willReadFrequently: true } : undefined);
  if (!ctx) throw new Error('Tuval oluşturulamadı.');
  return ctx;
}

export function cloneCanvas(src: CanvasImageSource & { width: number; height: number }): Canvas {
  const c = makeCanvas(src.width, src.height);
  ctx2d(c).drawImage(src, 0, 0);
  return c;
}

/** Decodes an image blob, applying EXIF orientation, optionally limiting its long side. */
export async function blobToCanvas(blob: Blob, maxSide = Infinity): Promise<{ canvas: Canvas; fullW: number; fullH: number }> {
  // A file from outside can claim any size; one this large would only exhaust the tab's memory.
  if (blob.size > 100 * 1024 * 1024) throw new Error('Görsel çok büyük.');
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    throw new Error('Görsel açılamadı. Dosya bozuk ya da desteklenmeyen bir biçimde.');
  }
  if (bmp.width * bmp.height > 150e6) {
    bmp.close();
    throw new Error('Görsel çok büyük.');
  }
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = makeCanvas(bmp.width * s, bmp.height * s);
  const ctx = ctx2d(c);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  const out = { canvas: c, fullW: bmp.width, fullH: bmp.height };
  bmp.close();
  return out;
}

export function canvasToBlob(c: Canvas, type = 'image/png', quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('Görsel kodlanamadı.'))), type, quality);
  });
}

export function scaled(src: Canvas, w: number, h: number): Canvas {
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

/** Encodes as JPEG no larger than `maxBytes`, lowering quality and then size. */
export async function jpegUnder(src: Canvas, maxBytes: number, startQuality = 0.9): Promise<{ blob: Blob; scale: number }> {
  let c = src;
  let scale = 1;
  for (let round = 0; round < 6; round++) {
    for (const q of [startQuality, 0.8, 0.7]) {
      const blob = await canvasToBlob(flattenOnWhite(c), 'image/jpeg', q);
      if (blob.size <= maxBytes) return { blob, scale };
    }
    scale *= 0.75;
    c = scaled(src, src.width * scale, src.height * scale);
  }
  return { blob: await canvasToBlob(flattenOnWhite(c), 'image/jpeg', 0.6), scale };
}

/** JPEG has no alpha: put transparent pixels on white instead of black. */
export function flattenOnWhite(src: Canvas): Canvas {
  const c = makeCanvas(src.width, src.height);
  const ctx = ctx2d(c);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(src, 0, 0);
  return c;
}

export function hasTransparency(c: Canvas): boolean {
  const s = scaled(c, Math.min(c.width, 256), Math.min(c.height, 256));
  const d = ctx2d(s, true).getImageData(0, 0, s.width, s.height).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return true;
  return false;
}

export function thumbnail(src: Canvas, side = 144): string {
  const s = Math.min(1, side / Math.max(src.width, src.height));
  const c = makeCanvas(src.width * s, src.height * s);
  const ctx = ctx2d(c);
  ctx.fillStyle = '#2a2c30';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.7);
}

export async function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}
