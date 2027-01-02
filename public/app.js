import {
  RoomRTC,
  captureScreenOrTabStream,
  captureVideoElementStream,
  captureObsDeviceStream,
  captureExtraSystemAudio,
  createHdrToneMapper,
  enumerateMediaDevices,
  setVideoMonitorMuted,
} from '/webrtc.js';

const $ = (id) => document.getElementById(id);

const state = {
  ws: null,
  rtc: null,
  iceServers: [],
  roomId: null,
  clientId: null,
  role: null,
  hostId: null,
  sourceMode: 'none', // 'none' | 'file' | 'screen' | 'url'
  activeStream: null,
  extraAudioTrack: null,
  extraAudioCleanup: null,
  hdrMapper: null,
  fileObjectUrl: null,
  hlsInstance: null,
  syncTimer: null,
  pingTimer: null,
  wsRttMs: null,
  serverClockOffsetMs: 0,
  suppressSyncEvents: false,
  danmakuTrack: 0,
  controlsForceHidden: false,
  controlsHideTimer: null,
  wsConnectPromise: null,
  seenChatKeys: new Set(),
};

// Elements
const lobbyView = $('lobbyView');
const roomView = $('roomView');
const toastEl = $('toast');
const nicknameInput = $('nicknameInput');
const joinRoomId = $('joinRoomId');

const roomCodeDisplay = $('roomCodeDisplay');
const roleBadge = $('roleBadge');
const peersBadge = $('peersBadge');
const latencyText = $('latencyText');
const videoStatsText = $('videoStatsText');
const hdrSelect = $('hdrSelect');
const qualitySelect = $('qualitySelect');
const hostToolbar = $('hostToolbar');
const obsBar = $('obsBar');
const obsVideoSelect = $('obsVideoSelect');
const obsAudioSelect = $('obsAudioSelect');
const urlSyncBar = $('urlSyncBar');
const urlInput = $('urlInput');
const btnAddAudio = $('btnAddAudio');
const btnStopShare = $('btnStopShare');

const stage = $('stage');
const hostVideo = $('hostVideo');
const remoteVideo = $('remoteVideo');
const syncVideo = $('syncVideo');
const emptyStage = $('emptyStage');
const emptyTitle = $('emptyTitle');
const emptyDesc = $('emptyDesc');
const unmuteOverlay = $('unmuteOverlay');
const viewerControls = $('viewerControls');
const reconnectBtn = $('reconnectBtn');
const toggleControlsBtn = $('toggleControlsBtn');
const danmakuLayer = $('danmakuLayer');
const chatDrawer = $('chatDrawer');
const chatMessages = $('chatMessages');
const chatInput = $('chatInput');
const danmakuSwitch = $('danmakuSwitch');

let toastTimer = null;
let roomActionInFlight = false;
function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

function appendChat(text, sender = null, isSystem = false) {
  const div = document.createElement('div');
  div.className = isSystem ? 'chat-msg system' : 'chat-msg';
  if (isSystem) {
    div.textContent = text;
  } else {
    const span = document.createElement('span');
    span.className = 'sender';
    span.textContent = `${sender}:`;
    div.appendChild(span);
    div.appendChild(document.createTextNode(text));
  }
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function spawnDanmaku(text) {
  if (!danmakuSwitch.checked) return;
  const item = document.createElement('div');
  item.className = 'danmaku-item';
  item.textContent = text;
  const topPct = 8 + ((state.danmakuTrack++ % 7) * 11);
  item.style.top = `${topPct}%`;
  danmakuLayer.appendChild(item);
  item.addEventListener('animationend', () => item.remove());
}

async function fetchIceConfig() {
  try {
    const res = await fetch('/api/ice-config');
    const data = await res.json();
    state.iceServers = data.iceServers || [];
  } catch {
    state.iceServers = [{ urls: ['stun:stun.l.google.com:19302'] }];
  }
}

function connectWebSocket() {
  // 同一个页面只保留一条连接：已连接直接复用；正在连接则复用同一个 Promise
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    return Promise.resolve(state.ws);
  }
  if (state.wsConnectPromise && state.ws && state.ws.readyState === WebSocket.CONNECTING) {
    return state.wsConnectPromise;
  }

  // 清掉可能残留的旧连接，避免旧连接的 onmessage 继续收到广播
  if (state.ws) {
    const old = state.ws;
    state.ws = null;
    try {
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      old.onclose = null;
      old.close();
    } catch { }
  }
  stopPingLoop();

  const promise = new Promise((resolve, reject) => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    state.ws = ws;
    let opened = false;

    ws.onopen = () => {
      if (state.ws !== ws) return;
      opened = true;
      startPingLoop();
      resolve(ws);
    };
    ws.onerror = () => {
      if (state.ws !== ws) return;
      if (!opened) reject(new Error('无法连接到信令服务器'));
    };
    ws.onmessage = (ev) => {
      if (state.ws !== ws) return;
      try {
        const msg = JSON.parse(ev.data);
        handleServerMessage(msg);
      } catch {
        // ignore invalid json
      }
    };
    ws.onclose = () => {
      if (state.ws !== ws) return;
      stopPingLoop();
      state.ws = null;
      roomActionInFlight = false;
      if (!opened) reject(new Error('无法连接到信令服务器'));
      if (state.roomId && state.role === 'viewer') {
        appendChat('信令连接中断，正在自动重连房间…', null, true);
        showToast('网络波动，正在自动重连…');
        scheduleViewerWsReconnect();
      } else if (state.roomId) {
        appendChat('与信令服务器断开连接', null, true);
        showToast('信令连接已断开（已连上的 P2P 视频不受影响）');
      }
    };
  });

  state.wsConnectPromise = promise;
  promise.then(
    () => { if (state.wsConnectPromise === promise) state.wsConnectPromise = null; },
    () => { if (state.wsConnectPromise === promise) state.wsConnectPromise = null; }
  );
  return promise;
}

