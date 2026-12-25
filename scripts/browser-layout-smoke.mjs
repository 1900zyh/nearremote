// Reproduce unplugging/disabling a secondary screen without restarting the app.
// The display layout, images and control bridge are synthetic.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRemoteServer } from '../server.js';

const moduleName = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(moduleName ? pathToFileURL(path.resolve(moduleName)).href : 'playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}) });
const contexts = [];
const errors = [];
const inputs = [];
const dual = { width: 3840, height: 1200, displays: [
  { index: 0, x: 0, y: 0, width: 1920, height: 1200, primary: true },
  { index: 1, x: 1920, y: 0, width: 1920, height: 1080, primary: false },
] };
const single = { width: 1920, height: 1200, displays: [dual.displays[0]] };
let layout = dual;
let server;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label, timeout = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await check()) return; } catch { /* Waiting for new topology and picture. */ }
    await pause(80);
  }
  throw new Error(`Timed out: ${label}`);
}
async function imageGeometry(page) {
  return page.locator('#screen-image').evaluate((image) => {
    const surface = document.getElementById('screen-surface');
    const surfaceRect = surface.getBoundingClientRect();
    const imageRect = image.getBoundingClientRect();
    return { naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight,
      width: imageRect.width, height: imageRect.height, left: imageRect.left, top: imageRect.top,
      surfaceWidth: surfaceRect.width, surfaceHeight: surfaceRect.height,
      clip: getComputedStyle(image).clipPath,
    };
  });
}

try {
  const picture = await browser.newPage();
  const makeImage = (width) => picture.evaluate((sourceWidth) => {
    const canvas = document.createElement('canvas'); canvas.width = sourceWidth; canvas.height = 1200;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#e6eddf'; ctx.fillRect(0, 0, sourceWidth, 1200);
    ctx.fillStyle = '#214e3a'; ctx.font = '48px sans-serif'; ctx.fillText('主屏完整桌面', 100, 150);
    for (const [x, y, color] of [[20, 20, '#d93333'], [1780, 20, '#177cda'], [20, 1060, '#efb51e'], [1780, 1060, '#248c3e']]) {
      ctx.fillStyle = color; ctx.fillRect(x, y, 120, 120);
    }
    if (sourceWidth > 1920) { ctx.fillStyle = '#c9dce8'; ctx.fillRect(1920, 0, 1920, 1080); }
    return canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
  }, width);
  const encodedDual = await makeImage(3840);
  const encodedSingle = await makeImage(1920);
  await picture.close();
  server = createRemoteServer({
    addresses: new Set(['127.0.0.1']), screen: dual, layoutProvider: async () => layout,
    videoOptions: { available: false }, deviceName: '显示器变化验收', pairCode: '654321', onPairRequest() {},
    bridge: { async send(action, data) {
      if (action === 'screen') return { data: layout.width === 1920 ? encodedSingle : encodedDual };
      if (action === 'cursor') return { data: { x: 0.2, y: 0.3, visible: true, leftDown: false, rightDown: false, shape: 'arrow' } };
      inputs.push({ action, ...data }); return { data: true };
    }, close() {} },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const pages = [];
  for (const device of ['iPad', 'iPhone']) {
    const tablet = device === 'iPad';
    const context = await browser.newContext({ viewport: tablet ? { width: 1194, height: 834 } : { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      userAgent: tablet ? 'Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1' : 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1' });
    contexts.push(context);
    const page = await context.newPage(); pages.push(page);
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(base);
    await until(() => page.locator('#pair-button').isEnabled(), 'service ready');
    await page.locator('#pair-code').fill('654321');
    await page.locator('#device-name').fill(`布局测试 ${device}`);
    await page.locator('#pair-button').click();
    await until(() => [...server.remoteState.pairRequests.values()].some((request) => request.status === 'pending'), 'device pairing');
    const request = [...server.remoteState.pairRequests.values()].find((item) => item.status === 'pending');
    server.remoteState.decide(request.requestId, 'approve');
    await until(() => page.locator('#screen-image').evaluate((image) => !image.hidden && image.naturalWidth === 3840), 'initial dual-screen picture');
    await page.locator('#display-select').selectOption(tablet ? 'display:0' : 'display:1');
  }
  await pages[0].locator('#zoom-in').click();
  assert.ok(parseInt(await pages[0].locator('#zoom-value').textContent(), 10) > 100);
  const initialRevision = (await fetch(base + '/api/status').then((response) => response.json())).layoutRevision;

  // Disabling the secondary screen changes the native picture to the complete
  // primary monitor. The old 3840-wide metadata must not crop this image in half.
  layout = single;
  for (const page of pages) {
    await page.bringToFront();
    await until(async () => {
      const geometry = await imageGeometry(page);
      const optionCount = await page.locator('#display-select option').count();
      return geometry.naturalWidth === 1920 && optionCount === 3 && geometry.width <= geometry.surfaceWidth + 2;
    }, 'single-monitor picture is not double-cropped');
    const geometry = await imageGeometry(page);
    assert.ok(Math.abs(geometry.width / geometry.height - 1.6) < 0.005, 'the entire primary display must keep its correct aspect ratio');
    assert.ok(geometry.clip === 'none' || geometry.clip === 'inset(0%)' || geometry.clip === 'inset(0px)', `the new primary display must not retain a 50% clip: ${geometry.clip}`);
    assert.equal((await page.locator('#zoom-value').textContent()).trim(), '100%', 'topology changes reset stale zoom/panning');
    const before = inputs.length;
    await page.locator('#screen-image').scrollIntoViewIfNeeded();
    const rect = await page.locator('#screen-image').boundingBox();
    await page.touchscreen.tap(rect.x + rect.width * 0.85, rect.y + rect.height * 0.6);
    await until(() => inputs.slice(before).some((input) => input.action === 'click'), 'right side of the complete primary desktop can be clicked');
    const click = inputs.slice(before).find((input) => input.action === 'click');
    assert.ok(Math.abs(click.x - 0.85) < 0.003 && Math.abs(click.y - 0.6) < 0.003, 'the old double-screen normalization must not survive');
  }
  assert.equal(await pages[1].locator('#display-select').inputValue(), 'auto', 'a removed selected monitor falls back to the available primary display');
  const after = await fetch(base + '/api/status').then((response) => response.json());
  assert.equal(after.screen.width, 1920);
  assert.ok(after.layoutRevision > initialRevision);
  assert.equal(server.remoteState.tokens.size, 2);

  // Reconnecting the display also updates the view without new approvals.
  layout = dual;
  for (const page of pages) {
    await page.bringToFront();
    await until(() => page.locator('#display-select option').count().then((count) => count === 4), 'reconnected display is discovered');
    await page.locator('#display-select').selectOption('display:0');
    await until(async () => {
      const geometry = await imageGeometry(page);
      return geometry.naturalWidth === 3840 && geometry.width > geometry.surfaceWidth * 1.5;
    }, 'dual-screen source crops only after the second screen returns');
  }
  assert.deepEqual(errors, []);
  console.log('Passed: iPhone and iPad update dual -> primary-only -> dual without restarting or re-pairing; complete primary picture, removed selection/zoom reset and right-side input coordinates remain correct.');
} finally {
  await Promise.all(contexts.map((context) => context.close()));
  await browser.close();
  await server?.shutdown();
}
