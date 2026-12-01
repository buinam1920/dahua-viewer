import { Go2RtcPlayer, clearWebRtcCache } from './player.js?v=2.4';

const PROXY_BASE = 'http://127.0.0.1:1985';
const STORAGE_KEY = 'dahua_viewer_cfg_v1';
const UI_STATE_KEY = 'dahua_viewer_ui_v2';
const VALID_LAYOUTS = [1, 4, 6, 9, 16];
const ZOOM_STEPS = [24, 12, 6, 3, 1, 0.5, 0.1667];

const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, '0');
const fmtTime = (sec) => {
  const s = Math.max(0, Math.min(86399, Math.floor(sec)));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
};
const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const shiftDateStr = (dateStr, days) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d + days);
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
};

// ---- Uniform Inline SVG Icons ----
const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  mute: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>',
  unmute: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/>',
  playback: '<polyline points="1 4 1 10 7 10"/><path d="M3.5 15a9 9 0 1 0 2.1-9.4L1 10"/>',
  camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
  maximize: '<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>',
  grid: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>',
  reload: '<polyline points="23 4 23 10 17 10"/><path d="M20.5 15a9 9 0 1 1-2.1-9.4L23 10"/>',
  promote: '<polyline points="17 11 12 6 7 11"/><polyline points="17 18 12 13 7 18"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  play: '<polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6" y="4" width="4" height="16" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" fill="currentColor" stroke="none"/>',
};

function makeIcon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.innerHTML = ICONS[name] || '';
  return svg;
}

function setBtnIcon(btn, name) {
  btn.replaceChildren(makeIcon(name));
}

// ---- Toast & Shutter Feedback ----
function showToast(msg, type = 'info', ms = 2600) {
  const stack = $('toast-stack');
  if (!stack) return;
  while (stack.children.length >= 4) stack.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  stack.append(el);
  setTimeout(() => { el.remove(); }, ms);
}

function flashShutter(container) {
  if (!container) return;
  const f = document.createElement('div');
  f.className = 'shutter-flash';
  container.append(f);
  setTimeout(() => f.remove(), 250);
}

// ---- State ----
let cfg = null;
let cameras = []; // [{ channel, name }]
let cameraOrder = []; // saved channel order
let activeTab = 'live';
let layout = 4;
let page = 0;
let prevLayout = 4;
let prevPage = 0;
let fitContain = false;
let globalHd = false;
let selectedChannel = null;
let tileEntries = []; // [{ cam, slotIdx, tile, video, status, hdBtn, statsEl, muteBtn, zoomCtl, player }]
let tileOverrides = new Map(); // channel -> 'hd' | 'sd'
let channelState = new Map(); // channel -> 'playing' | 'connecting' | 'reconnecting' | 'error'
let mountTimers = [];
let draggedChannel = null;

// Auto-pause Live when minimized
let livePausedByMinimize = false;
let minimizePauseTimer = null;

// Playback state
let pbPlayer = null;
let pbSegments = []; // [{ startSec, endSec, motion, filePath }]
let pbPlayheadSec = 0;
let pbAnchorSec = 0;
let pbWindowEndSec = 0;
let pbFirstPts = null;
let pbSpeed = 1;
let pbClockTimer = null;
let pbSessionSeq = 0;
let pbLoadSeq = 0;
let pbSeekDebounce = null;
let pbZoomHours = 24;
let pbViewStartSec = 0;
let pbDayCache = new Map(); // `${ch}|${dateStr}` -> segments
let pbOldestDate = null;
let pbOldestQueried = false;
let pbDownloading = false;
let pbZoomCtl = null;

