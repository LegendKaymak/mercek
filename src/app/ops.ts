// Paid operations. Each one quotes the exact request again right before it is
// submitted and stops if the price is above what the user approved; nothing is
// retried, and the document only changes after a result has arrived.
import { computed, effect, signal } from '@preact/signals';
import { canvasToBlob, cloneCanvas, ctx2d, hasTransparency, makeCanvas, scaled, type Canvas } from '../img/canvas';
import { alphaMask, applyPatch, buildPatch, changeMask, cropCanvas, differenceInside, nearestRatio, planCrop, type CropPlan } from '../img/composite';
import { bbox, blur, clampRect, grow, islands, toBlackWhite, type Rect } from '../img/mask';
import { capability } from '../hf/bridge';
import { balance, isDone, quoteImage, quoteVideo, statusLabel, submit, waitJobs, type Job } from '../hf/tools';
import { snapToPhoto } from '../img/select';
import { downloadImage, grabCut, uploadImage } from '../hf/transport';
import { defaultText, docRemote, imageLayer, isPlain, uid, type Doc, type Layer, type RefImage, type RefRole } from './model';
import { imageModel, imageParams, missing, refRoom } from './models';
import { activeLayer, Cancelled, commit, drawLayer, currentNode, dialog, dirty, doc, flatten, flushCommit, foundTexts, getBlob, getCanvas, locked, measureText, mutate, project, putCanvas, selection, ticket, toast, updateProject, type FoundText, type TaskHandle } from './store';

export { foundTexts, type FoundText };

export type Quality = '1k' | '2k' | '4k';
const QUALITY_ORDER: Quality[] = ['1k', '2k', '4k'];

export const genCount = signal<1 | 2 | 4>(1);
export const genQuality = signal<Quality>('1k');

export class PriceChanged extends Error {
  credits: number;
  constructor(credits: number) {
    super('Fiyat değişti.');
    this.name = 'PriceChanged';
    this.credits = credits;
  }
}

export const credits = signal<{ value: number | null; plan: string; state: 'idle' | 'loading' | 'error'; error?: string }>({ value: null, plan: '', state: 'idle' });

export async function refreshBalance() {
  credits.value = { ...credits.value, state: 'loading' };
  try {
    const b = await balance();
    credits.value = { value: b.credits, plan: b.plan, state: 'idle' };
  } catch (e: any) {
    credits.value = { value: null, plan: '', state: 'error', error: e?.message ?? String(e) };
  }
}

export const selBox = computed<Rect | null>(() => (selection.value ? bbox(selection.value) : null));

/** Smallest output size that does not lose detail for a region this large, at least the chosen quality. */
export function resolutionFor(w: number, h: number, min: Quality = genQuality.value): Quality {
  // Results come back with about 1, 4 or 16 million pixels whatever their shape, so the area decides, not the long side.
  const need: Quality = w * h <= 1.1e6 ? '1k' : w * h <= 4.4e6 ? '2k' : '4k';
  return QUALITY_ORDER[Math.max(QUALITY_ORDER.indexOf(need), QUALITY_ORDER.indexOf(min))];
}

function summary(jobs: Job[]): string {
  if (jobs.length === 1) return statusLabel(jobs[0].status);
  const by = new Map<string, number>();
  for (const j of jobs) by.set(statusLabel(j.status), (by.get(statusLabel(j.status)) ?? 0) + 1);
  return [...by].map(([s, n]) => `${n} ${s.toLocaleLowerCase('tr')}`).join(', ');
}

const spentNote = (n: number) => `Bu işlemde ${n.toLocaleString('tr-TR', { maximumFractionDigits: 2 })} kredi harcandı, üretilen görsel hesabındaki üretimlerde duruyor.`;

/** Quotes, checks the approval, submits `count` jobs and waits for them. */
export async function generate(t: TaskHandle, kind: 'image' | 'video', params: Record<string, unknown>, count: number, approvedUnit: number, spentBefore = 0): Promise<Job[] & { unit: number; spent: number }> {
  // `count` is the number the price on the button was shown for. Anything else was never approved.
  if (!Number.isInteger(count) || count < 1 || count > 4) throw new Error('Geçersiz sonuç sayısı.');
  if (!(approvedUnit >= 0)) throw new Error('Onaylanmış bir fiyat yok.');
  // Stopped before anything was sent: nothing is submitted and nothing is spent.
  const stopped = () => {
    if (!t.signal.aborted) return;
    // `spentBefore` is what an earlier step of the same operation has already cost.
    toast(spentBefore > 0 ? `İptal edildi. ${spentNote(spentBefore)}` : 'İptal edildi, kredi harcanmadı.');
    throw new Cancelled();
  };
  stopped();
  t.set('Maliyet doğrulanıyor');
  const q = await (kind === 'image' ? quoteImage : quoteVideo)(params);
  if (q.credits > approvedUnit + 1e-6) throw new PriceChanged(q.credits);
  stopped();
  t.set('Gönderiliyor');
  const sub = await submit(kind, Array.from({ length: count }, () => params));
  if (!sub.jobs.length) throw new Error(sub.failed[0]?.error ?? 'İş gönderilemedi.');
  t.sent?.();
  // Other buttons check their price against the balance, and more than one job can be on its way now.
  refreshBalance();
  t.set(summary(sub.jobs));
  const done = await waitJobs(sub.jobs, (jobs) => t.set(summary(jobs)), t.signal);
  refreshBalance();
  if (t.signal.aborted) {
    toast('İzleme durduruldu. İş Higgsfield tarafında sürüyor, bitince hesabındaki üretimlerde görünür.');
    throw new Cancelled('İzleme durduruldu.');
  }
  const ok = done.filter((j) => isDone(j) && j.url);
  if (!ok.length) {
    const j = done[0];
    // The server's own reason when it gives one; the status name otherwise.
    const plain = ['failed', 'error', 'rejected'].includes(j?.status ?? 'failed');
    throw new Error(plain ? j?.error || 'Üretim başarısız oldu.' : `${statusLabel(j.status)}${j.error ? '. ' + j.error : ''}`);
  }
  const lost = count - ok.length;
  if (lost > 0) toast(`${lost} seçenek üretilemedi.`, 'error');
  // `unit` is the price the server quoted for one job; `spent` covers the jobs that were actually submitted.
  return Object.assign(ok, { unit: q.credits, spent: q.credits * sub.jobs.length });
}

/**
 * Several results of one request come in as layers named "Seçenek N", so each can be looked at
 * at full size on the canvas. They form one group: the first shows, and turning on another one's
 * eye hides the rest, so what is on screen is always a single option.
 */
function asOptions(layers: Layer[]): Layer[] {
  if (layers.length < 2) return layers;
  toast(`${layers.length} seçenek katman olarak geldi. Göz simgesiyle aralarında geç.`);
  const group = uid();
  return layers.map((l, i) => ({ ...l, name: `Seçenek ${i + 1}`, visible: i === 0, group }));
}

