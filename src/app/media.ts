// Opening images, reference images, video, export and layer operations.
import { blobToCanvas, canvasToBlob, cloneCanvas, ctx2d, flattenOnWhite, hasTransparency, makeCanvas, scaled, thumbnail, type Canvas } from '../img/canvas';
import { blur } from '../img/mask';
import { cutout, lightnessFor, recolor } from '../img/composite';
import { capability } from '../hf/bridge';
import type { LibItem } from '../hf/tools';
import { directLoads, downloadImage, uploadImage, videoFrame } from '../hf/transport';
import { baseLayer, imageLayer, isPlain, uid, type Layer, type RefImage, type RefRole, type VideoItem } from './model';
import { generate, PROMPTS, type Quality } from './ops';
import { canFollowUp, fitDuration, fitSize, imageModel, imageParams, videoModel, videoRequest, type Format } from './models';
import { signal } from '@preact/signals';
import { okUrl } from '../hf/tools';
import { activeLayer, commit, compare, compareRef, currentNode, dialog, dirty, doc, drawLayer, flatten, flushCommit, getBlob, getCanvas, layerPicks, locked, mutate, newProject, project, putBlob, putCanvas, runTask, selection, toast, tool, updateProject, type TaskHandle } from './store';
import { docRemote } from './model';

/** Long side of the working copy. Smaller when pixels have to travel through the sandbox. */
export const workMax = () => (directLoads() === false ? 2048 : 4096);

/** A project name from a file name. Machine-made names (ids, hashes, timestamps) say nothing, so they are dropped. */
const baseName = (s: string) => {
  const n = s.replace(/\.[a-z0-9]+$/i, '').trim().slice(0, 60);
  return !n || /^[0-9a-f_-]{12,}$/i.test(n) || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(n) || /^(hf|mercek|image|img)[_-]?[0-9a-f_-]{6,}$/i.test(n) ? 'Adsız proje' : n;
};

/** A file name that is safe to hand to the browser's save dialog. */
export const safeName = (s: string, fallback: string) =>
  s
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120) || fallback;

/** Says so when a photo is worked on smaller than it is; `where` is the place that still has the original, when one is known. */
function noteShrunk(r: { canvas: Canvas; fullW: number; fullH: number }, where = '') {
  if (r.fullW <= r.canvas.width) return;
  const kept = where ? ` ${where} duruyor` : '';
  toast(`Çalışma kopyası ${r.canvas.width}×${r.canvas.height}. Orijinal ${r.fullW}×${r.fullH}${kept}.`);
}

export async function openFile(file: Blob, name = 'Adsız') {
  const r = await blobToCanvas(file, 4096);
  // Keep the file itself when it was not downscaled, so the original stays bit-exact.
  await newProject(baseName(name), r.canvas, r.fullW === r.canvas.width ? { blob: file } : {});
  // The picture may have been picked, dropped or pasted, so there is no place to name for its original.
  noteShrunk(r);
}

export async function openUrl(url: string, t: TaskHandle) {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error('Bu geçerli bir adres değil.');
  }
  if (parsed.protocol !== 'https:') throw new Error('Yalnızca https adresleri açılabilir.');
  const r = await downloadImage(parsed.href, workMax(), t.set);
  await newProject(baseName(parsed.pathname.split('/').pop() ?? ''), r.canvas, {});
  noteShrunk(r, 'açtığın adreste');
}

export async function openLibraryItem(item: LibItem, t: TaskHandle) {
  if (item.type === 'video') {
    const r = await videoFrame(item.url, 'last', workMax());
    await newProject(baseName(item.name), r.canvas, {});
    return;
  }
  const r = await downloadImage(item.url, workMax(), t.set);
  // The library item can stand in for the image in later requests, so nothing has to be uploaded again.
  await newProject(baseName(item.name), r.canvas, { remote: { value: item.id, url: item.url } });
  noteShrunk(r, "Higgsfield'de");
}

// ---------------------------------------------------------------- references

export const MAX_REFS = 14;