// ---- Persistence ----
function loadCfg() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch { return null; }
}
function saveCfg(c) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(c));
}
function loadUiState() {
  try {
    const s = JSON.parse(localStorage.getItem(UI_STATE_KEY) || 'null');
    if (!s) return;
    if (VALID_LAYOUTS.includes(s.layout)) layout = s.layout;
    fitContain = !!s.fitContain;
    globalHd = !!s.globalHd;
    if (Array.isArray(s.cameraOrder)) cameraOrder = s.cameraOrder.map(Number).filter((n) => n > 0);
    if (s.sidebarCollapsed) $('sidebar').classList.add('collapsed');
    $('btn-fit').classList.toggle('active', fitContain);
    $('btn-global-hd').textContent = globalHd ? 'HD' : 'SD';
    $('btn-global-hd').classList.toggle('active', globalHd);
    document.querySelectorAll('.lay-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.layout) === layout));
  } catch {}
}
function saveUiState() {
  try {
    localStorage.setItem(UI_STATE_KEY, JSON.stringify({
      layout,
      fitContain,
      globalHd,
      cameraOrder: cameras.length ? cameras.map((c) => c.channel) : cameraOrder,
      sidebarCollapsed: $('sidebar').classList.contains('collapsed'),
    }));
  } catch {}
}

// ---- Reusable GPU Digital Zoom & Pan (0% CPU cost) ----
function attachZoomPan(container, videoEl, pillEl) {
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let panning = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let startTx = 0;
  let startTy = 0;
  let activeMove = null;
  let activeUp = null;

  function endPan() {
    panning = false;
    container.classList.remove('panning');
    if (activeMove) { window.removeEventListener('mousemove', activeMove); activeMove = null; }
    if (activeUp) { window.removeEventListener('mouseup', activeUp); activeUp = null; }
  }

  function clampPan() {
    if (scale <= 1) { tx = 0; ty = 0; return; }
    const r = container.getBoundingClientRect();
    const maxX = ((scale - 1) * r.width) / 2;
    const maxY = ((scale - 1) * r.height) / 2;
    tx = Math.max(-maxX, Math.min(maxX, tx));
    ty = Math.max(-maxY, Math.min(maxY, ty));
  }

  function apply() {
    clampPan();
    if (scale <= 1.01) {
      scale = 1;
      tx = 0;
      ty = 0;
      videoEl.style.transform = '';
      container.classList.remove('zoomed', 'panning');
      container.draggable = container.dataset.allowDrag === '1';
      if (pillEl) pillEl.classList.add('hidden');
    } else {
      videoEl.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`;
      container.classList.add('zoomed');
      container.draggable = false;
      if (pillEl) {
        pillEl.textContent = `${scale.toFixed(1)}× ✕`;
        pillEl.classList.remove('hidden');
      }
    }
  }

  function reset() {
    endPan();
    moved = false;
    scale = 1;
    tx = 0;
    ty = 0;
    apply();
  }

  if (pillEl) {
    pillEl.addEventListener('click', (e) => {
      e.stopPropagation();
      reset();
    });
  }

  container.addEventListener('wheel', (e) => {
    if (!videoEl.videoWidth) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.18 : (1 / 1.18);
    const next = Math.max(1, Math.min(5, scale * factor));
    if (next === scale) return;
    if (next > 1) {
      const r = container.getBoundingClientRect();
      const ox = e.clientX - (r.left + r.width / 2);
      const oy = e.clientY - (r.top + r.height / 2);
      const ratio = next / scale;
      tx = tx * ratio - ox * (ratio - 1);
      ty = ty * ratio - oy * (ratio - 1);
    }
    scale = next;
    apply();
  }, { passive: false });

  container.addEventListener('mousedown', (e) => {
    moved = false;
    if (scale <= 1 || e.button !== 0) return;
    if (e.target.closest('button')) return;
    e.preventDefault();
    endPan();
    panning = true;
    startX = e.clientX;
    startY = e.clientY;
    startTx = tx;
    startTy = ty;
    container.classList.add('panning');

    activeMove = (ev) => {
      if (!panning) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
      tx = startTx + dx;
      ty = startTy + dy;
      apply();
    };
    activeUp = () => endPan();
    window.addEventListener('mousemove', activeMove);
    window.addEventListener('mouseup', activeUp);
  });

  return {
    reset,
    destroy: endPan,
    isZoomed: () => scale > 1,
    consumePan: () => {
      if (!moved) return false;
      moved = false;
      return true;
    },
  };
}

// ---- Dahua CGI via local proxy (with per-session token) ----
function proxyHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (window.__DAHUA_PROXY_TOKEN__) {
    h['X-Dahua-Token'] = window.__DAHUA_PROXY_TOKEN__;
  }
  return h;
}

async function dahuaCgi(uri, { config = cfg, timeoutMs = 10000 } = {}) {
  const res = await fetch(`${PROXY_BASE}/cgi`, {
    method: 'POST',
    headers: proxyHeaders(),
    body: JSON.stringify({
      host: config.host,
      port: config.httpPort || 80,
      user: config.user,
      pass: config.pass,
      uri,
      timeoutMs,
    }),
  });
  const data = await res.json();
  if (!data.ok) {
    const err = new Error(`HTTP ${data.status || 'err'}: ${data.body || data.error || ''}`);
    err.status = data.status || res.status || 0;
    throw err;
  }
  return data.body || '';
}

function parseKV(body) {
  const out = {};
  for (const line of String(body).split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > -1) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

// ---- Register RTSP streams in go2rtc (PATCH only — safe in-memory, never calls DELETE) ----
function rtspUrl(channel, subtype) {
  const u = encodeURIComponent(cfg.user);
  const p = encodeURIComponent(cfg.pass);
  return `rtsp://${u}:${p}@${cfg.host}:${cfg.rtspPort || 554}/cam/realmonitor?channel=${channel}&subtype=${subtype}`;
}

async function registerStream(name, src) {
  const url = `/api/streams?name=${encodeURIComponent(name)}&src=${encodeURIComponent(src)}`;
  const res = await fetch(url, { method: 'PATCH' });
  if (!res.ok) throw new Error(`go2rtc stream error ${res.status}`);
}

async function registerAllLiveStreams() {
  for (const cam of cameras) {
    await registerStream(`ch${cam.channel}_sd`, rtspUrl(cam.channel, 1));
    await registerStream(`ch${cam.channel}_hd`, rtspUrl(cam.channel, 0));
  }
}

function applySavedCameraOrder(rawList) {
  if (!cameraOrder.length) return rawList;
  const byCh = new Map(rawList.map((c) => [c.channel, c]));
  const ordered = [];
  for (const ch of cameraOrder) {
    if (byCh.has(ch)) {
      ordered.push(byCh.get(ch));
      byCh.delete(ch);
    }
  }
  for (const rest of byCh.values()) ordered.push(rest);
  return ordered;
}

// ---- Connect (verifies 401 BEFORE opening RTSP streams to prevent Dahua account lockout) ----
async function connectDevice(newCfg) {
  let devModel = '';
  const titles = {};
  let detectedCount = 0;

  try {
    const devRaw = await dahuaCgi('/cgi-bin/magicBox.cgi?action=getDeviceType', { config: newCfg, timeoutMs: 6000 });
    devModel = parseKV(devRaw).type || '';
  } catch (err) {
    if (err.status === 401) {
      throw new Error('Sai tài khoản hoặc mật khẩu (401) — đã dừng để tránh khóa đầu ghi.');
    }
    console.warn('getDeviceType failed:', err.message);
  }

  try {
    const titleRaw = await dahuaCgi('/cgi-bin/configManager.cgi?action=getConfig&name=ChannelTitle', { config: newCfg, timeoutMs: 6000 });
    for (const [k, v] of Object.entries(parseKV(titleRaw))) {
      const m = k.match(/table\.ChannelTitle\[(\d+)\]\.Name/);
      if (m && v) titles[+m[1]] = v;
    }
    detectedCount = Object.keys(titles).length;
  } catch (err) {
    if (err.status === 401) {
      throw new Error('Sai tài khoản hoặc mật khẩu (401) — đã dừng để tránh khóa đầu ghi.');
    }
  }

  cfg = newCfg;
  destroyLivePlayers();
  stopPlayback();
  clearWebRtcCache();
  channelState.clear();
  pbDayCache.clear();
  pbOldestDate = null;
  pbOldestQueried = false;
  $('pb-oldest').classList.add('hidden');

  const count = Math.max(1, Math.min(32, Number(cfg.channels) || detectedCount || 11));
  const rawCams = [];
  for (let i = 0; i < count; i++) {
    rawCams.push({ channel: i + 1, name: titles[i] || `Kênh ${i + 1}` });
  }
  cameras = applySavedCameraOrder(rawCams);

  await registerAllLiveStreams();

  $('sb-dev-name').textContent = cfg.name || cfg.host;
  $('sb-cam-count').textContent = `${cameras.length}`;
  $('dev-pill-text').textContent = `${cfg.name || cfg.host}${devModel ? ` · ${devModel}` : ''} · ${cfg.host}`;
  $('dev-dot').className = 'dev-dot online';

  $('pb-camera').replaceChildren(...[...cameras].sort((a, b) => a.channel - b.channel).map((c) => {
    const opt = document.createElement('option');
    opt.value = c.channel;
    opt.textContent = `${c.name} (CH${c.channel})`;
    return opt;
  }));

  renderSidebar();
  if (activeTab === 'live') {
    livePausedByMinimize = false;
    $('paused-banner').classList.add('hidden');
    renderLiveGrid();
  } else {
    loadPlaybackDay();
  }
}

// ---- Sidebar ----
function visibleChannels() {
  const start = page * layout;
  return new Set(cameras.slice(start, start + layout).map((c) => c.channel));
}

function dotClassFor(ch, isShown) {
  if (!isShown) return 'cam-dot';
  const st = channelState.get(ch);
  if (st === 'playing') return 'cam-dot st-playing';
  if (st === 'connecting' || st === 'reconnecting') return 'cam-dot st-connecting';
  if (st === 'error' || st === 'auth_error' || st === 'codec_error') return 'cam-dot st-error';
  return 'cam-dot st-on';
}

function updateSidebarDot(ch) {
  const dot = document.querySelector(`.cam-item[data-ch="${ch}"] .cam-dot`);
  if (!dot) return;
  dot.className = dotClassFor(ch, visibleChannels().has(ch));
}

function renderSidebar() {
  const q = $('cam-search').value.trim().toLowerCase();
  const shown = visibleChannels();
  const list = $('cam-list');
  list.replaceChildren();

  for (const cam of cameras) {
    if (q && !`${cam.name} ch ${cam.channel}`.toLowerCase().includes(q)) continue;
    const isShown = shown.has(cam.channel);
    const item = document.createElement('div');
    item.className = 'cam-item' + (isShown ? ' on-screen' : '') + (selectedChannel === cam.channel ? ' selected' : '');
    item.dataset.ch = String(cam.channel);
    item.draggable = true;
    item.title = 'Click để tới kênh · Double-click để phóng to HD · Kéo thả vào ô lưới';

    const dot = document.createElement('span');
    dot.className = dotClassFor(cam.channel, isShown);
    const nameSpan = document.createElement('span');
    nameSpan.className = 'cam-name-txt';
    nameSpan.textContent = cam.name;
    const chSpan = document.createElement('span');
    chSpan.className = 'cam-ch';
    chSpan.textContent = `CH${cam.channel}`;
    item.append(dot, nameSpan, chSpan);

    item.addEventListener('dragstart', (e) => {
      draggedChannel = cam.channel;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(cam.channel));
    });
    item.addEventListener('dragend', () => { draggedChannel = null; });

    item.onclick = () => {
      selectedChannel = cam.channel;
      if (activeTab === 'playback') {
        $('pb-camera').value = cam.channel;
        loadPlaybackDay();
      } else {
        const idx = cameras.findIndex((c) => c.channel === cam.channel);
        if (idx >= 0) {
          page = Math.floor(idx / layout);
          renderLiveGrid();
        }
      }
      renderSidebar();
    };
    item.ondblclick = () => {
      if (activeTab !== 'live') switchTab('live');
      maximizeChannel(cam.channel);
    };
    list.append(item);
  }
}
$('cam-search').addEventListener('input', renderSidebar);

// ---- Live Grid ----
function clearMountTimers() {
  for (const t of mountTimers) clearTimeout(t);
  mountTimers = [];
}

function destroyLivePlayers() {
  clearMountTimers();
  for (const entry of tileEntries) {
    if (entry.mountTimer) { clearTimeout(entry.mountTimer); entry.mountTimer = null; }
    if (entry.zoomCtl) entry.zoomCtl.destroy();
    if (entry.player) entry.player.destroy();
    entry.player = null;
  }
  tileEntries = [];
  channelState.clear();
  renderSidebar();
}

function totalPages() {
  return Math.max(1, Math.ceil(cameras.length / layout));
}

function updateTileChrome(entry) {
  const cam = entry.cam;
  if (entry.nameEl) entry.nameEl.textContent = `${cam.name} · CH${cam.channel}`;
  if (entry.corner) entry.corner.textContent = cam.name;
  const useHd = tileOverrides.has(cam.channel)
    ? tileOverrides.get(cam.channel) === 'hd'
    : (layout === 1 || isHeroSlot(entry) || globalHd);
  entry.hdBtn.textContent = useHd ? 'HD' : 'SD';
  entry.hdBtn.classList.toggle('hd', useHd);
  entry.tile.classList.toggle('active-tile', selectedChannel === cam.channel);
}

function swapCameraToSlot(srcChannel, targetGlobalIdx) {
  const srcIdx = cameras.findIndex((c) => c.channel === srcChannel);
  if (srcIdx < 0 || targetGlobalIdx < 0 || targetGlobalIdx >= cameras.length || srcIdx === targetGlobalIdx) return;

  const baseIdx = page * layout;
  const targetCam = cameras[targetGlobalIdx];
  const srcCam = cameras[srcIdx];

  // Clear conflicting HD/SD override when promoting into or demoting out of the Hero slot
  if (layout === 6 && targetGlobalIdx === baseIdx) {
    if (tileOverrides.get(srcCam.channel) === 'sd') tileOverrides.delete(srcCam.channel);
    if (tileOverrides.get(targetCam.channel) === 'hd') tileOverrides.delete(targetCam.channel);
  } else if (layout === 6 && srcIdx === baseIdx) {
    if (tileOverrides.get(targetCam.channel) === 'sd') tileOverrides.delete(targetCam.channel);
    if (tileOverrides.get(srcCam.channel) === 'hd') tileOverrides.delete(srcCam.channel);
  }

  cameras[srcIdx] = targetCam;
  cameras[targetGlobalIdx] = srcCam;
  cameraOrder = cameras.map((c) => c.channel);
  saveUiState();

  // If both swapped cameras are on the current page, swap ONLY those 2 tiles in-place so other tiles never reconnect!
  const aEntry = tileEntries.find((e) => e.slotIdx === srcIdx - baseIdx);
  const bEntry = tileEntries.find((e) => e.slotIdx === targetGlobalIdx - baseIdx);
  if (aEntry && bEntry && activeTab === 'live') {
    aEntry.cam = cameras[srcIdx];
    bEntry.cam = cameras[targetGlobalIdx];
    aEntry.zoomCtl?.reset();
    bEntry.zoomCtl?.reset();
    updateTileChrome(aEntry);
    updateTileChrome(bEntry);
    if (!livePausedByMinimize) {
      mountTilePlayer(aEntry);
      mountTilePlayer(bEntry);
    }
    renderSidebar();
    return;
  }

  renderLiveGrid();
}

function maximizeChannel(ch) {
  const idx = cameras.findIndex((c) => c.channel === ch);
  if (idx < 0) return;
  if (layout !== 1) {
    prevLayout = layout;
    prevPage = page;
    setLayout(1, idx);
  } else {
    setLayout(prevLayout || 4, prevPage || 0);
  }
}

function setLayout(newLayout, newPage = 0) {
  layout = VALID_LAYOUTS.includes(newLayout) ? newLayout : 4;
  const maxP = totalPages() - 1;
  page = Math.max(0, Math.min(maxP, newPage));
  document.querySelectorAll('.lay-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.layout) === layout));
  saveUiState();
  if (activeTab === 'live') renderLiveGrid();
}

function captureSnapshot(videoEl, label, container) {
  if (!videoEl || !videoEl.videoWidth) {
    showToast('Chưa có khung hình để chụp', 'warn');
    return;
  }
  flashShutter(container);
  const c = document.createElement('canvas');
  c.width = videoEl.videoWidth;
  c.height = videoEl.videoHeight;
  c.getContext('2d').drawImage(videoEl, 0, 0);
  const fname = `${label.replace(/[^\w-]+/g, '_')}_${Date.now()}.jpg`;
  const a = document.createElement('a');
  a.href = c.toDataURL('image/jpeg', 0.92);
  a.download = fname;
  a.click();
  showToast(`Đã lưu ảnh ${label}`, 'ok');
}

function isHeroSlot(entry) {
  return layout === 6 && entry.slotIdx === 0;
}

function mountTilePlayer(entry) {
  if (entry.mountTimer) {
    clearTimeout(entry.mountTimer);
    entry.mountTimer = null;
  }
  if (entry.player) {
    entry.player.destroy();
    entry.player = null;
  }
  const ch = entry.cam.channel;
  const useHd = tileOverrides.has(ch)
    ? tileOverrides.get(ch) === 'hd'
    : (layout === 1 || isHeroSlot(entry) || globalHd);
  const srcName = `ch${ch}_${useHd ? 'hd' : 'sd'}`;

  entry.hdBtn.textContent = useHd ? 'HD' : 'SD';
  entry.hdBtn.classList.toggle('hd', useHd);
  if (entry.statsEl) entry.statsEl.textContent = '';
  entry.status.classList.remove('hidden');
  entry.status.textContent = 'Đang kết nối…';
  channelState.set(ch, 'connecting');
  updateSidebarDot(ch);

  entry.player = new Go2RtcPlayer(entry.video, srcName, {
    live: true,
    onStats: (s) => {
      if (!entry.statsEl) return;
      const parts = [s.mode];
      if (s.height) parts.push(`${s.height}p`);
      if (s.fps) parts.push(`${s.fps}fps`);
      if (s.bufferSec !== null) parts.push(`${s.bufferSec.toFixed(1)}s`);
      if (s.dropped > 0) parts.push(`drop ${s.dropped}`);
      entry.statsEl.textContent = parts.join(' · ');
    },
    onState: (st, msg) => {
      channelState.set(ch, st);
      updateSidebarDot(ch);
      if (st === 'playing') {
        entry.status.classList.add('hidden');
      } else if (st === 'connecting') {
        if (entry.statsEl) entry.statsEl.textContent = '';
        entry.status.classList.remove('hidden');
        entry.status.textContent = 'Đang kết nối…';
      } else if (st === 'reconnecting') {
        if (entry.statsEl) entry.statsEl.textContent = '';
        entry.status.classList.remove('hidden');
        entry.status.textContent = 'Đang kết nối lại…';
      } else if (st === 'auth_error') {
        entry.status.classList.remove('hidden');
        entry.status.textContent = 'Sai mật khẩu (401) — đã dừng kết nối lại';
      } else if (st === 'codec_error') {
        entry.status.classList.remove('hidden');
        entry.status.textContent = /H265/i.test(msg)
          ? 'Kênh đang dùng H.265 (bấm nút phía trên để đổi sang H.264)'
          : (/MJPEG/i.test(msg) ? 'Kênh đang dùng MJPEG (bấm nút phía trên để đổi sang H.264)' : msg);
        $('codec-banner')?.classList.remove('hidden');
      } else if (st === 'error') {
        entry.status.classList.remove('hidden');
        entry.status.textContent = msg || 'Mất tín hiệu';
      }
    },
  });
}

function scheduleTileMounts(entries) {
  clearMountTimers();
  if (entries.length <= 1) {
    if (entries[0]) mountTilePlayer(entries[0]);
    return;
  }
  // Stagger multi-tile startup (~90ms/tile) to prevent dual-core CPU & NVR RTSP spikes
  entries.forEach((entry, idx) => {
    const t = setTimeout(() => {
      entry.mountTimer = null;
      if (activeTab !== 'live' || livePausedByMinimize) return;
      if (!tileEntries.includes(entry) || entry.player) return;
      mountTilePlayer(entry);
    }, idx * 90);
    entry.mountTimer = t;
    mountTimers.push(t);
  });
}

function renderLiveGrid() {
  destroyLivePlayers();
  $('codec-banner')?.classList.add('hidden');
  const grid = $('live-grid');
  grid.className = `live-grid g-${layout}`;
  grid.replaceChildren();

  const maxP = totalPages();
  if (page >= maxP) page = maxP - 1;
  $('pager-label').textContent = `${page + 1} / ${maxP}`;
  $('btn-prev-page').disabled = page <= 0;
  $('btn-next-page').disabled = page >= maxP - 1;

  const baseIdx = page * layout;
  const slice = cameras.slice(baseIdx, baseIdx + layout);

  for (let i = 0; i < layout; i++) {
    const cam = slice[i];
    const globalIdx = baseIdx + i;
    const tile = document.createElement('div');
    tile.className = 'tile' + (fitContain ? ' fit-contain' : '') + (cam && selectedChannel === cam.channel ? ' active-tile' : '');

    if (!cam) {
      const empty = document.createElement('div');
      empty.className = 'tile-status';
      empty.style.opacity = '.25';
      empty.textContent = 'Trống';
      tile.append(empty);
      grid.append(tile);
      continue;
    }

    const entry = {
      cam,
      slotIdx: i,
      tile,
      video: null,
      status: null,
      nameEl: null,
      corner: null,
      hdBtn: null,
      statsEl: null,
      muteBtn: null,
      zoomCtl: null,
      mountTimer: null,
      player: null,
    };

    tile.dataset.allowDrag = '1';
    tile.draggable = true;
    tile.addEventListener('dragstart', (e) => {
      if (tile.classList.contains('zoomed')) { e.preventDefault(); return; }
      draggedChannel = entry.cam.channel;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(entry.cam.channel));
    });
    tile.addEventListener('dragend', () => { draggedChannel = null; });
    tile.addEventListener('dragover', (e) => {
      if (draggedChannel === null || draggedChannel === entry.cam.channel) return;
      e.preventDefault();
      tile.classList.add('drag-over');
    });
    tile.addEventListener('dragleave', () => tile.classList.remove('drag-over'));
    tile.addEventListener('drop', (e) => {
      e.preventDefault();
      tile.classList.remove('drag-over');
      const srcCh = draggedChannel || Number(e.dataTransfer.getData('text/plain'));
      draggedChannel = null;
      if (srcCh && srcCh !== entry.cam.channel) swapCameraToSlot(srcCh, globalIdx);
    });

    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;

    const status = document.createElement('div');
    status.className = 'tile-status';
    status.textContent = livePausedByMinimize ? 'Đã tạm dừng khi thu nhỏ' : 'Đang kết nối…';

    const overlay = document.createElement('div');
    overlay.className = 'tile-overlay';
    const nameEl = document.createElement('span');
    nameEl.className = 'tile-name';

    const hdBtn = document.createElement('button');
    hdBtn.className = 'tile-badge';
    hdBtn.title = 'Đổi luồng chính (HD) / luồng phụ (SD) chỉ riêng kênh này';

    const statsEl = document.createElement('span');
    statsEl.className = 'tile-stats';

    const muteBtn = document.createElement('button');
    muteBtn.className = 'tile-act';
    setBtnIcon(muteBtn, 'mute');
    muteBtn.title = 'Bật / tắt âm thanh';
    muteBtn.onclick = (e) => {
      e.stopPropagation();
      video.muted = !video.muted;
      setBtnIcon(muteBtn, video.muted ? 'mute' : 'unmute');
      muteBtn.classList.toggle('active', !video.muted);
      if (entry.player) entry.player.setAudioEnabled(!video.muted);
    };

    const reloadBtn = document.createElement('button');
    reloadBtn.className = 'tile-act';
    setBtnIcon(reloadBtn, 'reload');
    reloadBtn.title = 'Kết nối lại kênh này';
    reloadBtn.onclick = (e) => {
      e.stopPropagation();
      mountTilePlayer(entry);
      showToast(`Đang tải lại ${entry.cam.name}…`);
    };

    const pbBtn = document.createElement('button');
    pbBtn.className = 'tile-act';
    setBtnIcon(pbBtn, 'playback');
    pbBtn.title = 'Xem lại kênh này';
    pbBtn.onclick = (e) => {
      e.stopPropagation();
      selectedChannel = entry.cam.channel;
      $('pb-camera').value = entry.cam.channel;
      switchTab('playback');
    };

    const snapBtn = document.createElement('button');
    snapBtn.className = 'tile-act';
    setBtnIcon(snapBtn, 'camera');
    snapBtn.title = 'Chụp ảnh';
    snapBtn.onclick = (e) => { e.stopPropagation(); captureSnapshot(video, entry.cam.name, tile); };

    const maxBtn = document.createElement('button');
    maxBtn.className = 'tile-act';
    setBtnIcon(maxBtn, layout === 1 ? 'grid' : 'maximize');
    maxBtn.title = layout === 1 ? 'Quay lại lưới' : 'Phóng to HD';
    maxBtn.onclick = (e) => { e.stopPropagation(); maximizeChannel(entry.cam.channel); };

    const sp = document.createElement('span');
    sp.className = 'spacer';
    overlay.append(nameEl, hdBtn, statsEl, sp);
    if (layout === 6 && i > 0) {
      const promoteBtn = document.createElement('button');
      promoteBtn.className = 'tile-act';
      setBtnIcon(promoteBtn, 'promote');
      promoteBtn.title = 'Đưa lên khung chính HD';
      promoteBtn.onclick = (e) => {
        e.stopPropagation();
        swapCameraToSlot(entry.cam.channel, baseIdx);
      };
      overlay.append(promoteBtn);
    }
    overlay.append(muteBtn, reloadBtn, pbBtn, snapBtn, maxBtn);

    const corner = document.createElement('div');
    corner.className = 'tile-corner';

    const zoomPill = document.createElement('button');
    zoomPill.type = 'button';
    zoomPill.className = 'zoom-pill hidden';
    zoomPill.title = 'Bấm để đặt lại thu phóng (1×)';

    tile.append(video, status, overlay, corner, zoomPill);
    const zoomCtl = attachZoomPan(tile, video, zoomPill);

    tile.onclick = () => {
      if (zoomCtl.consumePan()) return;
      selectedChannel = entry.cam.channel;
      grid.querySelectorAll('.tile').forEach((t) => t.classList.remove('active-tile'));
      tile.classList.add('active-tile');
      renderSidebar();
    };
    tile.ondblclick = () => {
      if (zoomCtl.isZoomed()) { zoomCtl.reset(); return; }
      maximizeChannel(entry.cam.channel);
    };

    grid.append(tile);

    entry.video = video;
    entry.status = status;
    entry.nameEl = nameEl;
    entry.corner = corner;
    entry.hdBtn = hdBtn;
    entry.statsEl = statsEl;
    entry.muteBtn = muteBtn;
    entry.zoomCtl = zoomCtl;
    updateTileChrome(entry);

    hdBtn.onclick = (e) => {
      e.stopPropagation();
      const ch = entry.cam.channel;
      const curHd = tileOverrides.has(ch)
        ? tileOverrides.get(ch) === 'hd'
        : (layout === 1 || isHeroSlot(entry) || globalHd);
      tileOverrides.set(ch, curHd ? 'sd' : 'hd');
      mountTilePlayer(entry);
    };

    tileEntries.push(entry);
  }

  if (!livePausedByMinimize) {
    scheduleTileMounts(tileEntries);
  }
  renderSidebar();
}

// ---- Auto-pause Live when window is minimized (saves CPU & Tailscale bandwidth) ----
function handleAppMinimized(isMin) {
  clearTimeout(minimizePauseTimer);
  if (isMin) {
    if (activeTab !== 'live' || !cameras.length || livePausedByMinimize) return;
    minimizePauseTimer = setTimeout(() => {
      if (activeTab !== 'live') return;
      livePausedByMinimize = true;
      clearMountTimers();
      for (const entry of tileEntries) {
        if (entry.mountTimer) { clearTimeout(entry.mountTimer); entry.mountTimer = null; }
        if (entry.player) {
          entry.player.destroy();
          entry.player = null;
        }
        entry.status.classList.remove('hidden');
        entry.status.textContent = 'Đã tạm dừng khi thu nhỏ';
      }
      channelState.clear();
      renderSidebar();
      $('paused-banner').classList.remove('hidden');
    }, 2000);
  } else if (livePausedByMinimize) {
    resumeLiveFromMinimize();
  }
}

function resumeLiveFromMinimize() {
  livePausedByMinimize = false;
  $('paused-banner').classList.add('hidden');
  if (activeTab === 'live' && cameras.length) {
    const toMount = tileEntries.filter((e) => !e.player);
    scheduleTileMounts(toMount);
  }
}

window.addEventListener('app-minimized', (e) => handleAppMinimized(!!e.detail));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) handleAppMinimized(true);
  else handleAppMinimized(false);
});
$('btn-resume-live').onclick = resumeLiveFromMinimize;

