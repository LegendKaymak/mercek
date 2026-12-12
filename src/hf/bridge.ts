// Connection to the viewer's Higgsfield connector through the Claude artifact
// runtime. The page never holds a token: every call goes through
// `claude.use("mcp")`, which runs it with the viewer's own connector grant.
//
// The runtime's type definitions cover only the call envelope, and the exact
// payload shape could not be read before publishing, so `normalize` accepts the
// shapes an MCP result can arrive in (parsed object, JSON text, content blocks).

export type HfErrorCode =
  | 'no_runtime'
  | 'not_granted'
  | 'server_not_connected'
  | 'server_ambiguous'
  | 'blocked_by_policy'
  | 'rate_limited'
  | 'tool_error'
  | 'bad_response'
  | 'unknown';

const MESSAGES: Record<HfErrorCode, string> = {
  no_runtime: 'Higgsfield bağlantısı bu görünümde kullanılamıyor.',
  not_granted: 'Higgsfield bağlantısına izin verilmedi.',
  server_not_connected: 'Claude hesabında Higgsfield bağlayıcısı bağlı değil.',
  server_ambiguous: 'Birden fazla Higgsfield bağlayıcısı var, hangisi olduğu anlaşılamadı.',
  blocked_by_policy: 'Bu işlem kuruluş ayarları tarafından engellendi.',
  rate_limited: 'Çok sık istek gönderildi, biraz bekleyip tekrar dene.',
  tool_error: 'Higgsfield işlemi reddetti.',
  bad_response: 'Higgsfield beklenmeyen bir yanıt döndürdü.',
  unknown: 'Beklenmeyen bir hata oluştu.',
};

export class HfError extends Error {
  code: HfErrorCode;
  detail: string;
  constructor(code: HfErrorCode, detail = '') {
    super(detail ? `${MESSAGES[code]} ${detail}` : MESSAGES[code]);
    this.code = code;
    this.detail = detail;
  }
}

export interface ToolResult<T = any> {
  data: T;
  /** Native image blocks, when the runtime passes them through. */
  images: { data: string; mimeType: string }[];
}

interface McpNamespace {
  callTool(server: string, tool: string, input: unknown): Promise<any>;
  listTools?(): Promise<any>;
  describeTool?(server: string, tool: string): Promise<any>;
}

declare global {
  interface Window {
    claude?: { use(name: string): Promise<any> };
  }
}

const NAME_KEY = 'mercek.connector';
/** Display names to try, in order. The first that answers is kept. */
const CANDIDATES = ['Higgsfield', 'higgsfield', 'Higgsfield AI', 'Higgsfield MCP'];
const MARKER_TOOLS = ['generate_image_batch', 'estimate_image_cost', 'sandbox_exec'];

let mcp: McpNamespace | null = null;
let serverName: string | null = null;
let useCache: Record<string, Promise<any>> = {};

export function capability<T = any>(name: string): Promise<T | null> {
  if (!useCache[name]) {
    useCache[name] = (async () => {
      try {
        if (!window.claude?.use) return null;
        return (await window.claude.use(name)) ?? null;
      } catch {
        return null;
      }
    })();
  }
  return useCache[name];
}

export function connectorName(): string | null {
  return serverName;
}

export function setConnectorName(name: string) {
  serverName = name.trim() || null;
  try {
    if (serverName) localStorage.setItem(NAME_KEY, serverName);
    else localStorage.removeItem(NAME_KEY);
  } catch {
    /* storage may be unavailable inside the artifact frame */
  }
}

function errorCode(e: any): HfErrorCode {
  const c = String(e?.code ?? e?.name ?? '').toLowerCase();
  for (const k of Object.keys(MESSAGES) as HfErrorCode[]) if (c.includes(k)) return k;
  return 'unknown';
}

function toHfError(e: any): HfError {
  if (e instanceof HfError) return e;
  const code = errorCode(e);
  return new HfError(code, cleanDetail(e?.message ?? String(e ?? '')));
}

