// The models the editor can drive. Every entry is written from the model's own
// schema in Higgsfield's catalogue. Only parameters a model declares are sent to
// it, and an operation that needs something a model lacks is refused with the
// reason before a price is asked.
import { computed, signal } from '@preact/signals';
import { locked } from './store';

export type Format = 'png' | 'jpg' | 'webp' | 'svg';

export interface ImageModel {
  id: string;
  name: string;
  /** Output sizes the model offers, smallest first. */
  resolutions: string[];
  /** Every listed model takes 'auto', which follows the first image. */
  ratios: string[];
  /** How many images one request may carry, the photo included. */
  maxImages: number;
  /** Masked edits: the colour that marks the area to change, and the image limit when a mask is sent. */
  mask?: { edits: 'white' | 'black'; maxImages?: number };
  /** Takes `background: transparent`. */
  transparent: boolean;
  /** The model's own name for each output format it can be asked for; empty when it has no such parameter. */
  formats: Partial<Record<Format, string>>;
  /** Takes `thinking_level`. */
  thinking: boolean;
  /** Sent with every request to this model. */
  fixed?: Record<string, unknown>;
}

export const IMAGE_MODELS: ImageModel[] = [
  {
    id: 'nano_banana_3',
    name: 'Nano Banana 3',
    resolutions: ['1k', '2k', '4k', '8k'],
    ratios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '4:5', '5:4', '9:16', '16:9', '21:9', '4:1', '1:4', '8:1', '1:8'],
    maxImages: 14,
    mask: { edits: 'white' },
    transparent: true,
    formats: { png: 'png', jpg: 'jpg', webp: 'webp', svg: 'svg' },
    thinking: true,
  },
  {
    id: 'flux_3_1_image',
    name: 'FLUX 3.1',
    resolutions: ['1k', '2k', '4k'],
    ratios: ['auto', '21:9', '2:1', '16:9', '3:2', '7:5', '4:3', '5:4', '1:1', '4:5', '3:4', '5:7', '2:3', '9:16', '1:2', '9:21'],
    maxImages: 10,
    mask: { edits: 'white', maxImages: 9 },
    transparent: false,
    formats: { png: 'png', jpg: 'jpeg' },
    thinking: false,
  },
  {
    id: 'ideogram_4_6',
    name: 'Ideogram 4.6',
    resolutions: ['2k', '4k'],
    ratios: ['auto', '1:1', '1:2', '2:1', '2:3', '3:2', '4:5', '5:4', '9:16', '16:9', '5:8', '8:5', '3:4', '4:3', '9:21', '21:9', '9:22', '22:9', '9:23', '23:9', '3:8', '8:3', '5:12', '12:5', '1:3', '3:1'],
    maxImages: 5,
    // Its mask is the other way round: black is the area to change.
    mask: { edits: 'black' },
    transparent: true,
    formats: {},
    thinking: false,
  },
  {
    id: 'gpt_image_2_6',
    name: 'GPT Image 2.6',
    resolutions: ['1k', '2k', '4k'],
    ratios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '21:9', '27:16', '16:27', '9:8', '8:9', '4:5', '5:4'],
    maxImages: 16,
    transparent: true,
    // Its SVG output takes no reference image, so it cannot redraw the photo as one.
    formats: { png: 'png', jpg: 'jpeg', webp: 'webp' },
    thinking: false,
    // The price on the button is in credits; without this an account with a free-trial allowance gets a question back instead of a job.
    fixed: { use_unlim: false },
  },
  {
    id: 'seedream_5_5',
    name: 'Seedream 5.5',
    resolutions: ['1k', '2k', '4k'],
    ratios: ['auto', '1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
    maxImages: 10,
    transparent: true,
    formats: {},
    thinking: false,
  },
];

export interface VideoModel {
  id: string;
  name: string;
  /** Seconds: a range, or the only values the model takes. */
  duration: { min: number; max: number } | number[];
  /** The size control: the parameter it is sent as, its values smallest first, and the one to start on. */
  size: { param: 'resolution' | 'quality'; options: string[]; initial: string };
  /** Takes `generate_audio`. */
  audio: boolean;
  ratios: string[];
  /** Takes `end_image` next to `start_image`. */
  endFrame: boolean;
  /**
   * Reference images. `max` is how many images one request may carry, the photo and an end frame included.
   * `withFrames` is false for a model that takes either frames or references: with references the photo goes
   * as the first of them and no first or last frame is set. `mode` is the model's `mode` value for such a request.
   */
  refs?: { max: number; withFrames: boolean; mode?: string };
  /** The model's `mode` value for each kind of request. A kind that is missing is not offered; a model without the parameter has none. */
  modes?: { generate: string; edit?: string; extend?: string };
  /** Sent only when extending. */
  extend?: Record<string, unknown>;
  fixed?: Record<string, unknown>;
}

