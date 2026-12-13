// Stand-in for the Higgsfield connector, for automated tests only. It answers
// with the response shapes observed from the real tools and produces clearly
// marked test images. Prices and results here are test data, not Higgsfield's.
import { mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Only the tests' own instance uses the mock, and it always sets this.
const STATE = process.env.MERCEK_STATE ?? '/state';
const ROOT = join(STATE, 'mock');
const CDN = join(ROOT, 'cdn');
const HOME = join(ROOT, 'home');
const ORIGIN = process.env.MERCEK_CDN_ORIGIN ?? 'http://127.0.0.1:5198';

interface Media {
  id: string;
  file: string;
  type: string;
  filename: string;
  created: string;
  uploaded: boolean;
}
interface MockJob {
  id: string;
  kind: 'image' | 'video';
  status: string;
  file: string;
  params: any;
  created: string;
  proc?: Promise<number>;
  width?: number;
  height?: number;
}

let credits = 500;
let failNextMasked = false;
const medias = new Map<string, Media>();
const jobs = new Map<string, MockJob>();

export const cdnPath = (name: string) => join(CDN, name.replace(/[^A-Za-z0-9._-]/g, ''));
const uuid = () => crypto.randomUUID();
const text = (o: unknown) => JSON.stringify(o);

export async function init() {
  await mkdir(CDN, { recursive: true });
  await mkdir(HOME, { recursive: true });
  // Seed the library with the fixtures so "open from account" has something to list.
  for (const f of await readdir('dev/fixtures').catch(() => [])) {
    if (!/\.(jpg|png)$/.test(f)) continue;
    const id = uuid();
    await Bun.write(cdnPath(`${id}-${f}`), Bun.file(join('dev/fixtures', f)));
    jobs.set(id, { id, kind: 'image', status: 'completed', file: `${id}-${f}`, params: { prompt: 'fixture' }, created: new Date().toISOString(), width: 1152, height: 864 });
  }
}

/** Stores an upload that arrived on the mock presigned URL. */
export async function receiveUpload(id: string, body: ArrayBuffer): Promise<boolean> {
  const m = medias.get(id);
  if (!m) return false;
  await Bun.write(cdnPath(m.file), body);
  m.uploaded = true;
  return true;
}

const IMAGE_PRICE: Record<string, number> = { '1k': 0.5, '2k': 0.75, '4k': 2, '8k': 6.25 };
const VIDEO_RATE: Record<string, number> = { '480p': 1, '720p': 1.6, '1080p': 4 };

function imagePrice(p: any): number {
  return IMAGE_PRICE[p?.resolution ?? '1k'] ?? 0.5;
}
function videoPrice(p: any): number {
  return Math.round((VIDEO_RATE[p?.resolution ?? '720p'] ?? 1.6) * (p?.duration ?? 5) * (p?.generate_audio === false ? 1 : 1.25) * 100) / 100;
}

function sourceFile(value: string): string | null {
  const m = medias.get(value);
  if (m?.uploaded) return cdnPath(m.file);
  const j = jobs.get(value);
  if (j?.status === 'completed') return cdnPath(j.file);
  return null;
}

function startJob(kind: 'image' | 'video', params: any): MockJob | string {
  const price = kind === 'image' ? imagePrice(params) : videoPrice(params);
  if (price > credits) return 'Insufficient credits';
  const inputs: Record<string, string[]> = {};
  for (const m of params.medias ?? []) {
    const f = sourceFile(m.value);
    if (!f) return `Unknown media ${m.value}`;
    (inputs[m.role] ??= []).push(f);
  }
  // "mock-fill-fail" in a prompt lets that job through and fails the next masked one, like a fill that breaks after its cutout.
  const masked = (params.medias ?? []).some((m: any) => m.role === 'mask');
  const failMasked = masked && failNextMasked;
  if (failMasked) failNextMasked = false;
  if (typeof params.prompt === 'string' && /mock-fill-fail/.test(params.prompt)) failNextMasked = true;
  if (failMasked || (typeof params.prompt === 'string' && /mock-fail/.test(params.prompt))) {
    const id = uuid();
    const job: MockJob = { id, kind, status: 'pending', file: '', params, created: new Date().toISOString() };
    jobs.set(id, job);
    setTimeout(() => (job.status = 'failed'), 1500);
    return job;
  }
  credits = Math.round((credits - price) * 100) / 100;
  const id = uuid();
  const ext = kind === 'video' ? 'mp4' : params.output_format === 'jpg' ? 'jpg' : 'png';
  const job: MockJob = { id, kind, status: 'pending', file: `${id}.${ext}`, params, created: new Date().toISOString() };
  jobs.set(id, job);
  const spec = { kind, out: cdnPath(job.file), params, inputs };
  const proc = Bun.spawn(['python3', 'dev/mockgen.py'], { stdin: new Blob([JSON.stringify(spec)]), stdout: 'pipe', stderr: 'pipe' });
  setTimeout(() => job.status === 'pending' && (job.status = 'processing'), 700);
  // "mock-slow" in a prompt keeps the job going for a while, like a long video.
  const slow = typeof params.prompt === 'string' && /mock-slow/.test(params.prompt) ? Bun.sleep(15000) : null;
  job.proc = proc.exited.then(async (code) => {
    const out = await new Response(proc.stdout).text();
    await slow;
    if (code === 0) {
      try {
        const size = JSON.parse(out);
        job.width = size.w;
        job.height = size.h;
      } catch {
        /* size is optional */
      }
      job.status = 'completed';
    } else {
      console.error('mockgen failed', await new Response(proc.stderr).text());
      job.status = 'failed';
    }
    return code;
  });
  return job;
}

const TERMINAL = new Set(['completed', 'failed']);

async function sandboxExec(input: any) {
  const timeout = Math.min(120, input.timeout_seconds ?? 60) * 1000;
  const proc = Bun.spawn(['bash', '-c', String(input.command)], {
    cwd: HOME,
    env: { ...process.env, HOME, MERCEK_ALLOW_HTTP: '1', MERCEK_NATIVE_MAX: '70000' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => proc.kill(), timeout);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  // The real tool keeps the head and tail of long output and drops the middle.
  // Its limit lies between 20,000 and 27,000 characters, so the mock uses the
  // lower bound: anything that passes here passes there.
  const LIMIT = 20000;
  const truncated = stdout.length > LIMIT;
  const shown = truncated ? `${stdout.slice(0, LIMIT / 2)}\n…[${stdout.length - LIMIT} chars truncated]…\n${stdout.slice(-LIMIT / 2)}` : stdout;
  const result: any = { exit_code: code, stdout: shown, stderr: stderr.slice(0, 4000), sandbox_id: 'sb-mock' };
  if (truncated) result.truncated = true;
  const images: any[] = [];
  if (code === 0 && Array.isArray(input.image_paths)) {
    let total = 0;
    for (const p of input.image_paths.slice(0, 4)) {
      const path = join(HOME, String(p));
      if (!path.startsWith(HOME) || !existsSync(path)) continue;
      const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
      total += bytes.length;
      if (total > 512 * 1024) break;
      images.push({ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: path.endsWith('.png') ? 'image/png' : 'image/jpeg' });
    }
  }
  return { content: [{ type: 'text', text: text(result) }, ...images], structuredContent: result };
}

const wrap = (o: unknown) => ({ content: [{ type: 'text', text: text(o) }], structuredContent: o });
const fail = (message: string) => ({ content: [{ type: 'text', text: message }], isError: true });

export const TOOLS = ['balance', 'estimate_image_cost', 'estimate_video_cost', 'generate_image_batch', 'generate_video_batch', 'jobs_wait', 'show_medias', 'show_generations', 'media_upload', 'media_confirm', 'sandbox_exec'];

/** Handles one tool call and returns an MCP-style result. */
export async function callMock(tool: string, input: any): Promise<any> {
  switch (tool) {
    case 'balance':
      return wrap({ credits, subscription_plan_type: 'test', free_gens: [] });
    case 'estimate_image_cost': {
      const c = imagePrice(input.params);
      return wrap({ cost: { credits: c, credits_exact: c }, quote_ref: 'quote:mock' });
    }
    case 'estimate_video_cost': {
      const c = videoPrice(input.params);
      return wrap({ cost: { credits: c, credits_exact: c }, quote_ref: 'quote:mock' });
    }
    case 'generate_image_batch':
    case 'generate_video_batch': {
      const kind = tool === 'generate_image_batch' ? 'image' : 'video';
      const out: any[] = [];
      let failed = 0;
      for (const r of input.requests ?? []) {
        const j = startJob(kind, r.params ?? {});
        if (typeof j === 'string') {
          failed++;
          out.push({ index: r.index, status: 'rejected', error: j });
        } else out.push({ index: r.index, job_id: j.id, status: 'pending' });
      }
      return wrap({ jobs: out, submitted_count: out.length - failed, failed_count: failed });
    }
    case 'jobs_wait': {
      const wanted: { index: number; job_id: string }[] = input.jobs ?? [];
      const until = Date.now() + Math.min(3, input.timeout_seconds ?? 15) * 1000;
      const done = () => wanted.every((w) => TERMINAL.has(jobs.get(w.job_id)?.status ?? 'failed'));
      while (!done() && Date.now() < until) await Bun.sleep(250);
      const list = wanted.map((w) => {
        const j = jobs.get(w.job_id);
        if (!j) return { index: w.index, job_id: w.job_id, status: 'not_found' };
        const o: any = { index: w.index, job_id: j.id, status: j.status, type: j.kind, model: j.params.model, short_id: j.id.slice(0, 8) };
        if (j.status === 'completed') {
          o.result_url = `${ORIGIN}/mock-cdn/${j.file}`;
          o.file_name = j.file;
        }
        if (j.status === 'failed') o.error = 'Mock failure';
        return o;
      });
      const all = done();
      return wrap({ jobs: list, all_terminal: all, ...(all ? {} : { poll_after_seconds: 1 }) });
    }
    case 'show_generations': {
      const items = [...jobs.values()]
        .filter((j) => j.status === 'completed' && j.kind === (input.type ?? 'image'))
        .reverse()
        .map((j) => ({
          id: j.id, short_id: j.id.slice(0, 8), file_name: j.file, type: j.kind, status: 'completed', model: j.params.model ?? 'nano_banana_3',
          params: { prompt: j.params.prompt, width: j.width, height: j.height },
          results: { rawUrl: `${ORIGIN}/mock-cdn/${j.file}`, minUrl: `${ORIGIN}/mock-cdn/${j.file}` },
          createdAt: j.created,
        }));
      return wrap({ items, next_cursor: null });
    }
    case 'show_medias': {
      const items = [...medias.values()]
        .filter((m) => m.uploaded && m.type === (input.type ?? 'image'))
        .reverse()
        .map((m) => ({ id: m.id, type: m.type, url: `${ORIGIN}/mock-cdn/${m.file}`, created_at: m.created, filename: m.filename }));
      return wrap({ items, media_type: input.type ?? 'image', next_cursor: null });
    }
    case 'media_upload': {
      const uploads = (input.files ?? [{ filename: input.filename, content_type: input.content_type }]).map((f: any) => {
        const id = uuid();
        const ext = String(f.filename ?? 'file.png').split('.').pop()!.replace(/[^a-z0-9]/gi, '') || 'png';
        const type = /^(mp4|mov|webm)$/i.test(ext) ? 'video' : 'image';
        medias.set(id, { id, file: `u-${id}.${ext}`, type, filename: String(f.filename), created: new Date().toISOString(), uploaded: false });
        return { upload_url: `${ORIGIN}/mock-upload/${id}`, media_id: id, url: `${ORIGIN}/mock-cdn/u-${id}.${ext}`, expires_in_seconds: 86400, method: 'PUT', content_type: f.content_type ?? 'image/png' };
      });
      return wrap({ uploads });
    }
    case 'media_confirm': {
      const ids: string[] = input.media_ids ?? [input.media_id];
      return wrap({ results: ids.map((id) => ({ media_id: id, status: medias.get(id)?.uploaded ? 'uploaded' : 'pending' })) });
    }
    case 'sandbox_exec':
      return sandboxExec(input);
    default:
      return fail(`Unknown tool ${tool}`);
  }
}