/**
 * Downloads finished results one after another. A download is free, so each
 * gets one more try; a result that still cannot be fetched does not discard the others.
 */
async function fetchResults(t: TaskHandle, jobs: Job[], maxSide: number): Promise<{ job: Job; canvas: Canvas }[]> {
  t.set('Sonuç getiriliyor');
  const out: { job: Job; canvas: Canvas }[] = [];
  let last: any;
  for (const job of jobs) {
    try {
      const r = await downloadImage(job.url!, maxSide, t.set).catch(() => downloadImage(job.url!, maxSide, t.set));
      out.push({ job, canvas: r.canvas });
    } catch (e) {
      last = e;
    }
  }
  if (!out.length) throw new Error(`Sonuç üretildi ama getirilemedi, hesabındaki üretimlerde duruyor. ${last?.message ?? ''}`.trim());
  if (out.length < jobs.length) toast(`${jobs.length - out.length} sonuç getirilemedi, hesabındaki üretimlerde duruyor.`, 'error');
  return out;
}

// ---------------------------------------------------------------- references

/** The reference images that are switched on. An operation reads them once, at the click that starts it. */
export const activeRefs = (): RefImage[] => (project.value?.refs ?? []).filter((r) => r.active);

const REF_WORDS: Record<RefRole, string> = { ürün: 'product', nesne: 'object', karakter: 'character', stil: 'style' };
/** What a reference image is, as a prompt says it: "a product reference", "an object reference". */
export function refWord(r: RefImage): string {
  const word = Object.prototype.hasOwnProperty.call(REF_WORDS, r.role) ? REF_WORDS[r.role] : 'object';
  return `${/^[aeiou]/.test(word) ? 'an' : 'a'} ${word} reference`;
}

/** Uploads reference images of the project `pid`, once each, and returns their media ids in the same order. */
export async function uploadRefs(t: TaskHandle, refs: RefImage[], pid: string | undefined = project.value?.id): Promise<string[]> {
  const ids: string[] = [];
  for (const r of refs) {
    // The list was read when the operation started; an id that arrived since then is taken from its project,
    // and only while that project is the open one.
    const now = () => (project.value?.id === pid ? project.value?.refs.find((x) => x.id === r.id) : undefined);
    let id = r.mediaId ?? now()?.mediaId;
    if (!id) {
      const got = (id = await uploadImage(await getBlob(r.blob), `referans-${r.id}.png`, 'ref:' + r.id, t.set));
      // Remembered only in the project the image belongs to; another one may be open by now.
      if (now()) updateProject((pp) => ({ ...pp, refs: pp.refs.map((x) => (x.id === r.id ? { ...x, mediaId: got } : x)) }));
    }
    ids.push(id);
  }
  return ids;
}

/** Uploads the given reference images and returns them as medias entries, with the sentence that tells the model what they are. */
async function referenceMedias(t: TaskHandle, refs: RefImage[], first = 2): Promise<{ medias: { role: string; value: string }[]; note: string }> {
  const medias = (await uploadRefs(t, refs)).map((value) => ({ role: 'image_references', value }));
  const notes = refs.map((r, i) => `image ${i + first} is ${refWord(r)}`);
  return { medias, note: notes.length ? ` Reference images: image 1 is the photo being edited; ${notes.join('; ')}. Use the references only as a guide for what is asked.` : '' };
}

/**
 * Clears the selection an operation worked with. One that was drawn while it ran, for the next edit,
 * stays as long as it still fits the picture.
 */
function dropSelection(used: Canvas | null) {
  const s = selection.value;
  const d = doc.value;
  if (s && (s === used || !d || s.width !== d.w || s.height !== d.h)) selection.value = null;
}

/** Stops an operation the chosen model cannot do, before anything is uploaded or priced. */
function need(what: 'mask' | 'transparent') {
  const why = missing(what);
  if (why) throw new Error(why);
}

/** A mask as the chosen model reads it: white marks the area to change, or black for a model that has it the other way round. */
function maskFile(mask: Canvas, rect?: Rect): Canvas {
  const out = toBlackWhite(mask, rect);
  if (imageModel.value.mask?.edits === 'black') {
    const ctx = ctx2d(out);
    ctx.globalCompositeOperation = 'difference';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, out.width, out.height);
  }
  return out;
}

export const activeRefCount = computed(() => (project.value?.refs ?? []).filter((r) => r.active).length);

// ---------------------------------------------------------------- uploads

/** Makes sure Higgsfield has the current flattened image and returns its id. */
async function ensureRemote(t: TaskHandle): Promise<{ value: string; flat: Canvas }> {
  const d = doc.value!;
  const flat = await flatten(d);
  const have = docRemote(d);
  if (have) return { value: have.value, flat };
  const png = hasTransparency(flat);
  const blob = await canvasToBlob(flat, png ? 'image/png' : 'image/jpeg', 0.93);
  const node = currentNode.value;
  const key = !dirty.value && node ? 'node:' + node.id : undefined;
  const value = await uploadImage(blob, `mercek-${Date.now()}.${png ? 'png' : 'jpg'}`, key, t.set);
  return { value, flat };
}

async function uploadCanvas(t: TaskHandle, c: Canvas, name: string, forcePng = false): Promise<string> {
  const png = forcePng || hasTransparency(c);
  const blob = await canvasToBlob(c, png ? 'image/png' : 'image/jpeg', 0.93);
  return uploadImage(blob, `${name}-${Date.now()}.${png ? 'png' : 'jpg'}`, undefined, t.set);
}

// ---------------------------------------------------------------- regional edits

export interface RegionPlan {
  crop: CropPlan;
  resolution: Quality;
  /** How far the edit mask reaches beyond the selection, and the blend width. */
  growPx: number;
  featherPx: number;
}

/** Works out the crop and output size for an edit of the selected area. Pure, so the price can be quoted from it. */
export function planRegion(d: Doc, box: Rect, extraGrow = 0): RegionPlan {
  const size = Math.max(box.w, box.h);
  const featherPx = Math.round(Math.max(3, Math.min(14, size * 0.015)));
  const growPx = Math.round(Math.max(4, Math.min(28, size * 0.03))) + featherPx + extraGrow;
  const grown = clampRect({ x: box.x - growPx, y: box.y - growPx, w: box.w + 2 * growPx, h: box.h + 2 * growPx }, d.w, d.h);
  const crop = planCrop(d.w, d.h, grown);
  return { crop, resolution: resolutionFor(crop.rect.w, crop.rect.h), growPx, featherPx };
}

export function regionParams(plan: RegionPlan, thinking?: string): Record<string, unknown> {
  return imageParams({ resolution: plan.resolution, ratio: plan.crop.ratio, thinking });
}