function sendWS(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function startPingLoop() {
  stopPingLoop();
  const doPing = () => sendWS({ type: 'ping', clientTime: Date.now() });
  doPing();
  state.pingTimer = setInterval(doPing, 3000);
}

function stopPingLoop() {
  if (state.pingTimer) {
    clearInterval(state.pingTimer);
    state.pingTimer = null;
  }
}

let wsReconnectTimer = null;
let wsReconnectAttempts = 0;

function cancelViewerWsReconnect() {
  clearTimeout(wsReconnectTimer);
  wsReconnectTimer = null;
  wsReconnectAttempts = 0;
}

function scheduleViewerWsReconnect() {
  if (state.role !== 'viewer' || !state.roomId) return;
  if (wsReconnectTimer || wsReconnectAttempts >= 8) return;
  const delay = Math.min(8000, 1500 * Math.pow(1.4, wsReconnectAttempts));
  wsReconnectAttempts += 1;
  wsReconnectTimer = setTimeout(async () => {
    wsReconnectTimer = null;
    if (state.role !== 'viewer' || !state.roomId) return;
    try {
      await fetchIceConfig();
      await connectWebSocket();
      wsReconnectAttempts = 0;
      sendWS({
        type: 'join',
        roomId: state.roomId,
        nickname: nicknameInput.value.trim(),
        password: '',
      });
      showToast('已自动重连信令，正在恢复视频画面…');
    } catch {
      scheduleViewerWsReconnect();
    }
  }, delay);
}

function updateLatencyBadge(ms, extraText = null, label = '信令') {
  if (typeof ms === 'number') {
    const cls = ms < 300 ? 'good' : ms < 800 ? 'mid' : 'bad';
    latencyText.innerHTML = `${label} <strong class="${cls}">${ms} ms</strong>`;
  } else {
    latencyText.textContent = `${label} --`;
  }
  if (extraText !== null) {
    videoStatsText.textContent = extraText;
  }
}

function initRTC(role) {
  if (state.rtc) state.rtc.destroy();
  state.rtc = new RoomRTC({
    role,
    iceServers: state.iceServers,
    sendSignal: (targetId, data) => sendWS({ type: 'signal', targetId, data }),
    onRemoteStream: (stream) => {
      if (state.sourceMode === 'url') return;
      if (remoteVideo.srcObject !== stream) {
        remoteVideo.srcObject = stream;
        showPlayer('remote');
        playWithAutoplayFallback(remoteVideo);
      } else if (remoteVideo.paused) {
        playWithAutoplayFallback(remoteVideo);
      }
    },
    onStats: (s) => {
      const hasRtcRtt = typeof s.rttMs === 'number';
      const rtt = hasRtcRtt ? s.rttMs : state.wsRttMs;
      const res = s.width && s.height ? `${s.width}x${s.height}@${s.fps}fps` : '';
      const mbps = s.bitrateKbps ? `${(s.bitrateKbps / 1000).toFixed(1)} Mbps` : '';
      const limitTag = s.limitReason === 'cpu' ? 'CPU受限' : s.limitReason === 'bandwidth' ? '带宽受限' : '';
      const parts = [res, mbps, s.transport, limitTag].filter(Boolean);
      updateLatencyBadge(rtt, parts.length ? parts.join(' · ') : '已连接', hasRtcRtt ? '视频延迟' : '信令');
    },
    onPeerState: (peerId, connState) => {
      if (connState === 'failed') {
        showToast('P2P 连接受限，请确认网络或配置 TURN 中转');
      }
    },
  });
}

function playWithAutoplayFallback(videoEl) {
  videoEl.muted = false;
  const p = videoEl.play();
  if (p && typeof p.catch === 'function') {
    p.catch(() => {
      videoEl.muted = true;
      videoEl.play().catch(() => {});
      unmuteOverlay.classList.remove('hidden');
    });
  }
}

function showPlayer(which) {
  hostVideo.classList.toggle('hidden', which !== 'host');
  remoteVideo.classList.toggle('hidden', which !== 'remote');
  syncVideo.classList.toggle('hidden', which !== 'sync');
  emptyStage.classList.toggle('hidden', which !== 'empty');
  const isViewerRemote = state.role === 'viewer' && which === 'remote';
  toggleControlsBtn.classList.toggle('hidden', !isViewerRemote);
  viewerControls.classList.toggle('hidden', !(isViewerRemote && !state.controlsForceHidden));
  if (isViewerRemote && !state.controlsForceHidden) {
    revealViewerControlsTemporarily();
  }
  if (which !== 'remote') {
    unmuteOverlay.classList.add('hidden');
  }
}

function revealViewerControlsTemporarily() {
  if (state.role !== 'viewer' || state.controlsForceHidden || viewerControls.classList.contains('hidden')) {
    return;
  }
  viewerControls.classList.remove('auto-hidden');
  clearTimeout(state.controlsHideTimer);
  state.controlsHideTimer = setTimeout(() => {
    if (!viewerControls.matches(':hover')) {
      viewerControls.classList.add('auto-hidden');
    }
  }, 2500);
}

function setViewerControlsHidden(forceHidden) {
  state.controlsForceHidden = forceHidden;
  clearTimeout(state.controlsHideTimer);
  if (forceHidden) {
    viewerControls.classList.add('hidden');
    viewerControls.classList.remove('auto-hidden');
    toggleControlsBtn.textContent = '显示底栏';
  } else {
    viewerControls.classList.remove('hidden');
    toggleControlsBtn.textContent = '底栏';
    revealViewerControlsTemporarily();
  }
}

function enterRoomUI({ roomId, role, peersCount }) {
  state.roomId = roomId;
  state.role = role;
  lobbyView.classList.add('hidden');
  roomView.classList.remove('hidden');

  roomCodeDisplay.textContent = roomId;
  roleBadge.textContent = role === 'host' ? '房主' : '观众';
  peersBadge.textContent = `在线 ${peersCount} 人`;

  hostToolbar.classList.toggle('hidden', role !== 'host');
  hdrSelect.classList.toggle('hidden', role !== 'host');
  qualitySelect.classList.toggle('hidden', role !== 'host');
  reconnectBtn.classList.toggle('hidden', role !== 'viewer');

  const url = new URL(location.href);
  url.searchParams.set('room', roomId);
  history.replaceState(null, '', url.toString());

  if (role === 'host') {
    emptyTitle.textContent = '放映厅已就绪';
    emptyDesc.textContent = '点击「复制分享链接」发给朋友，然后选择本地视频、共享网页标签页，或粘贴视频直链开始放映。';
  } else {
    emptyTitle.textContent = '已进入放映厅，等待房主开播…';
    emptyDesc.textContent = '房主开始播放本地视频或共享网页后，画面会自动出现在这里。';
  }
  showPlayer('empty');
}

function setActiveSourceButton(mode) {
  document.querySelectorAll('.source-btn[data-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });
  obsBar.classList.toggle('hidden', mode !== 'obs');
  urlSyncBar.classList.toggle('hidden', mode !== 'url');
  btnStopShare.classList.toggle('hidden', mode === 'none');
}

async function publishHostStream() {
  if (!state.activeStream) return;
  if (state.hdrMapper) {
    state.hdrMapper.destroy();
    state.hdrMapper = null;
  }

  let videoTrack = state.activeStream.getVideoTracks()[0] || null;
  const hdrMode = hdrSelect.value;
  if (videoTrack && hdrMode !== 'off') {
    state.hdrMapper = createHdrToneMapper(state.activeStream, hdrMode);
    if (state.hdrMapper.videoTrack) {
      videoTrack = state.hdrMapper.videoTrack;
    }
  }

  const audioTrack = state.extraAudioTrack || state.activeStream.getAudioTracks()[0] || null;
  const outTracks = [];
  if (videoTrack) outTracks.push(videoTrack);
  if (audioTrack) outTracks.push(audioTrack);
  const outgoing = new MediaStream(outTracks);

  // Update preview if in screen/obs mode so host immediately sees HDR correction result
  if (state.sourceMode === 'screen') {
    hostVideo.srcObject = new MediaStream(videoTrack ? [videoTrack] : []);
    hostVideo.play().catch(() => {});
  }

  btnAddAudio.classList.toggle('hidden', Boolean(audioTrack) || state.sourceMode !== 'screen');
  await state.rtc.setLocalStream(outgoing);
}

async function stopHostMedia({ notify = true } = {}) {
  if (state.syncTimer) {
    clearInterval(state.syncTimer);
    state.syncTimer = null;
  }
  if (state.hdrMapper) {
    state.hdrMapper.destroy();
    state.hdrMapper = null;
  }
  if (state.extraAudioCleanup) {
    state.extraAudioCleanup();
    state.extraAudioCleanup = null;
    state.extraAudioTrack = null;
  }
  btnAddAudio.classList.add('hidden');
  if (state.activeStream) {
    if (typeof state.activeStream._cleanupAudio === 'function') {
      state.activeStream._cleanupAudio();
    } else {
      state.activeStream.getTracks().forEach((t) => t.stop());
    }
    state.activeStream = null;
  }
  setVideoMonitorMuted(hostVideo, true);
  if (state.fileObjectUrl) {
    URL.revokeObjectURL(state.fileObjectUrl);
    state.fileObjectUrl = null;
  }
  destroyHls();

  hostVideo.pause();
  hostVideo.srcObject = null;
  hostVideo.removeAttribute('src');
  hostVideo.load();

  syncVideo.pause();
  syncVideo.removeAttribute('src');
  syncVideo.load();

  if (state.rtc) {
    await state.rtc.setLocalStream(null);
  }
  state.sourceMode = 'none';
  setActiveSourceButton('none');
  showPlayer('empty');
  videoStatsText.textContent = '等待画面';
  if (notify) {
    sendWS({ type: 'source-mode', mode: 'none' });
  }
}

async function startLocalFile(file) {
  if (!file) return;
  await stopHostMedia({ notify: false });

  state.sourceMode = 'file';
  setActiveSourceButton('file');
  sendWS({ type: 'source-mode', mode: 'file' });

  const objUrl = URL.createObjectURL(file);
  state.fileObjectUrl = objUrl;
  hostVideo.muted = false;
  hostVideo.controls = true;
  hostVideo.src = objUrl;
  showPlayer('host');

  await new Promise((resolve, reject) => {
    hostVideo.onloadedmetadata = resolve;
    hostVideo.onerror = () => reject(new Error('浏览器无法解码该视频格式，请改用「共享网页/播放器」播放 PotPlayer/VLC'));
  });

  await hostVideo.play();
  const stream = captureVideoElementStream(hostVideo);
  state.activeStream = stream;
  await publishHostStream();
  showToast(`正在推送本地视频：${file.name}`);
}

async function startScreenShare() {
  let stream;
  try {
    stream = await captureScreenOrTabStream();
  } catch (err) {
    if (err.name !== 'NotAllowedError') {
      showToast(err.message || '无法启动共享');
    }
    return;
  }

  await stopHostMedia({ notify: false });
  state.sourceMode = 'screen';
  state.activeStream = stream;
  setActiveSourceButton('screen');
  sendWS({ type: 'source-mode', mode: 'screen' });

  // Preview muted locally so host doesn't hear double audio
  setVideoMonitorMuted(hostVideo, true);
  hostVideo.muted = true;
  hostVideo.controls = false;
  hostVideo.srcObject = stream;
  showPlayer('host');
  hostVideo.play().catch(() => {});

  const videoTrack = stream.getVideoTracks()[0];
  if (videoTrack) {
    videoTrack.onended = () => {
      if (state.activeStream === stream) {
        stopHostMedia();
        showToast('已停止网页/窗口共享');
      }
    };
  }

  const hasAudio = stream.getAudioTracks().length > 0;
  await publishHostStream();
  showToast(
    hasAudio
      ? '已开始共享画面与声音'
      : '共享单个程序窗口时浏览器不带声音，请点击上方黄色「附加系统声音」按钮补上声音！'
  );
}

async function refreshObsDevices(requestPermission = true) {
  try {
    const { videoDevices, audioDevices } = await enumerateMediaDevices(requestPermission);

    obsVideoSelect.innerHTML = '';
    if (videoDevices.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '未检测到 OBS 虚拟摄像机或摄像头（请先在 OBS 启动虚拟摄像机）';
      obsVideoSelect.appendChild(opt);
    } else {
      let obsIdx = -1;
      videoDevices.forEach((d, idx) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        const label = d.label || `视频设备 ${idx + 1}`;
        opt.textContent = /obs/i.test(label) ? `🎥 ${label}（推荐）` : label;
        obsVideoSelect.appendChild(opt);
        if (obsIdx === -1 && /obs/i.test(label)) obsIdx = idx;
      });
      if (obsIdx !== -1) obsVideoSelect.selectedIndex = obsIdx;
    }

    obsAudioSelect.innerHTML = '';
    const sysOpt = document.createElement('option');
    sysOpt.value = '__system__';
    sysOpt.textContent = '🔊 混入系统/标签页声音（无需虚拟声卡，推荐）';
    obsAudioSelect.appendChild(sysOpt);

    let virtualAudioVal = null;
    audioDevices.forEach((d, idx) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      const label = d.label || `音频输入 ${idx + 1}`;
      opt.textContent = `🎙️ ${label}`;
      obsAudioSelect.appendChild(opt);
      if (!virtualAudioVal && /cable|voicemeeter|stereo mix|立体声混音|obs/i.test(label)) {
        virtualAudioVal = d.deviceId;
      }
    });

    const noneOpt = document.createElement('option');
    noneOpt.value = '__none__';
    noneOpt.textContent = '🔇 仅画面（无声音）';
    obsAudioSelect.appendChild(noneOpt);

    if (virtualAudioVal) {
      obsAudioSelect.value = virtualAudioVal;
    }

    const foundObs = videoDevices.some((d) => /obs/i.test(d.label || ''));
    showToast(foundObs ? '已检测到 OBS Virtual Camera！' : `已扫描到 ${videoDevices.length} 个视频设备`);
  } catch (err) {
    showToast(err.message || '设备扫描失败');
  }
}