export async function addReference(file: Blob, name: string, role: RefRole = 'nesne') {
  const p = project.value;
  if (!p) return;
  if (p.refs.length >= MAX_REFS) return void toast(`En fazla ${MAX_REFS} referans eklenebilir.`, 'error');
  const { canvas } = await blobToCanvas(file, 1536);
  const png = hasTransparency(canvas);
  const blob = await canvasToBlob(canvas, png ? 'image/png' : 'image/jpeg', 0.9);
  const ref: RefImage = { id: uid(), name: baseName(name), role, blob: putBlob(blob, canvas), thumb: thumbnail(canvas, 120), active: true };
  updateProject((pp) => ({ ...pp, refs: [...pp.refs, ref] }));
  return true;
}

/** A name for something made from a pasted or dropped file; a machine-made file name becomes a plain word. */
const pieceName = (name: string) => {
  const n = baseName(name);
  return n === 'Adsız proje' ? 'Görsel' : n;
};

/**
 * An image that was pasted or dropped. With nothing open it becomes the project;
 * otherwise the user says what it is for: a layer, a reference or a new project.
 */
export async function incomingImage(file: Blob, name: string) {
  if (locked.value) return toast('Süren işlem bitince tekrar dene.');
  if (!project.value || !doc.value) return void runTask('Fotoğraf açılıyor', () => openFile(file, name));
  try {
    const { canvas } = await blobToCanvas(file, 1024);
    dialog.value = { type: 'incoming', file, name, preview: previewOf(canvas, 480) };
  } catch (e: any) {
    toast(e?.message ?? 'Görsel açılamadı.', 'error');
  }
}

/** Puts an image on top as a layer of its own, scaled down to fit inside the picture. Costs nothing. */
export async function addImageLayer(file: Blob, name: string) {
  const d = doc.value;
  if (!d) return;
  const { canvas } = await blobToCanvas(file, 4096);
  const layer = imageLayer(pieceName(name), putCanvas(canvas), canvas.width, canvas.height, d.w / 2, d.h / 2);
  layer.scale = Math.min(1, d.w / canvas.width, d.h / canvas.height);
  mutate((nd) => {
    nd.layers.push(layer);
  }, 'Görsel katman olarak eklendi');
  activeLayer.value = layer.id;
  // The next thing to do with it is to put it in place.
  tool.value = 'move';
}

/**
 * Copies the selection, or without one the active layer or the whole picture, to the
 * system clipboard as a PNG, so it can be pasted back here or into another program.
 */
export function copyImage() {
  const d = doc.value;
  if (!d) return;
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return toast('Bu görünüm panoya kopyalamaya izin vermiyor.', 'error');
  let what = 'Görüntü';
  let nothing = false;
  const png = (async () => {
    const sel = selection.value;
    const l = d.layers.find((x) => x.id === activeLayer.value);
    let c: Canvas;
    if (sel && sel.width === d.w && sel.height === d.h) {
      const piece = cutout(await flatten(d), blur(sel, 0.8));
      if (!piece) {
        nothing = true;
        throw new Error('empty');
      }
      c = piece.canvas;
      what = 'Seçim';
    } else if (l && l.visible && l.opacity > 0 && d.layers.length > 1 && !isPlain(l, d)) {
      c = l.kind === 'image' && l.blob ? await getCanvas(l.blob) : await rasterize([{ ...l, visible: true }], d.w, d.h);
      what = 'Katman';
    } else c = await flatten(d);
    return canvasToBlob(c, 'image/png');
  })();
  // The write is started inside the key press, with the picture still being made: browsers refuse a write that starts later.
  navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]).then(
    () => toast(`${what} kopyalandı.`),
    () => toast(nothing ? 'Kopyalanacak bir şey yok.' : 'Bu görünüm panoya kopyalamaya izin vermiyor.', 'error'),
  );
}

export const patchReference = (id: string, patch: Partial<RefImage>) => updateProject((p) => ({ ...p, refs: p.refs.map((r) => (r.id === id ? { ...r, ...patch } : r)) }));
export const removeReference = (id: string) => updateProject((p) => ({ ...p, refs: p.refs.filter((r) => r.id !== id) }));

export async function setCompareReference(file: Blob) {
  const { canvas } = await blobToCanvas(file, 4096);
  compareRef.value = canvas;
  compare.value = { ...compare.value, a: 'ref', mode: compare.value.mode === 'off' ? 'slider' : compare.value.mode };
}

// ---------------------------------------------------------------- video