export interface RegionOpts {
  label: string;
  prompt: string;
  /** Price of one result and the number of results, both as shown on the button that was clicked. */
  approved: number;
  count: number;
  thinking?: string;
  extraGrow?: number;
  /** False for an edit that only takes something away, where a reference image has nothing to say. A list when the caller already read them. */
  refs?: false | RefImage[];
  /** Runs on the result before it is committed, e.g. to add a text layer. */
  after?: (d: Doc) => void;
  /** Area to edit instead of the selection, with the box its price was quoted for. */
  mask?: Canvas;
  box?: Rect;
}

/**
 * Edits only the selected area. The model gets a crop around the selection
 * with a mask; the result is cut to the feathered mask and laid over the
 * original, so pixels outside the selection are the original ones.
 */
export async function regionEdit(t: TaskHandle, o: RegionOpts): Promise<boolean> {
  need('mask');
  // What the request is made of is read here, at the click: the selection and the references may change while it runs.
  const sel = o.mask ?? selection.value;
  const box = o.mask ? (o.box ?? bbox(o.mask)) : selBox.value;
  const picked = o.refs === false ? [] : (o.refs ?? activeRefs()).slice(0, refRoom(true));
  await flushCommit();
  const tk = ticket();
  const d = doc.value;
  if (!d || !sel || !box) throw new Error('Önce bir alan seç.');
  const plan = planRegion(d, box, o.extraGrow);
  const flat = await flatten(d);
  const editMask = grow(sel, plan.growPx);
  const rect = plan.crop.rect;
  t.set('Seçili alan hazırlanıyor');
  const [cropId, maskId] = await Promise.all([
    uploadCanvas(t, cropCanvas(flat, rect), 'mercek-alan'),
    uploadCanvas(t, maskFile(editMask, rect), 'mercek-maske', true),
  ]);
  const refs = await referenceMedias(t, picked);
  const params = {
    ...regionParams(plan, o.thinking),
    prompt: o.prompt + refs.note,
    // With a mask, the first reference is the image to edit.
    medias: [{ role: 'image_references', value: cropId }, ...refs.medias, { role: 'mask', value: maskId }],
  };
  const jobs = await generate(t, 'image', params, o.count, o.approved);
  const results = await fetchResults(t, jobs, Math.max(rect.w, rect.h, 1024));
  const patches = results.map((r) => buildPatch(flat, r.canvas, editMask, rect, plan.featherPx));
  tk.check();
  const single = patches.length === 1 && d.layers.length === 1 && isPlain(d.layers[0], d) ? d.layers[0] : null;
  if (single) {
    const merged = applyPatch(await getCanvas(single.blob!), patches[0]);
    const key = putCanvas(merged);
    mutate((nd) => {
      const l = nd.layers[0];
      l.blob = key;
      l.remote = undefined;
      o.after?.(nd);
    });
  } else {
    // With several layers, or several options, each result is a layer of its own and nothing below is rewritten.
    const layers = asOptions(patches.map((p) => imageLayer(o.label, putCanvas(p.patch), rect.w, rect.h, rect.x + rect.w / 2, rect.y + rect.h / 2)));
    mutate((nd) => {
      nd.layers.push(...layers);
      o.after?.(nd);
    });
    activeLayer.value = layers[0].id;
  }
  // The edit is done with the area the user marked; leaving it on would hide the result.
  if (!o.mask) dropSelection(sel);
  await commit(o.label, 'ai', jobs.spent);
  return true;
}

/**
 * The area a layer covers in the document, with room around it for the shadow
 * it will cast. Worked out from the layer's frame alone, so the price can be quoted from it.
 */
export function settleBox(l: Layer, d: Doc): Rect {
  const a = (l.rot * Math.PI) / 180;
  const hw = (l.w * l.scale) / 2;
  const hh = (l.h * l.scale) / 2;
  const ex = Math.abs(hw * Math.cos(a)) + Math.abs(hh * Math.sin(a));
  const ey = Math.abs(hw * Math.sin(a)) + Math.abs(hh * Math.cos(a));
  const pad = settlePad(l);
  return clampRect({ x: l.x - ex - pad, y: l.y - ey - pad, w: 2 * (ex + pad), h: 2 * (ey + pad) }, d.w, d.h);
}

/** The area a layer covers in the document, as a mask. */
export async function layerOutline(l: Layer, d: Doc): Promise<Canvas> {
  const bitmap = l.blob ? await getCanvas(l.blob) : undefined;
  const alone = makeCanvas(d.w, d.h);
  drawLayer(ctx2d(alone), { ...l, visible: true, opacity: 1 }, () => bitmap);
  return alphaMask(alone);
}

const settlePad = (l: Layer) => Math.round(Math.max(24, Math.max(l.w, l.h) * l.scale * 0.22));

/**
 * Makes a layer that was dragged somewhere belong there: the model relights it
 * for its new place and adds its shadow. Only the area around the layer is
 * redrawn; the result goes on top as a layer of its own.
 */
