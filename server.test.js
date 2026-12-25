import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createRemoteServer, SCREEN_PROFILES } from './server.js';

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const dualScreenLayout = () => ({ width: 3840, height: 1200, displays: [
  { index: 0, x: 0, y: 0, width: 1920, height: 1200, primary: true },
  { index: 1, x: 1920, y: 0, width: 1920, height: 1080, primary: false },
] });
const singleScreenLayout = () => ({ width: 1920, height: 1200, displays: [
  { index: 0, x: 0, y: 0, width: 1920, height: 1200, primary: true },
] });

async function setup(t, options = {}) {
  const approvalInput = new PassThrough();
  const approvalOutput = new PassThrough();
  const calls = [];
  const bridge = {
    async send(action, data) {
      calls.push({ action, data });
      if (action === 'screen') return { data: Buffer.from('jpeg-test').toString('base64') };
      if (action === 'dimensions') return { data: { width: 1920, height: 1080 } };
      return { data: true };
    },
    close() {},
  };
  const server = createRemoteServer({
    bridge,
    addresses: new Set(['127.0.0.1']),
    pairCode: '654321',
    screen: { width: 1920, height: 1080 },
    approvalInput,
    approvalOutput,
    onPairRequest() {},
    ...options,
  });
  let base;
  for (;;) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    base = `http://127.0.0.1:${server.address().port}`;
    try { await fetch(`${base}/api/status`); break; }
    catch (error) {
      // Windows can assign an ephemeral port on the browser/Fetch blocked-port list.
      if (error.cause?.message !== 'bad port') throw error;
      await new Promise((resolve) => server.close(resolve));
    }
  }
  t.after(async () => {
    approvalInput.end();
    approvalOutput.end();
    await server.shutdown();
  });
  return { base, server, approvalInput, calls };
}

async function pair(base, server, approvalInput) {
  const response = await fetch(`${base}/api/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: '654321', name: '测试 iPhone' }),
  });
  assert.equal(response.status, 202);
  const { requestId } = await response.json();
  const request = server.remoteState.pairRequests.get(requestId);
  assert.equal(request.status, 'pending', 'pair request must wait for local approval');
  approvalInput.write(`approve ${request.approvalCode}\n`);
  for (let attempt = 0; attempt < 30; attempt++) {
    const status = await fetch(`${base}/api/pair/${requestId}`).then((result) => result.json());
    if (status.status === 'approved') return status.token;
    await wait();
  }
  throw new Error('local pairing approval was not observed');
}

async function requestPair(base, data = {}) {
  return fetch(`${base}/api/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: '654321', name: '测试 iPhone', ...data }),
  });
}

test('desktop topology refresh replaces stale dual-screen metadata and leaves approved devices intact', async (t) => {
  let current = dualScreenLayout();
  const configurations = [];
  const videoFactory = () => { throw new Error('No stream requested'); };
  videoFactory.available = false;
  videoFactory.initialize = async (configuration) => { configurations.push(configuration); };
  const { base, server, approvalInput } = await setup(t, {
    screen: current, layoutProvider: async () => current, layoutCacheMs: 0, layoutIntervalMs: 60_000, videoFactory,
  });
  const token = await pair(base, server, approvalInput);
  const before = await fetch(`${base}/api/status`).then((response) => response.json());
  assert.equal(before.layoutRevision, 1);
  current = singleScreenLayout();
  const after = await fetch(`${base}/api/status`).then((response) => response.json());
  assert.equal(after.layoutRevision, 2);
  assert.deepEqual(after.screen, current);
  assert.equal(server.remoteState.tokens.has(token), true, 'display changes must not revoke device authorization');
  assert.deepEqual(configurations.at(-1), { screen: current, displays: current.displays });
  const frame = await fetch(`${base}/api/screen.jpg?profile=native`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(frame.status, 200);
  assert.equal(frame.headers.get('x-desktop-width'), '1920');
  assert.equal(frame.headers.get('x-desktop-height'), '1200');
  assert.equal(frame.headers.get('x-layout-revision'), '2');
  assert.equal(frame.headers.get('x-frame-width'), '1920');
});

test('the layout watcher detects monitor removal without a new browser request and stops with the server', async (t) => {
  let current = dualScreenLayout();
  let reads = 0;
  const { server } = await setup(t, {
    screen: current, layoutProvider: async () => { reads++; return current; }, layoutCacheMs: 0, layoutIntervalMs: 20,
  });
  current = singleScreenLayout();
  for (let attempt = 0; attempt < 50 && server.remoteState.layoutRevision === 1; attempt++) await wait();
  assert.equal(server.remoteState.layoutRevision, 2);
  assert.deepEqual(server.remoteState.screen, current);
  await server.shutdown();
  const completed = reads;
  await wait(70);
  assert.equal(reads, completed, 'shutdown must cancel future native topology polling');
});

test('an old in-flight screenshot is discarded and recaptured after the monitor layout changes', async (t) => {
  let current = dualScreenLayout();
  let releaseOldCapture;
  let oldCaptureStarted = false;
  let captures = 0;
  const { base, server, approvalInput } = await setup(t, {
    screen: current, layoutProvider: async () => current, layoutCacheMs: 0, layoutIntervalMs: 60_000,
    bridge: { async send(action) {
      if (action !== 'screen') return { data: true };
      captures++;
      if (captures === 1) {
        oldCaptureStarted = true;
        await new Promise((resolve) => { releaseOldCapture = resolve; });
        return { data: Buffer.from('old dual desktop').toString('base64') };
      }
      return { data: Buffer.from('new complete primary desktop').toString('base64') };
    }, close() {} },
  });
  const token = await pair(base, server, approvalInput);
  const frameRequest = fetch(`${base}/api/screen.jpg?profile=native`, { headers: { authorization: `Bearer ${token}` } });
  for (let attempt = 0; attempt < 50 && !oldCaptureStarted; attempt++) await wait();
  assert.equal(oldCaptureStarted, true);
  current = singleScreenLayout();
  await server.refreshLayout(true);
  releaseOldCapture();
  const response = await frameRequest;
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'new complete primary desktop');
  assert.equal(response.headers.get('x-layout-revision'), '2');
  assert.equal(response.headers.get('x-desktop-width'), '1920');
  assert.equal(captures, 2);
});

test('layout reads are shared and cached while invalid or failed samples preserve the last valid desktop', async (t) => {
  let reads = 0;
  let current = dualScreenLayout();
  let fail = false;
  const { base, server } = await setup(t, {
    screen: current, layoutIntervalMs: 60_000,
    layoutProvider: async () => { reads++; await wait(20); if (fail) throw new Error('Temporary display transition'); return current; },
  });
  assert.equal(reads, 1, 'setup status must sample the layout once');
  const responses = await Promise.all(Array.from({ length: 8 }, () => fetch(`${base}/api/status`).then((response) => response.json())));
  assert.equal(reads, 1, 'frequent endpoint requests must not repeatedly query the native desktop');
  responses.forEach((response) => assert.deepEqual(response.screen, dualScreenLayout()));
  fail = true;
  await server.refreshLayout(true);
  assert.deepEqual(server.remoteState.screen, dualScreenLayout());
  fail = false;
  current = { ...singleScreenLayout(), width: 0 };
  await server.refreshLayout(true);
  assert.deepEqual(server.remoteState.screen, dualScreenLayout());
  assert.equal(server.remoteState.layoutRevision, 1);
});

