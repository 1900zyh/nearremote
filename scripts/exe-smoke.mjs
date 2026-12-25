// Exercise the actual Windows EXE with isolated runtime, port and authorizations.
// No desktop images are read and no mouse/keyboard input is sent by this test.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') throw new Error('This acceptance test requires Windows.');
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const executable = path.resolve(process.env.NEARREMOTE_TEST_EXE || path.join(project, '..', 'NearRemote.exe'));
await fs.access(executable);
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'nearremote-exe-'));
const folders = [path.join(temporary, "副本 A 空格 ' (测试)"), path.join(temporary, "副本 B ' (移动后)")];
const copies = folders.map((folder) => path.join(folder, 'NearRemote.exe'));
const dataDirectory = path.join(temporary, "独立授权 data ' (A)");
const runtimeDirectory = path.join(temporary, "独立运行缓存 ' (A)");
const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
let port;
let foreignServer;

function run(file, args, extraEnvironment = {}) {
  return new Promise((resolve, reject) => {
    // Windows treats environment names case-insensitively. Remove inherited
    // variants instead of passing both PATH and Path to CreateProcess.
    const environment = { ...process.env };
    for (const [key, value] of Object.entries(extraEnvironment)) {
      for (const inherited of Object.keys(environment)) {
        if (inherited.toLowerCase() === key.toLowerCase()) delete environment[inherited];
      }
      environment[key] = value;
    }
    const child = spawn(file, args, { windowsHide: true, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output = (output + chunk.toString()).slice(-12000); });
    child.stderr.on('data', (chunk) => { output = (output + chunk.toString()).slice(-12000); });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`EXE acceptance step timed out: ${args.join(' ')}`)); }, 90_000);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    // Windows descendants may inherit a copy of our pipe handles even after
    // the GUI bootstrapper exits. Its exit, rather than every descendant's
    // eventual pipe close, is the completion condition we are validating.
    child.once('exit', (code) => {
      clearTimeout(timer);
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ code, output });
      }, 100);
    });
  });
}

async function freePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const selected = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return selected;
}

const base = () => `http://127.0.0.1:${port}`;
const status = () => fetch(`${base()}/api/status`, { signal: AbortSignal.timeout(2000) }).then((response) => response.json());
const launcher = (index, args = [], extraEnvironment = {}) => run(copies[index],
  ['--no-dialog', '--no-browser', '--no-tray', ...args], {
    REMOTE_PORT: String(port), REMOTE_DATA_DIR: dataDirectory,
    NEARREMOTE_RUNTIME_DIR: runtimeDirectory,
    PATH: path.join(process.env.SystemRoot, 'System32'),
    ...extraEnvironment,
  });
const digest = async (file) => createHash('sha256').update(await fs.readFile(file)).digest('hex');
function inside(parent, target) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function waitStopped() {
  for (let attempt = 0; attempt < 40; attempt++) {
    try { await status(); } catch { return; }
    await pause(150);
  }
  throw new Error('Isolated NearRemote EXE service did not stop.');
}

async function management() {
  const panelResponse = await fetch(`${base()}/host`, { signal: AbortSignal.timeout(3000) });
  assert.equal(panelResponse.status, 200);
  const panel = await panelResponse.text();
  const token = /name="host-token"\s+content="([^"]+)"/.exec(panel)?.[1];
  assert.ok(token, 'The packaged host page must contain its administration token.');
  const headers = { 'X-Host-Token': token, 'Content-Type': 'application/json' };
  const stateResponse = await fetch(`${base()}/api/host/state`, { headers, signal: AbortSignal.timeout(3000) });
  assert.equal(stateResponse.status, 200);
  return { headers, state: await stateResponse.json() };
}

