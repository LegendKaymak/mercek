// Builds the whole app into one self-contained HTML file, the shape a Claude
// artifact needs: no external scripts, styles inlined, nothing fetched at load
// except web fonts (Google Fonts is on the artifact allowlist, and the app
// works with system fonts when it is not reachable).
import { mkdir } from 'node:fs/promises';
import { MANIFEST_TOOLS } from './src/hf/bridge';
import { FAVICON } from './src/icon';

const out = await Bun.build({
  entrypoints: ['src/main.tsx'],
  minify: true,
  target: 'browser',
  format: 'iife',
  define: { 'process.env.NODE_ENV': '"production"' },
});
if (!out.success) {
  for (const log of out.logs) console.error(log);
  process.exit(1);
}
const js = (await out.outputs[0].text()).replace(/<\/script/gi, '<\\/script');
const css = await Bun.file('src/styles.css').text();
const fonts =
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Roboto:wght@400;700&family=Montserrat:wght@400;700&family=Poppins:wght@400;700&family=Oswald:wght@400;700&family=Anton&family=Playfair+Display:ital,wght@0,400;0,700;1,400;1,700&family=Lora:ital,wght@0,400;0,700;1,400;1,700&family=Merriweather:ital,wght@0,400;0,700;1,400;1,700&family=Pacifico&family=Caveat:wght@400;700&family=Roboto+Mono:wght@400;700&display=swap';

const html = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mercek</title>
<meta name="claude:search" content="Mercek, Higgsfield bağlantısıyla çalışan bir fotoğraf düzenleyici. Fotoğrafta bir nesneyi seçip kaldırır, değiştirir ya da yeniden renklendirir; arka planı ve sahneyi değiştirir, kadrajı genişletir, fotoğraftaki yazıyı değiştirir ve fotoğrafı videoya çevirir. Katmanları, sürüm şeridi ve önce-sonra karşılaştırması olan koyu temalı bir masaüstü düzenleyici gibi görünür. Yapay zeka destekli görsel düzenleyici, fotoğraf editörü.">
<link rel="icon" type="image/svg+xml" href="${FAVICON}">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="${fonts}">
<style>${css}</style>
</head>
<body>
<div id="app"></div>
<script>${js}</script>
</body>
</html>
`;
await mkdir('dist', { recursive: true });
await Bun.write('dist/mercek.html', html);
// The capabilities to declare when the page is published. `server` is the
// connector as the publishing session names it; Claude resolves it to the
// connector's display name.
await Bun.write(
  'dist/capabilities.json',
  JSON.stringify({ mcp: { servers: [{ server: 'higgsfield', tools: MANIFEST_TOOLS }] }, downloads: true, sample: { images: true } }, null, 2) + '\n',
);
const kb = (html.length / 1024).toFixed(0);
console.log(`dist/mercek.html ${kb} KB`);
if (html.length > 16 * 1024 * 1024) {
  console.error('The artifact limit is 16 MiB.');
  process.exit(1);
}