// ---- Playback (Dahua RTSP Playback + CGI Timeline + Zero-RAM Clip Export) ----
function syncPbPlayIcon() {
  const v = $('pb-video');
  const playing = !!(v && !v.paused && !v.ended && pbPlayer);
  setBtnIcon($('pb-toggle'), playing ? 'pause' : 'play');
}

function stopPlayback() {
  pbSessionSeq++;
  clearTimeout(pbSeekDebounce);
  clearInterval(pbClockTimer);
  pbClockTimer = null;
  pbFirstPts = null;
  if (pbPlayer) {
    pbPlayer.destroy();
    pbPlayer = null;
  }
  if (pbZoomCtl) pbZoomCtl.reset();
  syncPbPlayIcon();
}

function parseDahuaDateTimeSec(str, targetDate) {
  const m = String(str || '').match(/(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{1,2}):(\d{1,2})/);
  if (!m) return null;
  const d = m[1];
  if (d < targetDate) return 0;
  if (d > targetDate) return 86399;
  return (+m[2]) * 3600 + (+m[3]) * 60 + (+m[4]);
}

async function findRecordings(channel, dateStr) {
  const createRes = parseKV(await dahuaCgi('/cgi-bin/mediaFileFind.cgi?action=factory.create'));
  const obj = (createRes.result || '').trim();
  if (!obj) throw new Error('Không tạo được phiên mediaFileFind');
  const start = `${dateStr} 00:00:00`;
  const end = `${dateStr} 23:59:59`;
  const items = [];
  try {
    const q = `/cgi-bin/mediaFileFind.cgi?action=findFile&object=${encodeURIComponent(obj)}`
      + `&condition.Channel=${channel}`
      + `&condition.StartTime=${encodeURIComponent(start)}`
      + `&condition.EndTime=${encodeURIComponent(end)}`
      + `&condition.Types[0]=dav`;
    await dahuaCgi(q);
    for (let g = 0; g < 100; g++) {
      const kv = parseKV(await dahuaCgi(`/cgi-bin/mediaFileFind.cgi?action=findNextFile&object=${encodeURIComponent(obj)}&count=100`));
      const found = parseInt(kv.found, 10) || 0;
      if (!found) break;
      const byIdx = {};
      for (const [k, v] of Object.entries(kv)) {
        const m = k.match(/items\[(\d+)\]\.(.+)/);
        if (m) (byIdx[m[1]] ||= {})[m[2]] = v;
      }
      for (const it of Object.values(byIdx)) {
        if (!it.StartTime || !it.EndTime) continue;
        const s = parseDahuaDateTimeSec(it.StartTime, dateStr);
        const e = parseDahuaDateTimeSec(it.EndTime, dateStr);
        if (s === null || e === null) continue;
        const endSec = Math.max(s + 1, e);
        const evs = Object.keys(it)
          .filter((k) => k.startsWith('Events[') || k.startsWith('Flags['))
          .map((k) => it[k]);
        const filePath = it.FilePath || '';
        items.push({
          startSec: s,
          endSec,
          motion: evs.some((ev) => /motion|smartmotion|^MD$|alarm|event/i.test(ev)) || /\[M\]|\[A\]/i.test(filePath),
          filePath,
        });
      }
      if (found < 100) break;
    }
  } finally {
    try { await dahuaCgi(`/cgi-bin/mediaFileFind.cgi?action=close&object=${encodeURIComponent(obj)}`, { timeoutMs: 4000 }); } catch {}
    try { await dahuaCgi(`/cgi-bin/mediaFileFind.cgi?action=destroy&object=${encodeURIComponent(obj)}`, { timeoutMs: 4000 }); } catch {}
  }
  items.sort((a, b) => a.startSec - b.startSec);
  return items;
}

