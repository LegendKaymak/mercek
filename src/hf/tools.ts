// Typed wrappers around the Higgsfield tools the editor uses. Response shapes
// were taken from real calls; fields are read defensively because a connector
// can change them without notice.
import { call, HfError } from './bridge';

const CONTEXT = 'Photo editor working on the image the user has open.';

export interface Balance {
  credits: number;
  plan: string;
}

export async function balance(): Promise<Balance> {
  const { data } = await call('balance', {});
  if (typeof data?.credits !== 'number') throw new HfError('bad_response', 'Bakiye okunamadı.');
  return { credits: data.credits, plan: String(data.subscription_plan_type ?? '') };
}

export interface Quote {
  credits: number;
}

async function quote(tool: string, params: Record<string, unknown>): Promise<Quote> {
  const { data } = await call(tool, { params, context: CONTEXT });
  const credits = data?.cost?.credits_exact ?? data?.cost?.credits;
  // No number from the server means no price: the caller must not invent one.
  if (typeof credits !== 'number' || !isFinite(credits)) throw new HfError('bad_response', 'Maliyet doğrulanamadı.');
  return { credits };
}

export const quoteImage = (params: Record<string, unknown>) => quote('estimate_image_cost', params);
export const quoteVideo = (params: Record<string, unknown>) => quote('estimate_video_cost', params);

export interface Job {
  index: number;
  jobId: string;
  status: string;
  url?: string;
  fileName?: string;
  error?: string;
}

export interface Submission {
  jobs: Job[];
  failed: { index: number; error: string }[];
}

/** Submits one job per params object. Nothing here retries. */
export async function submit(kind: 'image' | 'video', paramsList: Record<string, unknown>[]): Promise<Submission> {
  const tool = kind === 'image' ? 'generate_image_batch' : 'generate_video_batch';
  const requests = paramsList.map((params, index) => ({ index, params }));
  const { data } = await call(tool, { requests, context: CONTEXT });
  const jobs: Job[] = [];
  const failed: Submission['failed'] = [];
  const list: any[] = Array.isArray(data?.jobs) ? data.jobs : [];
  for (const j of list) {
    if (typeof j?.job_id === 'string' && j.job_id) jobs.push({ index: Number(j.index ?? jobs.length), jobId: j.job_id, status: String(j.status ?? 'pending') });
    else failed.push({ index: Number(j?.index ?? -1), error: String(j?.error ?? j?.message ?? j?.status ?? 'Gönderilemedi') });
  }
  for (const key of ['failures', 'failed', 'errors', 'rejected']) {
    const extra = data?.[key];
    if (Array.isArray(extra)) for (const f of extra) failed.push({ index: Number(f?.index ?? -1), error: String(f?.error ?? f?.message ?? f?.reason ?? 'Gönderilemedi') });
  }
  if (!jobs.length && !failed.length) {
    const text = typeof data?.text === 'string' ? data.text : JSON.stringify(data).slice(0, 300);
    throw new HfError('tool_error', text);
  }
  return { jobs, failed };
}

const FAILED = new Set(['failed', 'nsfw', 'ip_detected', 'canceled', 'cancelled', 'error', 'rejected', 'not_found']);

export const isDone = (j: Job) => j.status === 'completed';
export const isFailed = (j: Job) => FAILED.has(j.status);
export const isTerminal = (j: Job) => isDone(j) || isFailed(j);

export function statusLabel(status: string): string {
  switch (status) {
    case 'pending':
    case 'queued':
    case 'waiting':
      return 'Sırada';
    case 'processing':
    case 'in_progress':
    case 'running':
    case 'generating':
      return 'Üretiliyor';
    case 'completed':
      return 'Tamamlandı';
    case 'nsfw':
      return 'İçerik filtresine takıldı';
    case 'ip_detected':
      return 'Telif filtresine takıldı';
    case 'canceled':
    case 'cancelled':
      return 'İptal edildi';
    case 'failed':
    case 'error':
    case 'rejected':
      return 'Başarısız';
    default:
      return status;
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });

/**
 * Polls until every job is terminal and reports each real status change.
 * Aborting only stops the watching; a submitted job keeps running at Higgsfield.
 */
export async function waitJobs(jobs: Job[], onUpdate: (jobs: Job[]) => void, signal?: AbortSignal): Promise<Job[]> {
  let current = jobs.map((j) => ({ ...j }));
  let misses = 0;
  while (!signal?.aborted) {
    const pending = current.filter((j) => !isTerminal(j));
    if (!pending.length) break;
    let data: any;
    try {
      ({ data } = await call('jobs_wait', {
        jobs: pending.map((j) => ({ index: j.index, job_id: j.jobId })),
        timeout_seconds: 15,
      }));
      misses = 0;
    } catch (e: any) {
      // Asking for the status is free, so a dropped call is asked again. The jobs themselves are never resubmitted.
      if (++misses > 4) throw new HfError('tool_error', `İşin durumu okunamıyor. İş Higgsfield tarafında sürüyor, bitince hesabındaki üretimlerde görünür. ${e?.message ?? ''}`.trim());
      await sleep(3000 * misses, signal);
      continue;
    }
    const list: any[] = Array.isArray(data?.jobs) ? data.jobs : [];
    current = current.map((j) => {
      const u = list.find((x) => x?.job_id === j.jobId);
      if (!u) return j;
      return {
        ...j,
        status: String(u.status ?? j.status),
        // A result address is used as a link and as a download source, so only https ones are kept.
        url: okUrl(u.result_url) ? u.result_url : j.url,
        fileName: typeof u.file_name === 'string' ? u.file_name : j.fileName,
        error: typeof u.error === 'string' ? u.error : j.error,
      };
    });
    onUpdate(current);
    if (data?.all_terminal === true || current.every(isTerminal)) break;
    const pause = Number(data?.poll_after_seconds);
    await sleep(Math.min(10, Math.max(1, isFinite(pause) ? pause : 2)) * 1000, signal);
  }
  return current;
}