async function startObsStream() {
  const videoDeviceId = obsVideoSelect.value;
  if (!videoDeviceId) {
    showToast('请先在 OBS 启动「虚拟摄像机」，再点击「刷新设备」');
    return;
  }
  const audioChoice = obsAudioSelect.value;

  let stream;
  try {
    stream = await captureObsDeviceStream({ videoDeviceId, audioChoice });
  } catch (err) {
    if (err.name !== 'NotAllowedError') {
      showToast(err.message || '无法启动 OBS 推流，请确认 OBS 虚拟摄像机已开启');
    }
    return;
  }

  await stopHostMedia({ notify: false });
  state.sourceMode = 'screen';
  state.activeStream = stream;
  setActiveSourceButton('obs');
  sendWS({ type: 'source-mode', mode: 'screen' });

  setVideoMonitorMuted(hostVideo, true);
  hostVideo.muted = true;
  hostVideo.controls = false;
  hostVideo.srcObject = stream;
  showPlayer('host');
  hostVideo.play().catch(() => {});

  const videoTrack = stream.getVideoTracks()[0];
  if (videoTrack) {
    videoTrack.onended = () => {
      if (state.activeStream === stream) {
        stopHostMedia();
        showToast('OBS 画面已停止');
      }
    };
  }

  const hasAudio = stream.getAudioTracks().length > 0;
  await publishHostStream();
  showToast(hasAudio ? '已开始推送 OBS 画面与声音' : '已开始推送 OBS 画面（点上方黄色按钮可附加系统声音）');
}