test('input queued against an obsolete desktop is rejected instead of being replayed on the new monitor', async (t) => {
  let current = dualScreenLayout();
  let releaseFirstInput;
  let firstInputStarted = false;
  const commands = [];
  const { base, server, approvalInput } = await setup(t, {
    screen: current, layoutProvider: async () => current, layoutCacheMs: 0, layoutIntervalMs: 60_000,
    bridge: { async send(action, data) {
      commands.push({ action, ...data });
      if (!firstInputStarted) {
        firstInputStarted = true;
        await new Promise((resolve) => { releaseFirstInput = resolve; });
      }
      return { data: true };
    }, close() {} },
  });
  const token = await pair(base, server, approvalInput);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const input = (command) => fetch(`${base}/api/input`, { method: 'POST', headers, body: JSON.stringify(command) });
  const first = input({ action: 'key', key: 'TAB' });
  for (let attempt = 0; attempt < 50 && !firstInputStarted; attempt++) await wait();
  const queued = input({ action: 'pointer', x: 0.8, y: 0.5 });
  await wait(40);
  current = singleScreenLayout();
  await server.refreshLayout(true);
  releaseFirstInput();
  assert.equal((await first).status, 200);
  assert.equal((await queued).status, 409);
  assert.equal(commands.some((command) => command.action === 'pointer'), false);
});

test('cursor samples taken during a display transition are not cached in the new coordinate system', async (t) => {
  let current = dualScreenLayout();
  let releaseCursor;
  let entered = false;
  const { base, server, approvalInput } = await setup(t, {
    screen: current, layoutProvider: async () => current, layoutCacheMs: 0, layoutIntervalMs: 60_000,
    cursorBridge: { async send() { entered = true; await new Promise((resolve) => { releaseCursor = resolve; }); return { data: { x: 0.8, y: 0.5, visible: true, leftDown: false, rightDown: false, shape: 'arrow' } }; }, close() {} },
  });
  const token = await pair(base, server, approvalInput);
  const request = fetch(`${base}/api/cursor`, { headers: { authorization: `Bearer ${token}` } });
  for (let attempt = 0; attempt < 50 && !entered; attempt++) await wait();
  assert.equal(entered, true);
  current = singleScreenLayout();
  await server.refreshLayout(true);
  releaseCursor();
  const response = await request;
  assert.equal(response.status, 503);
  assert.ok(!Object.hasOwn(await response.json(), 'cursor'));
});

test('monitor layout changes stop obsolete video and update the replacement without restarting device approval', async (t) => {
  let current = dualScreenLayout();
  const sources = [];
  const videoFactory = ({ screen }) => {
    const source = { stdout: new PassThrough(), stopped: false, codec: 'avc1.42C02A', width: screen.width, height: screen.height,
      stop() { this.stopped = true; this.stdout.destroy(); } };
    sources.push(source);
    return source;
  };
  videoFactory.available = true;
  videoFactory.initialize = async () => {};
  const { base, server, approvalInput } = await setup(t, {
    screen: current, layoutProvider: async () => current, layoutCacheMs: 0, layoutIntervalMs: 60_000, videoFactory,
  });
  const token = await pair(base, server, approvalInput);
  const headers = { authorization: `Bearer ${token}` };
  const first = await fetch(`${base}/api/video.mp4?profile=native&fps=90`, { headers });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-layout-revision'), '1');
  current = singleScreenLayout();
  await server.refreshLayout(true);
  assert.equal(sources[0].stopped, true);
  await first.body.cancel().catch(() => {});
  const second = await fetch(`${base}/api/video.mp4?profile=native&fps=90`, { headers });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-video-width'), '1920');
  assert.equal(second.headers.get('x-desktop-width'), '1920');
  assert.equal(second.headers.get('x-layout-revision'), '2');
  assert.equal(server.remoteState.tokens.size, 1);
  await second.body.cancel();
});

async function approvePair(base, server, data = {}) {
  const response = await requestPair(base, data);
  assert.equal(response.status, 202);
  const { requestId } = await response.json();
  assert.equal(server.remoteState.decide(requestId, 'approve'), true);
  const status = await fetch(`${base}/api/pair/${requestId}`).then((result) => result.json());
  assert.equal(status.status, 'approved');
  return { requestId, token: status.token };
}

async function trustStore(t) {
  const prefix = path.join(os.tmpdir(), 'nearremote-trust-test-');
  const directory = await fs.mkdtemp(prefix);
  assert.ok(path.resolve(directory).startsWith(path.resolve(prefix)), 'test data must stay inside its private temporary directory');
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'trusted-devices.json');
}

async function hostHeaders(base) {
  const html = await fetch(`${base}/host`).then((response) => response.text());
  return { 'x-host-token': /name="host-token"\s+content="([^"]+)"/.exec(html)[1], 'content-type': 'application/json' };
}

async function hostState(base) {
  return fetch(`${base}/api/host/state`, { headers: await hostHeaders(base) }).then((response) => response.json());
}

const lanAddress = (address) => ({ address, family: 'IPv4', internal: false });

