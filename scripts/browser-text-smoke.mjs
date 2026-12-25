// Real-time keyboard acceptance with an in-memory editor, not a real application.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRemoteServer } from '../server.js';

const moduleName = process.env.PLAYWRIGHT_MODULE;
const { chromium } = await import(moduleName ? pathToFileURL(path.resolve(moduleName)).href : 'playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}) });
const errors = [];
const commands = [];
const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const graphemes = (text) => Array.from(segmenter.segment(text), (part) => part.segment);
let documentText = [];
let caret = 0;
let failNextEdit = false;
let server;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label, timeout = 12_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await check()) return; } catch { /* Waiting for the ordered editor queue. */ }
    await pause(60);
  }
  throw new Error(`Timed out: ${label}; remote editor contains ${JSON.stringify(documentText.join(''))}`);
}
const expectText = (text, label) => until(() => documentText.join('') === text, label);
function insert(text) { const parts = graphemes(text.replace(/\r\n?/g, '\n')); documentText.splice(caret, 0, ...parts); caret += parts.length; }
async function clearPhone(page) {
  if (await page.locator('#clear-text-input').isEnabled()) {
    await page.locator('#clear-text-input').click();
  }
  assert.equal(await page.locator('#text-input').inputValue(), '');
}
async function compose(page, candidate, committed) {
  await page.locator('#text-input').focus();
  await page.locator('#text-input').evaluate((input, text) => {
    input.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
    input.value += text;
    input.dispatchEvent(new CompositionEvent('compositionupdate', { data: text, bubbles: true }));
    input.dispatchEvent(new InputEvent('input', { data: text, inputType: 'insertCompositionText', isComposing: true, bubbles: true }));
  }, candidate);
  await pause(160);
  const previous = documentText.join('');
  assert.ok(!previous.endsWith(candidate), 'unconfirmed IME candidates must never be sent');
  await page.locator('#text-input').evaluate((input, text) => {
    input.value = input.value.slice(0, -text.candidate.length) + text.committed;
    input.dispatchEvent(new CompositionEvent('compositionend', { data: text.committed, bubbles: true }));
    input.dispatchEvent(new InputEvent('input', { data: text.committed, inputType: 'insertText', isComposing: false, bubbles: true }));
  }, { candidate, committed });
  await expectText(previous + committed, 'committed Chinese text appears once');
  await pause(120);
  assert.equal(documentText.join(''), previous + committed, 'compositionend and the following input must not duplicate Chinese text');
}