export async function settleLayer(t: TaskHandle, id: string, approved: number, count: number, note: string): Promise<boolean> {
  const refs = activeRefs();
  await flushCommit();
  const d = doc.value;
  const l = d?.layers.find((x) => x.id === id);
  if (!d || !l) throw new Error('Katman bulunamadı.');
  if (!l.visible || l.opacity <= 0) throw new Error('Katman gizli. Önce görünür yap.');
  const outline = await layerOutline(l, d);
  // Nothing of the layer is inside the frame: there is nothing to settle, and nothing is spent.
  if (!bbox(outline)) throw new Error('Katman fotoğrafın dışında kalıyor.');
  // The layer's own outline, widened so the surface around it can take a shadow.
  const mask = grow(outline, settlePad(l) * 0.8);
  // Quotes are taken out of the wording, so text made of nothing else is settled like any object.
  const lettering = l.kind === 'text' && l.text?.content.replace(/"/g, '').trim();
  return regionEdit(t, {
    label: 'Sahneye oturtuldu',
    prompt: lettering ? PROMPTS.settleText(lettering, note) : PROMPTS.settle(note),
    thinking: settleThinking(l),
    approved,
    count,
    refs,
    mask,
    box: settleBox(l, d),
    // The lettering is redrawn in the patch above it; the flat original would show through its soft edge.
    after: lettering ? (nd) => void nd.layers.filter((x) => x.id === id).forEach((x) => (x.visible = false)) : undefined,
  });
}

/** Lettering has to be spelled out again, which takes the model's careful mode. Part of the quoted request. */
export const settleThinking = (l: Layer): 'high' | undefined => (l.kind === 'text' ? 'high' : undefined);

export const PROMPTS = {
  remove:
    'Remove everything inside the masked area and fill it with a natural continuation of the surrounding background, matching lighting, texture, perspective and grain. Do not add any new object. Keep everything outside the mask exactly unchanged.',
  replace: (what: string) =>
    `Replace the content of the masked area with: ${what}. Match the scene's lighting, perspective, scale, shadows and reflections so it looks photographed in place. Keep everything outside the mask exactly unchanged.`,
  recolor: (hex: string) =>
    `Change the colour of the object in the masked area to ${hex}. Keep its material, texture, shading, highlights, reflections and shape exactly as they are; only the colour changes. Keep everything outside the mask exactly unchanged.`,
  resize: (pct: number) =>
    `Make the object in the masked area ${pct}% of its current size, keeping it centred where it is and keeping its look identical. Fill any background that becomes visible naturally. Keep everything outside the mask exactly unchanged.`,
  custom: (text: string) => `${text}. Apply this only inside the masked area and keep everything outside it exactly unchanged.`,
  text: (from: string, to: string) =>
    `In the masked area, replace the text ${from ? `"${from}"` : ''} with "${to}". Keep the same lettering style, weight, colour, size, perspective and curvature, and keep the surface the text sits on: texture, reflections, embossing, water droplets and lighting must stay on top of the new letters as before. Spell the new text exactly, character by character, including any Turkish letters (ç, ğ, ı, İ, ö, ş, ü): "${to}". Keep everything else exactly unchanged.`,
  eraseText: 'Remove the text in the masked area and restore the surface behind it, continuing its colour, texture, reflections and lighting. Add no new text. Keep everything outside the mask exactly unchanged.',
  move: (what: string) =>
    `The first image is the photo to edit. The second image is the same photo with one object marked by an orange outline. Do this with the marked object: ${what}. Fill the place it leaves naturally. Do not draw the outline in the result and keep everything else in the photo exactly unchanged.`,
  background: (what: string) =>
    `Replace the background with: ${what}. Keep the main subject exactly as it is: same identity, shape, pose, colours, texture and details, same position and size in the frame. Only adapt the light on the subject's edges so it sits naturally in the new scene.`,
  scene: (what: string) => `${what}. Keep the main subject's identity, shape, pose and details, and keep the composition.`,
  cutout:
    'Isolate the main subject on a fully transparent background. Keep the subject exactly as it is: same shape, colours, details, position and scale. Remove everything else.',
  settle: (note: string) =>
    `The object in the middle of the masked area was pasted into this photo and still looks pasted. Make it belong to the scene: relight it to match the scene's light direction, colour temperature and contrast, and add the contact shadow, the cast shadow and any reflection it would have on the surface it rests on.${note.trim() ? ` ${note.trim()}.` : ''} Keep the object itself the same: identity, shape, size, position, texture, text and details. Keep everything outside the mask exactly unchanged.`,
  settleText: (content: string, note: string) => {
    const lines = content
      .split('\n')
      .map((x) => x.replace(/"/g, '').trim())
      .filter(Boolean)
      .map((x) => `"${x}"`)
      .join(', then on the next line ');
    const how = note.trim() ? `Make it: ${note.trim()}.` : 'Make it real lettering painted or printed on the surface directly behind it.';
    return `The lettering in the middle of the masked area is a flat graphic laid over this photo; it is not part of the scene yet. Turn it into something that physically exists in the scene. ${how} It must follow the perspective, curvature and texture of what it sits on, be lit by the scene's light, and have the shadows, highlights or glow such lettering would really have. Keep the wording exactly, character by character, including any Turkish letters (ç, ğ, ı, İ, ö, ş, ü): ${lines}. Keep it at about the same place and size. Keep everything outside the mask exactly unchanged.`;
  },
  cutoutAll:
    'Isolate every distinct foreground object in the photo on a fully transparent background: products, food, dishes, people, animals and other things that could be picked up or moved. Remove the background and the surfaces the objects stand on (walls, floor, table top, ground, sky). Keep each object exactly as it is: same shape, colours, details, position and scale, and leave clear transparent space between objects that do not touch.',
  cutoutNamed: (what: string) =>
    `Isolate only these things from the photo on a fully transparent background: ${what}. Remove everything else: the background, the surfaces things stand on and every object that was not named. Keep each named thing exactly as it is: same shape, colours, details, position and scale, and leave clear transparent space between things that do not touch.`,
  expand:
    'Extend the photo into the masked area as a natural continuation of the scene, matching perspective, lighting, texture and style. Keep the existing part of the photo exactly unchanged.',
  upscale: 'Reproduce this image exactly: same content, composition, colours and text, with clean natural detail at the higher resolution. Do not add, remove or restyle anything.',
};

// ---------------------------------------------------------------- full-frame edits

export function frameParams(d: { w: number; h: number }, transparent = false): Record<string, unknown> {
  const near = nearestRatio(d.w, d.h);
  return imageParams({ resolution: resolutionFor(d.w, d.h), ratio: near.exact ? near.name : null, transparent });
}

export interface FrameOpts {
  label: string;
  prompt: string;
  approved: number;
  count: number;
  /** 'changes' keeps original pixels wherever the result did not really change; 'selection' keeps the selected subject's pixels. */
  keep?: 'changes' | 'selection';
  /** An area to point the model at: it gets a second copy of the photo with this outlined. */
  mark?: Canvas;
}

/** Brings a result to the document's size when the shapes match; otherwise the result defines the new size. */
function fitResult(result: Canvas, d: Doc): { canvas: Canvas; sameFrame: boolean } {
  const same = Math.abs(result.width / result.height / (d.w / d.h) - 1) < 0.02;
  if (!same) return { canvas: result, sameFrame: false };
  if (result.width === d.w && result.height === d.h) return { canvas: result, sameFrame: true };
  return { canvas: scaled(result, d.w, d.h), sameFrame: true };
}

/** Edits the whole frame from a prompt and commits the result as a new single-layer version. */
export async function frameEdit(t: TaskHandle, o: FrameOpts): Promise<boolean> {
  // Read at the click, like everything else the request is made of.
  const sel = selection.value;
  const own = o.mark ? 2 : 1;
  const picked = activeRefs().slice(0, refRoom(false, own));
  await flushCommit();
  const tk = ticket();
  const d = doc.value;
  if (!d) throw new Error('Önce bir fotoğraf aç.');
  const { value, flat } = await ensureRemote(t);
  const medias = [{ role: 'image_references', value }];
  if (o.mark) medias.push({ role: 'image_references', value: await uploadCanvas(t, markedCopy(flat, o.mark), 'mercek-isaret') });
  const refs = await referenceMedias(t, picked, own + 1);
  const params = { ...frameParams(d), prompt: o.prompt + refs.note, medias: [...medias, ...refs.medias] };
  const jobs = await generate(t, 'image', params, o.count, o.approved);
  const results = await fetchResults(t, jobs, Math.max(d.w, d.h, 2048));
  const finals = results.map((r) => {
    const fit = fitResult(r.canvas, d);
    let canvas = fit.canvas;
    let untouched = fit.sameFrame && r.canvas === fit.canvas;
    if (fit.sameFrame && o.keep === 'changes') {
      const cm = changeMask(flat, canvas);
      if (cm.share < 0.6) {
        const patch = cloneCanvas(canvas);
        const pctx = ctx2d(patch);
        pctx.globalCompositeOperation = 'destination-in';
        pctx.drawImage(blur(grow(cm.mask, 6), 5), 0, 0);
        canvas = applyPatch(flat, { patch, rect: { x: 0, y: 0, w: d.w, h: d.h } });
        untouched = false;
      }
    } else if (fit.sameFrame && o.keep === 'selection' && sel) {
      const subject = cloneCanvas(flat);
      const sctx = ctx2d(subject);
      sctx.globalCompositeOperation = 'destination-in';
      sctx.drawImage(blur(grow(sel, -2), 1.5), 0, 0);
      canvas = applyPatch(canvas, { patch: subject, rect: { x: 0, y: 0, w: d.w, h: d.h } });
      untouched = false;
    }
    return { canvas, untouched, job: r.job };
  });
  tk.check();
  // Options share one document, so they have to share its size; one that came back in another shape stays in the account.
  // Prefer the ones in the photo's own shape, otherwise the shape most of them came back in.
  const sizes = new Map<string, number>();
  for (const f of finals) sizes.set(`${f.canvas.width}x${f.canvas.height}`, (sizes.get(`${f.canvas.width}x${f.canvas.height}`) ?? 0) + 1);
  const same = `${d.w}x${d.h}`;
  const size = sizes.has(same) ? same : [...sizes].sort((a, b) => b[1] - a[1])[0][0];
  const fits = finals.filter((f) => `${f.canvas.width}x${f.canvas.height}` === size);
  const { width: w, height: h } = fits[0].canvas;
  if (fits.length < finals.length) toast(`${finals.length - fits.length} seçenek farklı boyutta geldi, hesabındaki üretimlerde duruyor.`);
  // The job id can stand in for this image in later requests only if nothing was composited locally.
  const layers = asOptions(fits.map((f) => imageLayer('Fotoğraf', putCanvas(f.canvas), w, h, undefined, undefined, f.untouched ? { value: f.job.jobId, url: f.job.url } : undefined)));
  mutate((nd) => {
    nd.w = w;
    nd.h = h;
    nd.layers = layers;
  });
  activeLayer.value = layers[0].id;
  dropSelection(sel);
  await commit(o.label, 'ai', jobs.spent);
  return true;
}

/** A copy of the photo with the selection outlined in orange, to point the model at one object. */
function markedCopy(flat: Canvas, sel: Canvas): Canvas {
  const out = cloneCanvas(flat);
  const ctx = ctx2d(out);
  const w = Math.max(4, Math.round(Math.max(flat.width, flat.height) * 0.006));
  const ring = grow(sel, w);
  const rctx = ctx2d(ring);
  rctx.globalCompositeOperation = 'destination-out';
  rctx.drawImage(sel, 0, 0);
  rctx.globalCompositeOperation = 'source-in';
  rctx.fillStyle = '#ff7a1a';
  rctx.fillRect(0, 0, ring.width, ring.height);
  ctx.drawImage(ring, 0, 0);
  return out;
}

// ---------------------------------------------------------------- background and layers

export const cutoutParams = (d: { w: number; h: number }) => frameParams(d, true);

interface Matte {
  mask: Canvas;
  /** Pixels to use for the subject: the original ones when the cutout kept them, else the generated ones. */
  source: Canvas;
  original: boolean;
  credits: number;
}

/** Gets a transparent cutout of the main subject from the model and checks it against the original. */
async function subjectMatte(t: TaskHandle, d: Doc, approved: number, prompt = PROMPTS.cutout): Promise<Matte> {
  need('transparent');
  const { value, flat } = await ensureRemote(t);
  const params = { ...cutoutParams(d), prompt, medias: [{ role: 'image_references', value }] };
  const jobs = await generate(t, 'image', params, 1, approved);
  const [r] = await fetchResults(t, jobs, Math.max(d.w, d.h, 2048));
  if (!hasTransparency(r.canvas)) throw new Error('Model şeffaf arka plan döndürmedi.');
  const fit = fitResult(r.canvas, d);
  if (!fit.sameFrame) throw new Error('Kesilen görselin kadrajı orijinalle uyuşmuyor.');
  const mask = alphaMask(fit.canvas);
  // If the cutout lines up with the photo, the photo's own pixels are used: nothing is regenerated.
  const inner = grow(mask, -3);
  const original = differenceInside(flat, fit.canvas, inner) < 14;
  return { mask, source: original ? flat : fit.canvas, original, credits: jobs.spent };
}

/** Removes the background, leaving the subject on transparency. */
export async function removeBackground(t: TaskHandle, approved: number): Promise<void> {
  const sel = selection.value;
  await flushCommit();
  const tk = ticket();
  const d = doc.value!;
  const m = await subjectMatte(t, d, approved);
  tk.check();
  const out = cloneCanvas(m.source);
  const octx = ctx2d(out);
  octx.globalCompositeOperation = 'destination-in';
  octx.drawImage(m.mask, 0, 0);
  const layer = imageLayer('Ön plan', putCanvas(out), d.w, d.h);
  mutate((nd) => {
    nd.layers = [layer];
  });
  activeLayer.value = layer.id;
  dropSelection(sel);
  if (!m.original) toast('Ön plan yeniden çizildi, kesilen görsel modelin çıktısı.');
  await commit('Arka plan kaldırıldı', 'ai', m.credits);
}

/** Free version: keeps the selected pixels and makes the rest transparent. */
export async function keepSelectionOnly(): Promise<void> {
  const d = doc.value;
  const sel = selection.value;
  if (!d || !sel) return;
  if (sel.width !== d.w || sel.height !== d.h) throw new Error('Seçim bu sürümle uyuşmuyor, yeniden seç.');
  const flat = await flatten(d);
  const out = cloneCanvas(flat);
  const octx = ctx2d(out);
  octx.globalCompositeOperation = 'destination-in';
  octx.drawImage(blur(sel, 0.8), 0, 0);
  const layer = imageLayer('Ön plan', putCanvas(out), d.w, d.h);
  mutate((nd) => {
    nd.layers = [layer];
  });
  activeLayer.value = layer.id;
  selection.value = null;
  await commit('Seçim dışı silindi');
}

export interface SeparateQuote {
  cutout: boolean;
  fill: Record<string, unknown>;
}

/** What "Katmanlara Ayır" will request, so both prices can be shown before it runs. */
/** Why "Katmanlara ayır" cannot run with the chosen model. Empty when it can. */
export function separateBlock(box: Rect | null): string {
  const m = imageModel.value;
  if (!m.mask) return missing('mask').replace('seçili alanı düzenleyemiyor', 'katmanlara ayıramıyor');
  // Finding the objects takes a transparent cutout; with a selection the user has already said where they are.
  if (!box && !m.transparent) return `${m.name} nesneleri kendisi bulamıyor. Ayırmak istediğin nesneyi seç.`;
  return '';
}

/**
 * A cutout that was paid for in a separation that did not finish. It is kept for the version and
 * wording it was made for, so trying again does not ask, or pay, for it a second time.
 */
const heldMatte = signal<{ node: string; what: string; matte: Matte } | null>(null);

// It is two full-size bitmaps, so it goes as soon as the version it belongs to is left.
effect(() => {
  const h = heldMatte.value;
  if (h && currentNode.value?.id !== h.node) heldMatte.value = null;
});

const namedThings = (what: string) => what.replace(/\s+/g, ' ').trim();

function heldFor(what: string): Matte | null {
  const h = heldMatte.value;
  return h && !dirty.value && h.node === currentNode.value?.id && h.what === namedThings(what) ? h.matte : null;
}

export function separatePlan(d: Doc, box: Rect | null, what = ''): { cutoutParams: Record<string, unknown> | null; fillParams: Record<string, unknown> } {
  if (box) return { cutoutParams: null, fillParams: regionParams(planRegion(d, box, 6)) };
  // Without a selection the subject's size is unknown until the cutout is back; the fill is quoted for the whole frame.
  return { cutoutParams: heldFor(what) ? null : cutoutParams(d), fillParams: frameParams(d) };
}

/**
 * Splits the photo into object layers and a completed background. With a
 * selection, every separate island of it becomes a layer; without one, the
 * model is asked for all foreground objects and each island of its cutout
 * becomes a layer. `what` names the things to take out, in the user's words;
 * left empty, the model takes every foreground object. The objects keep the
 * original pixels; only the holes behind them are generated, in one request.
 */
export async function separateLayers(t: TaskHandle, approvedCutout: number, approvedFill: number, what = ''): Promise<void> {
  // The selection is read here, at the click: another may be drawn for the next edit while this one runs.
  // An emptied selection counts as none, which is also how the button quoted it.
  const selRect = selBox.value;
  const selected = selRect ? selection.value : null;
  const blocked = separateBlock(selRect);
  if (blocked) throw new Error(blocked);
  await flushCommit();
  const tk = ticket();
  const d = doc.value!;
  // Without a full-frame photo to work on, the visible layers are merged. The
  // merge stays local until the paid result is in, so a failure changes nothing.
  const { base, pixels: basePixels, above } = await photoBase(d);
  if (selected && (selected.width !== d.w || selected.height !== d.h)) throw new Error('Seçim bu sürümle uyuşmuyor, yeniden seç.');
  // The objects are cut from the photo layer. Where another layer shows over it, the photo's pixels
  // are not what is on screen, so the request is refused here, before anything is spent.
  if (above.length && !selected) throw new Error('Fotoğrafın üstünde başka katmanlar var. Ayırmak istediğin nesneyi seç ya da önce katmanları birleştir.');
  let mask = selected;
  // Set when the model's cutout does not line up with the photo closely enough to be used as it is.
  let drawn: Canvas | null = null;
  let spent = 0;
  let made = 1;
  // Set once the fill is on its way: only a failure from there on can be tried again with the cutout that is held.
  let filling = false;
  if (!mask) {
    const named = namedThings(what);
    let m = heldFor(what);
    if (!m) {
      heldMatte.value = null;
      t.set('Nesneler ayrılıyor');
      m = await subjectMatte(t, d, approvedCutout, named ? PROMPTS.cutoutNamed(named) : PROMPTS.cutoutAll);
      spent += m.credits;
      const node = currentNode.value?.id;
      if (node && !dirty.value) heldMatte.value = { node, what: named, matte: m };
    }
    mask = m.mask;
    if (!m.original) drawn = m.source;
  }
  try {
    // What the user selected is theirs to keep, however small; a model cutout is cleared of specks.
    const found = selected ? islands(mask, 0, 24) : islands(mask);
    const objs: { canvas: Canvas; rect: Rect }[] = [];
    const kept = makeCanvas(d.w, d.h);
    const kctx = ctx2d(kept);
    let redrawn = 0;
    for (const [i, part] of found.parts.entries()) {
      let use: { rect: Rect; mask: Canvas } = part;
      let obj: { canvas: Canvas; rect: Rect } | null;
      if (drawn) {
        if (t.signal.aborted) {
          toast(`İptal edildi. ${spentNote(spent)}`);
          throw new Cancelled();
        }
        // The model's cutout only says where the objects are. Their outline is fitted to the
        // photo itself (free), so the layer keeps the photo's own pixels, colours and light.
        t.set(`Nesne kenarları fotoğrafa oturtuluyor (${i + 1}/${found.parts.length})`);
        const fitted = await snapToPhoto(basePixels, part.mask, part.rect, grabCut, mask).catch(() => null);
        if (fitted) use = fitted;
        obj = fitted ? cutPart(basePixels, fitted) : cutPart(drawn, part, part.region);
        if (!fitted && obj) redrawn++;
      } else obj = cutPart(basePixels, part);
      if (!obj) continue;
      objs.push(obj);
      // Only what becomes a layer is taken out of the background. The rough outline is
      // taken out as well, so no rim of the object stays behind where the fit ran tighter.
      kctx.drawImage(use.mask, use.rect.x, use.rect.y);
      if (use !== part) kctx.drawImage(part.mask, part.rect.x, part.rect.y);
    }
    if (!objs.length) {
      // A cutout with nothing in it is no use to a second try.
      heldMatte.value = null;
      throw new Error('Ayrılacak bir nesne bulunamadı.');
    }
    // With a selection the request is planned from the same box the price was quoted for.
    const box = (selected ? selRect : bbox(kept))!;
    const plan = planRegion(d, box, 6);
    const editMask = grow(kept, plan.growPx);
    const rect = plan.crop.rect;
    // With a selection nothing has been spent yet. Where the area to be redrawn lies under another
    // layer, the photo's pixels there are not what is on screen, so the request is refused.
    for (const l of above) {
      const over = cloneCanvas(editMask);
      const octx = ctx2d(over);
      octx.globalCompositeOperation = 'destination-in';
      octx.drawImage(await layerOutline(l, d), 0, 0);
      if (bbox(over)) throw new Error(`Seçtiğin alanın üstünde "${l.name}" katmanı var. Önce katmanları birleştir.`);
    }
    t.set('Arka plan tamamlanıyor');
    // The reference shows the area as it is on screen: nothing a layer covers leaves the page.
    const seen = above.length ? await flatten(d) : basePixels;
    const [cropId, maskId] = await Promise.all([
      uploadCanvas(t, cropCanvas(seen, rect), 'mercek-alan'),
      uploadCanvas(t, maskFile(editMask, rect), 'mercek-maske', true),
    ]);
    const params = { ...regionParams(plan), prompt: PROMPTS.remove, medias: [{ role: 'image_references', value: cropId }, { role: 'mask', value: maskId }] };
    filling = true;
    const fillJobs = await generate(t, 'image', params, 1, approvedFill, spent);
    spent += fillJobs.spent;
    const [r] = await fetchResults(t, fillJobs, Math.max(rect.w, rect.h, 1024));
    const filled = applyPatch(basePixels, buildPatch(basePixels, r.canvas, editMask, rect, plan.featherPx));
    tk.check();
    const baseId = base?.id;
    // Largest object lowest, so smaller ones in front of it stay on top.
    const objLayers = objs.map((o) => imageLayer('Nesne', putCanvas(o.canvas), o.rect.w, o.rect.h, o.rect.x + o.rect.w / 2, o.rect.y + o.rect.h / 2));
    const filledKey = putCanvas(filled);
    mutate((nd) => {
      // Number on from the highest "Nesne N" there is, so no name is used twice.
      let n = 0;
      for (const l of nd.layers) {
        const m = /^Nesne(?: (\d+))?$/.exec(l.name);
        if (m) n = Math.max(n, Number(m[1] ?? 1));
      }
      for (const l of objLayers) {
        n++;
        if (n > 1) l.name = `Nesne ${n}`;
      }
      const i = nd.layers.findIndex((l) => l.id === baseId);
      if (i < 0) {
        nd.layers = [imageLayer('Arka plan', filledKey, nd.w, nd.h), ...objLayers];
        return;
      }
      const b = nd.layers[i];
      b.blob = filledKey;
      b.remote = undefined;
      if (b.name === 'Fotoğraf') b.name = 'Arka plan';
      // Working on one option settles the choice: its hidden alternatives go, or they would cover the result later.
      if (b.group) {
        nd.layers = nd.layers.filter((l) => l.group !== b.group || l === b);
        b.group = undefined;
      }
      nd.layers.splice(nd.layers.indexOf(b) + 1, 0, ...objLayers);
    });
    activeLayer.value = objLayers[0].id;
    dropSelection(selected);
    made = objLayers.length;
    heldMatte.value = null;
    if (redrawn) toast(`${redrawn} nesnenin kenarı fotoğrafa oturtulamadı, onlarda modelin çizdiği hali kullanıldı.`);
    if (found.dropped > 0 && selected) toast(`Çok küçük ya da fazla olduğu için ${found.dropped} parça arka planda kaldı.`);
  } catch (e: any) {
    // An earlier step may already have been paid for; a failure after it must say so.
    if (spent > 0 && e?.name === 'PriceChanged') toast(spentNote(spent), 'error');
    else if (spent > 0 && e?.name !== 'Cancelled') throw new Error(`${e?.message ?? e} ${spentNote(spent)}${filling && !selected && heldFor(what) ? ' Tekrar denersen bulunan nesneler kullanılır, yalnızca arka planı doldurmanın ücreti alınır.' : ''}`);
    throw e;
  }
  await commit(made > 1 ? `${made} nesne ayrıldı` : 'Katmanlara ayrıldı', 'ai', spent);
}

/**
 * The photo "Katmanlara ayır" works on: the topmost full-frame image that shows at full opacity and
 * has no transparent parts, since it covers everything under it. `above` lists the layers that
 * show over it, text included. Without such a photo the visible layers are merged.
 */
async function photoBase(d: Doc): Promise<{ base: Layer | null; pixels: Canvas; above: Layer[] }> {
  for (let i = d.layers.length - 1; i >= 0; i--) {
    const l = d.layers[i];
    if (!l.visible || l.opacity < 1 || !l.blob || !isPlain(l, d)) continue;
    const pixels = await getCanvas(l.blob);
    if (hasTransparency(pixels)) continue;
    return { base: l, pixels, above: d.layers.slice(i + 1).filter((x) => x.visible && x.opacity > 0) };
  }
  return { base: null, pixels: await flatten(d), above: [] };
}

/** One island as a layer image: the source pixels inside the island, cropped to what is visible. */
function cutPart(source: Canvas, part: { rect: Rect; mask: Canvas }, region?: Canvas): { canvas: Canvas; rect: Rect } | null {
  // A cutout the model drew carries its own transparency, so it is only limited to the island's area (`region`).
  const soft = region ?? blur(part.mask, 0.8);
  const b = bbox(part.mask);
  if (!b) return null;
  const rect = { x: part.rect.x + b.x, y: part.rect.y + b.y, w: b.w, h: b.h };
  const canvas = cropCanvas(source, rect);
  const ctx = ctx2d(canvas);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(soft, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h);
  return { canvas, rect };
}

// ---------------------------------------------------------------- expand

export interface ExpandPlan {
  w: number;
  h: number;
  /** Where the current image sits in the new frame. */
  x: number;
  y: number;
  ratio: string;
}

/** The smallest frame of a supported ratio that still holds the whole image. */
export function planExpand(d: { w: number; h: number }, ratio: [string, number], anchorX: number, anchorY: number, extra = 0): ExpandPlan {
  const r = ratio[1];
  let w = Math.max(d.w, d.h * r) * (1 + extra);
  let h = w / r;
  w = Math.round(w);
  h = Math.round(h);
  return { w, h, x: Math.round((w - d.w) * anchorX), y: Math.round((h - d.h) * anchorY), ratio: ratio[0] };
}

export const expandParams = (p: ExpandPlan) => imageParams({ resolution: resolutionFor(p.w, p.h), ratio: p.ratio });

/** Extends the photo beyond its frame. The existing pixels are kept as they are. */
export async function expand(t: TaskHandle, plan: ExpandPlan, approved: number, count: number, hint: string): Promise<boolean> {
  need('mask');
  const sel = selection.value;
  const picked = activeRefs().slice(0, refRoom(true));
  await flushCommit();
  const tk = ticket();
  const d = doc.value!;
  const flat = await flatten(d);
  // The working copy is capped at 4096 px on its long side; a wider frame is scaled down to fit, photo included.
  const k = Math.min(1, 4096 / Math.max(plan.w, plan.h));
  const W = Math.round(plan.w * k);
  const H = Math.round(plan.h * k);
  const inner = { x: Math.round(plan.x * k), y: Math.round(plan.y * k), w: Math.round(d.w * k), h: Math.round(d.h * k) };
  const canvas = makeCanvas(W, H);
  const cctx = ctx2d(canvas);
  // The frame has to be opaque: a blur fades to transparent at the canvas edge, and a frame with an
  // alpha channel was rejected by the model. Grey underneath and a stretch past the edges keep it solid.
  cctx.fillStyle = '#808080';
  cctx.fillRect(0, 0, W, H);
  // A blurred stretch of the photo behind it gives the model the scene's colours to continue from.
  const soften = Math.round(Math.max(W, H) * 0.04);
  cctx.filter = `blur(${soften}px)`;
  cctx.drawImage(flat, -3 * soften, -3 * soften, W + 6 * soften, H + 6 * soften);
  cctx.filter = 'none';
  cctx.drawImage(flat, inner.x, inner.y, inner.w, inner.h);
  const overlap = Math.round(Math.max(6, Math.min(inner.w, inner.h) * 0.012));
  const mask = makeCanvas(W, H);
  const mctx = ctx2d(mask);
  mctx.fillStyle = '#fff';
  mctx.fillRect(0, 0, W, H);
  mctx.clearRect(inner.x + overlap, inner.y + overlap, inner.w - 2 * overlap, inner.h - 2 * overlap);
  if (hasTransparency(flat)) {
    // Holes in the photo show the backdrop in the frame; they join the mask so the model fills them too.
    const holes = makeCanvas(W, H);
    const hctx = ctx2d(holes);
    hctx.fillStyle = '#fff';
    hctx.fillRect(inner.x, inner.y, inner.w, inner.h);
    hctx.globalCompositeOperation = 'destination-out';
    hctx.drawImage(flat, inner.x, inner.y, inner.w, inner.h);
    mctx.drawImage(holes, 0, 0);
  }
  t.set('Kadraj hazırlanıyor');
  const [imgId, maskId] = await Promise.all([uploadCanvas(t, canvas, 'mercek-kadraj'), uploadCanvas(t, maskFile(mask), 'mercek-maske', true)]);
  const refs = await referenceMedias(t, picked);
  const params = {
    ...expandParams(plan),
    prompt: PROMPTS.expand + (hint.trim() ? ` In the new area: ${hint.trim()}.` : '') + refs.note,
    medias: [{ role: 'image_references', value: imgId }, ...refs.medias, { role: 'mask', value: maskId }],
  };
  const jobs = await generate(t, 'image', params, count, approved);
  const results = await fetchResults(t, jobs, Math.max(W, H));
  const keep = makeCanvas(W, H);
  const kctx = ctx2d(keep);
  kctx.fillStyle = '#fff';
  kctx.fillRect(inner.x + overlap, inner.y + overlap, inner.w - 2 * overlap, inner.h - 2 * overlap);
  const soft = blur(keep, overlap * 0.5);
  // The photo with a soft edge, laid back over every result so its own pixels stay as they were.
  const orig = makeCanvas(W, H);
  const octx = ctx2d(orig);
  octx.drawImage(flat, inner.x, inner.y, inner.w, inner.h);
  octx.globalCompositeOperation = 'destination-in';
  octx.drawImage(soft, 0, 0);
  const finals = results.map((r) => {
    const out = scaled(r.canvas, W, H);
    ctx2d(out).drawImage(orig, 0, 0);
    return out;
  });
  tk.check();
  const layers = asOptions(finals.map((f) => imageLayer('Fotoğraf', putCanvas(f), W, H)));
  mutate((nd) => {
    nd.w = W;
    nd.h = H;
    nd.layers = layers;
  });
  activeLayer.value = layers[0].id;
  dropSelection(sel);
  await commit(`Genişletildi (${plan.ratio})`, 'ai', jobs.spent);
  if (k < 1) toast(`Kadraj çalışma boyutunu aştığı için ${W}×${H} piksele küçültüldü.`);
  return true;
}

// ---------------------------------------------------------------- text

/** Whether the page may ask Claude to read the photo (used to find printed text). */
export async function canDetectText(): Promise<boolean> {
  return (await capability('sample')) != null;
}

/** Finds printed text in the photo by asking Claude through the artifact runtime. Uses the viewer's Claude usage, not credits. */
export async function detectText(t: TaskHandle): Promise<void> {
  const d = doc.value!;
  const sample = await capability<any>('sample');
  if (!sample) throw new Error('Metin algılama bu görünümde kullanılamıyor.');
  const flat = await flatten(d);
  const k = Math.min(1, 1568 / Math.max(d.w, d.h));
  const small = scaled(flat, d.w * k, d.h * k);
  const blob = await canvasToBlob(small, 'image/jpeg', 0.85);
  t.set('Metinler okunuyor');
  const res = await sample(
    'Find every piece of visible text in this image. Answer with only a JSON array, no prose. Each item: {"text": exact text as written including Turkish letters, "x": left, "y": top, "w": width, "h": height (all as fractions 0..1 of the image), "color": text colour as #rrggbb}. Group words that form one line. Return [] if there is no text.',
    { images: [blob], cache: false },
  );
  const raw = String(res?.text ?? '');
  const m = raw.match(/\[[\s\S]*\]/);
  let list: any[] = [];
  try {
    list = m ? JSON.parse(m[0]) : [];
  } catch {
    throw new Error('Metin listesi okunamadı.');
  }
  foundTexts.value = list
    .filter((x) => x && typeof x.text === 'string' && [x.x, x.y, x.w, x.h].every((n) => typeof n === 'number' && isFinite(n)))
    .slice(0, 40)
    .map((x) => ({
      text: String(x.text).slice(0, 200),
      box: clampRect({ x: x.x * d.w, y: x.y * d.h, w: x.w * d.w, h: x.h * d.h }, d.w, d.h),
      color: /^#[0-9a-f]{6}$/i.test(x.color) ? x.color : '#ffffff',
    }));
}

export function addTextLayer(x?: number, y?: number, content?: string, size?: number, color?: string): Layer | null {
  const d = doc.value;
  if (!d || locked.value) return null;
  const text = defaultText(Math.round(size ?? Math.max(24, d.h * 0.07)));
  if (content) text.content = content;
  if (color) text.color = color;
  const m = measureText(text);
  const layer: Layer = { id: uid(), name: text.content.replace(/\s+/g, ' '), kind: 'text', visible: true, locked: false, opacity: 1, x: x ?? d.w / 2, y: y ?? d.h / 2, scale: 1, rot: 0, w: m.w, h: m.h, text };
  mutate((nd) => {
    nd.layers.push(layer);
  }, 'Metin eklendi');
  activeLayer.value = layer.id;
  return layer;
}

/** A text layer matching a found text, to be added once the printed text has been erased. */
export function textLayerFor(f: FoundText): Layer {
  const lines = Math.max(1, f.text.split('\n').length);
  const text = defaultText(Math.max(10, Math.round((f.box.h / lines) * 0.82)));
  text.content = f.text;
  text.color = f.color;
  const m = measureText(text);
  // Fit the measured width to the printed width so the layer starts where the print was.
  const s = Math.min(1.6, Math.max(0.5, f.box.w / m.w));
  text.size = Math.max(10, Math.round(text.size * s));
  const m2 = measureText(text);
  return { id: uid(), name: f.text.replace(/\s+/g, ' '), kind: 'text', visible: true, locked: false, opacity: 1, x: f.box.x + f.box.w / 2, y: f.box.y + f.box.h / 2, scale: 1, rot: 0, w: m2.w, h: m2.h, text };
}