function statusForHost(base, address) {
  const target = new URL('/api/status', base);
  return new Promise((resolve, reject) => {
    const request = http.get(target, { headers: { host: `${address}:${target.port}` } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.once('error', reject);
  });
}

test('host lists unique private IPv4 addresses in adapter priority order without publishing adapter names', async (t) => {
  const { base } = await setup(t, {
    addresses: undefined,
    networkInterfaces: () => ({
      'vEthernet (Default Switch)': [lanAddress('172.20.0.1')],
      'VMware Network Adapter VMnet8': [lanAddress('192.168.88.1'), lanAddress('192.168.0.2')],
      WSL: [lanAddress('172.17.0.1')],
      'USB Adapter': [lanAddress('10.0.0.3')],
      '以太网 2': [lanAddress('192.168.0.4')],
      'Wi-Fi': [lanAddress('192.168.0.2'), lanAddress('192.168.0.2')],
      WLAN: [lanAddress('10.0.0.5')],
      Ignored: [lanAddress('169.254.1.2'), lanAddress('203.0.113.1'), lanAddress('127.0.0.1'),
        { ...lanAddress('10.0.0.9'), internal: true }, { family: 'IPv6', address: '::1' }],
    }),
  });
  const state = await hostState(base);
  const url = (address) => `http://${address}:${new URL(base).port}`;
  assert.deepEqual(state.interfaces, [
    { name: 'Wi-Fi', kind: 'wifi', url: url('192.168.0.2') },
    { name: 'WLAN', kind: 'wifi', url: url('10.0.0.5') },
    { name: '以太网 2', kind: 'ethernet', url: url('192.168.0.4') },
    { name: 'USB Adapter', kind: 'other', url: url('10.0.0.3') },
    { name: 'vEthernet (Default Switch)', kind: 'virtual', url: url('172.20.0.1') },
    { name: 'VMware Network Adapter VMnet8', kind: 'virtual', url: url('192.168.88.1') },
    { name: 'WSL', kind: 'virtual', url: url('172.17.0.1') },
  ]);
  assert.deepEqual(state.urls, state.interfaces.map((item) => item.url));
  const status = await fetch(`${base}/api/status`).then((response) => response.json());
  assert.deepEqual(status.urls, state.urls);
  assert.equal(Object.hasOwn(status, 'interfaces'), false);
});

test('a network switch updates advertised addresses and accepted hosts together, including disconnect and recovery', async (t) => {
  let current = { WLAN: [lanAddress('192.168.1.10')] };
  const { base } = await setup(t, {
    addresses: undefined, networkCacheMs: 0,
    networkInterfaces: () => {
      if (current === null) throw new Error('Adapter enumeration temporarily unavailable');
      return current;
    },
  });
  const port = new URL(base).port;
  assert.equal(await statusForHost(base, '192.168.1.10'), 200);
  current = { Ethernet: [lanAddress('10.2.1.15')] };
  assert.deepEqual((await hostState(base)).urls, [`http://10.2.1.15:${port}`]);
  assert.equal(await statusForHost(base, '192.168.1.10'), 421);
  assert.equal(await statusForHost(base, '10.2.1.15'), 200);
  current = {};
  assert.deepEqual((await hostState(base)).interfaces, []);
  assert.equal(await statusForHost(base, '10.2.1.15'), 421);
  current = null;
  assert.deepEqual((await hostState(base)).urls, []);
  assert.equal(await statusForHost(base, 'localhost'), 200);
  current = { '无线局域网': [lanAddress('192.168.3.12')] };
  assert.equal(await statusForHost(base, '192.168.3.12'), 200);
  assert.deepEqual((await hostState(base)).interfaces, [
    { name: '无线局域网', kind: 'wifi', url: `http://192.168.3.12:${port}` },
  ]);
});

test('high-frequency requests share the network snapshot and preserve explicit host restrictions', async (t) => {
  let reads = 0;
  const { base, server } = await setup(t, {
    networkCacheMs: 60_000,
    networkInterfaces: () => { reads++; return { WiFi: [lanAddress('192.168.42.1')] }; },
    cursorBridge: { async send() { return { data: cursorState() }; } },
  });
  const { token } = await approvePair(base, server);
  const headers = { authorization: `Bearer ${token}` };
  const responses = await Promise.all(['/api/cursor', '/api/screen.jpg', '/api/status', '/api/cursor'].map(
    (path) => fetch(base + path, { headers }),
  ));
  for (const response of responses) {
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  assert.equal(await statusForHost(base, '192.168.42.1'), 421, 'explicit addresses must stay authoritative');
  assert.equal(reads, 1);
});

const cursorState = (overrides = {}) => ({ x: 0.25, y: 0.75, visible: true, leftDown: false, rightDown: false, shape: 'arrow', ...overrides });

test('viewing follows successful JPEG transfers per device and expires despite status and cursor polling', async (t) => {
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  let captureAvailable = false;
  const { base, server } = await setup(t, {
    captureBridge: { async send() {
      if (!captureAvailable) throw new Error('No frame');
      return { data: Buffer.from('jpeg-test').toString('base64') };
    } },
    cursorBridge: { async send() { return { data: cursorState() }; } },
  });
  const { token } = await approvePair(base, server, { name: 'Viewing phone' });
  await approvePair(base, server, { name: 'Idle tablet' });
  const headers = { authorization: `Bearer ${token}` };
  const viewers = async () => (await hostState(base)).sessions.map((session) => session.viewing);
  assert.deepEqual(await viewers(), [false, false], 'approval alone does not send a frame');
  assert.equal((await fetch(base + '/api/screen.jpg', { headers })).status, 500);
  assert.deepEqual(await viewers(), [false, false]);
  captureAvailable = true;
  const image = await fetch(base + '/api/screen.jpg', { headers });
  assert.equal(await image.text(), 'jpeg-test');
  assert.deepEqual(await viewers(), [true, false]);
  await fetch(base + '/api/release', { method: 'POST', headers });
  now += 3001;
  assert.equal((await fetch(base + '/api/status')).status, 200);
  assert.equal((await fetch(base + '/api/cursor', { headers })).status, 200);
  assert.deepEqual(await viewers(), [false, false]);
  assert.equal((await hostState(base)).sessions[0].connected, true, 'the authorization stays active while idle');
});

test('viewing requires video payload bytes and expires on a stalled or ended H.264 stream', async (t) => {
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const stdout = new PassThrough();
  const { base, server } = await setup(t, { videoFactory: () => ({ stdout, stop() { stdout.destroy(); } }) });
  const { token } = await approvePair(base, server);
  const headers = { authorization: `Bearer ${token}` };
  const viewing = async () => (await hostState(base)).sessions[0].viewing;
  const response = await fetch(base + '/api/video.mp4', { headers });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  assert.equal(await viewing(), false, 'response headers are not a picture');
  stdout.write(Buffer.from('fragment'));
  assert.equal((await reader.read()).value.length, 8);
  assert.equal(await viewing(), true);
  now += 3001;
  assert.equal(await viewing(), false, 'an open stream can stall');
  stdout.write(Buffer.from('next'));
  assert.equal((await reader.read()).value.length, 4);
  assert.equal(await viewing(), true);
  stdout.end();
  assert.equal((await reader.read()).done, true);
  now += 3001;
  assert.equal(await viewing(), false);
});

test('real cursor state is available only to approved bearer sessions and stays out of public status', async (t) => {
  let samples = 0;
  const value = cursorState({ shape: 'text', leftDown: true });
  const { base, server } = await setup(t, { cursorBridge: { async send(action) { assert.equal(action, 'cursor'); samples++; return { data: { ...value, hCursor: 'private-native-handle' } }; }, close() {} } });
  assert.equal((await fetch(`${base}/api/cursor`)).status, 401);
  assert.equal((await fetch(`${base}/api/cursor?token=pretend-token`)).status, 401);
  assert.equal(samples, 0, 'unapproved devices must not cause a native cursor read');
  const { token } = await approvePair(base, server);
  assert.equal((await fetch(`${base}/api/cursor?token=${token}`)).status, 401, 'URL credentials must not authorize cursor state');
  const response = await fetch(`${base}/api/cursor`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.cursor, value, 'cursor responses contain only normalized position, visibility, shape and button state');
  assert.ok(Number.isSafeInteger(result.sampledAt) && Math.abs(Date.now() - result.sampledAt) < 5000);
  assert.equal(samples, 1);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const publicStatus = await fetch(`${base}/api/status`).then((item) => item.text());
  assert.ok(!publicStatus.includes('leftDown') && !publicStatus.includes('private-native-handle'));
});

test('simultaneous cursor readers share one native sample instead of accumulating polling work', async (t) => {
  let samples = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { base, server } = await setup(t, { cursorBridge: { async send() { samples++; if (samples === 1) await gate; return { data: cursorState({ x: samples === 1 ? 0.25 : 0.8 }) }; }, close() {} } });
  const { token } = await approvePair(base, server);
  const headers = { authorization: `Bearer ${token}` };
  const pending = Promise.all(Array.from({ length: 4 }, () => fetch(`${base}/api/cursor`, { headers })));
  for (let attempt = 0; attempt < 50 && samples === 0; attempt++) await wait(5);
  await wait(15);
  assert.equal(samples, 1);
  release();
  const responses = await pending;
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal((await response.json()).cursor.x, 0.25);
  }
  assert.equal(samples, 1);
  await wait(35);
  const next = await fetch(`${base}/api/cursor`, { headers }).then((response) => response.json());
  assert.equal(next.cursor.x, 0.8, 'movement becomes visible after the short shared-sample lifetime');
  assert.equal(samples, 2);
});

test('revoking a session while a cursor read is pending prevents the sampled state from being returned', async (t) => {
  let entered = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { base, server } = await setup(t, { cursorBridge: { async send() { entered = true; await gate; return { data: cursorState() }; }, close() {} } });
  const { token } = await approvePair(base, server);
  const pending = fetch(`${base}/api/cursor`, { headers: { authorization: `Bearer ${token}` } });
  for (let attempt = 0; attempt < 50 && !entered; attempt++) await wait(5);
  assert.equal(entered, true);
  await server.remoteState.revokeToken(token);
  release();
  const response = await pending;
  assert.equal(response.status, 401);
  assert.ok(!Object.hasOwn(await response.json(), 'cursor'));
});

test('malformed or unavailable native cursor samples fail safely without disabling input', async (t) => {
  let value;
  const { base, server, calls } = await setup(t, { cursorBridge: { async send() { if (value instanceof Error) throw value; return { data: value }; }, close() {} } });
  const { token } = await approvePair(base, server);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  for (value of [true, null, cursorState({ x: NaN }), cursorState({ y: 1.01 }), cursorState({ visible: 1 }), cursorState({ shape: 'untrusted-shape' }), new Error('private native exception')]) {
    const response = await fetch(`${base}/api/cursor`, { headers });
    assert.equal(response.status, 503);
    assert.ok(!(await response.text()).includes('private native exception'));
  }
  value = cursorState({ visible: false, shape: 'hand', rightDown: true });
  const response = await fetch(`${base}/api/cursor`, { headers }).then((result) => result.json());
  assert.deepEqual(response.cursor, value);
  const input = await fetch(`${base}/api/input`, { method: 'POST', headers, body: JSON.stringify({ action: 'key', key: 'ENTER' }) });
  assert.equal(input.status, 200);
  assert.equal(calls.at(-1).action, 'key');
});

test('cursor polling is rate-limited per authorization and closes a dedicated bridge once', async (t) => {
  let closed = 0;
  const shared = { async send() { return { data: cursorState() }; }, close() { closed++; } };
  const { base, server } = await setup(t, { cursorBridge: shared, captureBridge: shared });
  const { token } = await approvePair(base, server);
  const statuses = await Promise.all(Array.from({ length: 50 }, () => fetch(`${base}/api/cursor`, { headers: { authorization: `Bearer ${token}` } }).then((response) => response.status)));
  assert.equal(statuses.filter((status) => status === 200).length, 45);
  assert.equal(statuses.filter((status) => status === 429).length, 5);
  await server.shutdown();
  await server.shutdown();
  assert.equal(closed, 1, 'a cursor bridge also used for screenshots must not be closed twice');
});

test('pairing requires the short code and explicit local approval before controller access', async (t) => {
  const { base, server, approvalInput } = await setup(t);
  const unauthorized = await fetch(`${base}/api/screen.jpg`);
  assert.equal(unauthorized.status, 401);

  const wrongCode = await fetch(`${base}/api/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: '000000', name: '陌生设备' }),
  });
  assert.equal(wrongCode.status, 401);

  const token = await pair(base, server, approvalInput);
  assert.equal(typeof token, 'string');
  assert.ok(token.length >= 40);

  const screen = await fetch(`${base}/api/screen.jpg`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(screen.status, 200);
  assert.equal(screen.headers.get('content-type'), 'image/jpeg');
  assert.equal(await screen.text(), 'jpeg-test');

  const disconnect = await fetch(`${base}/api/disconnect`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(disconnect.status, 200);
  const revoked = await fetch(`${base}/api/screen.jpg`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(revoked.status, 401);
});

test('remote input is authenticated and strictly validates target coordinates and key names', async (t) => {
  const { base, server, approvalInput, calls } = await setup(t);
  const token = await pair(base, server, approvalInput);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const pointer = await fetch(`${base}/api/input`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'pointer', x: 0.5, y: 1 }),
  });
  assert.equal(pointer.status, 200);
  assert.equal(calls.at(-1).action, 'pointer');

  const outOfBounds = await fetch(`${base}/api/input`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'pointer', x: 1.01, y: 0.5 }),
  });
  assert.equal(outOfBounds.status, 400);

  const unsupportedKey = await fetch(`${base}/api/input`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'key', key: 'CTRL_ALT_DELETE' }),
  });
  assert.equal(unsupportedKey.status, 400);

  const tooMuchText = await fetch(`${base}/api/input`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'text', text: 'x'.repeat(2001) }),
  });
  assert.equal(tooMuchText.status, 400);
  assert.equal(calls.filter((call) => call.action === 'pointer').length, 1, 'invalid instructions must not reach the native bridge');
});

test('live text edits require approval and validate editing work, Unicode and control characters', async (t) => {
  const { base, server, approvalInput, calls } = await setup(t);
  const post = (body, token) => fetch(`${base}/api/input`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal((await post({ action: 'text-edit', text: '未授权输入' })).status, 401);
  assert.equal(calls.length, 0, 'unapproved text must never reach the Windows bridge');
  const token = await pair(base, server, approvalInput);
  const invalidEdits = [
    { moveBefore: -1 }, { moveBefore: 2001 }, { moveBefore: 0.5 }, { moveBefore: '1' }, { moveBefore: null },
    { deleteBefore: -1 }, { deleteBefore: 2001 }, { deleteBefore: false },
    { moveAfter: -1 }, { moveAfter: 2001 }, { moveAfter: [] },
    { moveBefore: 2000, deleteBefore: 2000, moveAfter: 1 },
    { text: null }, { text: 12 }, { text: 'x'.repeat(2001) },
    { text: '\u0000' }, { text: '\u0008' }, { text: '\u000B' }, { text: '\u001B' }, { text: '\u007F' },
    { text: '\uD83D' }, { text: '\uDE42' }, { text: '\uD83D' + 'x' },
  ];
  for (const edit of invalidEdits) {
    assert.equal((await post({ action: 'text-edit', text: '有效文字', ...edit }, token)).status, 400, JSON.stringify(edit));
  }
  assert.equal(calls.length, 0, 'invalid editing packets must not send partial keyboard input');
  const valid = await post({ action: 'text-edit', text: '你好🙂\r\n新行\tTab', ignored: 'not forwarded' }, token);
  assert.equal(valid.status, 200);
  assert.deepEqual(calls.at(-1), { action: 'text-edit', data: {
    action: 'text-edit', moveBefore: 0, deleteBefore: 0, text: '你好🙂\r\n新行\tTab', moveAfter: 0,
  } });
  assert.equal((await post({ action: 'text-edit', text: '汉'.repeat(2000) }, token)).status, 200, 'the existing JSON limit supports 2000 Chinese UTF-16 units');
  assert.equal((await post({ action: 'text-edit', moveBefore: 2000, deleteBefore: 2000, moveAfter: 0, text: '' }, token)).status, 200);
});

test('live Unicode insertion, middle replacement and deletion arrive as complete ordered native edits', async (t) => {
  const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  const split = (text) => Array.from(segmenter.segment(text), (item) => item.segment);
  let document = [];
  let caret = 0;
  const nativeActions = [];
  const { base, server, approvalInput } = await setup(t, {
    bridge: { async send(action, data) {
      nativeActions.push({ action, ...data });
      if (action === 'text-edit') {
        caret = Math.max(0, caret - data.moveBefore);
        const removed = Math.min(caret, data.deleteBefore);
        document.splice(caret - removed, removed);
        caret -= removed;
        const inserted = split(data.text.replace(/\r\n?/g, '\n'));
        document.splice(caret, 0, ...inserted);
        caret += inserted.length;
        caret = Math.min(document.length, caret + data.moveAfter);
      }
      return { data: true };
    }, close() {} },
  });
  const token = await pair(base, server, approvalInput);
  const edit = async (value) => {
    const response = await fetch(`${base}/api/input`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'text-edit', ...value }),
    });
    assert.equal(response.status, 200);
  };
  await edit({ text: '甲🙂乙' });
  assert.equal(document.join(''), '甲🙂乙');
  await edit({ moveBefore: 1, deleteBefore: 1, text: '中文', moveAfter: 1 });
  assert.equal(document.join(''), '甲中文乙');
  assert.equal(caret, document.length, 'replacement must restore the remote caret past the preserved suffix');
  await edit({ deleteBefore: 1, text: '' });
  await edit({ text: '\r\n新行\t✅' });
  assert.equal(document.join(''), '甲中文\n新行\t✅');
  assert.deepEqual(nativeActions.map((packet) => packet.action), ['text-edit', 'text-edit', 'text-edit', 'text-edit'], 'each edit crosses the native boundary once instead of splitting into interleavable key requests');
});

test('a live text edit cannot be interleaved by another queued keyboard command', async (t) => {
  let entered;
  const firstEntered = new Promise((resolve) => { entered = resolve; });
  let release;
  const firstReleased = new Promise((resolve) => { release = resolve; });
  const nativeActions = [];
  const { base, server, approvalInput } = await setup(t, {
    bridge: { async send(action, data) {
      nativeActions.push({ action, ...data });
      if (action === 'text-edit') { entered(); await firstReleased; }
      return { data: true };
    }, close() {} },
  });
  const token = await pair(base, server, approvalInput);
  const post = (body) => fetch(`${base}/api/input`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const editing = post({ action: 'text-edit', moveBefore: 2, deleteBefore: 1, text: '替换', moveAfter: 2 });
  await firstEntered;
  const key = post({ action: 'key', key: 'ENTER' });
  await wait(30);
  assert.deepEqual(nativeActions.map((packet) => packet.action), ['text-edit']);
  release();
  assert.equal((await editing).status, 200);
  assert.equal((await key).status, 200);
  assert.deepEqual(nativeActions.map((packet) => packet.action), ['text-edit', 'key']);
});

test('disconnect releases a held mouse button so a lost iPhone cannot leave a drag active', async (t) => {
  const { base, server, approvalInput, calls } = await setup(t);
  const token = await pair(base, server, approvalInput);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const held = await fetch(`${base}/api/input`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'button', button: 'left', down: true }),
  });
  assert.equal(held.status, 200);

  const disconnect = await fetch(`${base}/api/disconnect`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(disconnect.status, 200);
  assert.deepEqual(calls.filter((call) => call.action === 'button').map((call) => call.data.down), [true, false]);
  assert.equal(server.remoteState.tokens.has(token), false);
});

test('LAN host and same-origin boundary reject foreign hosts, web origins, and non-LAN clients', async (t) => {
  const { base } = await setup(t);
  const badHost = await new Promise((resolve, reject) => {
    const request = http.request(new URL('/api/status', base), { headers: { host: 'attacker.invalid' } }, resolve);
    request.once('error', reject);
    request.end();
  });
  assert.equal(badHost.statusCode, 421);

  const badOrigin = await fetch(`${base}/api/pair`, {
    method: 'POST', headers: { origin: 'http://attacker.invalid', 'content-type': 'application/json' },
    body: JSON.stringify({ code: '654321', name: '测试设备' }),
  });
  assert.equal(badOrigin.status, 403);

  assert.equal(await fetch(`${base}/api/status`).then((response) => response.status), 200);
});

test('local host panel is protected and approval state never exposes controller tokens', async (t) => {
  const { base } = await setup(t);
  const panel = await fetch(`${base}/host`);
  assert.equal(panel.status, 200);
  const html = await panel.text();
  const hostToken = /name="host-token"\s+content="([^"]+)"/.exec(html)?.[1];
  assert.ok(hostToken && hostToken !== '__HOST_TOKEN__');
  assert.equal(panel.headers.get('cache-control'), 'no-store');
  assert.ok(panel.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
  assert.equal(await fetch(`${base}/api/host/state`).then((response) => response.status), 403);
  assert.equal(await fetch(`${base}/api/host/state`, { headers: { 'x-host-token': 'invalid' } }).then((response) => response.status), 403);
  const hostHeaders = { 'x-host-token': hostToken, 'content-type': 'application/json' };

  const started = await fetch(`${base}/api/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: '654321', name: '<script>手机</script>' }),
  }).then((response) => response.json());
  const pending = await fetch(`${base}/api/pair/${started.requestId}`).then((response) => response.json());
  assert.deepEqual(pending, { status: 'pending' });
  assert.equal(await fetch(`${base}/api/host/decision`, {
    method: 'POST', headers: hostHeaders, body: JSON.stringify({ requestId: started.requestId, decision: 'approve' }),
  }).then((response) => response.status), 200);
  const approved = await fetch(`${base}/api/pair/${started.requestId}`).then((response) => response.json());
  assert.equal(approved.status, 'approved');
  assert.ok(approved.token.length >= 40);
  const state = await fetch(`${base}/api/host/state`, { headers: hostHeaders }).then((response) => response.json());
  assert.equal(state.sessions.length, 1);
  assert.equal(state.requests.length, 1);
  assert.ok(!JSON.stringify(state).includes(approved.token), 'host state uses session ids, never bearer tokens');
  assert.ok(!JSON.stringify(state).includes(hostToken), 'host token must stay out of API data');
  const publicState = await fetch(`${base}/api/status`).then((response) => response.json());
  assert.ok(!JSON.stringify(publicState).includes('654321'), 'pairing code stays local');
  assert.ok(!JSON.stringify(publicState).includes(approved.token));
  assert.equal(await fetch(`${base}/api/host/revoke`, {
    method: 'POST', headers: hostHeaders, body: JSON.stringify({ tokenId: state.sessions[0].id }),
  }).then((response) => response.status), 200);
  assert.deepEqual(await fetch(`${base}/api/pair/${started.requestId}`).then((response) => response.json()), { status: 'expired' }, 'revoked sessions cannot recover their bearer token from pairing polls');
  assert.equal(await fetch(`${base}/api/screen.jpg`, { headers: { authorization: `Bearer ${approved.token}` } }).then((response) => response.status), 401);
  const refresh = await fetch(`${base}/api/host/code`, { method: 'POST', headers: hostHeaders, body: '{}' }).then((response) => response.json());
  assert.match(refresh.code, /^\d{6}$/);
  assert.ok(Date.parse(refresh.codeExpiresAt) > Date.now());
  assert.equal(await fetch(`${base}/api/host/code`, {
    method: 'POST', headers: { 'x-host-token': hostToken, 'content-type': 'text/plain' }, body: '{}',
  }).then((response) => response.status), 415);
  assert.equal(await fetch(`${base}/api/host/state`, {
    headers: { 'x-host-token': hostToken, origin: 'http://foreign.invalid' },
  }).then((response) => response.status), 403);
});

