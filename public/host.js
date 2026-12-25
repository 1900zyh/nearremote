import { encode } from './host-qr.js';

const hostToken = document.querySelector('meta[name="host-token"]')?.content;
const $ = (id) => document.getElementById(id);
const dialog = $('confirm-dialog');
let currentState = null;
let selectedNetwork = null;
let signatures = {};
let pollTimer;
let activePoll = null;
let busy = false;
let needsReload = false;
let failures = 0;
let toastTimer;

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showToast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3300);
}

function setStatus(text, mode) {
  if ($('host-status').textContent === text) return;
  $('host-status').textContent = text;
  $('status-pill').className = `status-pill ${mode}`;
}

async function request(path, body, controller = new AbortController()) {
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const headers = { 'X-Host-Token': hostToken };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers, body: JSON.stringify(body),
      cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      const error = new Error(data?.error || '电脑服务暂时无法响应。');
      error.status = response.status;
      throw error;
    }
    return data;
  } finally {
    clearTimeout(timeout);
  }
}

function drawCode(url) {
  const canvas = $('connection-qr');
  const context = canvas.getContext('2d');
  if (!context) return false;
  // Only the selected LAN address is encoded. Keep a four-module quiet zone.
  const { size, data } = encode(url, { ecc: 'M', boostEcc: true, border: 4 });
  const scale = 10;
  canvas.width = canvas.height = size * scale;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#0c1220';
  data.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) context.fillRect(x * scale, y * scale, scale, scale);
  }));
  canvas.setAttribute('aria-label', `扫码打开 ${url}`);
  return true;
}

function displayAddress(network) {
  const url = network?.url || '';
  $('connection-url').textContent = url;
  $('connection-addresses').hidden = !url;
  $('network-field').hidden = !url;
  $('network-icon').setAttribute('href', network?.kind === 'wifi' ? '#i-wifi' : '#i-network');
  const drawn = Boolean(url) && drawCode(url);
  $('connection-qr').hidden = !drawn;
  $('qr-placeholder').toggleAttribute('hidden', drawn);
  $('address-heading').textContent = drawn ? '手机扫码连接' : '手机连接地址';
  let hint = '手机和电脑连接同一局域网，扫码输入配对码后，在这里批准请求。';
  if (!url) {
    $('connection-qr').width = 0;
    $('connection-qr').removeAttribute('aria-label');
    hint = '暂未找到局域网地址。请连接 Wi-Fi 或网线，地址将在联网后自动显示。';
  } else if (!drawn) {
    hint = '请在同一局域网的手机浏览器中输入下方地址。';
  } else if (network.kind === 'virtual') {
    hint = '当前为虚拟网卡。手机无法打开时，请切换到 Wi-Fi 或以太网。';
  }
  $('address-hint').textContent = hint;
}

function renderNetworks(networks) {
  const select = $('network-select');
  const options = networks.map(({ name, kind, url }, index) => {
    let label = name || new URL(url).hostname;
    if (name && networks.some((item) => item.name === name && item.url !== url)) {
      label += ` · ${new URL(url).hostname}`;
    }
    if (kind === 'virtual') label = `虚拟网卡 · ${label}`;
    else if (index === 0 && networks.length > 1) label += '（推荐）';
    return new Option(label, url);
  });
  select.replaceChildren(...options);
  select.disabled = networks.length < 2;
  // Preserve an explicit choice while it is present. Otherwise follow the best
  // available adapter, including when Wi-Fi returns after a disconnection.
  if (selectedNetwork && !networks.some((item) => item.url === selectedNetwork)) selectedNetwork = null;
  if (selectedNetwork) select.value = selectedNetwork;
  displayAddress(networks[select.selectedIndex]);
}

function updateExpiry() {
  if (!currentState) return;
  const seconds = Math.ceil((Date.parse(currentState.codeExpiresAt) - Date.now()) / 1000);
  const valid = seconds > 0 && /^\d{6}$/.test(currentState.code);
  const code = valid ? String(currentState.code) : '······';
  if ($('host-code').textContent !== code) {
    $('host-code').replaceChildren(element('span', '', code.slice(0, 3)), element('span', '', code.slice(3)));
  }
  $('host-code').classList.toggle('expired', !valid);
  $('refresh-label').textContent = valid ? '刷新' : '生成新码';
  const format = (value) => String(value).padStart(2, '0');
  $('code-expiry').textContent = valid
    ? `${format(Math.floor(seconds / 60))}:${format(seconds % 60)} 后过期`
    : '配对码已过期，请生成新码';
}

function actionButton(text, className, attributes, iconName) {
  const button = element('button', `button ${className}`);
  button.type = 'button';
  Object.assign(button.dataset, attributes);
  if (iconName) button.append(icon(iconName));
  button.append(document.createTextNode(text));
  return button;
}