const WAN_RATIOS = ['auto', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
const P = { param: 'resolution' as const, options: ['480p', '720p', '1080p'], initial: '720p' };
const WAN_MODES = { generate: 'generate', edit: 'video_edit', extend: 'video_extend' };
const WAN_REFS = { max: 50, withFrames: false };

export const VIDEO_MODELS: VideoModel[] = [
  { id: 'happy_wan', name: 'Happy Wan', duration: { min: 2, max: 45 }, size: P, audio: true, ratios: WAN_RATIOS, endFrame: true, modes: WAN_MODES, refs: WAN_REFS },
  { id: 'happy_wan_prime', name: 'Happy Wan Prime', duration: { min: 2, max: 45 }, size: P, audio: true, ratios: WAN_RATIOS, endFrame: true, modes: WAN_MODES, refs: WAN_REFS },
  {
    id: 'seedance_2_5',
    name: 'Seedance 2.5',
    duration: { min: 4, max: 30 },
    // 480p is left out: the model turns it into a draft that has to be finalised with a second paid request.
    size: { param: 'resolution', options: ['720p', '1080p', '4k'], initial: '720p' },
    audio: true,
    ratios: WAN_RATIOS,
    endFrame: true,
    modes: { generate: 'omni_reference', edit: 'video_edit', extend: 'video_extension' },
    extend: { extension_mode: 'forward' },
    // Its references go next to the first and last frame, 30 images in all.
    refs: { max: 30, withFrames: true },
    fixed: { use_unlim: false },
  },
  {
    id: 'kling4_0',
    name: 'Kling 4.0',
    duration: { min: 3, max: 30 },
    size: { param: 'resolution', options: ['720p', '1080p', '4k'], initial: '1080p' },
    audio: false,
    ratios: ['auto', '21:9', '16:9', '9:16', '1:1'],
    endFrame: true,
    modes: { generate: 'image-to-video', edit: 'video-edit' },
    // In image-to-video its extra images are frames in between, so references go in its reference mode.
    refs: { max: 10, withFrames: false, mode: 'reference-to-video' },
  },
  { id: 'veo3_1', name: 'Veo 3.1', duration: [4, 6, 8], size: { param: 'quality', options: ['basic', 'high', 'ultra'], initial: 'basic' }, audio: false, ratios: ['16:9', '9:16'], endFrame: false },
  { id: 'wan3_0', name: 'Wan 3.0', duration: { min: 2, max: 30 }, size: P, audio: true, ratios: ['auto', '16:9', '9:16', '1:1', '4:3', '3:4'], endFrame: true, refs: { max: 10, withFrames: false } },
  { id: 'magi_2', name: 'MAGI-2', duration: { min: 4, max: 30 }, size: { param: 'resolution', options: ['1080p'], initial: '1080p' }, audio: true, ratios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'], endFrame: true, refs: { max: 10, withFrames: false } },
];

// ---------------------------------------------------------------- choice

function saved<T extends { id: string }>(key: string, list: T[]): string {
  try {
    const v = localStorage.getItem(key);
    if (v && list.some((m) => m.id === v)) return v;
  } catch {
    /* no storage in this view: the first model is used */
  }
  return list[0].id;
}

function keep(key: string, id: string) {
  try {
    localStorage.setItem(key, id);
  } catch {
    /* ignore */
  }
}

const imageId = signal(saved('mercek.imageModel', IMAGE_MODELS));
const videoId = signal(saved('mercek.videoModel', VIDEO_MODELS));

export const imageModel = computed(() => IMAGE_MODELS.find((m) => m.id === imageId.value) ?? IMAGE_MODELS[0]);
export const videoModel = computed(() => VIDEO_MODELS.find((m) => m.id === videoId.value) ?? VIDEO_MODELS[0]);

// An operation on the picture can ask the image model twice, so the choice holds still until it ends.
export function setImageModel(id: string) {
  if (locked.value || !IMAGE_MODELS.some((m) => m.id === id)) return;
  imageId.value = id;
  keep('mercek.imageModel', id);
}

// A video request is built in full at the click that starts it, so the next one may go to another model at once.
export function setVideoModel(id: string) {
  if (!VIDEO_MODELS.some((m) => m.id === id)) return;
  videoId.value = id;
  keep('mercek.videoModel', id);
}

// ---------------------------------------------------------------- image requests

const SIZES = ['1k', '2k', '4k', '8k'];

/** The size that is sent for a wanted one: the same if the model has it, otherwise the next larger, otherwise its largest. */
export function fitResolution(want: string, m: ImageModel = imageModel.value): string {
  if (m.resolutions.includes(want)) return want;
  const i = SIZES.indexOf(want);
  return m.resolutions.find((r) => SIZES.indexOf(r) > i) ?? m.resolutions[m.resolutions.length - 1];
}

export interface ImageAsk {
  resolution: string;
  /** A named ratio, or null to follow the first image. */
  ratio?: string | null;
  format?: Format;
  transparent?: boolean;
  thinking?: string;
}

/** The parameters of an image request for the chosen model. What the model does not declare is left out. */
export function imageParams(o: ImageAsk, m: ImageModel = imageModel.value): Record<string, unknown> {
  const p: Record<string, unknown> = { model: m.id, resolution: fitResolution(o.resolution, m), aspect_ratio: o.ratio && m.ratios.includes(o.ratio) ? o.ratio : 'auto' };
  const format = m.formats[o.format ?? 'png'];
  if (format) p.output_format = format;
  if (o.transparent && m.transparent) p.background = 'transparent';
  if (o.thinking && m.thinking) p.thinking_level = o.thinking;
  return { ...p, ...m.fixed };
}

const oneOf = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} ya da ${names[names.length - 1]}` : names[0]);

/** Why the chosen image model cannot do something, in words for the user. Empty when it can. */
export function missing(need: 'mask' | 'transparent', m: ImageModel = imageModel.value): string {
  const can = (x: ImageModel) => (need === 'mask' ? !!x.mask : x.transparent);
  if (can(m)) return '';
  const others = oneOf(IMAGE_MODELS.filter(can).map((x) => x.name));
  return need === 'mask' ? `${m.name} seçili alanı düzenleyemiyor. ${others} seç.` : `${m.name} şeffaf arka plan üretemiyor. ${others} seç.`;
}

/** How many reference images fit next to the photo: `taken` is what the request already carries. */
export function refRoom(masked: boolean, taken = 1, m: ImageModel = imageModel.value): number {
  return Math.max(0, ((masked && m.mask?.maxImages) || m.maxImages) - taken);
}

// ---------------------------------------------------------------- video requests

export type VideoKind = 'generate' | 'video_edit' | 'video_extend';

export function fitDuration(m: VideoModel, seconds: number): number {
  if (Array.isArray(m.duration)) return m.duration.reduce((best, x) => (Math.abs(x - seconds) < Math.abs(best - seconds) ? x : best));
  return Math.min(m.duration.max, Math.max(m.duration.min, Math.round(seconds)));
}

export const fitSize = (m: VideoModel, value: string) => (m.size.options.includes(value) ? value : m.size.initial);

const ratioValue = (name: string) => {
  const [a, b] = name.split(':').map(Number);
  return a / b;
};

/**
 * The aspect ratio that is sent for a photo: 'auto' when the model follows the first frame, otherwise its nearest
 * one. `named` asks for a named ratio in any case: a clip whose photo goes as a reference has no first frame to follow.
 */
export function videoRatio(m: VideoModel, shape: { w: number; h: number }, named = false): string {
  if (!named && m.ratios.includes('auto')) return 'auto';
  const r = shape.w / shape.h;
  return m.ratios.filter((x) => x !== 'auto').reduce((best, x) => (Math.abs(Math.log(ratioValue(x) / r)) < Math.abs(Math.log(ratioValue(best) / r)) ? x : best));
}

/** True when the model's nearest ratio is not the photo's own, so the video comes out in another shape. */
export function reshapes(m: VideoModel, shape: { w: number; h: number }, named = false): boolean {
  const name = videoRatio(m, shape, named);
  return name !== 'auto' && Math.abs(ratioValue(name) / (shape.w / shape.h) - 1) > 0.02;
}

export const canFollowUp = (m: VideoModel, kind: 'video_edit' | 'video_extend') => !!(kind === 'video_edit' ? m.modes?.edit : m.modes?.extend);

export interface VideoAsk {
  duration: number;
  resolution: string;
  audio: boolean;
}

/** How many reference images a new clip can take next to the photo, and an end frame when one is set. */
export function videoRefRoom(m: VideoModel, endFrame: boolean): number {
  if (!m.refs) return 0;
  // A model that takes either frames or references has no end frame once a reference is in.
  return Math.max(0, m.refs.max - 1 - (endFrame && m.refs.withFrames ? 1 : 0));
}

/** True when a clip with references cannot keep its first and last frame: the photo then goes as a reference too. */
export const refsReplaceFrames = (m: VideoModel) => !!m.refs && !m.refs.withFrames;

/**
 * The parameters of a video request for the chosen model. `shape` is the photo's, for a clip made from it;
 * `refs` says that reference images go with it.
 */
export function videoRequest(o: VideoAsk, kind: VideoKind, shape: { w: number; h: number } | null, m: VideoModel = videoModel.value, refs = false): Record<string, unknown> {
  const p: Record<string, unknown> = { model: m.id };
  if (m.modes) p.mode = kind === 'generate' ? (refs && m.refs?.mode) || m.modes.generate : kind === 'video_edit' ? m.modes.edit : m.modes.extend;
  p[m.size.param] = fitSize(m, o.resolution);
  if (m.audio) p.generate_audio = o.audio;
  // An edit keeps the source clip's length, so no duration is sent for it.
  if (kind !== 'video_edit') p.duration = fitDuration(m, o.duration);
  if (kind === 'generate' && shape) p.aspect_ratio = videoRatio(m, shape, refs && refsReplaceFrames(m));
  if (kind === 'video_extend') Object.assign(p, m.extend);
  return { ...p, ...m.fixed };
}

export const SIZE_LABELS: Record<string, string> = { '1k': 'Standart', '2k': '2K', '4k': '4K', '8k': '8K', basic: 'Temel', high: 'Yüksek', ultra: 'Ultra' };
export const sizeLabel = (v: string) => (Object.prototype.hasOwnProperty.call(SIZE_LABELS, v) ? SIZE_LABELS[v] : String(v));