function cleanDetail(s: string): string {
  return String(s).replace(/\s+/g, ' ').trim().slice(0, 400);
}

/** Finds every string value under `key` anywhere in a JSON-like value. */
function collect(v: any, key: string, out: string[] = [], depth = 0): string[] {
  if (!v || depth > 6) return out;
  if (Array.isArray(v)) for (const x of v) collect(x, key, out, depth + 1);
  else if (typeof v === 'object')
    for (const [k, x] of Object.entries(v)) {
      if (k === key && typeof x === 'string') out.push(x);
      else collect(x, key, out, depth + 1);
    }
  return out;
}

/** Looks for the connector that owns the Higgsfield tools in a listTools() answer. */
function findServerInListing(listing: any): string | null {
  const scan = (v: any, depth: number): string | null => {
    if (!v || typeof v !== 'object' || depth > 5) return null;
    if (Array.isArray(v)) {
      // Flat list of { server, name } entries.
      for (const x of v) {
        const tool = x?.name ?? x?.tool;
        const server = x?.server ?? x?.serverName ?? x?.connector;
        if (typeof tool === 'string' && typeof server === 'string' && MARKER_TOOLS.includes(tool)) return server;
      }
      for (const x of v) {
        const r = scan(x, depth + 1);
        if (r) return r;
      }
      return null;
    }
    const name = v.server ?? v.name ?? v.displayName ?? v.display_name;
    if (typeof name === 'string' && v.tools) {
      const tools = collect(v.tools, 'name').concat(Array.isArray(v.tools) ? v.tools.filter((t: any) => typeof t === 'string') : []);
      if (MARKER_TOOLS.some((t) => tools.includes(t))) return name;
    }
    for (const [k, x] of Object.entries(v)) {
      // Map of serverName -> tools.
      if (x && typeof x === 'object') {
        const tools = collect(x, 'name').concat(Array.isArray(x) ? (x as any[]).filter((t) => typeof t === 'string') : []);
        if (MARKER_TOOLS.some((t) => tools.includes(t)) && !['tools', 'servers', 'payload'].includes(k)) return k;
        const r = scan(x, depth + 1);
        if (r) return r;
      }
    }
    return null;
  };
  return scan(listing, 0);
}

export function normalize(res: any): ToolResult {
  let p = res && typeof res === 'object' && 'payload' in res ? res.payload : res;
  const images: ToolResult['images'] = [];
  // The runtime's result carries the derived payload next to the raw content blocks;
  // image blocks (sandbox_exec image_paths) only live in the latter.
  if (p !== res && res?.isError) {
    const text = Array.isArray(res.content) ? res.content.map((b: any) => b?.text ?? '').join(' ') : '';
    throw new HfError('tool_error', cleanDetail(text));
  }
  if (p !== res && Array.isArray(res?.content)) {
    for (const b of res.content) if (b?.type === 'image' && b.data) images.push({ data: b.data, mimeType: b.mimeType ?? 'image/png' });
  }
  if (p && typeof p === 'object' && !Array.isArray(p)) {
    if (p.isError) {
      const text = Array.isArray(p.content) ? p.content.map((b: any) => b?.text ?? '').join(' ') : '';
      throw new HfError('tool_error', cleanDetail(text));
    }
    if (Array.isArray(p.content) && (p.structuredContent !== undefined || p.content.every((b: any) => b && typeof b.type === 'string'))) {
      for (const b of p.content) if (b?.type === 'image' && b.data) images.push({ data: b.data, mimeType: b.mimeType ?? 'image/png' });
      p = p.structuredContent ?? p.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('\n');
    }
  } else if (Array.isArray(p) && p.length && p.every((b: any) => b && typeof b.type === 'string')) {
    for (const b of p) if (b?.type === 'image' && b.data) images.push({ data: b.data, mimeType: b.mimeType ?? 'image/png' });
    p = p.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('\n');
  }
  if (typeof p === 'string') {
    const t = p.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try {
        p = JSON.parse(t);
      } catch {
        p = { text: p };
      }
    } else p = { text: p };
  }
  if (p == null) throw new HfError('bad_response');
  if (typeof p === 'object' && !Array.isArray(p) && typeof p.error === 'string' && Object.keys(p).length <= 3) {
    throw new HfError('tool_error', cleanDetail(p.error));
  }
  return { data: p, images };
}