export interface VideoOpts {
  prompt: string;
  duration: number;
  /** A value of the chosen model's size control; one it does not have falls back to the model's own. */
  resolution: string;
  audio: boolean;
  /** Camera move and pace. The models have no parameter for either, so they are wording added to the prompt. */
  camera: keyof typeof CAMERA | 'auto';
  pace: keyof typeof PACE | 'auto';
  /** What the sound should be, when audio is on. Also prompt wording. */
  sound: string;
  /** A version of the project to end the clip on (the model's end_image), or '' for none. */
  endNode: string;
}

export const CAMERA = {
  still: ['Sabit', 'The camera is locked off on a tripod and does not move.'],
  in: ['Yaklaş', 'The camera pushes in slowly towards the subject.'],
  out: ['Uzaklaş', 'The camera pulls back slowly and reveals more of the scene.'],
  left: ['Sola kay', 'The camera tracks slowly to the left.'],
  right: ['Sağa kay', 'The camera tracks slowly to the right.'],
  up: ['Yüksel', 'The camera cranes up slowly.'],
  down: ['Alçal', 'The camera cranes down slowly.'],
  orbit: ['Etrafında dön', 'The camera orbits slowly around the subject.'],
  hand: ['El kamerası', 'Handheld camera with a slight natural shake.'],
} as const;

export const PACE = {
  calm: ['Sakin', 'The motion is slow and gentle.'],
  lively: ['Hareketli', 'The motion is fast and energetic.'],
} as const;

// No size is set to begin with, so each model starts on its own.
export const VIDEO_DEFAULTS: VideoOpts = { prompt: '', duration: 5, resolution: '', audio: true, camera: 'auto', pace: 'auto', sound: '', endNode: '' };