test('web resource allowlist serves controller files but hides host page from remote clients', async (t) => {
  const { base } = await setup(t);
  const hostAssets = ['/host', '/host.js', '/host-qr.js', '/host.css'];
  for (const url of ['/', '/app.js', '/styles.css', '/theme.css', '/theme.js', '/alpine-night.jpg', '/favicon.svg', ...hostAssets]) {
    const response = await fetch(`${base}${url}`);
    assert.equal(response.status, 200, url);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  for (const url of ['/server.js', '/windows-control.ps1', '/package.json', '/host.html', '/.env']) {
    assert.equal(await fetch(`${base}${url}`).then((response) => response.status), 404, url);
  }
  for (const url of hostAssets) {
    const notLocal = await new Promise((resolve, reject) => {
      const request = http.get(new URL(url, base), { localAddress: '127.0.0.2' }, resolve);
      request.once('error', reject);
    });
    assert.equal(notLocal.statusCode, 403, url);
    notLocal.resume();
  }
});

test('release clears held buttons and keeps the paired session valid', async (t) => {
  const { base, server, approvalInput, calls } = await setup(t);
  const token = await pair(base, server, approvalInput);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  await fetch(`${base}/api/input`, { method: 'POST', headers, body: JSON.stringify({ action: 'button', button: 'left', down: true }) });
  assert.equal(await fetch(`${base}/api/release`, { method: 'POST', headers }).then((response) => response.status), 200);
  assert.equal(server.remoteState.tokens.has(token), true);
  assert.deepEqual(calls.filter((call) => call.action === 'button').map((call) => call.data.down), [true, false]);
  assert.equal(await fetch(`${base}/api/screen.jpg`, { headers }).then((response) => response.status), 200);
});

test('simultaneous screen requests share one native capture', async (t) => {
  let captures = 0;
  const { base, server, approvalInput } = await setup(t, {
    bridge: {
      async send(action) {
        if (action === 'screen') {
          captures++;
          await wait(30);
          return { data: Buffer.from('shared-jpeg').toString('base64') };
        }
        return { data: true };
      }, close() {},
    },
  });
  const token = await pair(base, server, approvalInput);
  const responses = await Promise.all(Array.from({ length: 4 }, () => fetch(`${base}/api/screen.jpg`, { headers: { authorization: `Bearer ${token}` } })));
  for (const response of responses) assert.equal(response.status, 200);
  assert.equal(captures, 1);
});

test('screen profiles select higher quality capture parameters and report actual bounded dimensions', async (t) => {
  const { base, server, calls } = await setup(t, { screen: { width: 3840, height: 1200 } });
  const authorization = await approvePair(base, server);
  const headers = { authorization: `Bearer ${authorization.token}` };
  const status = await fetch(`${base}/api/status`).then((response) => response.json());
  assert.deepEqual(status.screenProfiles.map((profile) => profile.id), ['balanced', 'sharp', 'native']);
  assert.equal(status.screenProfiles[0].quality, 88);
  for (const [id, profile] of Object.entries(SCREEN_PROFILES)) {
    const response = await fetch(`${base}/api/screen.jpg${id === 'balanced' ? '' : `?profile=${id}`}`, { headers });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'jpeg-test');
    assert.equal(response.headers.get('x-frame-profile'), id);
    assert.equal(Number(response.headers.get('x-frame-quality')), profile.quality);
    assert.equal(Number(response.headers.get('x-frame-width')), profile.maxWidth);
    assert.equal(Number(response.headers.get('x-frame-height')), profile.maxWidth * 1200 / 3840);
    assert.ok(Number.isFinite(Number(response.headers.get('x-capture-ms'))));
    assert.deepEqual(calls.filter((call) => call.action === 'screen').at(-1).data, {
      maxWidth: profile.maxWidth, maxHeight: profile.maxHeight, quality: profile.quality,
    });
  }
});