async function attachExtraSystemAudio() {
  if (!state.activeStream) return;
  try {
    const extra = await captureExtraSystemAudio();
    if (state.extraAudioCleanup) state.extraAudioCleanup();
    state.extraAudioTrack = extra.audioTrack;
    state.extraAudioCleanup = extra.cleanup;
    await publishHostStream();
    showToast('已成功附加系统声音，观众现在可以听到游戏/程序声音了！');
  } catch (err) {
    if (err.name !== 'NotAllowedError') {
      showToast(err.message || '附加系统声音失败');
    }
  }
}

// HLS dynamic loader (loaded on demand only when playing .m3u8)
function destroyHls() {
  if (state.hlsInstance) {
    try {
      state.hlsInstance.destroy();
    } catch {
      // ignore
    }
    state.hlsInstance = null;
  }
}

async function ensureHlsLib() {
  if (window.Hls) return window.Hls;
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.15/dist/hls.min.js';
    script.onload = resolve;
    script.onerror = () => reject(new Error('无法加载 hls.js（请检查网络或使用 MP4 直链）'));
    document.head.appendChild(script);
  });
  return window.Hls;
}

async function loadSyncVideoUrl(url) {
  destroyHls();
  showPlayer('sync');
  const isM3u8 = /\.m3u8(\?|$)/i.test(url);
  if (isM3u8 && !syncVideo.canPlayType('application/vnd.apple.mpegurl')) {
    const Hls = await ensureHlsLib();
    if (Hls.isSupported()) {
      const hls = new Hls({ lowLatencyMode: true });
      state.hlsInstance = hls;
      hls.loadSource(url);
      hls.attachMedia(syncVideo);
      await new Promise((resolve) => hls.on(Hls.Events.MANIFEST_PARSED, resolve));
      return;
    }
  }
  syncVideo.src = url;
}