async function queryOldestRecordingDate(channel) {
  if (pbOldestQueried || !cfg) return;
  pbOldestQueried = true;
  let obj = '';
  try {
    const createRes = parseKV(await dahuaCgi('/cgi-bin/mediaFileFind.cgi?action=factory.create', { timeoutMs: 5000 }));
    obj = (createRes.result || '').trim();
    if (!obj) return;
    const end = `${todayStr()} 23:59:59`;
    const q = `/cgi-bin/mediaFileFind.cgi?action=findFile&object=${encodeURIComponent(obj)}`
      + `&condition.Channel=${channel}`
      + `&condition.StartTime=${encodeURIComponent('2015-01-01 00:00:00')}`
      + `&condition.EndTime=${encodeURIComponent(end)}`
      + `&condition.Types[0]=dav`;
    await dahuaCgi(q, { timeoutMs: 8000 });
    const kv = parseKV(await dahuaCgi(`/cgi-bin/mediaFileFind.cgi?action=findNextFile&object=${encodeURIComponent(obj)}&count=1`, { timeoutMs: 6000 }));
    const st = kv['items[0].StartTime'] || '';
    const m = st.match(/(\d{4}-\d{2}-\d{2})/);
    if (m) {
      pbOldestDate = m[1];
      const btn = $('pb-oldest');
      btn.textContent = `Cũ nhất: ${pbOldestDate}`;
      btn.classList.remove('hidden');
    }
  } catch {
    // Non-critical helper
  } finally {
    if (obj) {
      try { await dahuaCgi(`/cgi-bin/mediaFileFind.cgi?action=close&object=${encodeURIComponent(obj)}`, { timeoutMs: 3000 }); } catch {}
      try { await dahuaCgi(`/cgi-bin/mediaFileFind.cgi?action=destroy&object=${encodeURIComponent(obj)}`, { timeoutMs: 3000 }); } catch {}
    }
  }
}