export interface LibItem {
  id: string;
  kind: 'job' | 'media';
  type: 'image' | 'video';
  url: string;
  thumb: string;
  w?: number;
  h?: number;
  name: string;
  created: string;
  model?: string;
}

export interface LibPage {
  items: LibItem[];
  next: number | string | null;
}

/** Loopback addresses count only in the automated tests' mock instance, whose runtime says so; Mercek itself also runs on loopback. */
const LOCAL = typeof window !== 'undefined' && (window as any).__MERCEK_MOCK__ === true && location.hostname === '127.0.0.1';
export const okUrl = (u: unknown): u is string => typeof u === 'string' && (u.startsWith('https://') || (LOCAL && u.startsWith('http://127.0.0.1:')));
const isHttps = okUrl;

export async function listGenerations(type: 'image' | 'video', cursor?: number | string | null): Promise<LibPage> {
  const input: Record<string, unknown> = { type, size: 24 };
  if (cursor != null) input.cursor = cursor;
  const { data } = await call('show_generations', input);
  const items: LibItem[] = [];
  for (const g of Array.isArray(data?.items) ? data.items : []) {
    const url = g?.results?.rawUrl ?? g?.results?.url ?? g?.result_url;
    if (!isHttps(url) || typeof g?.id !== 'string') continue;
    if (g.status && g.status !== 'completed') continue;
    items.push({
      id: g.id,
      kind: 'job',
      type,
      url,
      thumb: isHttps(g?.results?.minUrl) ? g.results.minUrl : url,
      w: Number(g?.params?.width) || undefined,
      h: Number(g?.params?.height) || undefined,
      name: String(g.file_name ?? g.short_id ?? g.id),
      created: String(g.createdAt ?? g.created_at ?? ''),
      model: typeof g.model === 'string' ? g.model : undefined,
    });
  }
  return { items, next: data?.next_cursor ?? null };
}

export async function listMedias(type: 'image' | 'video', cursor?: number | string | null): Promise<LibPage> {
  const input: Record<string, unknown> = { type, size: 24 };
  if (cursor != null) input.cursor = Number(cursor);
  const { data } = await call('show_medias', input);
  const items: LibItem[] = [];
  for (const m of Array.isArray(data?.items) ? data.items : []) {
    if (!isHttps(m?.url) || typeof m?.id !== 'string') continue;
    items.push({ id: m.id, kind: 'media', type, url: m.url, thumb: m.url, name: String(m.filename ?? m.id), created: String(m.created_at ?? '') });
  }
  return { items, next: data?.next_cursor ?? null };
}

export interface Presigned {
  mediaId: string;
  uploadUrl: string;
  contentType: string;
}

export async function presign(filename: string, contentType: string): Promise<Presigned> {
  const { data } = await call('media_upload', { files: [{ filename, content_type: contentType }] });
  const u = data?.uploads?.[0] ?? data;
  if (typeof u?.media_id !== 'string' || !isHttps(u?.upload_url)) throw new HfError('bad_response', 'Yükleme adresi alınamadı.');
  return { mediaId: u.media_id, uploadUrl: u.upload_url, contentType: String(u.content_type ?? contentType) };
}

export async function confirm(mediaId: string, type: 'image' | 'video'): Promise<void> {
  const { data } = await call('media_confirm', { media_ids: [mediaId], type });
  const r = data?.results?.[0];
  if (r && r.status && r.status !== 'uploaded') throw new HfError('tool_error', `Yükleme onaylanmadı (${r.status}).`);
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  images: { data: string; mimeType: string }[];
}

/**
 * The sandbox answers "lifecycle is busy or unavailable" when it gets several commands
 * at once, so at most two run at a time and a busy answer is retried after a short wait.
 */
const EXEC_SLOTS = 2;
let execRunning = 0;
const execQueue: (() => void)[] = [];
// Only the sandbox's own refusal to start, which means the command never ran.
const BUSY = /Sandbox lifecycle is busy or unavailable/i;

async function withSlot<T>(job: () => Promise<T>): Promise<T> {
  if (execRunning >= EXEC_SLOTS) await new Promise<void>((resolve) => execQueue.push(resolve));
  else execRunning++;
  try {
    return await job();
  } finally {
    // The slot passes straight to the next waiter, so the count only drops when nobody waits.
    const next = execQueue.shift();
    if (next) next();
    else execRunning--;
  }
}

export async function exec(command: string, opts: { timeout?: number; imagePaths?: string[] } = {}): Promise<ExecResult> {
  const input: Record<string, unknown> = { command, context: CONTEXT };
  if (opts.timeout) input.timeout_seconds = opts.timeout;
  if (opts.imagePaths?.length) input.image_paths = opts.imagePaths;
  const { data, images } = await withSlot(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call('sandbox_exec', input);
      } catch (e: any) {
        if (attempt >= 3 || !BUSY.test(String(e?.message ?? e))) throw e;
        await new Promise((r) => setTimeout(r, 700 * 2 ** attempt + Math.random() * 400));
      }
    }
  });
  return {
    exitCode: Number(data?.exit_code ?? (typeof data?.stdout === 'string' ? 0 : 1)),
    stdout: String(data?.stdout ?? ''),
    stderr: String(data?.stderr ?? ''),
    truncated: data?.truncated === true,
    images,
  };
}