test('unknown and duplicate profiles are rejected before native capture and valid profiles require authorization', async (t) => {
  const { base, server, calls } = await setup(t);
  const authorization = await approvePair(base, server);
  const headers = { authorization: `Bearer ${authorization.token}` };
  for (const query of ['profile=', 'profile=unknown', 'profile=__proto__', 'profile=balanced&profile=sharp', 'profile=native&profile=native']) {
    assert.equal(await fetch(`${base}/api/screen.jpg?${query}`, { headers }).then((response) => response.status), 400, query);
  }
  assert.equal(await fetch(`${base}/api/screen.jpg?profile=native`).then((response) => response.status), 401);
  assert.equal(calls.filter((call) => call.action === 'screen').length, 0);
});

test('different profiles use independent frame caches and a bounded fair capture queue', async (t) => {
  const captureProfiles = [];
  let active = 0;
  let maximumActive = 0;
  const { base, server } = await setup(t, {
    captureBridge: {
      async send(action, options) {
        assert.equal(action, 'screen');
        captureProfiles.push(options.quality);
        active++;
        maximumActive = Math.max(maximumActive, active);
        await wait(25);
        active--;
        return { data: Buffer.from(`quality-${options.quality}`).toString('base64') };
      }, close() {},
    },
  });
  const authorization = await approvePair(base, server);
  const headers = { authorization: `Bearer ${authorization.token}` };
  const requested = ['balanced', 'native', 'sharp', 'native', 'balanced', 'sharp'];
  const responses = await Promise.all(requested.map((id) => fetch(`${base}/api/screen.jpg?profile=${id}`, { headers })));
  for (let index = 0; index < responses.length; index++) {
    assert.equal(responses[index].status, 200);
    assert.equal(await responses[index].text(), `quality-${SCREEN_PROFILES[requested[index]].quality}`);
  }
  assert.equal(maximumActive, 1, 'profile switching must not flood the native capture process');
  assert.equal(captureProfiles.length, 3, 'each queued profile captures once and shares concurrent callers');
});