try {
  const fixture = await browser.newPage({ viewport: { width: 640, height: 400 } });
  await fixture.setContent('<body style="margin:0;background:#dbead9;font:30px sans-serif;padding:60px">实时键盘测试</body>');
  const jpeg = await fixture.screenshot({ type: 'jpeg' });
  await fixture.close();
  server = createRemoteServer({
    addresses: new Set(['127.0.0.1']), screen: { width: 640, height: 400 },
    deviceName: '实时输入验收', pairCode: '654321', onPairRequest() {}, videoOptions: { available: false },
    bridge: { async send(action, data) {
      if (action === 'screen') return { data: jpeg.toString('base64') };
      if (action === 'cursor') return { data: { x: 0.5, y: 0.5, visible: true, leftDown: false, rightDown: false, shape: 'text' } };
      commands.push({ action, ...data });
      if (action === 'text-edit') {
        if (failNextEdit) { failNextEdit = false; throw new Error('Simulated input failure'); }
        caret = Math.max(0, caret - (data.moveBefore || 0));
        const deleted = Math.min(caret, data.deleteBefore || 0);
        documentText.splice(caret - deleted, deleted); caret -= deleted;
        insert(data.text || '');
        caret = Math.min(documentText.length, caret + (data.moveAfter || 0));
      } else if (action === 'text') insert(data.text);
      else if (action === 'key') {
        if (data.key === 'BACKSPACE' && caret) { documentText.splice(--caret, 1); }
        if (data.key === 'ENTER') insert('\n');
        if (data.key === 'TAB') insert('\t');
      }
      return { data: true };
    }, close() {} },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await until(() => page.locator('#pair-button').isEnabled(), 'service ready');
  await page.locator('#pair-code').fill('654321');
  await page.locator('#device-name').fill('实时键盘手机');
  await page.locator('#pair-button').click();
  await until(() => server.remoteState.pairRequests.size === 1, 'pending approval');
  server.remoteState.decide([...server.remoteState.pairRequests.keys()][0], 'approve');
  await until(() => page.locator('#text-input').isEnabled(), 'keyboard ready');
  assert.equal(await page.locator('#send-text').count(), 0, 'real-time input must not require a Send button');

  await page.locator('#text-input').pressSequentially('abc');
  await expectText('abc', 'typing appears without submit');
  await page.locator('#text-input').fill('abX');
  await expectText('abX', 'tail correction');
  await page.locator('#text-input').fill('a你好X');
  await expectText('a你好X', 'selection replacement preserves its suffix');
  assert.equal(caret, documentText.length, 'atomic edits restore the remote caret after the tracked text');
  await clearPhone(page);
  assert.equal(documentText.join(''), 'a你好X', 'clearing the phone input must not erase computer text');
  documentText = []; caret = 0;
  await compose(page, 'nihao', '你好');
  await compose(page, 'shijie', '世界');
  await page.locator('#text-input').press('Backspace');
  await expectText('你好世', 'mobile keyboard backspace');
  await page.locator('#text-input').fill('你好世🙂👩‍💻');
  await expectText('你好世🙂👩‍💻', 'emoji and joined sequences');
  await page.locator('#text-input').fill('你好世🙂');
  await expectText('你好世🙂', 'deleting an emoji does not send half a surrogate');
  await page.locator('#text-input').press('Enter');
  await expectText('你好世🙂\n', 'keyboard Enter is sent once');
  await page.locator('#text-input').fill('你好世🙂\n第二行\t文字');
  await expectText('你好世🙂\n第二行\t文字', 'multi-line paste');
  await page.locator('[data-key="BACKSPACE"]').click();
  await expectText('你好世🙂\n第二行\t文', 'shortcut backspace remains in sync');

  // A remote focus change discards the old phone edit context, so it cannot
  // backspace text from a different application when the user types again.
  await page.locator('#left-button').click();
  await clearPhone(page);
  documentText = graphemes('另一处：'); caret = documentText.length;
  await page.locator('#text-input').pressSequentially('OK');
  await expectText('另一处：OK', 'new target receives only newly typed text');

  await clearPhone(page);
  const failedText = '不应自动重发的文字';
  failNextEdit = true;
  const failureAt = commands.length;
  await page.locator('#text-input').fill(failedText);
  await until(() => commands.slice(failureAt).some((command) => command.action === 'text-edit'), 'simulated failure');
  await until(async () => (await page.locator('#text-input').inputValue()) === '', 'failed edit context is discarded');
  await until(() => page.locator('#text-input').isEnabled(), 'keyboard reconnects', 20_000);
  await pause(800);
  assert.equal(commands.slice(failureAt).filter((command) => command.action === 'text-edit' && command.text === failedText).length, 1, 'uncertain text must never be automatically resent');
  assert.equal(documentText.join(''), '另一处：OK');
  await clearPhone(page);
  await page.locator('#text-input').pressSequentially('!');
  await expectText('另一处：OK!', 'new input works after reconnection');

  await clearPhone(page);
  const deletionAt = commands.length;
  await page.locator('#text-input').evaluate((input) => {
    input.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
    input.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward', bubbles: true }));
  });
  await expectText('另一处：OK', 'empty phone input can delete existing computer text');
  assert.equal(commands.slice(deletionAt).filter((command) => command.action === 'text-edit' && command.deleteBefore === 1).length, 1, 'empty-field Backspace must delete only once');

  const interruptedAt = commands.length;
  await page.locator('#text-input').evaluate((input) => {
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    input.value = 'houxuan';
    input.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', isComposing: true, bubbles: true }));
  });
  await page.locator('#left-button').click();
  await page.locator('#text-input').evaluate((input) => {
    input.value = '候选';
    input.dispatchEvent(new CompositionEvent('compositionend', { data: '候选', bubbles: true }));
    input.dispatchEvent(new InputEvent('input', { data: '候选', inputType: 'insertText', bubbles: true }));
  });
  await until(() => commands.slice(interruptedAt).some((command) => command.action === 'click'), 'focus switch during IME');
  await pause(120);
  assert.equal(commands.slice(interruptedAt).filter((command) => command.action === 'text-edit').length, 0, 'a canceled composition must not type into a new remote target');
  assert.equal(await page.locator('#text-input').inputValue(), '');
  await page.locator('#text-input').pressSequentially('!');
  await expectText('另一处：OK!', 'fresh typing works after interrupted composition');

  await clearPhone(page);
  const pauseAt = commands.length;
  await page.locator('#text-input').evaluate((input) => {
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    input.value = 'unsent';
    input.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', isComposing: true, bubbles: true }));
  });
  await page.locator('#pause-button').click();
  await until(() => page.locator('#text-input').isDisabled(), 'pause disables composition field');
  // Some mobile keyboards cancel candidates without sending compositionend.
  await page.locator('#resume-button').click();
  await until(() => page.locator('#text-input').isEnabled(), 'resume after canceled IME');
  await page.locator('#text-input').pressSequentially('?');
  await expectText('另一处：OK!?', 'normal typing recovers even without compositionend');
  assert.equal(commands.slice(pauseAt).filter((command) => command.action === 'text-edit' && command.text === 'unsent').length, 0, 'paused candidates must never be committed');
  assert.deepEqual(errors, []);
  console.log('Passed: direct typing without Send, Chinese IME commit once and cancellation, correction/replacement, emoji, backspace including an empty phone field, Enter/multiline paste, focus-context reset and no replay after network/input failure.');
  await context.close();
} finally {
  await browser.close();
  await server?.shutdown();
}
