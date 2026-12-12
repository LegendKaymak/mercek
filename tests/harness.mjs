// The local harness page: the app fills the window and the test controls sit behind a gear.
import { chromium } from 'playwright';

const BASE = process.env.BASE ?? 'http://127.0.0.1:5299';
const SHOTS = process.env.SHOTS ?? '/shots';
const state = await (await fetch(`${BASE}/dev/state`)).json().catch(() => null);
if (!state?.mockOnly) {
  console.error('Refusing to run: the harness at ' + BASE + ' is not a mock-only test instance. Use tests/run.sh.');
  process.exit(2);
}
let failed = 0;
const check = (name, ok, extra = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};
const browser = await chromium.launch();
try {
  for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
    const page = await browser.newPage({ viewport });
    await page.goto(BASE + '/');
    const app = page.frameLocator('#frame');
    await app.locator('.credits').waitFor({ timeout: 15000 });
    const frame = await page.locator('#frame').boundingBox();
    check(`${name}: the app fills the window`, frame.y === 0 && frame.height === viewport.height, JSON.stringify(frame));
    check(`${name}: the controls start closed`, !(await page.locator('#bar').isVisible()));
    if (name === 'desktop') {
      // The gear follows the foot of the tool rail instead of floating at a fixed height.
      await page.waitForFunction(() => document.getElementById('gear').style.bottom !== '', null, { timeout: 5000 }).catch(() => {});
      const gear = await page.locator('#gear').boundingBox();
      const rail = await app.locator('.toolbar').boundingBox();
      check('desktop: the gear sits at the foot of the tool rail', Math.abs(rail.y + rail.height - (gear.y + gear.height) - 10) < 2, JSON.stringify({ gear, rail }));
    }
    await page.screenshot({ path: `${SHOTS}/harness-${name}.png` });
    await page.click('#gear');
    check(`${name}: the gear opens the controls`, await page.locator('#auth').isVisible());
    const bar = await page.locator('#bar').boundingBox();
    check(`${name}: the controls fit on screen`, bar.x >= 0 && bar.y >= 0 && bar.x + bar.width <= viewport.width && bar.y + bar.height <= viewport.height, JSON.stringify(bar));
    await page.screenshot({ path: `${SHOTS}/harness-${name}-open.png` });
    await page.keyboard.press('Escape');
    check(`${name}: Escape closes them`, !(await page.locator('#bar').isVisible()));
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(failed ? `${failed} failed` : 'harness page ok');
process.exit(failed ? 1 : 0);
