// Runs the helper script inside the viewer's Higgsfield sandbox. Every argument
// that reaches the shell is restricted to a safe alphabet, and anything that
// carries user text (URLs, content types) is passed base64url-encoded.
import helperSource from './helper.py' with { type: 'text' };
import { exec } from './tools';
import { HfError } from './bridge';

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

const FILE = `mercek/m_${hash(helperSource)}.py`;
const SAFE_ARG = /^[A-Za-z0-9_.-]+$/;
/** Plain base64 only, so piped input can never spell the heredoc terminator. */
const SAFE_STDIN = /^[A-Za-z0-9+/=\n]*$/;
/** The longest command the tool accepts is 128,000 characters. */
const MAX_COMMAND = 127000;
/** Characters of base64 that fit in one command next to a presigned URL. */
export const UPLOAD_CHUNK = 110000;

export function b64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode(...bytes.subarray(i, i + step));
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let installing: Promise<void> | null = null;

async function install(): Promise<void> {
  if (!installing) {
    installing = (async () => {
      if (helperSource.includes('MERCEK_PY_END')) throw new Error('helper source contains the heredoc terminator');
      const r = await exec(`cd "$HOME" && mkdir -p mercek && cat > ${FILE} <<'MERCEK_PY_END'\n${helperSource}\nMERCEK_PY_END\necho installed`);
      if (r.exitCode !== 0) throw new HfError('tool_error', 'Bulut yardımcı betiği kurulamadı.');
    })().finally(() => {
      installing = null;
    });
  }
  return installing;
}

let digest: Promise<string> | null = null;

/** SHA-256 of the helper as it lands on disk (the heredoc adds a final newline). */
function helperDigest(): Promise<string> {
  digest ??= crypto.subtle.digest('SHA-256', new TextEncoder().encode(helperSource + '\n')).then((buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''));
  return digest;
}

/** The tests' mock instance serves its files over plain http on loopback; nowhere else is http allowed. */
const LOCAL = typeof window !== 'undefined' && (window as any).__MERCEK_MOCK__ === true && location.hostname === '127.0.0.1';

/** Exit code of the guard below: the helper is not there, or is not the file this page installs. */
const STALE = 97;

async function command(args: (string | number)[], stdin?: string): Promise<string> {
  const parts = args.map(String);
  for (const a of parts) if (!SAFE_ARG.test(a)) throw new Error('unsafe sandbox argument');
  // The sandbox is shared with whatever else the viewer runs there, so the helper is
  // only executed when its content is exactly the one built into this page, and in
  // isolated mode (-I) so that no module lying next to it is imported in its place.
  let cmd = `cd "$HOME" && { [ "$(sha256sum ${FILE} 2>/dev/null | cut -c1-64)" = "${await helperDigest()}" ] || exit ${STALE}; } && ${LOCAL ? 'MERCEK_ALLOW_HTTP=1' : 'env -u MERCEK_ALLOW_HTTP -u MERCEK_NATIVE_MAX'} python3 -I ${FILE} ${parts.join(' ')}`;
  if (stdin != null) {
    if (!SAFE_STDIN.test(stdin)) throw new Error('unsafe sandbox input');
    cmd += ` <<'MERCEK_IN_END'\n${stdin}\nMERCEK_IN_END`;
  }
  if (cmd.length > MAX_COMMAND) throw new HfError('tool_error', 'Veri tek seferde gönderilemeyecek kadar büyük.');
  return cmd;
}

const missing = (r: { exitCode: number }) => r.exitCode === STALE;

async function runRaw(args: (string | number)[], stdin?: string, timeout?: number, imagePaths?: string[]) {
  const cmd = await command(args, stdin);
  let r = await exec(cmd, { timeout, imagePaths });
  if (missing(r)) {
    // New sandbox (they are replaced after idling) or a changed file: install the helper and run once more.
    await install();
    r = await exec(cmd, { timeout, imagePaths });
    if (missing(r)) throw new HfError('tool_error', 'Bulut yardımcı betiği doğrulanamadı.');
  }
  if (r.truncated) throw new HfError('bad_response', 'Bulut çıktısı kesildi.');
  return r;
}

export interface Out {
  id: string;
  ext: string;
  len: number;
  n: number;
  bytes: number;
  sha?: string;
}

export interface Header {
  ok: boolean;
  error?: string;
  outs?: Out[];
  [k: string]: any;
}

/**
 * Runs a helper command and returns its JSON header plus the inlined first chunk.
 * imagePaths asks the tool to return files the command writes as native images.
 */
export async function run(
  args: (string | number)[],
  stdin?: string,
  timeout?: number,
  imagePaths?: string[],
): Promise<{ header: Header; first: string; images: { data: string; mimeType: string }[] }> {
  const r = await runRaw(args, stdin, timeout, imagePaths);
  const nl = r.stdout.indexOf('\n');
  const line = nl < 0 ? r.stdout : r.stdout.slice(0, nl);
  let header: Header;
  try {
    header = JSON.parse(line);
  } catch {
    throw new HfError('bad_response', (r.stderr || r.stdout).replace(/\s+/g, ' ').slice(0, 200));
  }
  if (!header.ok) throw new HfError('tool_error', translate(header.error ?? ''));
  return { header, first: nl < 0 ? '' : r.stdout.slice(nl + 1), images: r.images };
}