test('screen refresh above the old five-request cap remains available while excessive bursts are limited', async (t) => {
  const { base, server } = await setup(t);
  const authorization = await approvePair(base, server);
  const headers = { authorization: `Bearer ${authorization.token}` };
  const initial = await Promise.all(Array.from({ length: 20 }, () => fetch(`${base}/api/screen.jpg?profile=balanced`, { headers })));
  for (const response of initial) { assert.equal(response.status, 200); await response.arrayBuffer(); }
  const excessive = await Promise.all(Array.from({ length: 40 }, () => fetch(`${base}/api/screen.jpg?profile=balanced`, { headers })));
  assert.ok(excessive.some((response) => response.status === 429), 'the higher cap still bounds abusive bursts');
  for (const response of excessive) await response.arrayBuffer();
});

test('high-resolution frames larger than the old cap are accepted but frames above twelve MiB are rejected', async (t) => {
  let bytes = Buffer.alloc(5 * 1024 * 1024, 0x54);
  const { base, server } = await setup(t, {
    captureBridge: { async send() { return { data: bytes.toString('base64') }; }, close() {} },
  });
  const authorization = await approvePair(base, server);
  const headers = { authorization: `Bearer ${authorization.token}` };
  const highResolution = await fetch(`${base}/api/screen.jpg?profile=native`, { headers });
  assert.equal(highResolution.status, 200);
  assert.equal((await highResolution.arrayBuffer()).byteLength, bytes.length);
  bytes = Buffer.alloc(12 * 1024 * 1024 + 1, 0x55);
  const oversized = await fetch(`${base}/api/screen.jpg?profile=sharp`, { headers });
  assert.equal(oversized.status, 500);
  assert.deepEqual(await oversized.json(), { error: '服务端发生错误' });
});

test('a separate capture bridge does not delay input and each bridge closes exactly once', async (t) => {
  let releaseCapture;
  let captureStarted;
  let inputCloses = 0;
  let captureCloses = 0;
  const started = new Promise((resolve) => { captureStarted = resolve; });
  const inputCalls = [];
  const { base, server } = await setup(t, {
    bridge: {
      async send(action, data) { inputCalls.push({ action, data }); return { data: true }; },
      close() { inputCloses++; },
    },
    captureBridge: {
      async send() {
        captureStarted();
        return new Promise((resolve) => { releaseCapture = () => resolve({ data: Buffer.from('slow-frame').toString('base64') }); });
      },
      close() { captureCloses++; releaseCapture?.(); },
    },
  });
  const authorization = await approvePair(base, server);
  const headers = { authorization: `Bearer ${authorization.token}`, 'content-type': 'application/json' };
  const frameRequest = fetch(`${base}/api/screen.jpg?profile=native`, { headers });
  await started;
  const input = await fetch(`${base}/api/input`, { method: 'POST', headers, body: JSON.stringify({ action: 'key', key: 'ENTER' }) });
  assert.equal(input.status, 200, 'keyboard input should complete while a screen capture is still pending');
  assert.deepEqual(inputCalls.map((call) => call.action), ['key']);
  releaseCapture();
  const frame = await frameRequest;
  assert.equal(frame.status, 200);
  assert.equal(await frame.text(), 'slow-frame');
  await server.shutdown();
  await server.shutdown();
  assert.equal(inputCloses, 1);
  assert.equal(captureCloses, 1);
});

test('canceling a pairing request prevents later approval but cannot revoke an approved device', async (t) => {
  const { base, server } = await setup(t);
  const start = () => fetch(`${base}/api/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: '654321', name: '取消配对的手机' }),
  }).then((response) => response.json());
  const cancel = (id) => fetch(`${base}/api/pair/${id}/cancel`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  const pending = await start();
  assert.equal((await cancel(pending.requestId)).status, 200);
  assert.equal(server.remoteState.decide(pending.requestId, 'approve'), false);
  assert.deepEqual(await fetch(`${base}/api/pair/${pending.requestId}`).then((response) => response.json()), { status: 'denied' });
  const approved = await start();
  assert.equal(server.remoteState.decide(approved.requestId, 'approve'), true);
  const token = server.remoteState.pairRequests.get(approved.requestId).token;
  assert.equal((await cancel(approved.requestId)).status, 200);
  assert.equal(server.remoteState.tokens.has(token), true);
  assert.equal((await cancel('00000000-0000-0000-0000-000000000000')).status, 404);
});

test('repeated pairing from one identified browser reuses its pending approval without extending expiry', async (t) => {
  const { base, server } = await setup(t);
  const deviceId = 'browser-device-id-0001';
  const first = await requestPair(base, { deviceId }).then((response) => response.json());
  const second = await requestPair(base, { deviceId, name: '另一个临时名称' }).then((response) => response.json());
  assert.deepEqual(second, first, 'retry must reuse the request and its original deadline');
  assert.equal(server.remoteState.pairRequests.size, 1);
  assert.equal(server.remoteState.pairRequests.get(first.requestId).name, '测试 iPhone', 'retry must not silently change the device shown for local approval');
  assert.equal(server.remoteState.tokens.size, 0);
});

test('locally approving the same browser replaces its old authorization and releases its held mouse button', async (t) => {
  const { base, server, calls } = await setup(t);
  const deviceId = 'browser-device-id-0001';
  const first = await approvePair(base, server, { deviceId });
  await fetch(`${base}/api/input`, {
    method: 'POST', headers: { authorization: `Bearer ${first.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'button', button: 'left', down: true }),
  });
  const pending = await requestPair(base, { deviceId, name: '重命名后的 iPhone' }).then((response) => response.json());
  assert.equal(server.remoteState.tokens.has(first.token), true, 'a pending request must not revoke an existing authorized device');
  assert.equal(server.remoteState.decide(pending.requestId, 'approve'), true);
  const second = await fetch(`${base}/api/pair/${pending.requestId}`).then((response) => response.json());
  assert.notEqual(second.token, first.token);
  assert.equal(server.remoteState.tokens.size, 1);
  assert.equal(server.remoteState.tokens.has(first.token), false);
  assert.equal(server.remoteState.tokens.has(second.token), true);
  assert.deepEqual(await fetch(`${base}/api/pair/${first.requestId}`).then((response) => response.json()), { status: 'expired' });
  assert.equal(await fetch(`${base}/api/screen.jpg`, { headers: { authorization: `Bearer ${first.token}` } }).then((response) => response.status), 401);
  for (let attempt = 0; attempt < 20 && calls.filter((call) => call.action === 'button').length < 2; attempt++) await wait();
  assert.deepEqual(calls.filter((call) => call.action === 'button').map((call) => call.data.down), [true, false]);
});

