// Builds the release downloads: one self-contained program per system, with
// the editor page built into it. Run it with a glibc build of Bun (dev/release.sh
// does): Bun on musl, like the Alpine dev image, builds its own musl runtime for
// the linux-x64 target, which most Linux systems cannot start. It needs network
// access once per target to fetch Bun's runtime for it.
import { $ } from 'bun';
import { mkdir, rm } from 'node:fs/promises';

const version = (await Bun.file('package.json').json()).version as string;
const TARGETS = [
  { target: 'bun-linux-x64', name: 'linux-x64' },
  { target: 'bun-linux-arm64', name: 'linux-arm64' },
  { target: 'bun-darwin-arm64', name: 'macos-arm64' },
  { target: 'bun-darwin-x64', name: 'macos-x64' },
  { target: 'bun-windows-x64', name: 'windows-x64' },
] as const;

await $`bun run build.ts`;
await rm('release', { recursive: true, force: true });
await mkdir('release');
for (const t of TARGETS) {
  const win = t.name.startsWith('windows');
  const dir = `release/mercek-${version}-${t.name}`;
  await mkdir(dir);
  const exe = `${dir}/mercek${win ? '.exe' : ''}`;
  const out = await Bun.build({
    entrypoints: ['dev/server.ts'],
    minify: true,
    // The program must not take settings or code from the folder it happens to be started in.
    compile: { target: t.target, outfile: exe, autoloadDotenv: false, autoloadBunfig: false },
  });
  if (!out.success) {
    for (const log of out.logs) console.error(log);
    process.exit(1);
  }
  // An archive keeps the program's permission to run, which a bare download loses on Linux and macOS.
  // Windows needs no such thing, so its program is offered as it is.
  const base = `mercek-${version}-${t.name}`;
  const file = win ? `${base}.exe` : `${base}.tar.gz`;
  // The licence travels with the program where there is an archive to put it in.
  if (!win) await $`cp LICENSE ${dir}/LICENSE`;
  if (win) await $`mv ${exe} release/${file}`;
  else await $`tar -C release -czf release/${file} ${base}`;
  await rm(dir, { recursive: true });
  console.log(`release/${file}`);
}
await $`cd release && sha256sum * > SHA256SUMS.txt`;