function renderDevices(devices, pending) {
  const container = $(pending ? 'pending-devices' : 'active-sessions');
  const count = $(pending ? 'pending-count' : 'active-count');
  count.textContent = String(devices.length);
  if (pending) $('pending-section').hidden = !devices.length;
  if (!devices.length) {
    if (pending) {
      container.replaceChildren();
      return;
    }
    const empty = element('div', 'empty-state');
    const art = element('span', 'empty-icon');
    art.append(icon('phone'));
    empty.append(art, element('strong', '', '还没有已授权的设备'));
    empty.append(element('p', '', '首次批准后，设备会保存在这里，下次可以直接连接。'));
    container.replaceChildren(empty);
    return;
  }
  const rows = devices.map((device) => {
    const row = element('article', 'device-row');
    const art = element('span', 'device-avatar');
    art.append(icon('phone'));
    const details = element('div', 'device-detail');
    const actions = element('div', 'device-actions');
    details.append(element('div', 'device-name', device.name || '手机'));
    details.append(element('div', 'device-meta', device.ip));
    row.append(art, details);
    if (pending) {
      const requestId = device.requestId;
      actions.append(actionButton('拒绝', 'reject-button', { requestId, decision: 'deny' }));
      actions.append(actionButton('批准', 'button-primary', { requestId, decision: 'approve' }, 'check'));
    } else {
      const status = element('span', 'device-status', device.viewing ? '画面传输中' : '空闲');
      status.classList.toggle('viewing', device.viewing);
      row.append(status);
      if (device.issuedAt) {
        const date = new Date(device.issuedAt).toLocaleDateString('zh-CN');
        row.append(element('span', 'approval-date', date + ' 授权'));
      }
      actions.append(actionButton('撤销', 'revoke-button', { sessionId: device.id }));
    }
    row.append(actions);
    return row;
  });
  container.replaceChildren(...rows);
}

function setControls() {
  const disabled = busy || !currentState;
  $('refresh-code').disabled = disabled;
  $('stop-service').disabled = disabled;
  $('revoke-all').disabled = disabled || !(currentState.requests.length || currentState.sessions.length);
  document.querySelectorAll('.device-actions button').forEach((button) => { button.disabled = disabled; });
}

function renderState(state) {
  const networks = state.interfaces ?? state.urls.map((url) => ({ url }));
  const requests = state.requests.filter((item) => item.status === 'pending' && Date.parse(item.expiresAt) > Date.now());
  const sessions = state.sessions;
  currentState = { ...state, networks, requests };
  const width = Number(state.screen?.width);
  const height = Number(state.screen?.height);
  $('computer-name').textContent = state.deviceName || '我的电脑';
  const screens = state.screen?.displays?.length;
  const screenInfo = ['Windows 桌面'];
  if (width > 0 && height > 0) screenInfo.push(width + ' × ' + height);
  if (screens > 1) screenInfo.push(screens + ' 台显示器');
  $('screen-size').textContent = screenInfo.join(' · ');
  const next = {
    networks: JSON.stringify(networks),
    requests: JSON.stringify(requests),
    sessions: JSON.stringify(sessions),
  };
  if (next.networks !== signatures.networks) renderNetworks(networks);
  if (next.requests !== signatures.requests) renderDevices(requests, true);
  if (next.sessions !== signatures.sessions) renderDevices(sessions, false);
  signatures = next;
  updateExpiry();
  setControls();
  failures = 0;
  $('workspace').hidden = false;
  $('error-banner').hidden = true;
  document.querySelector('.page-footer').hidden = false;
  setStatus('服务运行中', 'connected');
}

function showUnavailable(status, message, reload) {
  if (dialog.open) dialog.close();
  needsReload = reload;
  currentState = null;
  signatures = {};
  $('host-code').textContent = '······';
  $('pending-devices').replaceChildren();
  $('active-sessions').replaceChildren();
  $('workspace').hidden = true;
  document.querySelector('.page-footer').hidden = true;
  $('error-banner').hidden = false;
  $('service-message').textContent = message;
  $('retry-host').textContent = reload ? '重新打开控制台' : '立即重试';
  $('retry-host').disabled = false;
  setStatus(status, 'failed');
  setControls();
}

function handleFailure(error) {
  if (error.status === 401 || error.status === 403) {
    showUnavailable('控制台已失效', '电脑服务可能已重启，请重新打开控制台获取当前配对信息。', true);
  } else {
    failures++;
    const detail = error.name === 'AbortError' ? '电脑服务响应超时。' : '暂时无法连接电脑服务。';
    showUnavailable('连接中断', `${detail}请确认 NearRemote 已启动，页面会自动重试。`, false);
  }
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (!document.hidden && !busy && !needsReload) {
    pollTimer = setTimeout(poll, 1500 * 2 ** Math.min(3, failures));
  }
}