function broadcastUrlSync() {
  if (state.role !== 'host' || state.sourceMode !== 'url' || !urlInput.value.trim()) return;
  sendWS({
    type: 'url-sync',
    url: urlInput.value.trim(),
    currentTime: syncVideo.currentTime || 0,
    paused: syncVideo.paused,
    playbackRate: syncVideo.playbackRate || 1,
  });
}

async function startHostUrlSync(url) {
  if (!url) {
    showToast('请先输入视频直链');
    return;
  }
  await stopHostMedia({ notify: false });
  state.sourceMode = 'url';
  setActiveSourceButton('url');
  sendWS({ type: 'source-mode', mode: 'url' });

  try {
    await loadSyncVideoUrl(url);
    syncVideo.play().catch(() => {});
    broadcastUrlSync();
    state.syncTimer = setInterval(broadcastUrlSync, 3000);
    videoStatsText.textContent = '直链同步模式';
    showToast('已加载视频直链并同步给观众');
  } catch (err) {
    showToast(err.message || '直链加载失败');
  }
}

async function applyViewerUrlSync(syncState) {
  if (!syncState || !syncState.url) return;
  state.sourceMode = 'url';
  if (syncVideo.dataset.loadedUrl !== syncState.url) {
    syncVideo.dataset.loadedUrl = syncState.url;
    try {
      await loadSyncVideoUrl(syncState.url);
    } catch (err) {
      showToast(err.message || '直链加载失败');
      return;
    }
  } else {
    showPlayer('sync');
  }

  const nowServerMs = Date.now() + state.serverClockOffsetMs;
  const elapsedSec = syncState.paused ? 0 : Math.max(0, (nowServerMs - syncState.serverTime) / 1000);
  const targetTime = syncState.currentTime + elapsedSec * (syncState.playbackRate || 1);

  state.suppressSyncEvents = true;
  if (Math.abs((syncVideo.currentTime || 0) - targetTime) > 0.35) {
    try {
      syncVideo.currentTime = targetTime;
    } catch {
      // ignore if metadata not yet loaded
    }
  }
  if (syncVideo.playbackRate !== (syncState.playbackRate || 1)) {
    syncVideo.playbackRate = syncState.playbackRate || 1;
  }
  if (syncState.paused) {
    syncVideo.pause();
  } else {
    playWithAutoplayFallback(syncVideo);
  }
  setTimeout(() => { state.suppressSyncEvents = false; }, 120);
  videoStatsText.textContent = '直链同步中';
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'pong': {
      if (typeof msg.clientTime === 'number') {
        const now = Date.now();
        const rtt = Math.max(1, now - msg.clientTime);
        state.wsRttMs = rtt;
        if (typeof msg.serverTime === 'number') {
          state.serverClockOffsetMs = msg.serverTime - (msg.clientTime + rtt / 2);
        }
        if (!state.rtc || state.rtc.peers.size === 0 || state.sourceMode === 'url') {
          updateLatencyBadge(rtt);
        }
      }
      break;
    }

    case 'error':
      roomActionInFlight = false;
      showToast(msg.message || '操作失败');
      break;

    case 'room-created':
      roomActionInFlight = false;
      state.clientId = msg.clientId;
      initRTC('host');
      enterRoomUI({ roomId: msg.roomId, role: 'host', peersCount: msg.peersCount });
      appendChat(`放映厅 ${msg.roomId} 已创建，快把链接分享给朋友吧！`, null, true);
      break;

    case 'room-joined':
      roomActionInFlight = false;
      state.clientId = msg.clientId;
      state.hostId = msg.hostId;
      state.sourceMode = msg.sourceMode || 'none';
      if (typeof msg.serverTime === 'number') {
        state.serverClockOffsetMs = msg.serverTime - Date.now();
      }
      initRTC('viewer');
      enterRoomUI({ roomId: msg.roomId, role: 'viewer', peersCount: msg.peersCount });
      appendChat(`已加入 ${msg.hostName} 的放映厅`, null, true);
      if (msg.sourceMode === 'url' && msg.syncState) {
        applyViewerUrlSync(msg.syncState);
      }
      break;

    case 'viewer-joined':
      peersBadge.textContent = `在线 ${msg.peersCount} 人`;
      appendChat(`${msg.nickname} 加入了放映厅`, null, true);
      if (state.rtc) {
        state.rtc.connectToViewer(msg.viewerId);
      }
      break;

    case 'viewer-left':
      peersBadge.textContent = `在线 ${msg.peersCount} 人`;
      appendChat(`${msg.nickname} 离开了放映厅`, null, true);
      if (state.rtc) {
        state.rtc.removePeer(msg.viewerId);
      }
      break;

    case 'room-stats':
      peersBadge.textContent = `在线 ${msg.peersCount} 人`;
      break;

    case 'signal':
      if (state.rtc) {
        state.rtc.handleSignal(msg.fromId, msg.data).catch((e) => {
          console.error('Signal error:', e);
        });
      }
      break;

    case 'source-mode':
      state.sourceMode = msg.mode;
      if (msg.mode === 'none') {
        remoteVideo.srcObject = null;
        syncVideo.pause();
        showPlayer('empty');
        videoStatsText.textContent = '等待画面';
      } else if (msg.mode === 'file' || msg.mode === 'screen') {
        syncVideo.pause();
        if (remoteVideo.srcObject) {
          showPlayer('remote');
        }
      }
      break;

    case 'url-sync':
      if (state.role === 'viewer') {
        applyViewerUrlSync(msg);
      }
      break;

    case 'chat': {
      // 去重：即使同一页面意外收到多条相同广播，也只显示一次聊天和弹幕
      const chatKey = msg.id || `${msg.fromId}|${msg.ts}|${msg.text}`;
      if (state.seenChatKeys.has(chatKey)) break;
      state.seenChatKeys.add(chatKey);
      if (state.seenChatKeys.size > 500) {
        state.seenChatKeys.delete(state.seenChatKeys.values().next().value);
      }
      appendChat(msg.text, msg.nickname, false);
      spawnDanmaku(`${msg.nickname}: ${msg.text}`);
      break;
    }

    case 'host-left':
      showToast(msg.message || '房主已离开');
      appendChat(msg.message || '房主已离开房间', null, true);
      leaveRoom(false);
      break;
  }
}