function translate(msg: string): string {
  if (msg.startsWith('download failed')) return 'Dosya indirilemedi.';
  if (msg.startsWith('not an image')) return 'Bu adres bir görsel değil.';
  if (msg.startsWith('not a video') || msg.startsWith('no video')) return 'Bu dosya bir video değil.';
  if (msg.startsWith('unsupported url')) return 'Yalnızca https adresleri açılabilir.';
  if (msg.startsWith('empty seed')) return 'Seçim boş.';
  return msg.slice(0, 200);
}

let nativeImages: boolean | null = null;

/** Whether native images can carry outputs, as far as this session has seen. */
export function nativeImagesOk(): boolean {
  return nativeImages !== false;
}

/** Records that a native image arrived whole, which settles the question above. */
export function sawNativeImage(): void {
  nativeImages = true;
  transportInfo.down = 'yerel görsel';
}

/**
 * The decoded bytes of a returned image block, when it is exactly the file the helper
 * wrote: same length and same SHA-256, so a file swapped in the shared sandbox between
 * the write and the read is refused.
 */
export async function matchImage(img: { data: string } | undefined, bytes: number, sha: unknown): Promise<Uint8Array | null> {
  if (!img || typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) return null;
  const out = base64ToBytes(img.data);
  if (out.length !== bytes) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', out as BufferSource));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('') === sha ? out : null;
}

/** Which path carried the last output: one native image, or text chunks. */
export const transportInfo = { down: 'bilinmiyor' as string, up: 'bilinmiyor' as string };

export async function pool<T>(n: number, jobs: (() => Promise<T>)[]): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, jobs.length) }, async () => {
      while (next < jobs.length) {
        const i = next++;
        out[i] = await jobs[i]();
      }
    }),
  );
  return out;
}

/**
 * Reads one helper output. Tries the native image return first (one call for up
 * to 512 KiB); if the runtime does not pass image blocks through, or the bytes
 * do not match, it reads base64 text chunks instead.
 */
export async function readOut(out: Out, first: string | null, onProgress?: (done: number, total: number) => void): Promise<Uint8Array> {
  if (nativeImages !== false && out.ext !== 'bin' && out.bytes <= 500 * 1024 && out.n > 1) {
    let answered = false;
    try {
      const r = await exec('true', { imagePaths: [`mercek/o/${out.id}.${out.ext}`] });
      answered = true;
      const bytes = await matchImage(r.images[0], out.bytes, out.sha);
      if (bytes) {
        nativeImages = true;
        transportInfo.down = 'tek çağrı (yerel görsel)';
        return bytes;
      }
    } catch {
      /* fall through to chunks */
    }
    // Only a clean answer without the image proves the runtime drops image blocks;
    // a failed call (a busy sandbox, say) says nothing about that.
    if (answered && nativeImages === null) nativeImages = false;
  }
  const chunks: string[] = new Array(out.n);
  let done = 0;
  if (first != null && out.n >= 1) {
    chunks[0] = first;
    done = 1;
  }
  onProgress?.(done, out.n);
  const jobs: (() => Promise<void>)[] = [];
  for (let i = done; i < out.n; i++) {
    jobs.push(async () => {
      const r = await runRaw(['part', out.id, i]);
      if (r.exitCode !== 0) throw new HfError('bad_response', 'Görsel parçası okunamadı.');
      chunks[i] = r.stdout;
      onProgress?.(++done, out.n);
    });
  }
  await pool(2, jobs);
  const b64 = chunks.join('');
  if (b64.length !== out.len) throw new HfError('bad_response', 'Görsel eksik indi.');
  if (out.n > 1) transportInfo.down = 'metin parçaları';
  return base64ToBytes(b64);
}

/** Sends bytes to a presigned upload URL through the sandbox. */
export async function putBytes(bytes: Uint8Array, contentType: string, uploadUrl: string, onProgress?: (done: number, total: number) => void): Promise<void> {
  const b64 = bytesToBase64(bytes);
  const ct = b64url(contentType);
  const url = b64url(uploadUrl);
  let header: Header;
  if (b64.length + url.length <= UPLOAD_CHUNK) {
    onProgress?.(0, 1);
    header = (await run(['putinline', ct, url], b64, 120)).header;
    onProgress?.(1, 1);
  } else {
    const uid = 'u' + Math.random().toString(36).slice(2, 12);
    const n = Math.ceil(b64.length / UPLOAD_CHUNK);
    let done = 0;
    onProgress?.(0, n + 1);
    await pool(
      2,
      Array.from({ length: n }, (_, i) => async () => {
        await run(['chunk', uid, i], b64.slice(i * UPLOAD_CHUNK, (i + 1) * UPLOAD_CHUNK));
        onProgress?.(++done, n + 1);
      }),
    );
    header = (await run(['put', uid, n, ct, url], undefined, 120)).header;
    onProgress?.(n + 1, n + 1);
  }
  if (!(header.status >= 200 && header.status < 300)) throw new HfError('tool_error', `Yükleme başarısız (HTTP ${header.status}).`);
  transportInfo.up = 'bulut ortamı üzerinden';
}

export async function helperInfo(): Promise<Record<string, any>> {
  return (await run(['info'])).header;
}