test('different identified browsers sharing one name and IP retain separate authorizations', async (t) => {
  const { base, server } = await setup(t);
  const first = await approvePair(base, server, { deviceId: 'browser-device-id-0001' });
  const second = await approvePair(base, server, { deviceId: 'browser-device-id-0002' });
  assert.equal(server.remoteState.tokens.size, 2);
  assert.equal(server.remoteState.tokens.has(first.token), true);
  assert.equal(server.remoteState.tokens.has(second.token), true);

  const hostHTML = await fetch(`${base}/host`).then((response) => response.text());
  const hostToken = /name="host-token"\s+content="([^"]+)"/.exec(hostHTML)[1];
  const visible = await fetch(`${base}/api/host/state`, { headers: { 'x-host-token': hostToken } }).then((response) => response.json());
  assert.equal(visible.sessions.length, 2);
  assert.ok(!JSON.stringify(visible).includes('browser-device-id-'), 'browser identity is not needed in the host panel');
});

test('legacy clients deduplicate on local approval and can migrate to a browser identifier', async (t) => {
  const { base, server } = await setup(t);
  const first = await approvePair(base, server);
  const second = await approvePair(base, server);
  assert.equal(server.remoteState.tokens.size, 1);
  assert.equal(server.remoteState.tokens.has(first.token), false);
  assert.equal(server.remoteState.tokens.has(second.token), true);

  const migrated = await approvePair(base, server, { deviceId: 'browser-device-id-0001' });
  assert.equal(server.remoteState.tokens.size, 1);
  assert.equal(server.remoteState.tokens.has(second.token), false);
  assert.equal(server.remoteState.tokens.has(migrated.token), true);
  assert.deepEqual(await fetch(`${base}/api/pair/${second.requestId}`).then((response) => response.json()), { status: 'expired' });
});

test('optional browser identifiers are validated before creating pairing requests', async (t) => {
  const { base, server } = await setup(t);
  for (const deviceId of ['', null, 42, 'short', 'a'.repeat(101), 'with invalid spaces 1234', '<script>1234567890</script>']) {
    assert.equal(await requestPair(base, { deviceId }).then((response) => response.status), 400);
  }
  assert.equal(server.remoteState.pairRequests.size, 0);
  const valid = await requestPair(base, { deviceId: 'c73ef016-a8f1-41f1-90ea-1dc236ff55b9' });
  assert.equal(valid.status, 202, 'UUID identifiers are accepted');
});

test('remembered device credentials survive a host restart while the trust file contains no bearer secret', async (t) => {
  const filename = await trustStore(t);
  const first = await setup(t, { trustStorePath: filename });
  const authorization = await approvePair(first.base, first.server, { deviceId: 'browser-device-id-0001' });
  const text = await fs.readFile(filename, 'utf8');
  assert.ok(!text.includes(authorization.token), 'the raw bearer secret must never be persisted');
  const stored = JSON.parse(text);
  assert.equal(stored.devices.length, 1);
  assert.match(stored.devices[0].tokenHash, /^[a-f0-9]{64}$/);
  assert.ok(!Object.hasOwn(stored.devices[0], 'token'));
  await first.server.shutdown();

  const restarted = await setup(t, { trustStorePath: filename });
  assert.equal(restarted.server.remoteState.tokens.size, 0, 'remembered devices start offline');
  let listing = await hostState(restarted.base);
  assert.equal(listing.sessions.length, 1);
  assert.equal(listing.sessions[0].remembered, true);
  assert.equal(listing.sessions[0].connected, false);
  assert.equal(listing.sessions[0].viewing, false);
  assert.ok(!JSON.stringify(listing).includes(stored.devices[0].tokenHash));
  assert.ok(!JSON.stringify(listing).includes('browser-device-id-0001'));
  const headers = { authorization: `Bearer ${authorization.token}`, 'content-type': 'application/json' };
  assert.equal((await fetch(restarted.base + '/api/release', { method: 'POST', headers })).status, 200);
  listing = await hostState(restarted.base);
  assert.equal(listing.sessions[0].connected, true);
  assert.equal(listing.sessions[0].viewing, false, 'restoring an authorization does not transmit a picture');
  assert.equal(await fetch(`${restarted.base}/api/screen.jpg`, { headers }).then((response) => response.status), 200);
  assert.equal((await hostState(restarted.base)).sessions[0].viewing, true);
  assert.equal(await fs.readFile(filename, 'utf8'), text, 'viewing activity stays in memory');
  assert.equal(await fetch(`${restarted.base}/api/input`, { method: 'POST', headers, body: JSON.stringify({ action: 'key', key: 'ENTER' }) }).then((response) => response.status), 200);
  assert.equal(await fetch(`${restarted.base}/api/release`, { method: 'POST', headers }).then((response) => response.status), 200);
  listing = await hostState(restarted.base);
  assert.equal(listing.sessions.length, 1);
  assert.equal(listing.sessions[0].connected, true);
});

test('remembered offline devices can be revoked individually or all at once and stay revoked after restart', async (t) => {
  const filename = await trustStore(t);
  const first = await setup(t, { trustStorePath: filename });
  const a = await approvePair(first.base, first.server, { deviceId: 'browser-device-id-0001' });
  const b = await approvePair(first.base, first.server, { deviceId: 'browser-device-id-0002' });
  const original = await hostState(first.base);
  const aId = original.sessions[0].id;
  await first.server.shutdown();

  const offline = await setup(t, { trustStorePath: filename });
  assert.equal(offline.server.remoteState.tokens.size, 0);
  assert.equal(await fetch(`${offline.base}/api/host/revoke`, {
    method: 'POST', headers: await hostHeaders(offline.base), body: JSON.stringify({ tokenId: aId }),
  }).then((response) => response.status), 200);
  await offline.server.shutdown();

  const afterRevoke = await setup(t, { trustStorePath: filename });
  assert.equal(await fetch(`${afterRevoke.base}/api/screen.jpg`, { headers: { authorization: `Bearer ${a.token}` } }).then((response) => response.status), 401);
  assert.equal(await fetch(`${afterRevoke.base}/api/screen.jpg`, { headers: { authorization: `Bearer ${b.token}` } }).then((response) => response.status), 200);
  assert.equal((await hostState(afterRevoke.base)).sessions.length, 1);
  assert.equal(await fetch(`${afterRevoke.base}/api/host/revoke`, {
    method: 'POST', headers: await hostHeaders(afterRevoke.base), body: JSON.stringify({ all: true }),
  }).then((response) => response.status), 200);
  await afterRevoke.server.shutdown();

  const final = await setup(t, { trustStorePath: filename });
  assert.equal(await fetch(`${final.base}/api/screen.jpg`, { headers: { authorization: `Bearer ${b.token}` } }).then((response) => response.status), 401);
  assert.equal((await hostState(final.base)).sessions.length, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(filename, 'utf8')).devices, []);
});