async function leaveRoom(closeWs = true) {
  cancelViewerWsReconnect();
  await stopHostMedia({ notify: false });
  if (state.rtc) {
    state.rtc.destroy();
    state.rtc = null;
  }
  if (closeWs && state.ws) {
    state.ws.close();
  }
  state.ws = null;
  state.roomId = null;
  state.role = null;
  state.controlsForceHidden = false;
  clearTimeout(state.controlsHideTimer);
  toggleControlsBtn.textContent = '底栏';
  toggleControlsBtn.classList.add('hidden');
  reconnectBtn.classList.add('hidden');
  remoteVideo.srcObject = null;
  chatMessages.innerHTML = '';
  state.seenChatKeys.clear();
  roomActionInFlight = false;

  const url = new URL(location.href);
  url.searchParams.delete('room');
  history.replaceState(null, '', url.toString());

  roomView.classList.add('hidden');
  lobbyView.classList.remove('hidden');
}

// Event Wiring
async function joinRoomByCode(code) {
  const cleanCode = code.trim().toUpperCase();
  if (!cleanCode) {
    showToast('请输入房间码');
    return;
  }
  if (roomActionInFlight) return;
  roomActionInFlight = true;
  try {
    await fetchIceConfig();
    await connectWebSocket();
    sendWS({
      type: 'join',
      roomId: cleanCode,
      nickname: nicknameInput.value.trim(),
      password: '',
    });
  } catch (err) {
    roomActionInFlight = false;
    showToast(err.message);
  }
}