function cancelPoll() {
  clearTimeout(pollTimer);
  activePoll?.abort();
  activePoll = null;
  $('retry-host').disabled = false;
}

async function poll() {
  if (activePoll || busy || document.hidden || needsReload) return;
  const controller = new AbortController();
  activePoll = controller;
  $('retry-host').disabled = true;
  try {
    const state = await request('/api/host/state', undefined, controller);
    if (activePoll === controller) renderState(state);
  } catch (error) {
    if (activePoll === controller) handleFailure(error);
  } finally {
    if (activePoll === controller) {
      activePoll = null;
      $('retry-host').disabled = false;
      schedulePoll();
    }
  }
}

async function perform(path, body, message) {
  if (busy || !currentState) return;
  // A read started before this change must never restore old approvals or codes.
  cancelPoll();
  busy = true;
  setControls();
  try {
    await request(path, body);
    if (path === '/api/host/shutdown') {
      showUnavailable('服务已停止', '已断开所有连接并保留设备授权。需要再次使用时，请在电脑上启动 NearRemote。', true);
      return;
    }
    showToast(message);
    renderState(await request('/api/host/state'));
  } catch (error) {
    if (error.status >= 400 && error.status < 500 && ![401, 403].includes(error.status)) {
      showToast(error.message);
    } else {
      handleFailure(error);
    }
  } finally {
    busy = false;
    setControls();
    schedulePoll();
  }
}

function confirmAction(title, message, label, onConfirm) {
  if (busy || !currentState || dialog.open) return;
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  $('confirm-action').textContent = label;
  $('confirm-action').onclick = () => {
    dialog.close();
    onConfirm();
  };
  dialog.showModal();
}

async function copyAddress(value) {
  if (!value) return;
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
    else {
      const field = element('textarea', 'copy-field', value);
      field.readOnly = true;
      document.body.append(field);
      try {
        field.select();
        if (!document.execCommand('copy')) throw new Error('copy failed');
      } finally {
        field.remove();
      }
    }
    showToast('已复制手机连接地址');
  } catch {
    showToast('请选中地址手动复制。');
  }
}

$('network-select').addEventListener('change', (event) => {
  selectedNetwork = event.target.value;
  displayAddress(currentState.networks[event.target.selectedIndex]);
});
$('copy-address').addEventListener('click', () => void copyAddress($('connection-url').textContent));
$('pending-devices').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-request-id]');
  if (!button) return;
  const { requestId, decision } = button.dataset;
  void perform('/api/host/decision', { requestId, decision }, decision === 'approve' ? '已批准设备连接。' : '已拒绝配对请求。');
});
$('active-sessions').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-session-id]');
  if (!button) return;
  const device = currentState.sessions.find((session) => session.id === button.dataset.sessionId);
  if (!device) return;
  confirmAction('撤销设备授权？', `「${device.name}」将断开连接，下次需要重新配对。`, '撤销授权',
    () => perform('/api/host/revoke', { tokenId: device.id }, '已撤销此设备的授权。'));
});
$('refresh-code').addEventListener('click', () => {
  const refresh = () => perform('/api/host/code', {}, '已生成新的配对码。');
  if (currentState.requests.length) {
    confirmAction('刷新配对码？', '当前待确认的请求会失效，设备需要使用新码重新申请。', '确认刷新', refresh);
  } else void refresh();
});
$('revoke-all').addEventListener('click', () => {
  confirmAction('撤销全部授权？', '所有设备将断开连接，待确认的请求也会取消。下次连接需要重新配对。', '全部撤销',
    () => perform('/api/host/revoke', { all: true }, '已撤销全部设备授权。'));
});
$('stop-service').addEventListener('click', () => {
  confirmAction('结束 NearRemote 服务？', '所有设备将断开连接。已批准的设备会保留授权，重新启动服务后可以继续连接。', '结束服务',
    () => perform('/api/host/shutdown', {}));
});
$('confirm-cancel').addEventListener('click', () => dialog.close());
$('retry-host').addEventListener('click', () => {
  if (needsReload) location.reload();
  else void poll();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) cancelPoll();
  else void poll();
});
let expiryTimer = setInterval(updateExpiry, 1000);
window.addEventListener('pagehide', () => {
  cancelPoll();
  clearInterval(expiryTimer);
});
window.addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  expiryTimer = setInterval(updateExpiry, 1000);
  void poll();
});
if (!hostToken || hostToken === '__HOST_TOKEN__') {
  showUnavailable('无法连接', '请在运行服务的电脑上，通过本机管理地址打开此页面。', true);
} else void poll();