function centerTimelineOn(sec) {
  const span = pbZoomHours * 3600;
  if (span >= 86400) {
    pbViewStartSec = 0;
  } else {
    pbViewStartSec = Math.max(0, Math.min(86400 - span, sec - span / 2));
  }
}

function syncZoomButtons() {
  document.querySelectorAll('.zoom-btn').forEach((b) => {
    const z = Number(b.dataset.zoom);
    b.classList.toggle('active', Math.abs(z - pbZoomHours) < 0.01);
  });
}

function drawTimeline() {
  const canvas = $('timeline-canvas');
  if (!canvas || !canvas.parentElement) return;
  const rect = canvas.parentElement.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;

  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.floor(rect.width * dpr));
  canvas.height = Math.max(1, Math.floor(rect.height * dpr));
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const w = rect.width;
  const h = rect.height;

  const viewSpan = pbZoomHours * 3600;
  const viewStart = pbViewStartSec;
  const viewEnd = viewStart + viewSpan;
  const toX = (s) => ((s - viewStart) / viewSpan) * w;

  ctx.fillStyle = '#0b0e14';
  ctx.fillRect(0, 0, w, h);

  // Recorded segments
  for (const seg of pbSegments) {
    if (seg.endSec < viewStart || seg.startSec > viewEnd) continue;
    const x1 = Math.max(0, toX(seg.startSec));
    const x2 = Math.min(w, Math.max(x1 + 1.5, toX(seg.endSec)));
    ctx.fillStyle = seg.motion ? '#f59e0b' : '#2563eb';
    ctx.fillRect(x1, 16, x2 - x1, h - 24);
  }

  // MSE locally seekable buffered ranges (matches tryBufferedSeek inner margins: +0.15s / -0.5s)
  if (pbPlayer && pbFirstPts !== null) {
    const v = $('pb-video');
    if (v && v.buffered && v.buffered.length > 0) {
      ctx.fillStyle = '#10b981';
      for (let i = 0; i < v.buffered.length; i++) {
        const bs = pbAnchorSec + (v.buffered.start(i) + 0.15 - pbFirstPts);
        const be = pbAnchorSec + (v.buffered.end(i) - 0.5 - pbFirstPts);
        if (be <= bs || be < viewStart || bs > viewEnd) continue;
        const x1 = Math.max(0, toX(bs));
        const x2 = Math.min(w, Math.max(x1 + 2, toX(be)));
        ctx.fillRect(x1, h - 5, x2 - x1, 4);
      }
    }
  }

  // Adaptive ticks (spaced cleanly at every zoom step: 24h/12h/6h/3h/1h/30m/10m)
  ctx.fillStyle = '#64748b';
  ctx.font = '10px Consolas, monospace';
  const step = pbZoomHours >= 24 ? 7200
    : pbZoomHours >= 12 ? 3600
    : pbZoomHours >= 6 ? 1800
    : pbZoomHours >= 3 ? 900
    : pbZoomHours >= 1 ? 300
    : pbZoomHours >= 0.5 ? 180
    : 60;
  const firstTick = Math.ceil(viewStart / step) * step;
  for (let s = firstTick; s <= viewEnd; s += step) {
    const x = Math.round(toX(s));
    ctx.fillRect(x, 0, 1, 11);
    if (x < w - 36) {
      const lbl = pbZoomHours < 1 ? fmtTime(s) : fmtTime(s).slice(0, 5);
      ctx.fillText(lbl, x + 3, 11);
    }
  }

  // Playhead
  if (pbPlayheadSec >= viewStart && pbPlayheadSec <= viewEnd && pbPlayheadSec >= 0) {
    const px = toX(pbPlayheadSec);
    ctx.fillStyle = '#ef4444';
    ctx.fillRect(px - 1, 0, 2, h);
  }
}

function renderSegmentDrawer() {
  $('pb-seg-count').textContent = String(pbSegments.length);
  const list = $('pb-seg-list');
  list.replaceChildren();
  for (const seg of pbSegments) {
    const row = document.createElement('div');
    row.className = 'seg-item' + (seg.motion ? ' motion' : '');
    const lbl = document.createElement('span');
    lbl.textContent = `${fmtTime(seg.startSec)} → ${fmtTime(seg.endSec)}`;
    const tag = document.createElement('span');
    tag.className = 'seg-tag';
    tag.textContent = seg.motion ? 'Motion' : 'Ghi';
    const dl = document.createElement('button');
    dl.className = 'seg-dl';
    setBtnIcon(dl, 'download');
    dl.title = 'Tải đoạn này (.dav)';
    dl.onclick = (e) => {
      e.stopPropagation();
      downloadClipRange(seg.startSec, Math.min(seg.endSec, seg.startSec + 1200));
    };
    row.append(lbl, tag, dl);
    row.onclick = () => requestSeek(seg.startSec, true);
    list.append(row);
  }
}

async function loadPlaybackDay(forceRefresh = false) {
  if (!cfg) return;
  const myLoadSeq = ++pbLoadSeq;
  stopPlayback();

  const ch = Number($('pb-camera').value) || 1;
  const dateStr = $('pb-date').value || todayStr();
  const cacheKey = `${ch}|${dateStr}`;
  const isPastDay = dateStr < todayStr();

  $('pb-info').textContent = 'Đang tải lịch sử…';
  pbSegments = [];
  renderSegmentDrawer();
  drawTimeline();

  queryOldestRecordingDate(ch);

  try {
    let segs;
    if (!forceRefresh && isPastDay && pbDayCache.has(cacheKey)) {
      segs = pbDayCache.get(cacheKey);
    } else {
      segs = await findRecordings(ch, dateStr);
      if (myLoadSeq !== pbLoadSeq) return;
      if (isPastDay) pbDayCache.set(cacheKey, segs);
    }
    if (myLoadSeq !== pbLoadSeq) return;

    pbSegments = segs;
    const motionCnt = segs.filter((s) => s.motion).length;
    $('pb-info').textContent = segs.length
      ? `${segs.length} đoạn${motionCnt ? ` (${motionCnt} motion)` : ''}`
      : 'Không có bản ghi (vẫn có thể click timeline để thử)';
  } catch (e) {
    if (myLoadSeq !== pbLoadSeq) return;
    $('pb-info').textContent = e.status === 401
      ? 'Sai mật khẩu (401)'
      : 'Lỗi đọc danh sách file — vẫn có thể click timeline để phát RTSP';
  }
  renderSegmentDrawer();
  drawTimeline();
}

function snapToNearestSegment(sec) {
  if (!pbSegments.length) return { sec, snapped: false };
  for (const seg of pbSegments) {
    if (sec >= seg.startSec && sec <= seg.endSec) return { sec, snapped: false };
  }
  for (const seg of pbSegments) {
    if (seg.startSec > sec) return { sec: seg.startSec, snapped: true };
  }
  const last = pbSegments[pbSegments.length - 1];
  return { sec: Math.max(last.startSec, last.endSec - 30), snapped: true };
}

