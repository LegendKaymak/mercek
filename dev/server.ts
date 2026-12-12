// Mercek's local server. It serves the editor (dist/mercek.html) inside a frame
// and gives it the runtime it was written for (`window.claude.use`), which here
// calls Higgsfield with the account signed in on this computer. The automated
// tests run their own instance of it against a mock backend instead.
import { MANIFEST_TOOLS } from '../src/hf/bridge';
import { FAVICON } from '../src/icon';
import { spawn } from 'node:child_process';
import * as hf from './hfclient';
import * as mock from './mock';
// Read from disk on every request while developing; built into the program by `bun build --compile`.
import appHtml from '../dist/mercek.html' with { type: 'file' };

const PORT = Number(process.env.PORT ?? 5199);
// The automated tests click paid buttons, so their instance can never be pointed at a real account.
const MOCK_ONLY = process.env.MERCEK_MOCK_ONLY === '1';
// The harness you open works with the real account. The mock only exists for the automated tests' own instance.
const backend: 'mock' | 'higgsfield' = MOCK_ONLY ? 'mock' : 'higgsfield';

// Stop at once when the service is stopped instead of waiting for a kill.
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => process.exit(0));

// The test instance never reads a saved login, and only it needs the mock's files.
if (MOCK_ONLY) await mock.init();
else await hf.load();

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const cors = { 'Access-Control-Allow-Origin': `http://127.0.0.1:${PORT}`, 'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };

// Roughly what a Claude artifact is allowed to do: no requests to outside hosts
// except fonts. `connect-src 'self'` stays open because it carries the shim's
// calls, which stand in for the runtime's message channel.
const ARTIFACT_CSP =
  "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; " +
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:";

function harnessPage(): string {
  return `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mercek</title><link rel="icon" type="image/svg+xml" href="${FAVICON}">
<style>
html,body{height:100%;margin:0;background:#101113;color:#e8e9ec;font:12px/1.3 system-ui,sans-serif}
iframe{position:fixed;inset:0;width:100%;height:100%;border:0}
/* The controls stay out of the app's way: a gear over the empty end of the tool rail opens them. */
#gear{position:fixed;left:10px;bottom:112px;width:28px;height:28px;border-radius:50%;border:1px solid #3a3d44;background:#1d1f23;color:#9a9da6;cursor:pointer;padding:0;display:grid;place-items:center;opacity:.55}
#gear:hover,#gear[aria-expanded=true]{opacity:1;color:#e8e9ec}
#gear.real::after{content:'';position:absolute;right:-1px;top:-1px;width:8px;height:8px;border-radius:50%;background:#ff7a1a}
#bar{position:fixed;left:46px;bottom:112px;display:none;flex-direction:column;gap:9px;min-width:230px;padding:12px;background:#0b0c0d;border:1px solid #2c2e33;border-radius:10px;box-shadow:0 10px 30px #0009}
#bar.open{display:flex}
#bar b{color:#ff7a1a}
#bar select,#bar button,#bar a{font:inherit;color:inherit;background:#1d1f23;border:1px solid #3a3d44;border-radius:6px;padding:3px 8px;text-decoration:none;cursor:pointer}
#bar label,#auth{display:flex;align-items:center;justify-content:space-between;gap:10px}
#bar label.check{justify-content:flex-start}
@media (max-width:820px){#gear{left:8px;top:52px;bottom:auto}#bar{left:44px;top:52px;bottom:auto}}
</style></head><body>
<iframe id="frame" allow="clipboard-read; clipboard-write"></iframe>
<button id="gear" title="Higgsfield hesabı" aria-label="Higgsfield hesabı" aria-expanded="false"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0-1.2-2.9H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 2.9-1.2V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0 1.2 2.9h.1a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg></button>
<div id="bar"><b>Higgsfield hesabı</b>
<span id="auth"></span>
</div>
<script>
const q = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
async function state(){
  const s = await (await fetch('/dev/state')).json();
  // The dot on the gear says the account still has to be connected.
  $('gear').classList.toggle('real', s.backend === 'higgsfield' && !s.loggedIn);
  $('auth').innerHTML = s.backend === 'higgsfield' ? (s.loggedIn ? 'Bağlı <button id="out">Çıkış</button>' : '<a href="/oauth/start">Higgsfield\\'e bağlan</a>') : 'Otomatik test örneği, fiyatlar ve sonuçlar test verisidir';
  const out = $('out'); if (out) out.onclick = async () => { await fetch('/dev/logout', {method:'POST'}); state(); reload(); };
  // Nothing works before the account is connected, so a first visit opens the panel with the link.
  if (s.backend === 'higgsfield' && !s.loggedIn) open(true);
}
// The page's own address can still carry csp=1 and payload=..., which the automated tests use.
function reload(){
  const p = new URLSearchParams();
  if (q.get('csp') === '1') p.set('csp','1');
  p.set('payload', q.get('payload') || 'structured');
  $('frame').src = '/artifact?' + p;
}
const open = (on) => { $('bar').classList.toggle('open', on); $('gear').setAttribute('aria-expanded', String(on)); };
$('gear').onclick = () => open(!$('bar').classList.contains('open'));
// A click inside the app lands in the frame and blurs this window.
addEventListener('blur', () => setTimeout(() => { if (document.activeElement === $('frame')) open(false); }, 0));
addEventListener('keydown', (e) => { if (e.key === 'Escape') open(false); });
// The gear sits at the foot of the app's tool rail, wherever that ends: the rail grows when the versions strip is hidden.
function place(){
  let rail = null;
  try { rail = $('frame').contentDocument.querySelector('.toolbar'); } catch (e) {}
  const wide = rail && innerWidth > 820;
  // Clamped, so a layout slip in the app can never push the gear off the screen.
  const bottom = wide ? Math.min(innerHeight - 40, Math.max(8, innerHeight - rail.getBoundingClientRect().bottom + 10)) + 'px' : '';
  $('gear').style.bottom = bottom; $('bar').style.bottom = bottom;
}
$('frame').addEventListener('load', () => {
  const w = $('frame').contentWindow, d = $('frame').contentDocument;
  const watch = () => { const rail = d.querySelector('.toolbar'); if (!rail) return false; new w.ResizeObserver(place).observe(rail); place(); return true; };
  if (!watch()) { const mo = new w.MutationObserver(() => { if (watch()) mo.disconnect(); }); mo.observe(d.documentElement, { childList: true, subtree: true }); }
});
addEventListener('resize', place);
if (q.get('ayar') === '1') open(true);
state().then(reload);
</script></body></html>`;
}

const SHIM = `
(() => {
  const q = new URLSearchParams(location.search);
  const mode = q.get('payload') || 'structured';
  const fail = (code, message) => Object.assign(new Error(message || code), { code });
  const mcp = Object.freeze({
    async callTool(server, tool, input) {
      const res = await fetch('/dev/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ server, tool, input, mode }) });
      const j = await res.json();
      if (j.error) throw fail(j.error.code, j.error.message);
      return j.content ? { payload: j.payload, content: j.content } : { payload: j.payload };
    },
    async listTools() { return (await fetch('/dev/tools')).json(); },
    async describeTool() { throw fail('unavailable'); },
  });
  const downloads = Object.freeze({
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data]);
      (window.__saved = window.__saved || []).push({ filename, size: blob.size, type: blob.type });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    },
  });
  const caps = { mcp, downloads };
  const off = (q.get('off') || '').split(',');
  // Like the real runtime: resolve later than the page's first run, null for anything not granted.
  window.claude = Object.freeze({ use: (name) => new Promise((r) => setTimeout(() => r(off.includes(name) ? null : caps[name] ?? null), 30)) });
})();
`;

// Loopback unless told otherwise; the dev container sets MERCEK_HOST so its published port can reach it.
// Not the generic HOST, which shells and other dev servers often set.
const HOST = process.env.MERCEK_HOST ?? '127.0.0.1';
// Our pages may only be framed by ourselves.
const NO_FRAMING = "frame-ancestors 'self'";

const ADDRESS = `http://127.0.0.1:${PORT}`;

/** Opens the editor in the default browser. Best effort: without a desktop it only prints the address. */
function openBrowser() {
  const [cmd, ...args] = process.platform === 'win32' ? ['cmd', '/c', 'start', '', ADDRESS] : process.platform === 'darwin' ? ['open', ADDRESS] : ['xdg-open', ADDRESS];
  try {
    // Detached, so a browser it starts is not in this terminal's process group and survives Ctrl+C here.
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* no browser launcher here */
  }
}

/** True when what answers on our port is Mercek itself. */
async function isMercek(): Promise<boolean> {
  try {
    const res = await fetch(`${ADDRESS}/dev/state`, { signal: AbortSignal.timeout(2000) });
    const j = await res.json();
    return typeof j?.backend === 'string' && typeof j?.loggedIn === 'boolean';
  } catch {
    return false;
  }
}
// The tests and the dev container start it with MERCEK_OPEN=0.
const OPEN = !MOCK_ONLY && process.env.MERCEK_OPEN !== '0';

let server: ReturnType<typeof Bun.serve>;
try {
  server = startMain();
} catch (e: any) {
  if (e?.code !== 'EADDRINUSE') throw e;
  // Most often Mercek is already running: then that one is shown. Anything else on the port is never opened.
  if (await isMercek()) {
    console.log(`Mercek is already running at ${ADDRESS}`);
    if (OPEN) openBrowser();
    process.exit(0);
  }
  console.log(`Port ${PORT} is used by another program, so Mercek cannot start. Close that program and start Mercek again.`);
  // A double-clicked program's window would close before this could be read.
  if (process.stdin.isTTY) prompt('Press Enter to close.');
  process.exit(1);
}

function startMain() {
  return Bun.serve({
    port: PORT,
    hostname: HOST,
    idleTimeout: 200,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      // The bridge acts with the signed-in account and the mock runs shell commands, so only this
      // page may talk to it: the Host must be ours (no DNS rebinding) and writes must come from our origin
      // as JSON (no cross-site form or text/plain posts).
      const host = req.headers.get('host') ?? '';
      if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return new Response('forbidden', { status: 403 });
      if (req.method !== 'GET') {
        const origin = req.headers.get('origin');
        const site = req.headers.get('sec-fetch-site');
        if ((origin && origin !== `http://${host}`) || (site && site !== 'same-origin')) return new Response('forbidden', { status: 403 });
        if (!origin && !site) return new Response('forbidden', { status: 403 });
        if (path === '/dev/mcp' && !(req.headers.get('content-type') ?? '').startsWith('application/json')) return new Response('forbidden', { status: 403 });
      }
      try {
        if (path === '/') return new Response(harnessPage(), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': NO_FRAMING } });
        if (path === '/artifact') {
          // With `type: 'file'` the import is a path, though Bun's types describe .html imports as bundles.
          const html = await Bun.file(appHtml as unknown as string).text();
          const headers: Record<string, string> = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
          headers['Content-Security-Policy'] = url.searchParams.get('csp') === '1' ? `${ARTIFACT_CSP}; ${NO_FRAMING}` : NO_FRAMING;
          return new Response(html.replace('<div id="app"></div>', '<div id="app"></div><script src="/dev/shim.js"></script>'), { headers });
        }
        if (path === '/dev/shim.js') return new Response((MOCK_ONLY ? 'window.__MERCEK_MOCK__ = true;\n' : '') + SHIM, { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' } });
        if (path === '/dev/state') return json({ backend, loggedIn: hf.loggedIn(), mockOnly: MOCK_ONLY });
        if (path === '/dev/logout' && req.method === 'POST' && !MOCK_ONLY) {
          await hf.logout();
          return json({ ok: true });
        }
        if (path === '/dev/tools') {
          const tools = backend === 'mock' ? mock.TOOLS : MANIFEST_TOOLS;
          return json({ servers: [{ name: 'Higgsfield', tools: tools.map((name) => ({ name })) }] });
        }
        if (path === '/dev/mcp' && req.method === 'POST') {
          const { server, tool, input, mode } = await req.json();
          if (server !== 'Higgsfield') return json({ error: { code: 'server_not_connected', message: `No connector named ${server}` } });
          // The artifact can only call tools named in its manifest; enforce the same list here.
          if (!MANIFEST_TOOLS.includes(tool)) return json({ error: { code: 'not_granted', message: `${tool} is not in the manifest` } });
          let result: any;
          try {
            result = backend === 'mock' ? await mock.callMock(tool, input) : await hf.callTool(tool, input);
          } catch (e: any) {
            return json({ error: { code: e?.code ?? 'tool_error', message: String(e?.message ?? e) } });
          }
          if (result?.isError) {
            const message = (result.content ?? []).map((c: any) => c.text ?? '').join(' ');
            return json({ error: { code: 'tool_error', message } });
          }
          const textOf = () => (result.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
          let payload: unknown = result;
          if (mode === 'structured') {
            // Like the real runtime's CallToolResult: the derived payload plus the raw content blocks.
            payload = result.structuredContent;
            if (payload === undefined) {
              try {
                payload = JSON.parse(textOf());
              } catch {
                payload = textOf();
              }
            }
            return json({ payload, content: result.content ?? [] });
          } else if (mode === 'text') payload = textOf();
          return json({ payload });
        }
        if (MOCK_ONLY && path.startsWith('/oauth/')) return new Response('forbidden', { status: 403 });
        if (path === '/oauth/start') {
          // Starting a login is for the harness page's own link, not for other sites.
          const site = req.headers.get('sec-fetch-site');
          if (site && site !== 'same-origin' && site !== 'none') return new Response('forbidden', { status: 403 });
          return Response.redirect(await hf.loginUrl(), 302);
        }
        if (path === '/oauth/callback') {
          const code = url.searchParams.get('code');
          if (!code) return new Response('Giriş tamamlanmadı: ' + (url.searchParams.get('error_description') ?? url.searchParams.get('error') ?? 'kod yok'), { status: 400 });
          await hf.finishLogin(code, url.searchParams.get('state') ?? '');
          return Response.redirect('/', 302);
        }
        return new Response('not found', { status: 404 });
      } catch (e: any) {
        console.error(e);
        return new Response(String(e?.message ?? e), { status: 500 });
      }
    },
  });
}
// The mock's file host listens on its own port, so to the page it is a foreign
// origin, as Higgsfield's CDN is to a real artifact.
if (MOCK_ONLY) Bun.serve({
  port: PORT - 1,
  hostname: HOST,
  async fetch(req) {
    // Same rule as the main port: only our own page and the mock sandbox talk to this one.
    const host = req.headers.get('host') ?? '';
    if (host !== `127.0.0.1:${PORT - 1}` && host !== `localhost:${PORT - 1}`) return new Response('forbidden', { status: 403 });
    const path = new URL(req.url).pathname;
    if (path.startsWith('/mock-cdn/')) {
      if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
      const file = Bun.file(mock.cdnPath(path.slice('/mock-cdn/'.length)));
      if (!(await file.exists())) return new Response('not found', { status: 404, headers: cors });
      return new Response(file, { headers: cors });
    }
    if (path.startsWith('/mock-upload/')) {
      if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
      if (req.method !== 'PUT') return new Response('method', { status: 405, headers: cors });
      const ok = await mock.receiveUpload(path.slice('/mock-upload/'.length), await req.arrayBuffer());
      return new Response(ok ? 'ok' : 'unknown upload', { status: ok ? 200 : 404, headers: cors });
    }
    return new Response('not found', { status: 404, headers: cors });
  },
});
console.log(MOCK_ONLY ? `Mercek test instance on ${ADDRESS} (mock backend)` : `Mercek is running at ${ADDRESS}\nKeep this window open while you use it; close it to stop Mercek.`);
if (OPEN) openBrowser();
void server;