$('createRoomBtn').addEventListener('click', async () => {
  if (roomActionInFlight) return;
  roomActionInFlight = true;
  try {
    await fetchIceConfig();
    await connectWebSocket();
    sendWS({
      type: 'create',
      nickname: nicknameInput.value.trim(),
      password: '',
    });
  } catch (err) {
    roomActionInFlight = false;
    showToast(err.message);
  }
});

$('joinRoomBtn').addEventListener('click', () => joinRoomByCode(joinRoomId.value));

$('copyLinkBtn').addEventListener('click', async () => {
  const shareUrl = `${location.origin}/?room=${encodeURIComponent(state.roomId)}`;
  try {
    await navigator.clipboard.writeText(shareUrl);
    showToast('分享链接已复制，发给朋友即可直接观看！');
  } catch {
    prompt('请复制下方分享链接：', shareUrl);
  }
});

$('leaveRoomBtn').addEventListener('click', () => leaveRoom(true));
$('toggleChatBtn').addEventListener('click', () => chatDrawer.classList.toggle('hidden'));
reconnectBtn.addEventListener('click', async () => {
  if (state.role !== 'viewer' || !state.roomId) return;
  cancelViewerWsReconnect();
  remoteVideo.srcObject = null;

  // If WebSocket signaling also disconnected, reconnect WS and re-join the room first
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    showToast('信令已断开，正在重新连接并加入房间…');
    try {
      await fetchIceConfig();
      await connectWebSocket();
      sendWS({
        type: 'join',
        roomId: state.roomId,
        nickname: nicknameInput.value.trim(),
        password: '',
      });
    } catch (err) {
      showToast(err.message || '重连失败，请检查网络后刷新页面');
    }
    return;
  }

  if (state.rtc && state.hostId) {
    state.rtc.requestReconnect(state.hostId);
    showToast('正在向房主重新握手建立 P2P 连接…');
  }
});
toggleControlsBtn.addEventListener('click', () => setViewerControlsHidden(!state.controlsForceHidden));
$('vcHideBtn').addEventListener('click', () => setViewerControlsHidden(true));