function tryBufferedSeek(targetSec) {
  if (!pbPlayer || pbFirstPts === null) return false;
  const video = $('pb-video');
  if (!video || !video.buffered || video.buffered.length === 0) return false;
  const desiredVideoTime = pbFirstPts + (targetSec - pbAnchorSec);
  for (let i = 0; i < video.buffered.length; i++) {
    const bStart = video.buffered.start(i);
    const bEnd = video.buffered.end(i);
    if (desiredVideoTime >= bStart + 0.15 && desiredVideoTime <= bEnd - 0.5) {
      video.currentTime = desiredVideoTime;
      pbPlayheadSec = targetSec;
      const dateStr = $('pb-date').value || todayStr();
      $('pb-clock').textContent = `${dateStr} ${fmtTime(pbPlayheadSec)}`;
      $('pb-jump-time').value = fmtTime(pbPlayheadSec);
      drawTimeline();
      return true;
    }
  }
  return false;
}

function syncPbPlayheadNow() {
  const video = $('pb-video');
  if (!pbPlayer || !video || isNaN(video.currentTime)) return;
  if (pbFirstPts === null && video.readyState >= 2) pbFirstPts = video.currentTime;
  if (pbFirstPts === null) return;
  const elapsed = Math.max(0, video.currentTime - pbFirstPts);
  pbPlayheadSec = Math.min(86399, pbAnchorSec + elapsed);
  const dateStr = $('pb-date').value || todayStr();
  $('pb-clock').textContent = `${dateStr} ${fmtTime(pbPlayheadSec)}`;
  drawTimeline();
}

function requestSeek(sec, immediate = false) {
  clearTimeout(pbSeekDebounce);
  const clamped = Math.max(0, Math.min(86390, Math.floor(sec)));
  if (tryBufferedSeek(clamped)) return;

  pbPlayheadSec = clamped;
  $('pb-jump-time').value = fmtTime(clamped);
  const dateStr = $('pb-date').value || todayStr();
  $('pb-clock').textContent = `${dateStr} ${fmtTime(clamped)}`;
  drawTimeline();

  const delay = immediate ? 0 : 250;
  pbSeekDebounce = setTimeout(() => playAt(clamped), delay);
}

async function playAt(rawSec) {
  if (!cfg || activeTab !== 'playback') return;
  stopPlayback();
  const mySeq = ++pbSessionSeq;

  const { sec, snapped } = snapToNearestSegment(Math.max(0, Math.min(86390, Math.floor(rawSec))));
  const ch = Number($('pb-camera').value) || 1;
  const dateStr = $('pb-date').value || todayStr();
  pbPlayheadSec = sec;
  pbAnchorSec = sec;
  pbFirstPts = null;
  pbWindowEndSec = Math.min(86399, sec + 3600);
  $('pb-jump-time').value = fmtTime(sec);
  centerTimelineOn(sec);
  drawTimeline();

  const [Y, M, D] = dateStr.split('-');
  const startFmt = `${Y}_${M}_${D}_${fmtTime(sec).replace(/:/g, '_')}`;
  const endFmt = `${Y}_${M}_${D}_${fmtTime(pbWindowEndSec).replace(/:/g, '_')}`;

  const u = encodeURIComponent(cfg.user);
  const p = encodeURIComponent(cfg.pass);
  const src = `rtsp://${u}:${p}@${cfg.host}:${cfg.rtspPort || 554}/cam/playback?channel=${ch}&subtype=0&starttime=${startFmt}&endtime=${endFmt}`;
  const streamName = 'pb_active';

  const status = $('pb-status');
  status.classList.remove('hidden');
  status.textContent = snapped
    ? `Nhảy tới đoạn ghi gần nhất ${fmtTime(sec)}…`
    : `Đang mở ${fmtTime(sec)}…`;
  $('pb-clock').textContent = `${dateStr} ${fmtTime(sec)}`;

  try {
    await registerStream(streamName, src);
  } catch (e) {
    if (mySeq !== pbSessionSeq || activeTab !== 'playback') return;
    status.textContent = `Lỗi kết nối go2rtc: ${e.message}`;
    return;
  }

  if (mySeq !== pbSessionSeq || activeTab !== 'playback') return;

  const video = $('pb-video');
  pbPlayer = new Go2RtcPlayer(video, streamName, {
    live: false,
    onState: (st, msg) => {
      if (mySeq !== pbSessionSeq) return;
      if (st === 'playing') {
        status.classList.add('hidden');
        if (pbFirstPts === null && !isNaN(video.currentTime)) {
          pbFirstPts = video.currentTime;
        }
        try { video.playbackRate = pbSpeed; } catch {}
        syncPbPlayIcon();
      } else if (st === 'auth_error') {
        status.classList.remove('hidden');
        status.textContent = 'Sai mật khẩu (401) — kiểm tra lại cài đặt đầu ghi';
      } else if (st === 'codec_error') {
        status.classList.remove('hidden');
        status.textContent = 'Bản ghi này là H.265 — cần đổi Main stream sang H.264 (áp dụng cho bản ghi mới) hoặc bật HEVC trên Windows.';
      } else if (st === 'error') {
        status.classList.remove('hidden');
        status.textContent = msg || 'Không phát được đoạn này';
      } else if (st === 'ended') {
        if (pbPlayheadSec < 86385) {
          const nextSeg = pbSegments.find((s) => s.startSec > pbPlayheadSec + 2);
          const nextSec = (pbPlayheadSec >= pbWindowEndSec - 15)
            ? pbWindowEndSec + 1
            : (nextSeg ? nextSeg.startSec : null);
          if (nextSec !== null && nextSec < 86390) {
            playAt(nextSec);
            return;
          }
        }
        status.classList.remove('hidden');
        status.textContent = msg || 'Hết đoạn phát';
        syncPbPlayIcon();
      }
    },
  });

  pbClockTimer = setInterval(() => {
    if (mySeq !== pbSessionSeq) return;
    if (!video.paused && !isNaN(video.currentTime)) {
      if (pbFirstPts === null && video.readyState >= 2) pbFirstPts = video.currentTime;
      const elapsed = pbFirstPts !== null ? Math.max(0, video.currentTime - pbFirstPts) : video.currentTime;
      pbPlayheadSec = Math.min(86399, pbAnchorSec + elapsed);
      $('pb-clock').textContent = `${dateStr} ${fmtTime(pbPlayheadSec)}`;
      drawTimeline();
    }
  }, 500);
}