try {
  port = await freePort();
  for (const folder of folders) await fs.mkdir(folder, { recursive: true });
  for (const copy of copies) await fs.copyFile(executable, copy);

  for (const argument of ['--help', '--version']) {
    const result = await launcher(0, [argument]);
    assert.equal(result.code, 0, `${argument}: ${result.output}`);
    if (argument === '--help') assert.match(result.output, /--repair-network/,
      'EXE help must explain the explicit Windows firewall repair command.');
  }
  assert.equal(await fs.stat(runtimeDirectory).then(() => true, () => false), false,
    '--help and --version must not extract or launch the application.');
  const extracted = await launcher(0, ['--extract-only']);
  assert.equal(extracted.code, 0, extracted.output);
  await assert.rejects(status(), 'Extraction must not start the service.');
  const checkedNetwork = await launcher(0, ['--check-network']);
  assert.equal(checkedNetwork.code, 0, checkedNetwork.output);
  const network = JSON.parse(checkedNetwork.output.trim().replace(/^\uFEFF/, ''));
  assert.equal(typeof network.configured, 'boolean', 'Network check must report whether the corresponding firewall rule exists.');
  assert.equal(typeof network.elevated, 'boolean', 'Network check must report whether it has administrator privileges.');
  assert.equal(network.port, port, 'Network check must inspect the isolated test port.');
  assert.equal(typeof network.program, 'string');
  assert.ok(path.isAbsolute(network.program) && inside(runtimeDirectory, network.program),
    `Network check must inspect the bundled program in this test's isolated runtime: ${JSON.stringify({ expectedRoot: runtimeDirectory, actualProgram: network.program })}`);
  assert.ok((await fs.stat(network.program)).size > 0, 'The checked bundled executable must exist.');
  await assert.rejects(status(), 'A read-only network check must not start the service.');
  console.log('EXE checks: help, version, extraction and read-only network JSON passed.');

  const firstStart = await launcher(0);
  assert.equal(firstStart.code, 0, firstStart.output);
  const first = await status();
  assert.equal(first.service, 'nearremote');
  assert.match(first.serverId, /^[a-f0-9-]{36}$/i);
  const runtime = first.localProcess.projectDirectory;
  assert.ok(inside(runtimeDirectory, runtime), 'The service must use this test\'s isolated extracted runtime.');
  for (const relative of [
    'runtime/node.exe', 'tools/ffmpeg.exe', 'package.json', 'server.js',
    'video-stream.js', 'windows-control.ps1', 'public/index.html',
    'public/app.js', 'public/host.html', 'public/host.js', 'public/host-qr.js', 'scripts/start-background.ps1',
    'public/host.css', 'public/styles.css', 'public/theme.js', 'public/theme.css', 'public/alpine-night.jpg', 'public/favicon.svg',
    'scripts/stop-background.ps1', 'scripts/launcher-common.ps1', 'scripts/repair-network.ps1',
  ]) assert.ok((await fs.stat(path.join(runtime, relative))).size > 0, `Missing packaged runtime file: ${relative}`);
  const bundledNode = await run(path.join(runtime, 'runtime/node.exe'), ['--version']);
  assert.equal(bundledNode.code, 0, bundledNode.output);
  assert.match(bundledNode.output.trim(), /^v\d+\./);
  const bundledFFmpeg = await run(path.join(runtime, 'tools/ffmpeg.exe'), ['-version']);
  assert.equal(bundledFFmpeg.code, 0, bundledFFmpeg.output);
  assert.match(bundledFFmpeg.output, /ffmpeg version/i);
  const indexResponse = await fetch(base(), { signal: AbortSignal.timeout(3000) });
  assert.equal(indexResponse.status, 200);
  assert.match(await indexResponse.text(), /id="text-input"/);
  const appResponse = await fetch(`${base()}/app.js`, { signal: AbortSignal.timeout(3000) });
  assert.equal(appResponse.status, 200);
  assert.match(await appResponse.text(), /compositionend/,
    'The EXE must include the current real-time mobile keyboard implementation.');
  console.log('EXE checks: isolated startup, bundled runtimes and browser assets passed.');

  const { headers, state } = await management();
  const requestResponse = await fetch(`${base()}/api/pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: state.code, name: 'EXE acceptance device', deviceId: 'exe-acceptance-device-0001' }),
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(requestResponse.status, 202);
  const request = await requestResponse.json();
  assert.equal((await fetch(`${base()}/api/host/decision`, {
    method: 'POST', headers, body: JSON.stringify({ requestId: request.requestId, decision: 'approve' }),
    signal: AbortSignal.timeout(3000),
  })).status, 200);
  const trustFile = path.join(dataDirectory, 'trusted-devices.json');
  const trustHash = await digest(trustFile);

  const reuse = await launcher(1);
  assert.equal(reuse.code, 0, reuse.output);
  assert.equal((await status()).localProcess.pid, first.localProcess.pid,
    'Launching a copied EXE must reuse the existing service.');

  const wrongDirectory = path.join(temporary, 'different identity');
  await fs.mkdir(wrongDirectory);
  await fs.writeFile(path.join(wrongDirectory, 'server-id.json'), JSON.stringify({ version: 1, id: randomUUID() }));
  const rejectedStop = await launcher(1, ['--stop'], { REMOTE_DATA_DIR: wrongDirectory });
  assert.notEqual(rejectedStop.code, 0, 'A different data identity must not stop this service.');
  assert.equal((await status()).localProcess.pid, first.localProcess.pid);
  console.log('EXE checks: duplicate launch reuse and wrong-identity refusal passed.');

  const stopped = await launcher(1, ['--stop']);
  assert.equal(stopped.code, 0, stopped.output);
  await waitStopped();
  assert.equal(await digest(trustFile), trustHash, 'Stopping must retain remembered authorizations.');
  const restarted = await launcher(1);
  assert.equal(restarted.code, 0, restarted.output);
  assert.equal((await status()).serverId, first.serverId, 'Restarting must retain the computer identity.');
  assert.equal(await digest(trustFile), trustHash);
  assert.ok((await management()).state.sessions.some((session) => session.name === 'EXE acceptance device' && session.remembered),
    'The remembered device must be restored by the restarted EXE service.');
  const stylesheet = path.join(runtime, 'public', 'host.css');
  const originalStyleHash = await digest(stylesheet);
  await fs.appendFile(stylesheet, '\n/* Isolated EXE cache-integrity acceptance. */\n');
  const damagedCacheStop = await launcher(1, ['--stop']);
  assert.equal(damagedCacheStop.code, 0,
    `A damaged runtime cache must remain stoppable. ${damagedCacheStop.output}`);
  await waitStopped();
  const repairedStart = await launcher(1);
  assert.equal(repairedStart.code, 0, repairedStart.output);
  assert.equal(await digest(stylesheet), originalStyleHash, 'Restart must restore the damaged file from the bundled runtime.');
  assert.equal((await status()).serverId, first.serverId);
  assert.equal(await digest(trustFile), trustHash);
  console.log('EXE checks: remembered authorization, damaged-cache stop and cache repair passed.');
  const finalStop = await launcher(0, ['--stop']);
  assert.equal(finalStop.code, 0, finalStop.output);
  await waitStopped();

  foreignServer = http.createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end('{"service":"unrelated-exe-test-server"}');
  });
  await new Promise((resolve, reject) => {
    foreignServer.once('error', reject);
    foreignServer.listen(port, '127.0.0.1', resolve);
  });
  assert.notEqual((await launcher(0, ['--stop'])).code, 0, 'An unrelated program must not be stopped.');
  assert.equal((await status()).service, 'unrelated-exe-test-server');
  assert.notEqual((await launcher(0)).code, 0, 'An occupied port must return a startup failure.');
  assert.equal((await status()).service, 'unrelated-exe-test-server');
  await new Promise((resolve) => foreignServer.close(resolve));
  foreignServer = null;
  console.log('Passed EXE acceptance: single-file extraction, Chinese/space/quote paths, bundled Node without PATH Node, executable FFmpeg, current browser assets, duplicate launch reuse, cross-copy stop, restart identity and authorizations, damaged-cache stop and repair, wrong-identity refusal and unrelated-port protection.');
} finally {
  if (foreignServer) await new Promise((resolve) => foreignServer.close(resolve));
  let running;
  try { running = await status(); } catch { }
  if (running?.service === 'nearremote' && inside(temporary, running.localProcess?.projectDirectory || project)) {
    const cleanup = await launcher(0, ['--stop']).catch((error) => ({ code: -1, output: error.message }));
    if (cleanup.code !== 0) {
      throw new Error(`Could not stop isolated EXE test service; kept ${temporary}. ${cleanup.output}`);
    }
    await waitStopped();
  }
  const resolved = await fs.realpath(temporary).catch(() => null);
  const expectedParent = await fs.realpath(os.tmpdir());
  if (resolved && path.dirname(resolved).toLowerCase() === expectedParent.toLowerCase()
      && path.basename(resolved).startsWith('nearremote-exe-')) {
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}