stage.addEventListener('mousemove', () => revealViewerControlsTemporarily());
stage.addEventListener('mouseleave', () => {
  if (state.role === 'viewer' && !state.controlsForceHidden) {
    clearTimeout(state.controlsHideTimer);
    viewerControls.classList.add('auto-hidden');
  }
});
remoteVideo.addEventListener('click', () => {
  if (state.role === 'viewer' && !state.controlsForceHidden) {
    revealViewerControlsTemporarily();
  }
});
remoteVideo.addEventListener('dblclick', () => {
  if (!document.fullscreenElement) {
    stage.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
});

hdrSelect.addEventListener('change', async () => {
  if (state.activeStream && state.role === 'host') {
    await publishHostStream();
    showToast(`色彩模式已切换：${hdrSelect.selectedOptions[0].textContent}`);
  }
});

qualitySelect.addEventListener('change', () => {
  if (state.rtc) {
    state.rtc.setQuality(qualitySelect.value);
    showToast(`画质档位已切换：${qualitySelect.selectedOptions[0].textContent}`);
  }
});

// Host Source Controls
$('btnPickFile').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', async (ev) => {
  const file = ev.target.files?.[0];
  ev.target.value = '';
  if (file) {
    try {
      await startLocalFile(file);
    } catch (err) {
      showToast(err.message);
    }
  }
});

$('btnShareScreen').addEventListener('click', () => startScreenShare());
$('btnModeObs').addEventListener('click', () => {
  setActiveSourceButton('obs');
  refreshObsDevices(true);
});
$('scanObsBtn').addEventListener('click', () => refreshObsDevices(true));
$('startObsBtn').addEventListener('click', () => startObsStream());
$('btnModeUrl').addEventListener('click', () => {
  setActiveSourceButton('url');
  urlInput.focus();
});
$('loadUrlBtn').addEventListener('click', () => startHostUrlSync(urlInput.value.trim()));
btnAddAudio.addEventListener('click', () => attachExtraSystemAudio());
$('btnStopShare').addEventListener('click', () => stopHostMedia());

// Drag & Drop local video for Host
stage.addEventListener('dragover', (e) => {
  if (state.role !== 'host') return;
  e.preventDefault();
  stage.classList.add('dragover');
});
stage.addEventListener('dragleave', () => stage.classList.remove('dragover'));
stage.addEventListener('drop', async (e) => {
  if (state.role !== 'host') return;
  e.preventDefault();
  stage.classList.remove('dragover');
  const file = e.dataTransfer?.files?.[0];
  if (file) {
    try {
      await startLocalFile(file);
    } catch (err) {
      showToast(err.message);
    }
  }
});

// Host URL Sync Video Events
['play', 'pause', 'seeked', 'ratechange'].forEach((evt) => {
  syncVideo.addEventListener(evt, () => {
    if (state.role === 'host' && state.sourceMode === 'url' && !state.suppressSyncEvents) {
      broadcastUrlSync();
    }
  });
});

// Viewer Controls
$('unmuteBtn').addEventListener('click', () => {
  const active = state.sourceMode === 'url' ? syncVideo : remoteVideo;
  active.muted = false;
  active.volume = Number($('vcVolume').value) || 1;
  active.play().catch(() => {});
  unmuteOverlay.classList.add('hidden');
});

$('vcMuteBtn').addEventListener('click', () => {
  remoteVideo.muted = !remoteVideo.muted;
  $('vcMuteBtn').textContent = remoteVideo.muted ? '🔇' : '🔊';
});

$('vcVolume').addEventListener('input', (e) => {
  remoteVideo.volume = Number(e.target.value);
  remoteVideo.muted = remoteVideo.volume === 0;
  $('vcMuteBtn').textContent = remoteVideo.muted ? '🔇' : '🔊';
});

$('vcFullscreenBtn').addEventListener('click', () => {
  if (!document.fullscreenElement) {
    stage.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
});

$('vcPipBtn').addEventListener('click', () => {
  if (document.pictureInPictureElement) {
    document.exitPictureInPicture?.().catch(() => {});
  } else if (remoteVideo.requestPictureInPicture) {
    remoteVideo.requestPictureInPicture().catch(() => showToast('当前浏览器暂不支持画中画'));
  }
});

// Chat form
$('chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  sendWS({ type: 'chat', text });
  chatInput.value = '';
});

// Auto-join directly when opening a share link (?room=XXXXXX)
const initialRoom = new URLSearchParams(location.search).get('room');
if (initialRoom) {
  joinRoomId.value = initialRoom.toUpperCase();
  joinRoomByCode(initialRoom);
}