// ---- Clip Download (Zero-RAM streaming via /download-prepare + /download-stream) ----
async function downloadClipRange(startSec, endSec) {
  if (!cfg || pbDownloading) return;
  const ch = Number($('pb-camera').value) || 1;
  const dateStr = $('pb-date').value || todayStr();
  const s = Math.max(0, Math.min(86390, Math.floor(startSec)));
  const e = Math.max(s + 5, Math.min(86399, Math.floor(endSec)));

  const startTime = `${dateStr} ${fmtTime(s)}`;
  const endTime = `${dateStr} ${fmtTime(e)}`;
  const uri = `/cgi-bin/loadfile.cgi?action=startLoad&channel=${ch}`
    + `&startTime=${encodeURIComponent(startTime)}`
    + `&endTime=${encodeURIComponent(endTime)}&subtype=0`;
  const filename = `CH${ch}_${dateStr}_${fmtTime(s).replace(/:/g, '-')}_to_${fmtTime(e).replace(/:/g, '-')}.dav`;

  const btn = $('pb-download');
  const info = $('pb-info');
  pbDownloading = true;
  btn.disabled = true;

  const payload = {
    host: cfg.host,
    port: cfg.httpPort || 80,
    user: cfg.user,
    pass: cfg.pass,
    uri,
    filename,
  };

  try {
    // Prefer zero-RAM direct streaming download via one-time capability id (no session token in URL)
    const prepRes = await fetch(`${PROXY_BASE}/download-prepare`, {
      method: 'POST',
      headers: proxyHeaders(),
      body: JSON.stringify(payload),
    });

    if (prepRes.status !== 404) {
      let prep = null;
      try { prep = await prepRes.json(); } catch {}
      if (!prepRes.ok || !prep || !prep.ok || !prep.id) {
        throw new Error((prep && prep.error) || `HTTP ${prepRes.status}`);
      }

      const id = prep.id;
      const a = document.createElement('a');
      a.href = `${PROXY_BASE}/download-stream?id=${encodeURIComponent(id)}`;
      a.download = filename;
      document.body.append(a);
      a.click();
      a.remove();
      info.textContent = `Đang tải trực tiếp ${filename}…`;

      // Poll proxy download status so user sees real completion (MB) or real NVR error
      const pollStart = Date.now();
      while (Date.now() - pollStart < 180000) {
        await new Promise((r) => setTimeout(r, 700));
        const stRes = await fetch(`${PROXY_BASE}/download-status?id=${encodeURIComponent(id)}`, {
          headers: proxyHeaders(),
        });
        if (!stRes.ok) break;
        const st = await stRes.json();
        if (st.state === 'streaming' && st.bytes > 0) {
          const mb = (st.bytes / (1024 * 1024)).toFixed(1);
          info.textContent = `Đang tải ${filename} (${mb} MB)…`;
        } else if (st.state === 'done') {
          const mb = ((st.bytes || 0) / (1024 * 1024)).toFixed(1);
          info.textContent = `Đã tải ${filename} (${mb} MB)`;
          showToast(`Đã tải ${filename} (${mb} MB)`, 'ok', 3500);
          return;
        } else if (st.state === 'error') {
          throw new Error(st.error || 'Không tải được clip từ đầu ghi');
        }
      }
      return;
    }

    // Legacy fallback ONLY when older proxy returns 404 (no /download-prepare endpoint)
    info.textContent = `Đang tải clip ${fmtTime(s)} → ${fmtTime(e)}…`;
    const res = await fetch(`${PROXY_BASE}/download`, {
      method: 'POST',
      headers: proxyHeaders(),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); msg = j.error || msg; } catch {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    if (!blob.size) throw new Error('Đầu ghi trả về file rỗng (không có bản ghi trong khoảng này)');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    const mb = (blob.size / (1024 * 1024)).toFixed(1);
    info.textContent = `Đã tải ${filename} (${mb} MB)`;
    showToast(`Đã tải ${filename} (${mb} MB)`, 'ok', 3500);
  } catch (err) {
    info.textContent = `Lỗi tải clip: ${err.message}`;
    showToast(`Lỗi tải clip: ${err.message}`, 'err', 4000);
  } finally {
    pbDownloading = false;
    btn.disabled = false;
  }
}

// ---- Timeline Mouse, Cursor-Centered Wheel Zoom & Drag Interaction ----
const tlWrap = $('timeline-wrap');
const tlTip = $('timeline-tip');
let tlDragging = false;
let tlDragMoved = false;
let tlDragStartX = 0;
let tlDragStartView = 0;

function secFromEvent(e) {
  const r = tlWrap.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  return Math.floor(pbViewStartSec + ratio * pbZoomHours * 3600);
}

tlWrap.addEventListener('mousedown', (e) => {
  if (pbZoomHours < 24) {
    tlDragging = true;
    tlDragMoved = false;
    tlDragStartX = e.clientX;
    tlDragStartView = pbViewStartSec;
  }
});
window.addEventListener('mousemove', (e) => {
  if (!tlDragging) return;
  const dx = e.clientX - tlDragStartX;
  if (Math.abs(dx) > 4) tlDragMoved = true;
  const r = tlWrap.getBoundingClientRect();
  const span = pbZoomHours * 3600;
  const deltaSec = -(dx / Math.max(1, r.width)) * span;
  pbViewStartSec = Math.max(0, Math.min(86400 - span, tlDragStartView + deltaSec));
  drawTimeline();
});
window.addEventListener('mouseup', () => { tlDragging = false; });

tlWrap.addEventListener('mousemove', (e) => {
  const sec = secFromEvent(e);
  const r = tlWrap.getBoundingClientRect();
  tlTip.textContent = fmtTime(sec);
  tlTip.style.left = `${Math.max(32, Math.min(r.width - 32, e.clientX - r.left))}px`;
  tlTip.classList.remove('hidden');
});
tlWrap.addEventListener('mouseleave', () => tlTip.classList.add('hidden'));
tlWrap.addEventListener('click', (e) => {
  if (tlDragMoved) { tlDragMoved = false; return; }
  requestSeek(secFromEvent(e), true);
});

// Cursor-centered mouse wheel zoom (24h <-> 10m) with delta accumulation for touchpads
let tlWheelAccum = 0;
tlWrap.addEventListener('wheel', (e) => {
  e.preventDefault();
  tlWheelAccum += e.deltaY;
  if (Math.abs(tlWheelAccum) < 55) return;
  const dir = tlWheelAccum < 0 ? 1 : -1;
  tlWheelAccum = 0;

  const r = tlWrap.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
  const anchorSec = pbViewStartSec + ratio * pbZoomHours * 3600;

  let idx = ZOOM_STEPS.reduce((best, z, i) => (
    Math.abs(z - pbZoomHours) < Math.abs(ZOOM_STEPS[best] - pbZoomHours) ? i : best
  ), 0);
  idx = dir > 0
    ? Math.min(ZOOM_STEPS.length - 1, idx + 1)
    : Math.max(0, idx - 1);

  pbZoomHours = ZOOM_STEPS[idx];
  const nextSpan = pbZoomHours * 3600;
  pbViewStartSec = nextSpan >= 86400
    ? 0
    : Math.max(0, Math.min(86400 - nextSpan, anchorSec - ratio * nextSpan));
  syncZoomButtons();
  drawTimeline();
}, { passive: false });

document.querySelectorAll('.zoom-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    pbZoomHours = Number(btn.dataset.zoom) || 24;
    syncZoomButtons();
    centerTimelineOn(pbPlayheadSec || 43200);
    drawTimeline();
  });
});

// ---- Playback Control Bindings ----
const pbVideo = $('pb-video');
const pbStage = $('pb-stage');
pbZoomCtl = attachZoomPan(pbStage, pbVideo, $('pb-zoom-pill'));
pbVideo.addEventListener('play', syncPbPlayIcon);
pbVideo.addEventListener('pause', () => { syncPbPlayheadNow(); syncPbPlayIcon(); });
pbStage.addEventListener('click', (e) => {
  if (e.detail > 1 || e.target.closest('button') || pbZoomCtl.consumePan() || !pbPlayer) return;
  if (pbVideo.paused) pbVideo.play().catch(() => {}); else pbVideo.pause();
});
pbStage.addEventListener('dblclick', (e) => {
  if (e.target.closest('button')) return;
  if (pbZoomCtl.isZoomed()) { pbZoomCtl.reset(); return; }
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
});

$('pb-load').onclick = () => loadPlaybackDay(true);
$('pb-camera').onchange = () => loadPlaybackDay(false);
$('pb-date').onchange = () => loadPlaybackDay(false);
$('pb-prev-day').onclick = () => {
  $('pb-date').value = shiftDateStr($('pb-date').value || todayStr(), -1);
  loadPlaybackDay(false);
};
$('pb-next-day').onclick = () => {
  const next = shiftDateStr($('pb-date').value || todayStr(), 1);
  if (next <= todayStr()) {
    $('pb-date').value = next;
    loadPlaybackDay(false);
  }
};
$('pb-today').onclick = () => {
  $('pb-date').value = todayStr();
  loadPlaybackDay(true);
};
$('pb-oldest').onclick = () => {
  if (!pbOldestDate) return;
  $('pb-date').value = pbOldestDate;
  loadPlaybackDay(false);
};

$('pb-toggle').onclick = () => {
  if (pbVideo.paused) pbVideo.play().catch(() => {}); else pbVideo.pause();
};
$('pb-speed').onchange = () => {
  pbSpeed = Number($('pb-speed').value) || 1;
  try { pbVideo.playbackRate = pbSpeed; } catch {}
  $('pb-speed').blur();
};
$('pb-back10').onclick = () => { syncPbPlayheadNow(); requestSeek(pbPlayheadSec - 10); };
$('pb-fwd10').onclick = () => { syncPbPlayheadNow(); requestSeek(pbPlayheadSec + 10); };
$('pb-back60').onclick = () => { syncPbPlayheadNow(); requestSeek(pbPlayheadSec - 60); };
$('pb-fwd60').onclick = () => { syncPbPlayheadNow(); requestSeek(pbPlayheadSec + 60); };

$('pb-prev-seg').onclick = () => {
  const prev = [...pbSegments].reverse().find((s) => s.startSec < pbPlayheadSec - 3);
  if (prev) requestSeek(prev.startSec, true);
};
$('pb-next-seg').onclick = () => {
  const next = pbSegments.find((s) => s.startSec > pbPlayheadSec + 3);
  if (next) requestSeek(next.startSec, true);
};
$('pb-prev-motion').onclick = () => {
  const prev = [...pbSegments].reverse().find((s) => s.motion && s.startSec < pbPlayheadSec - 3);
  if (prev) requestSeek(prev.startSec, true);
  else showToast('Không có sự kiện chuyển động trước mốc này', 'warn');
};
$('pb-next-motion').onclick = () => {
  const next = pbSegments.find((s) => s.motion && s.startSec > pbPlayheadSec + 3);
  if (next) requestSeek(next.startSec, true);
  else showToast('Không có sự kiện chuyển động sau mốc này', 'warn');
};

$('pb-jump-btn').onclick = () => {
  const val = $('pb-jump-time').value || '00:00:00';
  const parts = val.split(':').map((x) => parseInt(x, 10) || 0);
  const sec = parts[0] * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
  requestSeek(sec, true);
};

