// Stopping a paid operation before it is submitted must spend nothing.
// Usage (inside the Playwright container): node tests/cancel.mjs
import { chromium } from 'playwright';

const BASE = process.env.BASE ?? 'http://127.0.0.1:5299';
// These tests press paid buttons. They only run against an instance that cannot reach a real account.
{
  const state = await (await fetch(`${BASE}/dev/state`)).json().catch(() => null);
  if (!state?.mockOnly || state.backend !== 'mock') {
    console.error('Refusing to run: the harness at ' + BASE + ' is not a mock-only test instance. Use tests/run.sh.');
    process.exit(2);
  }
}

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
let ok = false;
try {
  // The artifact-like CSP sends uploads through the sandbox, which leaves time to press stop.
  await page.goto(`${BASE}/artifact?csp=1&payload=structured`);
  await page.waitForFunction(() => /\d/.test(document.querySelector('.credits')?.textContent ?? ''), null, { timeout: 15000 });
  await page.click('.welcome .btn.accent');
  await page.waitForSelector('.libgrid .tile', { timeout: 20000 });
  await page.locator('.libgrid .tile').last().click();
  // The open queues behind the thumbnails in the sandbox, which can take a while on a busy machine.
  await page.waitForSelector('.strip .ver, .toast.error', { timeout: 150000 });
  // A failed open says why in a message that goes away again, so it is read here.
  if (!(await page.locator('.strip .ver').count())) throw new Error('open failed: ' + (await page.locator('.toast').allInnerTexts()).join(' / '));
  await page.waitForFunction(() => !document.querySelector('.task'), null, { timeout: 60000 });
  // Stop is pressed while the upload runs. On a fast run it can land after the job went out, which is a
  // different, legitimate outcome (the job goes on and is paid for), so the attempt is repeated.
  let seen = {};
  for (let attempt = 1; attempt <= 4 && !ok; attempt++) {
    await page.keyboard.press('Control+a');
    const before = await page.locator('.credits').innerText();
    await page.waitForFunction(() => [...document.querySelectorAll('.cost button')].some((x) => /\d.* krediye kaldır/.test(x.textContent) && !x.disabled), null, { timeout: 15000 });
    await page.locator('.cost button', { hasText: 'krediye kaldır' }).click();
    await page.locator('.task .btn').click({ timeout: 5000 });
    await page.waitForFunction(() => !document.querySelector('.task'), null, { timeout: 90000 });
    // The message can land a moment after the task line goes.
    await page.locator('.toast').first().waitFor({ timeout: 5000 }).catch(() => {});
    const toasts = await page.locator('.toast').allInnerTexts();
    await page.waitForTimeout(1500);
    const after = await page.locator('.credits').innerText();
    const versions = await page.locator('.strip .ver').count();
    seen = { attempt, toasts, before, after, versions };
    if (toasts.some((t) => /İzleme durduruldu/.test(t))) {
      // Let the messages clear before the next attempt reads them.
      await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 20000 }).catch(() => {});
      continue;
    }
    ok = toasts.some((t) => /kredi harcanmadı/.test(t)) && before === after && versions === 1;
    break;
  }
  console.log(`${ok ? 'PASS' : 'FAIL'}  stop before submit spends nothing  ${JSON.stringify(seen)}`);
} catch (e) {
  // What the page showed when the run stopped tells a slow machine from a stuck app.
  const seen = await page.evaluate(() => ({ task: document.querySelector('.task')?.textContent, toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent), tiles: document.querySelectorAll('.libgrid .tile').length, sprites: document.querySelectorAll('.libgrid .sprite').length, versions: document.querySelectorAll('.strip .ver').length })).catch(() => null);
  await page.screenshot({ path: `${process.env.SHOTS ?? '/shots'}/cancel-failed.png` }).catch(() => {});
  console.log('FAIL  run completed  ' + String(e?.message ?? e).split('\n').slice(0, 3).join(' | ') + '  ' + JSON.stringify(seen));
}
await browser.close();
process.exit(ok ? 0 : 1);