async function ensure(): Promise<McpNamespace> {
  if (!mcp) {
    mcp = await capability<McpNamespace>('mcp');
    if (!mcp) {
      delete useCache.mcp;
      throw new HfError('no_runtime');
    }
  }
  return mcp;
}

async function rawCall(server: string, tool: string, input: unknown): Promise<ToolResult> {
  const m = await ensure();
  let res;
  try {
    res = await m.callTool(server, tool, input ?? {});
  } catch (e) {
    throw toHfError(e);
  }
  return normalize(res);
}

let resolving: Promise<string> | null = null;

/** Works out which connector name answers, trying a free read-only call. */
async function resolveServer(): Promise<string> {
  if (serverName) return serverName;
  if (!resolving) {
    resolving = (async () => {
      const m = await ensure();
      const names: string[] = [];
      try {
        const saved = localStorage.getItem(NAME_KEY);
        if (saved) names.push(saved);
      } catch {
        /* ignore */
      }
      if (m.listTools) {
        try {
          const found = findServerInListing(await m.listTools());
          if (found) names.push(found);
        } catch {
          /* listing is optional */
        }
      }
      for (const c of CANDIDATES) if (!names.includes(c)) names.push(c);
      let last: HfError | null = null;
      // A failure that is not "no such connector" (a sign-in problem, say) is the one worth showing.
      let telling: HfError | null = null;
      for (const name of names) {
        try {
          await rawCall(name, 'balance', {});
          serverName = name;
          return name;
        } catch (e) {
          last = toHfError(e);
          if (last.code !== 'server_not_connected' && last.code !== 'unknown' && last.code !== 'tool_error') throw last;
          if (last.code === 'tool_error') telling ??= last;
        }
      }
      throw telling ?? last ?? new HfError('server_not_connected');
    })().finally(() => {
      resolving = null;
    });
  }
  return resolving;
}

/** Calls one Higgsfield tool as the viewer. Rejects with HfError. */
export async function call<T = any>(tool: string, input: unknown = {}): Promise<ToolResult<T>> {
  const server = await resolveServer();
  return rawCall(server, tool, input);
}

export interface RuntimeReport {
  hasClaude: boolean;
  capabilities: Record<string, boolean>;
  connector: string | null;
  listTools: string;
}

/** What the runtime exposes right now, for the connection panel. */
export async function inspectRuntime(): Promise<RuntimeReport> {
  const names = ['mcp', 'downloads', 'db', 'assets', 'user', 'sample'];
  const caps: Record<string, boolean> = {};
  await Promise.all(names.map(async (n) => (caps[n] = (await capability(n)) != null)));
  let listing = 'yok';
  const m = await capability<McpNamespace>('mcp');
  if (m?.listTools) {
    try {
      const l = await m.listTools();
      const tools = collect(l, 'name');
      listing = tools.length ? `${tools.length} araç` : 'boş';
    } catch (e) {
      listing = toHfError(e).code;
    }
  }
  return { hasClaude: !!window.claude?.use, capabilities: caps, connector: serverName, listTools: listing };
}

/** Tools the artifact must declare in its capabilities manifest. */
export const MANIFEST_TOOLS = [
  'balance',
  'estimate_image_cost',
  'estimate_video_cost',
  'generate_image_batch',
  'generate_video_batch',
  'jobs_wait',
  'show_medias',
  'show_generations',
  'media_upload',
  'media_confirm',
  'sandbox_exec',
];