test('explicit disconnection can revoke a remembered credential without first resuming its screen', async (t) => {
  const filename = await trustStore(t);
  const first = await setup(t, { trustStorePath: filename });
  const authorization = await approvePair(first.base, first.server, { deviceId: 'browser-device-id-0001' });
  await first.server.shutdown();
  const restarted = await setup(t, { trustStorePath: filename });
  assert.equal(await fetch(`${restarted.base}/api/disconnect`, {
    method: 'POST', headers: { authorization: `Bearer ${authorization.token}` },
  }).then((response) => response.status), 200);
  await restarted.server.shutdown();
  const final = await setup(t, { trustStorePath: filename });
  assert.equal(await fetch(`${final.base}/api/release`, {
    method: 'POST', headers: { authorization: `Bearer ${authorization.token}` },
  }).then((response) => response.status), 401);
});

test('reapproving a remembered browser replaces its old persisted credential across further restarts', async (t) => {
  const filename = await trustStore(t);
  const first = await setup(t, { trustStorePath: filename });
  const original = await approvePair(first.base, first.server, { deviceId: 'browser-device-id-0001' });
  await first.server.shutdown();
  const restarted = await setup(t, { trustStorePath: filename });
  const replacement = await approvePair(restarted.base, restarted.server, { deviceId: 'browser-device-id-0001' });
  assert.equal(JSON.parse(await fs.readFile(filename, 'utf8')).devices.length, 1);
  await restarted.server.shutdown();
  const final = await setup(t, { trustStorePath: filename });
  assert.equal(await fetch(`${final.base}/api/screen.jpg`, { headers: { authorization: `Bearer ${original.token}` } }).then((response) => response.status), 401);
  assert.equal(await fetch(`${final.base}/api/screen.jpg`, { headers: { authorization: `Bearer ${replacement.token}` } }).then((response) => response.status), 200);
});

test('failed persistence neither approves a new device nor revokes the previous credential', async (t) => {
  const filename = await trustStore(t);
  const { base, server } = await setup(t, { trustStorePath: filename });
  const original = await approvePair(base, server, { deviceId: 'browser-device-id-0001' });
  const saved = await fs.readFile(filename, 'utf8');
  await fs.unlink(filename);
  await fs.mkdir(filename); // Make atomic rename fail on every platform, without changing system permissions.
  const pending = await requestPair(base, { deviceId: 'browser-device-id-0001' }).then((response) => response.json());
  const headers = await hostHeaders(base);
  assert.equal(await fetch(`${base}/api/host/decision`, {
    method: 'POST', headers, body: JSON.stringify({ requestId: pending.requestId, decision: 'approve' }),
  }).then((response) => response.status), 503);
  assert.equal(server.remoteState.pairRequests.get(pending.requestId).status, 'pending');
  assert.equal(server.remoteState.tokens.size, 1);
  assert.equal(server.remoteState.tokens.has(original.token), true);
  assert.equal(await fetch(`${base}/api/host/revoke`, {
    method: 'POST', headers, body: JSON.stringify({ all: true }),
  }).then((response) => response.status), 503);
  assert.equal(await fetch(`${base}/api/screen.jpg`, { headers: { authorization: `Bearer ${original.token}` } }).then((response) => response.status), 200);
  assert.deepEqual((await fs.readdir(path.dirname(filename))).sort(), ['trusted-devices.json'], 'a failed atomic write must remove its own temporary file');
  await fs.rmdir(filename);
  await fs.writeFile(filename, saved, 'utf8');
});

test('corrupt or unsupported trust files fail closed without silently accepting or deleting records', async (t) => {
  const filename = await trustStore(t);
  for (const text of ['invalid JSON', '{"version":99,"devices":[]}', '{"version":1,"devices":[{"tokenHash":"bad"}]}']) {
    await fs.writeFile(filename, text, 'utf8');
    assert.throws(() => createRemoteServer({ bridge: { close() {} }, trustStorePath: filename }), /无法读取已记住的设备授权/);
    assert.equal(await fs.readFile(filename, 'utf8'), text, 'corrupt data must be preserved for repair');
  }
});

test('the same computer identity survives restart alongside its remembered device authorization', async (t) => {
  const trustStorePath = await trustStore(t);
  const identityPath = path.join(path.dirname(trustStorePath), 'server-id.json');
  const first = await setup(t, { trustStorePath, identityPath });
  const originalStatus = await fetch(`${first.base}/api/status`).then((response) => response.json());
  assert.match(originalStatus.serverId, /^[a-f0-9-]{36}$/);
  const authorization = await approvePair(first.base, first.server, { deviceId: 'remembered-browser-0001' });
  const trustedBefore = await fs.readFile(trustStorePath, 'utf8');
  await first.server.shutdown();

  const restarted = await setup(t, { trustStorePath, identityPath });
  const restartedStatus = await fetch(`${restarted.base}/api/status`).then((response) => response.json());
  assert.equal(restartedStatus.serverId, originalStatus.serverId);
  assert.equal(JSON.parse(await fs.readFile(identityPath, 'utf8')).id, originalStatus.serverId);
  assert.equal(await fetch(`${restarted.base}/api/screen.jpg`, { headers: { authorization: `Bearer ${authorization.token}` } }).then((response) => response.status), 200);
  assert.equal(await fs.readFile(trustStorePath, 'utf8'), trustedBefore, 'identity initialization must not rewrite remembered authorization');
});

test('invalid computer identity files stop initialization without deleting trust or identity files', async (t) => {
  const trustStorePath = await trustStore(t);
  const identityPath = path.join(path.dirname(trustStorePath), 'server-id.json');
  const trusted = '{"version":1,"devices":[]}';
  await fs.writeFile(trustStorePath, trusted, 'utf8');
  for (const contents of ['broken JSON', '{"version":2,"id":"550e8400-e29b-41d4-a716-446655440000"}', '{"version":1,"id":"short"}']) {
    await fs.writeFile(identityPath, contents, 'utf8');
    assert.throws(() => createRemoteServer({ identityPath, trustStorePath, bridge: { close() {} } }), /无法读取电脑标识/);
    assert.equal(await fs.readFile(identityPath, 'utf8'), contents);
    assert.equal(await fs.readFile(trustStorePath, 'utf8'), trusted);
  }
});

test('library callers can supply a computer identity without creating user configuration files', async (t) => {
  const serverId = '550e8400-e29b-41d4-a716-446655440000';
  const { base, server } = await setup(t, { serverId });
  assert.equal(server.remoteState.serverId, serverId);
  assert.equal((await fetch(`${base}/api/status`).then((response) => response.json())).serverId, serverId);
  assert.throws(() => createRemoteServer({ serverId: 'invalid', bridge: { close() {} } }), /serverId/);
});

test('authenticated local shutdown closes the server without forgetting paired devices', async (t) => {
  const trustStorePath = await trustStore(t);
  const { base, server } = await setup(t, { trustStorePath });
  const authorization = await approvePair(base, server, { deviceId: 'shutdown-browser-0001' });
  const saved = await fs.readFile(trustStorePath, 'utf8');
  const status = await fetch(`${base}/api/status`).then((response) => response.json());
  assert.equal(status.localProcess.pid, process.pid);
  assert.equal(status.localProcess.projectDirectory, path.dirname(fileURLToPath(import.meta.url)));
  assert.equal(await fetch(`${base}/api/host/shutdown`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }).then((response) => response.status), 403, 'a localhost caller still needs the local administration token');
  const shutdownComplete = new Promise((resolve) => server.once('shutdown-complete', resolve));
  assert.equal(await fetch(`${base}/api/host/shutdown`, {
    method: 'POST', headers: await hostHeaders(base), body: '{}',
  }).then((response) => response.status), 200);
  await shutdownComplete;
  assert.equal(server.listening, false);
  assert.equal(await fs.readFile(trustStorePath, 'utf8'), saved);

  const restarted = await setup(t, { trustStorePath });
  assert.equal(await fetch(`${restarted.base}/api/screen.jpg`, { headers: { authorization: `Bearer ${authorization.token}` } }).then((response) => response.status), 200);
});