$('pb-mute').onclick = () => {
  pbVideo.muted = !pbVideo.muted;
  setBtnIcon($('pb-mute'), pbVideo.muted ? 'mute' : 'unmute');
  $('pb-mute').classList.toggle('active', !pbVideo.muted);
};
$('pb-snap').onclick = () => captureSnapshot(pbVideo, `playback_ch${$('pb-camera').value}`, pbStage);
$('pb-download').onclick = () => {
  syncPbPlayheadNow();
  const mins = Number($('pb-export-mins').value) || 5;
  downloadClipRange(pbPlayheadSec, pbPlayheadSec + mins * 60);
};
$('pb-clips-btn').onclick = () => {
  $('pb-drawer').classList.toggle('hidden');
  setTimeout(drawTimeline, 50);
};
$('pb-drawer-close').onclick = () => {
  $('pb-drawer').classList.add('hidden');
  setTimeout(drawTimeline, 50);
};

// ---- Tabs & Global Controls ----
function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('view-live').classList.toggle('hidden', tab !== 'live');
  $('view-playback').classList.toggle('hidden', tab !== 'playback');
  if (tab === 'live') {
    stopPlayback();
    livePausedByMinimize = false;
    $('paused-banner').classList.add('hidden');
    if (cameras.length) renderLiveGrid();
  } else {
    destroyLivePlayers();
    if (!$('pb-date').value) $('pb-date').value = todayStr();
    if (cameras.length) loadPlaybackDay(false);
    setTimeout(drawTimeline, 50);
  }
}
document.querySelectorAll('.tab-btn').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

$('btn-sidebar').onclick = () => {
  $('sidebar').classList.toggle('collapsed');
  saveUiState();
  if (activeTab === 'playback') setTimeout(drawTimeline, 160);
};
$('btn-prev-page').onclick = () => { if (page > 0) { page--; renderLiveGrid(); } };
$('btn-next-page').onclick = () => { if (page < totalPages() - 1) { page++; renderLiveGrid(); } };
document.querySelectorAll('.lay-btn').forEach((b) => b.addEventListener('click', () => setLayout(Number(b.dataset.layout), 0)));

$('btn-fit').onclick = () => {
  fitContain = !fitContain;
  $('btn-fit').classList.toggle('active', fitContain);
  document.querySelectorAll('.tile').forEach((t) => t.classList.toggle('fit-contain', fitContain));
  saveUiState();
};
$('btn-global-hd').onclick = () => {
  globalHd = !globalHd;
  tileOverrides.clear();
  $('btn-global-hd').textContent = globalHd ? 'HD' : 'SD';
  $('btn-global-hd').classList.toggle('active', globalHd);
  saveUiState();
  if (activeTab === 'live') renderLiveGrid();
};
$('btn-fullscreen').onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
};

async function convertStreamsToH264(includeMain) {
  const bSub = $('btn-fix-h264-sub');
  const bAll = $('btn-fix-h264-all');
  const txt = $('codec-banner-text');
  const defaultTxt = 'Đầu ghi đang phát H.265/MJPEG mà Windows chưa có codec HEVC.';
  if (bSub) bSub.disabled = true;
  if (bAll) bAll.disabled = true;
  let okCount = 0;
  let lastErr = '';
  try {
    for (let i = 0; i < cameras.length; i++) {
      if (txt) txt.textContent = `Đang chuyển Kênh ${i + 1}/${cameras.length} sang H.264…`;
      let uri = `/cgi-bin/configManager.cgi?action=setConfig`
        + `&Encode[${i}].ExtraFormat[0].Video.Compression=H.264`
        + `&Encode[${i}].ExtraFormat[0].Video.FPS=15`
        + `&Encode[${i}].ExtraFormat[0].Video.BitRate=512`;
      if (includeMain) {
        uri += `&Encode[${i}].MainFormat[0].Video.Compression=H.264`;
      }
      try {
        await dahuaCgi(uri);
        okCount++;
      } catch (e) {
        lastErr = e?.message || '';
      }
    }
    if (okCount === 0) {
      if (txt) txt.textContent = 'Không đổi được cấu hình đầu ghi: ' + (lastErr || 'kiểm tra quyền tài khoản admin');
      return;
    }
    if (txt) txt.textContent = 'Đang khởi động lại luồng trên đầu ghi…';
    await new Promise((r) => setTimeout(r, 1500));
    destroyLivePlayers();
    clearWebRtcCache();
    await registerAllLiveStreams();
    $('codec-banner')?.classList.add('hidden');
    if (txt) txt.textContent = defaultTxt;
    showToast(`Đã chuyển ${okCount} kênh sang H.264`, 'ok');
    renderLiveGrid();
  } finally {
    if (bSub) bSub.disabled = false;
    if (bAll) bAll.disabled = false;
  }
}

$('btn-fix-h264-sub').onclick = () => convertStreamsToH264(false);
$('btn-fix-h264-all').onclick = () => convertStreamsToH264(true);

// ---- Settings & Hotkeys Modals ----
function openSettings(errMsg = '') {
  if (cfg) {
    $('cfg-name').value = cfg.name || '';
    $('cfg-host').value = cfg.host || '';
    $('cfg-channels').value = cfg.channels || 11;
    $('cfg-http').value = cfg.httpPort || 80;
    $('cfg-rtsp').value = cfg.rtspPort || 554;
    $('cfg-user').value = cfg.user || 'admin';
    $('cfg-pass').value = cfg.pass || '';
  }
  $('cfg-err').textContent = errMsg;
  $('modal-settings').classList.remove('hidden');
  $('cfg-pass').focus();
}

$('btn-settings').onclick = () => openSettings();
$('dev-pill').onclick = () => openSettings();
$('cfg-cancel').onclick = () => $('modal-settings').classList.add('hidden');
$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('cfg-err').textContent = '';
  const btn = $('cfg-save');
  btn.disabled = true; btn.textContent = 'Đang kết nối…';
  try {
    const newCfg = {
      name: $('cfg-name').value.trim() || 'Dahua NVR',
      host: $('cfg-host').value.trim(),
      channels: Number($('cfg-channels').value) || 11,
      httpPort: Number($('cfg-http').value) || 80,
      rtspPort: Number($('cfg-rtsp').value) || 554,
      user: $('cfg-user').value.trim(),
      pass: $('cfg-pass').value,
    };
    await connectDevice(newCfg);
    saveCfg(newCfg);
    $('modal-settings').classList.add('hidden');
    showToast(`Đã kết nối ${newCfg.name}`, 'ok');
  } catch (err) {
    $('dev-dot').className = 'dev-dot error';
    const m = err?.message || '';
    $('cfg-err').textContent = /Failed to fetch/i.test(m)
      ? 'go2rtc hoặc proxy chưa chạy. Hãy đóng cửa sổ và mở lại RecorderViewer.exe.'
      : (m || 'Không kết nối được');
  } finally {
    btn.disabled = false; btn.textContent = 'Kết nối';
  }
});

$('btn-hotkeys').onclick = () => $('modal-hotkeys').classList.remove('hidden');
$('hk-close').onclick = () => $('modal-hotkeys').classList.add('hidden');
$('modal-hotkeys').onclick = (e) => { if (e.target.id === 'modal-hotkeys') $('modal-hotkeys').classList.add('hidden'); };

// ---- Keyboard Shortcuts ----
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('modal-hotkeys').classList.contains('hidden')) { $('modal-hotkeys').classList.add('hidden'); return; }
    if (cfg && !$('modal-settings').classList.contains('hidden')) { $('modal-settings').classList.add('hidden'); return; }
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      document.activeElement.blur();
      return;
    }
    if (activeTab === 'live') {
      const zoomed = tileEntries.filter((x) => x.zoomCtl && x.zoomCtl.isZoomed());
      if (zoomed.length) { zoomed.forEach((x) => x.zoomCtl.reset()); return; }
      if (layout === 1) setLayout(prevLayout || 4, prevPage || 0);
    } else if (pbZoomCtl && pbZoomCtl.isZoomed()) {
      pbZoomCtl.reset();
    }
    return;
  }
  const tag = document.activeElement?.tagName;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
  if (e.key === '?') { $('modal-hotkeys').classList.toggle('hidden'); return; }
  if (e.key === 'b' || e.key === 'B') { $('btn-sidebar').click(); return; }
  if (e.key === 'f' || e.key === 'F') { $('btn-fullscreen').click(); return; }

  if (activeTab === 'live') {
    if (e.key === '1') setLayout(1, page * layout);
    else if (e.key === '4') setLayout(4, 0);
    else if (e.key === '6') setLayout(6, 0);
    else if (e.key === '9') setLayout(9, 0);
    else if (e.key === '0') setLayout(16, 0);
    else if (e.key === 'ArrowLeft') $('btn-prev-page').click();
    else if (e.key === 'ArrowRight') $('btn-next-page').click();
  } else {
    if (e.key === ' ' && tag !== 'BUTTON') { e.preventDefault(); $('pb-toggle').click(); }
    else if (e.key === 'ArrowLeft') { syncPbPlayheadNow(); requestSeek(pbPlayheadSec - 10); }
    else if (e.key === 'ArrowRight') { syncPbPlayheadNow(); requestSeek(pbPlayheadSec + 10); }
  }
});

window.addEventListener('resize', () => { if (activeTab === 'playback') drawTimeline(); });

// ---- Boot ----
loadUiState();
const saved = loadCfg();
if (saved && saved.host && saved.user) {
  connectDevice(saved).catch((err) => openSettings(err?.message || ''));
} else {
  openSettings();
}