/** The prompt that is sent: the user's own words, then whatever the controls add. With everything on auto the model decides. */
export function videoPrompt(o: VideoOpts, mode: VideoItem['mode'] = 'generate'): string {
  const own = o.prompt.trim();
  const parts = [own || 'Bring this photo to life with natural motion that fits the scene'];
  if (mode !== 'video_edit') {
    if (o.camera !== 'auto') parts.push(CAMERA[o.camera][1]);
    if (o.pace !== 'auto') parts.push(PACE[o.pace][1]);
  }
  if (o.audio && videoModel.value.audio && o.sound.trim()) parts.push(`Sound: ${o.sound.trim()}`);
  return parts
    .map((x) => x.replace(/[,;:]+$/, ''))
    .map((x) => (/[.!?…]["'”’)\]]*$/.test(x) ? x : x + '.'))
    .join(' ');
}

/** The request for the chosen video model. A clip made from the photo takes the photo's shape. */
export const videoParams = (o: VideoOpts, mode: VideoItem['mode'] = 'generate') => videoRequest(o, mode, mode === 'generate' ? (doc.value ?? null) : null);

/** What a finished clip is remembered with: the values that were really sent. */
function clipFacts(o: VideoOpts) {
  const m = videoModel.value;
  return { duration: fitDuration(m, o.duration), resolution: fitSize(m, o.resolution), audio: m.audio ? o.audio : undefined, model: m.id };
}

async function startFrame(t: TaskHandle): Promise<{ value: string; flat: Canvas }> {
  const d = doc.value!;
  const flat = await flatten(d);
  const have = docRemote(d);
  if (have) return { value: have.value, flat };
  const blob = await canvasToBlob(flattenOnWhite(flat), 'image/jpeg', 0.93);
  const node = currentNode.value;
  const value = await uploadImage(blob, `mercek-kare-${Date.now()}.jpg`, !dirty.value && node ? 'frame:' + node.id : undefined, t.set);
  return { value, flat };
}

/** Adds a finished video to the project it was made for, and to no other. */
function keepVideo(pid: string | undefined, item: VideoItem) {
  if (!pid || project.value?.id !== pid) throw new Error('Bu sırada başka bir projeye geçildiği için video eklenmedi. Video hesabındaki üretimlerde duruyor.');
  updateProject((p) => ({ ...p, videos: [...p.videos, item] }));
}

/** Turns the current image into a video, using it as the first frame. */
export async function animate(t: TaskHandle, o: VideoOpts, approved: number): Promise<VideoItem> {
  await flushCommit();
  const pid = project.value?.id;
  if (o.endNode && !videoModel.value.endFrame) throw new Error(`${videoModel.value.name} son kare almıyor.`);
  const { value, flat } = await startFrame(t);
  const medias = [{ role: 'start_image', value }];
  if (o.endNode) {
    const n = project.value?.nodes[o.endNode];
    if (!n) throw new Error('Son kare için seçilen sürüm bulunamadı.');
    t.set('Son kare hazırlanıyor');
    const have = docRemote(n.doc);
    const end = have ? have.value : await uploadImage(await canvasToBlob(flattenOnWhite(await flatten(n.doc)), 'image/jpeg', 0.93), `mercek-son-kare-${Date.now()}.jpg`, 'frame:' + n.id, t.set);
    medias.push({ role: 'end_image', value: end });
  }
  const params = { ...videoParams(o), prompt: videoPrompt(o), medias };
  const facts = clipFacts(o);
  const jobs = await generate(t, 'video', params, 1, approved);
  const job = jobs[0];
  const item: VideoItem = { id: uid(), jobId: job.jobId, url: job.url!, prompt: o.prompt, mode: 'generate', ...facts, at: Date.now(), thumb: thumbnail(flat, 160), credits: jobs.spent };
  keepVideo(pid, item);
  return item;
}

/**
 * The request for editing or extending a clip, without its prompt. The clip is part of it because
 * an edit is priced by the clip's length: Higgsfield cannot quote one without it.
 */
export const followUpParams = (o: VideoOpts, mode: 'video_edit' | 'video_extend', src: VideoItem) => ({ ...videoParams(o, mode), medias: [{ role: 'video_references', value: src.jobId }] });

/** Edits or extends an existing video with a new prompt. */
export async function videoFollowUp(t: TaskHandle, src: VideoItem, mode: 'video_edit' | 'video_extend', o: VideoOpts, approved: number): Promise<VideoItem> {
  const pid = project.value?.id;
  if (!canFollowUp(videoModel.value, mode)) throw new Error(`${videoModel.value.name} bunu yapamıyor.`);
  const params = { ...followUpParams(o, mode, src), prompt: videoPrompt(o, mode) };
  const facts = clipFacts(o);
  const jobs = await generate(t, 'video', params, 1, approved);
  const job = jobs[0];
  const item: VideoItem = { id: uid(), jobId: job.jobId, url: job.url!, prompt: o.prompt, mode, ...facts, duration: mode === 'video_edit' ? src.duration : facts.duration, at: Date.now(), thumb: src.thumb, credits: jobs.spent };
  keepVideo(pid, item);
  return item;
}

// ---------------------------------------------------------------- saving files

/** Hands a file to the viewer. Returns false when they declined or saving is not possible here. */
export async function saveFile(filename: string, blob: Blob): Promise<boolean> {
  const downloads = await capability<any>('downloads');
  if (downloads?.save) {
    try {
      await downloads.save({ filename, data: blob });
      return true;
    } catch (e: any) {
      // The call contract could not be read before publishing; if a Blob is not accepted, try raw bytes once.
      if (/data|type|clone|invalid|serial/i.test(String(e?.message ?? e?.code ?? ''))) {
        try {
          await downloads.save({ filename, data: new Uint8Array(await blob.arrayBuffer()) });
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }
  try {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    return true;
  } catch {
    return false;
  }
}

export interface LocalExport {
  format: 'png' | 'jpeg' | 'webp';
  quality: number;
  w: number;
  h: number;
  fit: 'contain' | 'cover' | 'stretch';
  /** Fill behind the image; null keeps transparency. */
  background: string | null;
}

/** Renders the current document to a file in the browser. Costs nothing. */
export async function renderExport(o: LocalExport): Promise<Blob> {
  const d = doc.value!;
  const flat = await flatten(d);
  const out = makeCanvas(o.w, o.h);
  const ctx = ctx2d(out);
  const bg = o.format === 'jpeg' ? (o.background ?? '#ffffff') : o.background;
  if (bg) {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, o.w, o.h);
  }
  ctx.imageSmoothingQuality = 'high';
  if (o.fit === 'stretch') ctx.drawImage(flat, 0, 0, o.w, o.h);
  else {
    const s = o.fit === 'contain' ? Math.min(o.w / d.w, o.h / d.h) : Math.max(o.w / d.w, o.h / d.h);
    ctx.drawImage(flat, (o.w - d.w * s) / 2, (o.h - d.h * s) / 2, d.w * s, d.h * s);
  }
  return canvasToBlob(out, `image/${o.format}`, o.quality);
}

export interface RegenExport {
  resolution: Quality | '8k';
  format: Format;
  ratio: string;
  transparent: boolean;
}

export const regenParams = (o: RegenExport) => imageParams({ resolution: o.resolution, ratio: o.ratio, format: o.format, transparent: o.transparent && o.format !== 'jpg' && o.format !== 'svg' });

/** Regenerates the image at a higher resolution or another format. Returns the finished file's address. */
export async function exportRegen(t: TaskHandle, o: RegenExport, approved: number): Promise<{ project: string; url: string; fileName: string }> {
  await flushCommit();
  const d = doc.value!;
  const flat = await flatten(d);
  let value = docRemote(d)?.value;
  if (!value) {
    const png = hasTransparency(flat);
    const blob = await canvasToBlob(flat, png ? 'image/png' : 'image/jpeg', 0.95);
    value = await uploadImage(blob, `mercek-${Date.now()}.${png ? 'png' : 'jpg'}`, undefined, t.set);
  }
  const params = { ...regenParams(o), prompt: PROMPTS.upscale, medias: [{ role: 'image_references', value }] };
  const pid = project.value?.id ?? '';
  const asked = !!imageModel.value.formats[o.format];
  const [job] = await generate(t, 'image', params, 1, approved);
  if (!okUrl(job.url)) throw new Error('Üretilen dosyanın adresi alınamadı, dosya hesabındaki üretimlerde duruyor.');
  // The extension is the format that was asked for. A model that takes no format gives its own; only a known
  // image extension is taken from the result's address, anything else is called a PNG.
  const ext = asked ? o.format : (/\.(png|jpe?g|webp)(?:$|[?#])/i.exec(job.url)?.[1].toLowerCase().replace('jpeg', 'jpg') ?? 'png');
  const file = { project: pid, url: job.url, fileName: `${safeName((job.fileName ?? '').replace(/\.[a-z0-9]+$/i, ''), 'mercek')}.${ext}` };
  // Kept outside the dialog: closing it must not lose a file that was paid for.
  lastExport.value = file;
  toast('Dosya hazır, Dışa aktar penceresinde duruyor.');
  return file;
}

/** The last regenerated export of this session. */
export const lastExport = signal<{ project: string; url: string; fileName: string } | null>(null);

/** Fetches a finished file so it can be saved. Null when the page cannot reach the file itself. */
export async function fetchFile(url: string): Promise<Blob | null> {
  if (directLoads() === false) return null;
  try {
    const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
    return res.ok ? await res.blob() : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- layers

export function duplicateLayer(id: string) {
  const copyId = uid();
  mutate((d) => {
    const i = d.layers.findIndex((l) => l.id === id);
    if (i < 0) return;
    const l = d.layers[i];
    d.layers.splice(i + 1, 0, { ...l, id: copyId, name: l.name + ' kopya', x: l.x + 20, y: l.y + 20, text: l.text ? { ...l.text } : undefined, remote: undefined, group: undefined });
  }, 'Katman çoğaltıldı');
  activeLayer.value = copyId;
}

/** Deletes the given layers. Locked layers stay, and a document always keeps at least one layer. */
export function deleteLayers(ids: string[]) {
  const d = doc.value;
  if (!d || locked.value) return;
  const picked = d.layers.filter((l) => ids.includes(l.id));
  const gone = picked.filter((l) => !l.locked).map((l) => l.id);
  if (!gone.length) return picked.length ? toast('Kilitli katman silinmez. Önce kilidini aç.') : undefined;
  if (gone.length >= d.layers.length) return toast('En az bir katman kalmalı.');
  // The layer just under the lowest deleted one becomes active, or the lowest that is left.
  const at = d.layers.findIndex((l) => gone.includes(l.id));
  const left = d.layers.filter((l) => !gone.includes(l.id));
  const next = left[Math.min(left.length - 1, Math.max(0, at - 1))];
  // Deleting the option that shows brings up one of its siblings, and a picture never ends up with nothing showing.
  const show = new Set<string>();
  for (const l of d.layers) {
    if (!gone.includes(l.id) || !l.visible || !l.group) continue;
    const sibling = left.find((x) => x.group === l.group && x.id === activeLayer.value) ?? left.findLast((x) => x.group === l.group);
    if (sibling && !left.some((x) => x.group === l.group && x.visible)) show.add(sibling.id);
  }
  if (!show.size && !left.some((l) => l.visible)) show.add(next.id);
  mutate((nd) => {
    nd.layers = nd.layers.filter((l) => !gone.includes(l.id));
    for (const l of nd.layers) if (show.has(l.id)) l.visible = true;
  }, gone.length > 1 ? `${gone.length} katman silindi` : 'Katman silindi');
  layerPicks.value = [];
  if (!left.some((l) => l.id === activeLayer.value)) activeLayer.value = show.size ? [...show][0] : next.id;
  if (gone.length < picked.length) toast('Kilitli katmanlar silinmedi.');
}

export const deleteLayer = (id: string) => deleteLayers([id]);

/** Shows or hides the given layers together. Options of one request take turns: showing one hides its siblings. */
export function showLayers(ids: string[], visible: boolean) {
  const d = doc.value;
  if (!d || locked.value) return;
  const n = d.layers.filter((l) => ids.includes(l.id) && l.visible !== visible).length;
  if (!n) return;
  // Of several picked options from one group the topmost is the one that shows.
  const shown = new Map<string, string>();
  if (visible) for (const l of d.layers) if (ids.includes(l.id) && l.group) shown.set(l.group, l.id);
  mutate((nd) => {
    for (const l of nd.layers) {
      if (l.group && shown.has(l.group)) l.visible = shown.get(l.group) === l.id;
      else if (ids.includes(l.id)) l.visible = visible;
    }
  }, `${n > 1 ? `${n} katman` : 'Katman'} ${visible ? 'gösterildi' : 'gizlendi'}`);
  // Work goes on with the option that is on screen, not with a hidden sibling.
  const act = d.layers.find((l) => l.id === activeLayer.value);
  if (act?.group && shown.has(act.group) && shown.get(act.group) !== act.id) activeLayer.value = shown.get(act.group)!;
}

export function reorderLayer(id: string, to: number) {
  mutate((d) => {
    const i = d.layers.findIndex((l) => l.id === id);
    if (i < 0) return;
    const [l] = d.layers.splice(i, 1);
    d.layers.splice(Math.max(0, Math.min(d.layers.length, to)), 0, l);
  }, 'Katman sırası değişti');
}

/** Draws some layers into one full-frame bitmap. */
async function rasterize(layers: Layer[], w: number, h: number): Promise<Canvas> {
  const held = new Map<string, Canvas>();
  await Promise.all(layers.filter((l) => l.blob).map(async (l) => held.set(l.blob!, await getCanvas(l.blob!))));
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  ctx.imageSmoothingQuality = 'high';
  for (const l of layers) if (l.visible) drawLayer(ctx, l, (k) => (k ? held.get(k) : undefined));
  return c;
}

/** Merges a layer into the one below it. */
export async function mergeDown(id: string) {
  const d = doc.value;
  if (!d) return;
  const i = d.layers.findIndex((l) => l.id === id);
  if (i < 1) return;
  const merged = await rasterize([d.layers[i - 1], d.layers[i]], d.w, d.h);
  const layer = imageLayer(d.layers[i - 1].name, putCanvas(merged), d.w, d.h);
  mutate((nd) => {
    nd.layers.splice(i - 1, 2, layer);
  }, 'Katmanlar birleştirildi');
  activeLayer.value = layer.id;
}

export async function mergeVisible() {
  const d = doc.value;
  if (!d || d.layers.length < 2) return;
  const merged = await rasterize(d.layers, d.w, d.h);
  const layer = imageLayer('Fotoğraf', putCanvas(merged), d.w, d.h);
  mutate((nd) => {
    nd.layers = [layer];
  }, 'Tüm katmanlar birleştirildi');
  activeLayer.value = layer.id;
}

/** Saves one layer as a transparent PNG, at its own size. */
export async function downloadLayer(id: string) {
  const d = doc.value;
  const l = d?.layers.find((x) => x.id === id);
  if (!d || !l) return;
  let blob: Blob;
  if (l.kind === 'image' && l.blob) {
    const c = await getCanvas(l.blob);
    blob = await canvasToBlob(c, 'image/png');
  } else {
    blob = await canvasToBlob(await rasterize([{ ...l, visible: true }], d.w, d.h), 'image/png');
  }
  if (!(await saveFile(`${safeName(l.name, 'katman')}.png`, blob))) toast('Dosya kaydedilemedi.', 'error');
}

/**
 * Moves or copies the selected pixels to a new layer without any generation.
 * Cutting leaves a transparent hole in the layer below.
 */
export async function selectionToLayer(cut: boolean) {
  const d = doc.value;
  const sel = selection.value;
  if (!d || !sel) return;
  if (sel.width !== d.w || sel.height !== d.h) throw new Error('Seçim bu sürümle uyuşmuyor, yeniden seç.');
  // The pixels come from a photo layer that shows: the active one, unless another covers it or it is hidden.
  const top = baseLayer(d);
  const target = d.layers.find((l) => l.id === activeLayer.value && isPlain(l, d) && l.visible && d.layers.indexOf(l) >= (top ? d.layers.indexOf(top) : 0)) ?? top ?? undefined;
  if (cut && !target) throw new Error('Kesilecek düz bir fotoğraf katmanı yok. Önce katmanları birleştir ya da kopyala.');
  const source = target ? await getCanvas(target.blob!) : await flatten(d);
  const soft = blur(sel, 0.8);
  // A copy takes what is on screen; a cut takes the photo layer's own pixels, where it also leaves the hole.
  const obj = cutout(cut ? source : await flatten(d), soft);
  if (!obj) return;
  const layer = imageLayer('Nesne', putCanvas(obj.canvas), obj.rect.w, obj.rect.h, obj.rect.x + obj.rect.w / 2, obj.rect.y + obj.rect.h / 2);
  // A cut piece looks the way it did in the layer it came from.
  if (cut && target) layer.opacity = target.opacity;
  let holeKey: string | undefined;
  if (cut && target) {
    const hole = cloneCanvas(source);
    const hctx = ctx2d(hole);
    hctx.globalCompositeOperation = 'destination-out';
    hctx.drawImage(soft, 0, 0);
    holeKey = putCanvas(hole);
  }
  mutate((nd) => {
    let i = target ? nd.layers.findIndex((l) => l.id === target.id) : nd.layers.length - 1;
    const b = nd.layers[i];
    if (holeKey && target) {
      b.blob = holeKey;
      b.remote = undefined;
      // Cutting into one option settles the choice: its hidden alternatives go, or they would cover the result later.
      if (b.group) {
        nd.layers = nd.layers.filter((l) => l.group !== b.group || l === b);
        b.group = undefined;
        i = nd.layers.indexOf(b);
      }
    }
    // A copy holds everything that shows in the area, so it goes on top; a cut piece goes right above its layer.
    nd.layers.splice(cut ? i + 1 : nd.layers.length, 0, layer);
  });
  activeLayer.value = layer.id;
  selection.value = null;
  await commit(cut ? 'Seçim katmana kesildi' : 'Seçim katmana kopyalandı');
}

/** Scales a working image down for display in a dialog. */
export function previewOf(c: Canvas, side = 480): string {
  const s = Math.min(1, side / Math.max(c.width, c.height));
  return scaled(c, c.width * s, c.height * s).toDataURL('image/jpeg', 0.85);
}

export { getBlob };

/** Recolours the selected area in the browser, keeping light and shade. Costs nothing. */
export async function recolorLocal(hex: string, strength: number) {
  const d = doc.value;
  const sel = selection.value;
  if (!d || !sel) return;
  if (sel.width !== d.w || sel.height !== d.h) throw new Error('Seçim bu sürümle uyuşmuyor, yeniden seç.');
  const single = d.layers.length === 1 && isPlain(d.layers[0], d) ? d.layers[0] : null;
  const source = single ? await getCanvas(single.blob!) : await flatten(d);
  const out = recolor(source, sel, hex, strength, lightnessFor(hex));
  if (single) {
    const key = putCanvas(out);
    mutate((nd) => {
      nd.layers[0].blob = key;
      nd.layers[0].remote = undefined;
    });
  } else {
    const obj = cutout(out, blur(sel, 1.2));
    if (!obj) return;
    const layer = imageLayer('Renk', putCanvas(obj.canvas), obj.rect.w, obj.rect.h, obj.rect.x + obj.rect.w / 2, obj.rect.y + obj.rect.h / 2);
    mutate((nd) => {
      nd.layers.push(layer);
    });
    activeLayer.value = layer.id;
  }
  await commit('Renk değişti');
}
