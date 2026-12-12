// The connection to the user's own Higgsfield account, through Higgsfield's MCP
// server. The user signs in with OAuth in their browser; the tokens are kept in
// a state directory of this computer's user account, never in the source.
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where the sign-in is kept: MERCEK_STATE when set, otherwise the usual place for app data on this system. */
export function stateDir(): string {
  if (process.env.MERCEK_STATE) return process.env.MERCEK_STATE;
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Mercek');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Mercek');
  return join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'mercek');
}

const STATE = stateDir();
const FILE = join(STATE, 'higgsfield.json');
const MCP_URL = 'https://mcp.higgsfield.ai/mcp';
const ISSUER = 'https://mcp.higgsfield.ai';
const REDIRECT = (process.env.MERCEK_ORIGIN ?? `http://127.0.0.1:${Number(process.env.PORT ?? 5199)}`) + '/oauth/callback';

interface Saved {
  client_id?: string;
  /** The address the client was registered with; a client is only good for that one. */
  redirect?: string;
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
}

let saved: Saved = {};
let pending: { verifier: string; state: string } | null = null;
let session: string | null = null;
let nextId = 1;

export async function load() {
  try {
    saved = await Bun.file(FILE).json();
  } catch {
    saved = {};
  }
}

async function persist() {
  await mkdir(STATE, { recursive: true, mode: 0o700 });
  // A folder that was already there keeps whatever it had; only this user should see in it.
  await chmod(STATE, 0o700).catch(() => {});
  // Written whole under a new name, readable by this user only from the start, then put in place.
  const tmp = `${FILE}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(saved), { mode: 0o600, flag: 'wx' });
  await rename(tmp, FILE);
}

export const loggedIn = () => !!saved.access_token;

export async function logout() {
  saved = { client_id: saved.client_id, redirect: saved.redirect };
  session = null;
  await persist();
}

const b64url = (buf: ArrayBuffer | Uint8Array) => Buffer.from(buf as ArrayBuffer).toString('base64url');

/** Returns the URL the user opens to sign in to their own Higgsfield account. */
export async function loginUrl(): Promise<string> {
  // A client registered for another address (another port) cannot finish a sign-in here.
  if (!saved.client_id || (saved.redirect && saved.redirect !== REDIRECT)) {
    const res = await fetch(`${ISSUER}/oauth2/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Mercek', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
    });
    if (!res.ok) throw new Error(`client registration failed (${res.status})`);
    saved.client_id = (await res.json()).client_id;
    saved.redirect = REDIRECT;
    await persist();
  }
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  pending = { verifier, state };
  const q = new URLSearchParams({ response_type: 'code', client_id: saved.client_id!, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'openid email offline_access', resource: MCP_URL });
  return `${ISSUER}/oauth2/authorize?${q}`;
}

async function token(body: Record<string, string>) {
  const res = await fetch(`${ISSUER}/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
  // A refresh the server turns down means the sign-in is over: it is dropped, so the page offers a new one.
  if (!res.ok && body.grant_type === 'refresh_token' && (res.status === 400 || res.status === 401)) {
    await logout();
    throw Object.assign(new Error('Higgsfield oturumu sona erdi, yeniden bağlan.'), { code: 'server_not_connected' });
  }
  if (!res.ok) throw new Error(`token request failed (${res.status})`);
  const t = await res.json();
  saved.access_token = t.access_token;
  if (t.refresh_token) saved.refresh_token = t.refresh_token;
  saved.expires_at = Date.now() + (Number(t.expires_in) || 3600) * 1000;
  session = null;
  await persist();
}

export async function finishLogin(code: string, state: string) {
  if (!pending || state !== pending.state) throw new Error('login state mismatch');
  const { verifier } = pending;
  pending = null;
  await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: saved.client_id!, code_verifier: verifier, resource: MCP_URL });
}

let refreshing: Promise<void> | null = null;

/** One refresh at a time: with rotating refresh tokens a second, parallel one would use a spent token. */
function refresh(): Promise<void> {
  if (!saved.refresh_token) return Promise.reject(Object.assign(new Error('not signed in'), { code: 'server_not_connected' }));
  refreshing ??= token({ grant_type: 'refresh_token', refresh_token: saved.refresh_token, client_id: saved.client_id!, resource: MCP_URL }).finally(() => (refreshing = null));
  return refreshing;
}

async function rpc(method: string, params: unknown, notify = false): Promise<any> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${saved.access_token}`, 'MCP-Protocol-Version': '2025-06-18' };
  if (session) headers['Mcp-Session-Id'] = session;
  const id = notify ? undefined : nextId++;
  const res = await fetch(MCP_URL, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(notify ? {} : { id }) }) });
  if (res.status === 401) throw Object.assign(new Error('unauthorized'), { status: 401 });
  if (res.status === 404 && session) throw Object.assign(new Error('session expired'), { status: 404 });
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const sid = res.headers.get('mcp-session-id');
  if (sid) session = sid;
  if (notify) return null;
  const type = res.headers.get('content-type') ?? '';
  let msg: any = null;
  if (type.includes('text/event-stream')) {
    // The answer arrives as SSE events; take the JSON-RPC response with our id.
    const body = await res.text();
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (!data) continue;
      try {
        const j = JSON.parse(data);
        if (j.id === id) msg = j;
      } catch {
        /* not JSON, skip */
      }
    }
  } else msg = await res.json();
  if (!msg) throw new Error('empty MCP response');
  if (msg.error) throw Object.assign(new Error(msg.error.message ?? 'MCP error'), { code: 'tool_error' });
  return msg.result;
}

async function ensureSession() {
  if (session) return;
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mercek', version: '0.1.0' } });
  await rpc('notifications/initialized', {}, true);
}

/** Calls a tool on the signed-in account and returns the raw MCP result. */
export async function callTool(name: string, args: unknown): Promise<any> {
  if (!saved.access_token) throw Object.assign(new Error('not signed in'), { code: 'server_not_connected' });
  if (saved.expires_at && Date.now() > saved.expires_at - 60000) await refresh();
  for (let attempt = 0; ; attempt++) {
    try {
      await ensureSession();
      return await rpc('tools/call', { name, arguments: args ?? {} });
    } catch (e: any) {
      // Only the transport is retried (an expired token or session), never the tool call's outcome.
      if (attempt === 0 && e?.status === 401) {
        await refresh();
        continue;
      }
      if (attempt === 0 && e?.status === 404) {
        session = null;
        continue;
      }
      throw e;
    }
  }
}

export async function listTools(): Promise<string[]> {
  await ensureSession();
  const r = await rpc('tools/list', {});
  return (r?.tools ?? []).map((t: any) => t.name);
}
