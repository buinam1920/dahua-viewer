// Lightweight go2rtc WebRTC + MSE video player v2.3
// Live: WebRTC-first (local loopback, native jitter buffer, zero JS frame copies,
// native G.711 audio) with automatic fallback to smooth MSE (H.265/HEVC, H.264, AAC).
// Playback: Smooth micro-batched MSE with local seek buffer.

const MSE_VIDEO_CODECS = [
  'avc1.640029',      // H.264 High 4.1
  'avc1.64002A',      // H.264 High 4.2
  'avc1.640032',      // H.264 High 5.0
  'avc1.4D4029',      // H.264 Main 4.1
  'avc1.42E01E',      // H.264 Baseline
  'hvc1.1.6.L93.B0',  // H.265 / HEVC (go2rtc default)
  'hev1.1.6.L93.B0',  // H.265 / HEVC alt
  'hvc1.1.6.L120.B0', // H.265 Level 4.0
  'hev1.1.6.L120.B0',
  'hvc1.1.6.L153.B0', // H.265 Level 5.1
];

const MSE_AUDIO_CODECS = [
  'mp4a.40.2',        // AAC
  'opus',             // Opus
  'flac',             // FLAC (go2rtc transcodes Dahua G.711/PCMA/PCMU to FLAC for MSE)
];

// Session caches for WebRTC eligibility
const webrtcCodecUnsupported = new Set(); // Confirmed video codec mismatch (e.g. H.265/MJPEG)
const webrtcCooldownUntil = new Map();    // srcName -> timestamp after repeated post-start failures
let consecutiveIceFailures = 0;
let loopbackIceBroken = false;

export function clearWebRtcCache() {
  webrtcCodecUnsupported.clear();
  webrtcCooldownUntil.clear();
  consecutiveIceFailures = 0;
  loopbackIceBroken = false;
}

export function supportedMseCodecs(includeAudio = true) {
  if (!('MediaSource' in window)) return '';
  const list = includeAudio ? [...MSE_VIDEO_CODECS, ...MSE_AUDIO_CODECS] : MSE_VIDEO_CODECS;
  return list.filter((c) => MediaSource.isTypeSupported(`video/mp4; codecs="${c}"`)).join(',');
}

export function supportsHevc() {
  return /hvc1|hev1/i.test(supportedMseCodecs(false));
}

export class Go2RtcPlayer {
  constructor(videoEl, srcName, { live = true, onState, onStats } = {}) {
    this.video = videoEl;
    this.srcName = srcName;
    this.live = live;
    this.onState = onState || (() => {});
    this.onStats = onStats || (() => {});
    this.destroyed = false;

    this.runSeq = 0;
    this.mode = 'mse'; // 'webrtc' | 'mse'
    this.audioEnabled = !live || !videoEl.muted;
    this.hasNegotiatedAudio = false;
    this.mseRequestedAudio = false;
    this.webrtcPostStartFails = 0;
    this.playingSince = 0;

    this.ws = null;
    this.pc = null;
    this.webrtcTimer = null;
    this.rvfcId = null;

    this.ms = null;
    this.sb = null;
    this.initSegment = null;
    this.initAppended = false;
    this.queue = [];
    this.queueBytes = 0;
    this.maxQueueBytes = live ? (8 * 1024 * 1024) : (16 * 1024 * 1024);
    this.flushTimer = null;
    this.syncTimer = null;
    this.didInitialSnap = false;

    this.reconnectTimer = null;
    this.watchdogTimer = null;
    this.retryMs = 1000;
    this.hasRenderedFrame = false;
    this.hasReceivedBinary = false;
    this.lastDataAt = 0;
    this.lastVideoTime = -1;
    this.lastWatchdogPresented = 0;
    this.lastPresentedFrames = 0;
    this.lastDroppedFrames = 0;
    this.lastStatsAt = 0;
    this.stallTicks = 0;
    this.disconnectTicks = 0;
    this.fatalError = false;
    this.objectUrl = null;

    this._onVideoFrame = () => this.markPlaying(false);
    this._onVideoError = () => this.handleVideoError();
    this.start();
  }

  wsUrl() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/api/ws?src=${encodeURIComponent(this.srcName)}`;
  }

  canUseWebRtc() {
    if (!this.live || !('RTCPeerConnection' in window)) return false;
    if (loopbackIceBroken) return false;
    if (webrtcCodecUnsupported.has(this.srcName)) return false;
    const until = webrtcCooldownUntil.get(this.srcName) || 0;
    if (until > Date.now()) return false;
    return true;
  }

  setAudioEnabled(enabled) {
    const next = !!enabled;
    if (this.audioEnabled === next) return;
    this.audioEnabled = next;
    if (!next || !this.live || this.destroyed || this.fatalError) return;

    // WebRTC already carries G.711/Opus natively; if no audio track was negotiated (e.g. AAC),
    // switch this tile to A/V MSE so unmuting works.
    if (this.mode === 'webrtc' && this.hasRenderedFrame && !this.hasNegotiatedAudio) {
      this.startMse();
      return;
    }
    // Video-only MSE live stream: reconnect with audio codecs on explicit unmute
    if (this.mode === 'mse' && !this.mseRequestedAudio) {
      this.startMse();
    }
  }

  readPlaybackQuality() {
    try {
      if (this.video && typeof this.video.getVideoPlaybackQuality === 'function') {
        const q = this.video.getVideoPlaybackQuality();
        const total = q.totalVideoFrames || 0;
        const dropped = q.droppedVideoFrames || 0;
        return { total, dropped, presented: Math.max(0, total - dropped), supported: true };
      }
    } catch {}
    return { total: 0, dropped: 0, presented: 0, supported: false };
  }

  markPlaying(fromRvfc = false) {
    if (this.destroyed || this.hasRenderedFrame || this.fatalError) return;
    // Never mark an audio-only stream (videoWidth === 0) as playing
    if (!this.video || this.video.videoWidth <= 0) return;

    const q = this.readPlaybackQuality();
    const hasRvfc = typeof this.video.requestVideoFrameCallback === 'function';
    const hasFrame = fromRvfc
      || (this.video.readyState >= 2 && (!hasRvfc || q.presented > 0 || this.video.currentTime > 0));
    if (!hasFrame) return;

    this.hasRenderedFrame = true;
    this.playingSince = Date.now();
    this.retryMs = 1000;
    clearTimeout(this.webrtcTimer);
    this.webrtcTimer = null;

    this.lastStatsAt = performance.now();
    this.lastWatchdogPresented = q.presented;
    this.lastPresentedFrames = q.presented;
    this.lastDroppedFrames = q.dropped;
    this.lastVideoTime = this.video.currentTime || 0;

    // In WebRTC mode, signaling WS is no longer needed once video is actually rendering
    if (this.mode === 'webrtc' && this.ws) {
      const old = this.ws;
      this.ws = null;
      try { old.onclose = null; old.onerror = null; old.onmessage = null; old.close(); } catch {}
    }
    this.onState('playing');
  }

  handleVideoError() {
    if (this.destroyed || this.fatalError) return;
    const code = this.video?.error?.code || 0;
    if (this.mode === 'webrtc' && !this.hasRenderedFrame) {
      this.fallbackToMse(`decode error ${code}`);
      return;
    }
    if (this.mode === 'webrtc' && this.hasRenderedFrame) {
      this.noteWebRtcPostStartFailure();
    }
    if (this.live) {
      this.triggerReconnect('error', `Lỗi giải mã video (code ${code})`);
    } else {
      this.onState('error', `Lỗi giải mã video (code ${code})`);
    }
  }

  noteWebRtcPostStartFailure() {
    if (this.playingSince > 0 && Date.now() - this.playingSince > 20000) {
      this.webrtcPostStartFails = 0;
    }
    this.webrtcPostStartFails++;
    if (this.webrtcPostStartFails >= 2) {
      webrtcCooldownUntil.set(this.srcName, Date.now() + 60000);
      this.webrtcPostStartFails = 0;
    }
  }

  failFatal(state, msg) {
    if (this.destroyed) return;
    this.fatalError = true;
    this.cleanupConnection();
    this.onState(state, msg);
  }

  triggerReconnect(state = 'reconnecting', msg) {
    if (this.destroyed || !this.live || this.fatalError) return;
    if (this.reconnectTimer) return; // Already scheduled; never starve the timer
    this.cleanupConnection();
    this.onState(state, msg);
    this.scheduleReconnect();
  }

  start() {
    if (this.destroyed || this.fatalError) return;
    if (this.canUseWebRtc()) {
      this.startWebRtc();
    } else {
      this.startMse();
    }
  }

  // ---- WebRTC Live Path (loopback 127.0.0.1, zero JS frame copies, native jitter buffer) ----
  startWebRtc() {
    if (this.destroyed) return;
    this.cleanupConnection();
    const run = this.runSeq;
    this.mode = 'webrtc';
    this.resetRunState();
    this.onState('connecting');

    this.attachVideoListeners(run);

    const pc = this.pc = new RTCPeerConnection({ iceServers: [] });
    const stream = new MediaStream();
    let pendingCandidates = [];
    let iceEverConnected = false;
    this.video.srcObject = stream;

    const armWebRtcTimer = (ms, isIcePhase) => {
      clearTimeout(this.webrtcTimer);
      this.webrtcTimer = setTimeout(() => {
        if (this.destroyed || this.runSeq !== run || this.hasRenderedFrame || this.fatalError) return;
        if (isIcePhase && !iceEverConnected) {
          consecutiveIceFailures++;
          if (consecutiveIceFailures >= 2) loopbackIceBroken = true;
        }
        this.fallbackToMse('WebRTC timeout');
      }, ms);
    };

    pc.ontrack = (ev) => {
      if (this.destroyed || this.runSeq !== run) return;
      if (ev.track) {
        if (ev.track.kind === 'audio') {
          this.hasNegotiatedAudio = true;
        } else if (ev.track.kind === 'video' && ev.receiver && 'jitterBufferTarget' in ev.receiver) {
          // 300ms target smooths bursty RTSP-over-Tailscale HD keyframes on localhost WebRTC
          try { ev.receiver.jitterBufferTarget = 300; } catch {}
        }
        if (!stream.getTracks().includes(ev.track)) {
          stream.addTrack(ev.track);
        }
      }
      this.video.play().catch(() => {});
    };

    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });

    const ws = this.ws = new WebSocket(this.wsUrl());

    const handleConnChange = () => {
      if (this.destroyed || this.runSeq !== run || this.fatalError) return;
      const conn = pc.connectionState;
      const ice = pc.iceConnectionState;
      if (conn === 'connected' || ice === 'connected' || ice === 'completed') {
        if (!iceEverConnected) {
          iceEverConnected = true;
          consecutiveIceFailures = 0;
          // Phase 3: ICE connected — wait up to 8s for first IDR video frame (covers long Dahua GOPs)
          if (!this.hasRenderedFrame) armWebRtcTimer(8000, false);
        }
        this.disconnectTicks = 0;
      } else if (conn === 'failed' || ice === 'failed') {
        if (!this.hasRenderedFrame) {
          if (!iceEverConnected) {
            consecutiveIceFailures++;
            if (consecutiveIceFailures >= 2) loopbackIceBroken = true;
          }
          this.fallbackToMse('WebRTC ICE failed');
        } else {
          this.noteWebRtcPostStartFailure();
          this.triggerReconnect('reconnecting');
        }
      }
    };
    pc.onconnectionstatechange = handleConnChange;
    pc.oniceconnectionstatechange = handleConnChange;

    pc.onicecandidate = (ev) => {
      if (this.destroyed || this.runSeq !== run) return;
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({
        type: 'webrtc/candidate',
        value: ev.candidate ? ev.candidate.candidate : '',
      }));
    };

    // Phase 1: allow 8s for cold Tailscale RTSP DESCRIBE/SETUP/PLAY + answer
    armWebRtcTimer(8000, false);

    ws.onopen = async () => {
      if (this.destroyed || this.runSeq !== run) return;
      this.lastDataAt = Date.now();
      try {
        const offer = await pc.createOffer();
        if (this.destroyed || this.runSeq !== run || ws.readyState !== WebSocket.OPEN) return;
        await pc.setLocalDescription(offer);
        if (this.destroyed || this.runSeq !== run || ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({ type: 'webrtc/offer', value: offer.sdp }));
        this.startWatchdog(run);
      } catch (err) {
        if (this.destroyed || this.runSeq !== run) return;
        this.fallbackToMse(err?.message || 'WebRTC offer failed');
      }
    };

    ws.onmessage = async (ev) => {
      if (this.destroyed || this.runSeq !== run) return;
      if (typeof ev.data !== 'string') return;
      this.lastDataAt = Date.now();
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }

      if (msg.type === 'webrtc/answer' && msg.value) {
        try {
          await pc.setRemoteDescription({ type: 'answer', sdp: msg.value });
          if (this.destroyed || this.runSeq !== run) return;

          // Reject audio-only WebRTC answers (e.g. H.265 video + G.711 audio): cache and fall back to MSE!
          const videoRejected = /^m=video\s+0\b/m.test(msg.value);
          const videoTx = pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'video' || t.mid === '0');
          const videoActive = !videoRejected
            && (!videoTx || videoTx.currentDirection === 'recvonly' || videoTx.currentDirection === 'sendrecv');
          if (!videoActive) {
            webrtcCodecUnsupported.add(this.srcName);
            this.fallbackToMse('WebRTC video rejected (audio-only answer)');
            return;
          }

          const audioRejected = /^m=audio\s+0\b/m.test(msg.value);
          const audioTx = pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'audio');
          if (!audioRejected && audioTx && (audioTx.currentDirection === 'recvonly' || audioTx.currentDirection === 'sendrecv')) {
            this.hasNegotiatedAudio = true;
          }

          // Phase 2: answer applied — wait up to 4s for local loopback ICE to connect
          if (!iceEverConnected && !this.hasRenderedFrame) armWebRtcTimer(4000, true);

          for (const cand of pendingCandidates) {
            if (this.destroyed || this.runSeq !== run) return;
            try { await pc.addIceCandidate({ candidate: cand, sdpMid: '0' }); } catch {}
          }
          pendingCandidates = [];
        } catch (err) {
          if (this.destroyed || this.runSeq !== run) return;
          this.fallbackToMse(err?.message || 'WebRTC answer error');
        }
      } else if (msg.type === 'webrtc/candidate' && msg.value) {
        if (pc.remoteDescription) {
          try { await pc.addIceCandidate({ candidate: msg.value, sdpMid: '0' }); } catch {}
        } else {
          pendingCandidates.push(msg.value);
        }
      } else if (msg.type === 'error') {
        const errMsg = msg.value || 'Lỗi luồng WebRTC';
        if (/401|unauthorized|auth/i.test(errMsg)) {
          this.failFatal('auth_error', 'Sai tài khoản/mật khẩu (401)');
          return;
        }
        if (/codecs not matched/i.test(errMsg)) {
          webrtcCodecUnsupported.add(this.srcName);
          this.fallbackToMse(errMsg);
          return;
        }
        if (!this.hasRenderedFrame) {
          this.fallbackToMse(errMsg);
        } else {
          this.noteWebRtcPostStartFailure();
          this.triggerReconnect('error', errMsg);
        }
      }
    };

    ws.onerror = () => {
      if (this.destroyed || this.runSeq !== run || this.fatalError) return;
      if (!this.hasRenderedFrame) {
        this.fallbackToMse('WebRTC signaling error');
      }
    };

    ws.onclose = () => {
      if (this.destroyed || this.runSeq !== run || this.fatalError) return;
      // Ignore signaling close once WebRTC peer is already connected/playing
      const connected = iceEverConnected
        || pc.connectionState === 'connected'
        || pc.iceConnectionState === 'connected'
        || pc.iceConnectionState === 'completed';
      if (connected || this.hasRenderedFrame) return;
      this.fallbackToMse('WebRTC signaling closed');
    };
  }

  fallbackToMse(_reason) {
    if (this.destroyed || this.fatalError) return;
    this.startMse();
  }

  // ---- MSE Path (H.265/HEVC live fallback, AAC unmute, and Playback) ----
  startMse() {
    if (this.destroyed) return;
    this.cleanupConnection();
    const run = this.runSeq;
    this.mode = 'mse';
    this.resetRunState();
    this.onState('connecting');

    const includeAudio = !this.live || this.audioEnabled;
    const codecs = supportedMseCodecs(includeAudio);
    if (!codecs) {
      this.failFatal('error', 'Trình duyệt không hỗ trợ MSE');
      return;
    }
    this.mseRequestedAudio = includeAudio;

    this.attachVideoListeners(run);

    const ws = this.ws = new WebSocket(this.wsUrl());
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      if (this.destroyed || this.runSeq !== run) return;
      this.lastDataAt = Date.now();
      ws.send(JSON.stringify({ type: 'mse', value: codecs }));
      this.startWatchdog(run);
      if (this.live) this.startLiveSync(run);
    };

    ws.onmessage = (ev) => {
      if (this.destroyed || this.runSeq !== run) return;
      this.lastDataAt = Date.now();
      if (typeof ev.data === 'string') {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'mse' && msg.value) {
          this.initMse(msg.value, run);
        } else if (msg.type === 'error') {
          const errMsg = msg.value || 'Lỗi luồng video';
          if (/401|unauthorized|auth/i.test(errMsg)) {
            this.failFatal('auth_error', 'Sai tài khoản/mật khẩu (401)');
            return;
          }
          if (/codecs not matched/i.test(errMsg)) {
            this.failFatal('codec_error', errMsg);
            return;
          }
          if (this.live) {
            this.triggerReconnect('error', errMsg);
          } else {
            this.onState('error', errMsg);
          }
        }
      } else {
        this.hasReceivedBinary = true;
        this.pushChunk(new Uint8Array(ev.data), run);
      }
    };

    ws.onerror = () => {
      if (this.destroyed || this.runSeq !== run || this.fatalError) return;
      this.onState('error', 'Lỗi kết nối luồng');
    };

    ws.onclose = (ev) => {
      if (this.destroyed || this.runSeq !== run || this.fatalError) return;
      if (this.live) {
        this.triggerReconnect('reconnecting');
      } else {
        // Distinguish real end-of-segment from premature network drop
        if (this.hasRenderedFrame && ev.wasClean) {
          this.onState('ended');
        } else if (this.hasRenderedFrame) {
          this.onState('ended', 'Đứt kết nối hoặc hết đoạn');
        } else {
          this.onState('error', 'Không nhận được dữ liệu bản ghi (kiểm tra mạng hoặc codec)');
        }
      }
    };
  }

  resetRunState() {
    this.hasRenderedFrame = false;
    this.hasReceivedBinary = false;
    this.hasNegotiatedAudio = false;
    this.mseRequestedAudio = false;
    this.playingSince = 0;
    this.initSegment = null;
    this.initAppended = false;
    this.didInitialSnap = false;
    this.fatalError = false;
    this.lastDataAt = Date.now();
    this.lastVideoTime = -1;
    this.lastWatchdogPresented = 0;
    this.lastPresentedFrames = 0;
    this.lastDroppedFrames = 0;
    this.lastStatsAt = 0;
    this.stallTicks = 0;
    this.disconnectTicks = 0;
  }

  attachVideoListeners(run) {
    this.video.addEventListener('loadeddata', this._onVideoFrame);
    this.video.addEventListener('playing', this._onVideoFrame);
    this.video.addEventListener('timeupdate', this._onVideoFrame);
    this.video.addEventListener('error', this._onVideoError);
    if (typeof this.video.requestVideoFrameCallback === 'function') {
      try {
        this.rvfcId = this.video.requestVideoFrameCallback(() => {
          this.rvfcId = null;
          if (this.destroyed || this.runSeq !== run) return;
          this.markPlaying(true);
        });
      } catch {}
    }
  }

  initMse(mime, run) {
    if (this.destroyed || this.runSeq !== run) return;
    if (!MediaSource.isTypeSupported(mime)) {
      this.failFatal('codec_error', `Codec không hỗ trợ: ${mime}`);
      return;
    }

    this.hasNegotiatedAudio = /(?:mp4a|opus|flac)/i.test(mime);

    const ms = this.ms = new MediaSource();
    this.sb = null;
    this.initAppended = false;
    this.objectUrl = URL.createObjectURL(ms);
    this.video.src = this.objectUrl;

    ms.addEventListener('sourceopen', () => {
      if (this.destroyed || this.runSeq !== run || this.ms !== ms) return;
      if (this.objectUrl) {
        try { URL.revokeObjectURL(this.objectUrl); } catch {}
        this.objectUrl = null;
      }
      try {
        const sb = this.sb = ms.addSourceBuffer(mime);
        sb.mode = 'segments';
        sb.addEventListener('updateend', () => {
          if (this.destroyed || this.runSeq !== run || this.sb !== sb) return;
          this.scheduleFlush(run);
        });
        sb.addEventListener('error', () => {
          if (this.destroyed || this.runSeq !== run || this.sb !== sb) return;
          if (this.live) this.triggerReconnect('reconnecting');
        });
        this.scheduleFlush(run);
        this.video.play().catch(() => {});
      } catch (e) {
        this.failFatal('error', `Không khởi tạo được MSE: ${mime}`);
      }
    }, { once: true });
  }

  scheduleFlush(run) {
    if (this.destroyed || this.runSeq !== run || !this.sb || this.sb.updating) return;
    if (!this.ms || this.ms.readyState !== 'open') return;

    // Init segment, pre-first-frame startup, or large bursts (e.g. HD keyframes) flush immediately
    const needsInit = !!(this.initSegment && !this.initAppended);
    if (!needsInit && !this.queue.length) return;

    if (needsInit || !this.hasRenderedFrame || this.queueBytes >= 256 * 1024) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this.flush(run);
      return;
    }

    // Unified 40ms micro-batch window for both incoming chunks and updateend continuations
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (this.destroyed || this.runSeq !== run) return;
        this.flush(run);
      }, 40);
    }
  }

  pushChunk(chunk, run) {
    if (this.destroyed || this.runSeq !== run) return;
    // First binary chunk after MSE negotiation is always the fMP4 init segment (ftyp+moov).
    // Preserve it separately so queue handling NEVER drops it before sourceopen!
    if (!this.initSegment) {
      this.initSegment = chunk;
      this.scheduleFlush(run);
      return;
    }

    // Check overflow BEFORE enqueuing so live queue cannot grow unboundedly
    if (this.queueBytes + chunk.byteLength > this.maxQueueBytes) {
      if (this.live) {
        this.triggerReconnect('reconnecting');
        return;
      }
      while (this.queueBytes + chunk.byteLength > this.maxQueueBytes && this.queue.length > 0) {
        const dropped = this.queue.shift();
        this.queueBytes -= dropped.byteLength;
      }
    }

    this.queue.push(chunk);
    this.queueBytes += chunk.byteLength;
    this.scheduleFlush(run);
  }

  trimBuffer(force = false) {
    if (!this.sb || this.sb.updating || !this.sb.buffered || this.sb.buffered.length === 0) return false;
    try {
      const start = this.sb.buffered.start(0);
      const end = this.sb.buffered.end(this.sb.buffered.length - 1);
      const cur = this.video.currentTime || 0;

      // Keep 120s behind playhead in Playback for instant +-10s/+-1m local seek; 16s in Live
      const maxBehind = this.live ? 16 : 120;
      const keepBehind = this.live ? 5 : 45;

      if (cur - start > maxBehind) {
        const removeEnd = Math.max(start, cur - keepBehind);
        if (removeEnd > start + 0.5) {
          this.sb.remove(start, removeEnd);
          return true;
        }
      }

      if (force) {
        // Emergency eviction on QuotaExceededError (e.g. playback paused for a long time)
        if (cur - start > 5) {
          this.sb.remove(start, Math.max(start + 1, cur - 3));
          return true;
        }
        // If paused at start and forward buffer filled quota, trim far-future buffer so playback stays resumable
        if (end - cur > 30) {
          this.sb.remove(cur + 15, end);
          return true;
        }
        if (end - start > 4) {
          this.sb.remove(start, start + (end - start) / 2);
          return true;
        }
      }
    } catch {}
    return false;
  }

  flush(run) {
    if (this.destroyed || this.runSeq !== run || !this.sb || this.sb.updating) return;
    if (!this.ms || this.ms.readyState !== 'open') return;

    // 1. Always append initSegment first
    if (this.initSegment && !this.initAppended) {
      try {
        this.sb.appendBuffer(this.initSegment);
        this.initAppended = true;
      } catch {
        if (this.live) this.triggerReconnect('reconnecting');
      }
      return;
    }

    if (!this.queue.length) return;

    // 2. Routine buffer housekeeping
    if (this.trimBuffer(false)) return;

    // 3. Coalesce queued chunks (capped to 2 MB per append to avoid spikes)
    const batch = [];
    let total = 0;
    while (this.queue.length && total < 2 * 1024 * 1024) {
      const q = this.queue.shift();
      this.queueBytes -= q.byteLength;
      batch.push(q);
      total += q.byteLength;
    }

    let merged;
    if (batch.length === 1) {
      merged = batch[0];
    } else {
      merged = new Uint8Array(total);
      let off = 0;
      for (let i = 0; i < batch.length; i++) {
        merged.set(batch[i], off);
        off += batch[i].byteLength;
      }
    }

    try {
      this.sb.appendBuffer(merged);
    } catch (e) {
      if (e && e.name === 'QuotaExceededError') {
        // Put chunk back at front of queue, evict buffer, and retry automatically on updateend
        this.queue.unshift(merged);
        this.queueBytes += merged.byteLength;
        if (!this.trimBuffer(true) && this.live) {
          this.triggerReconnect('reconnecting');
        }
      } else {
        if (this.live) {
          this.triggerReconnect('error', 'Lỗi bộ đệm giải mã');
        } else {
          this.onState('error', 'Lỗi bộ đệm giải mã');
        }
      }
    }
  }

  // Smooth MSE live-edge controller: recovers from buffered gaps without skipping playable
  // frames, clamps all seeks inside contiguous buffered ranges, and uses gentle playbackRate
  // catch-up instead of hard-seeking (which flushes the decoder and causes HD stutter).
  startLiveSync(run) {
    clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => {
      if (this.destroyed || this.runSeq !== run || this.fatalError || !this.live || this.mode !== 'mse') return;
      if (!this.video || this.video.paused) return;
      try {
        const b = this.video.buffered;
        if (!b || b.length === 0) return;
        const cur = this.video.currentTime;
        const firstStart = b.start(0);
        const firstEnd = b.end(0);
        const lastIdx = b.length - 1;
        const lastStart = b.start(lastIdx);
        const lastEnd = b.end(lastIdx);

        // 1. Recover if playhead fell before the first buffered range
        if (cur < firstStart - 0.05) {
          this.video.currentTime = (firstEnd - firstStart > 0.06) ? (firstStart + 0.02) : firstStart;
          if (this.video.playbackRate !== 1.0) this.video.playbackRate = 1.0;
          return;
        }

        // 2. Skip across buffered gaps only when truly at/past a range boundary (or stalled near it)
        if (b.length > 1) {
          const stalled = this.video.readyState <= 2;
          const margin = stalled ? 0.12 : 0.04;
          for (let i = 0; i < lastIdx; i++) {
            const rEnd = b.end(i);
            const nextStart = b.start(i + 1);
            const nextEnd = b.end(i + 1);
            if (cur >= rEnd - margin && cur < nextStart) {
              this.video.currentTime = (nextEnd - nextStart > 0.06) ? (nextStart + 0.02) : nextStart;
              if (this.video.playbackRate !== 1.0) this.video.playbackRate = 1.0;
              return;
            }
          }
        }

        // 3. One-time initial snap past go2rtc's cached GOP, clamped strictly inside the final range
        if (!this.didInitialSnap && this.hasRenderedFrame) {
          this.didInitialSnap = true;
          if (lastEnd - cur > 1.4) {
            const safeStart = (lastEnd - lastStart > 0.06) ? (lastStart + 0.02) : lastStart;
            this.video.currentTime = Math.max(safeStart, lastEnd - 0.45);
            if (this.video.playbackRate !== 1.0) this.video.playbackRate = 1.0;
            return;
          }
        }

        // 4. Smooth playbackRate catch-up with hysteresis inside the final contiguous range
        const lag = lastEnd - cur;
        if (lag > 5.0) {
          const safeStart = (lastEnd - lastStart > 0.06) ? (lastStart + 0.02) : lastStart;
          this.video.currentTime = Math.max(safeStart, lastEnd - 0.5);
          if (this.video.playbackRate !== 1.0) this.video.playbackRate = 1.0;
        } else if (cur >= lastStart - 0.05) {
          if (lag > 2.5) {
            if (this.video.playbackRate !== 1.15) this.video.playbackRate = 1.15;
          } else if (lag > 1.1) {
            if (this.video.playbackRate !== 1.05) this.video.playbackRate = 1.05;
          } else if (lag < 0.65) {
            if (this.video.playbackRate !== 1.0) this.video.playbackRate = 1.0;
          }
        } else if (this.video.playbackRate !== 1.0) {
          this.video.playbackRate = 1.0;
        }
      } catch {}
    }, 500);
  }

  emitStats() {
    if (!this.hasRenderedFrame || !this.video) return;
    const now = performance.now();
    const q = this.readPlaybackQuality();
    const dt = this.lastStatsAt > 0 ? (now - this.lastStatsAt) / 1000 : 0;
    let fps = 0;
    let droppedDelta = 0;
    if (dt >= 0.5 && q.supported) {
      fps = Math.max(0, Math.round((q.presented - this.lastPresentedFrames) / dt));
      droppedDelta = Math.max(0, q.dropped - this.lastDroppedFrames);
      this.lastPresentedFrames = q.presented;
      this.lastDroppedFrames = q.dropped;
      this.lastStatsAt = now;
    }
    let bufferSec = null;
    if (this.mode === 'mse') {
      try {
        const b = this.video.buffered;
        if (b && b.length > 0) {
          bufferSec = Math.max(0, +(b.end(b.length - 1) - this.video.currentTime).toFixed(2));
        }
      } catch {}
    }
    this.onStats({
      mode: this.mode === 'webrtc' ? 'WRTC' : 'MSE',
      width: this.video.videoWidth || 0,
      height: this.video.videoHeight || 0,
      fps,
      dropped: droppedDelta,
      droppedTotal: q.dropped,
      bufferSec,
    });
  }

  startWatchdog(run) {
    clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      if (this.destroyed || this.runSeq !== run || this.fatalError) return;
      const now = Date.now();

      if (this.mode === 'webrtc') {
        if (this.pc) {
          const ice = this.pc.iceConnectionState;
          if (ice === 'disconnected') {
            this.disconnectTicks++;
            if (this.disconnectTicks >= 3) { // 6 seconds disconnected
              if (this.hasRenderedFrame) this.noteWebRtcPostStartFailure();
              this.triggerReconnect('reconnecting');
              return;
            }
          } else {
            this.disconnectTicks = 0;
          }
        }
        if (this.hasRenderedFrame && !this.video.paused) {
          const q = this.readPlaybackQuality();
          const advanced = q.supported
            ? (q.presented > this.lastWatchdogPresented)
            : (Math.abs(this.video.currentTime - this.lastVideoTime) >= 0.01);
          if (!advanced) {
            this.stallTicks++;
            if (this.stallTicks >= 5) { // 10 seconds frozen
              this.noteWebRtcPostStartFailure();
              this.triggerReconnect('reconnecting');
              return;
            }
          } else {
            this.lastWatchdogPresented = q.presented;
            this.lastVideoTime = this.video.currentTime;
            this.stallTicks = 0;
          }
        }
        this.emitStats();
        return;
      }

      // MSE watchdog
      if (this.live) {
        if (now - this.lastDataAt > 12000) {
          this.triggerReconnect('reconnecting');
          return;
        }
        if (this.hasRenderedFrame && !this.video.paused) {
          const ct = this.video.currentTime;
          if (Math.abs(ct - this.lastVideoTime) < 0.01) {
            this.stallTicks++;
            if (this.stallTicks >= 5) { // 10 seconds frozen
              this.triggerReconnect('reconnecting');
              return;
            }
          } else {
            this.lastVideoTime = ct;
            this.stallTicks = 0;
          }
        }
      } else {
        // Playback: detect stuck initial load (15s without first frame)
        if (!this.hasRenderedFrame && now - this.lastDataAt > 15000) {
          this.onState('error', 'Hết thời gian chờ khung hình đầu tiên');
        }
      }
      this.emitStats();
    }, 2000);
  }

  scheduleReconnect() {
    if (this.destroyed || !this.live || this.fatalError || this.reconnectTimer) return;
    const delay = this.retryMs;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.destroyed || !this.live || this.fatalError) return;
      this.retryMs = Math.min(Math.round(this.retryMs * 1.5), 8000);
      this.start();
    }, delay);
  }

  cleanupConnection() {
    this.runSeq++;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.webrtcTimer);
    clearTimeout(this.flushTimer);
    clearInterval(this.watchdogTimer);
    clearInterval(this.syncTimer);
    this.reconnectTimer = null;
    this.webrtcTimer = null;
    this.flushTimer = null;
    this.watchdogTimer = null;
    this.syncTimer = null;

    if (this.video) {
      if (this.rvfcId !== null && typeof this.video.cancelVideoFrameCallback === 'function') {
        try { this.video.cancelVideoFrameCallback(this.rvfcId); } catch {}
      }
      this.rvfcId = null;
      this.video.removeEventListener('loadeddata', this._onVideoFrame);
      this.video.removeEventListener('playing', this._onVideoFrame);
      this.video.removeEventListener('timeupdate', this._onVideoFrame);
      this.video.removeEventListener('error', this._onVideoError);
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try { old.onclose = null; old.onerror = null; old.onmessage = null; old.close(); } catch {}
    }
    if (this.pc) {
      const oldPc = this.pc;
      this.pc = null;
      try {
        oldPc.ontrack = null;
        oldPc.onicecandidate = null;
        oldPc.onconnectionstatechange = null;
        oldPc.oniceconnectionstatechange = null;
        oldPc.close();
      } catch {}
    }
    if (this.ms && this.ms.readyState === 'open') {
      try { this.ms.endOfStream(); } catch {}
    }
    if (this.objectUrl) {
      try { URL.revokeObjectURL(this.objectUrl); } catch {}
      this.objectUrl = null;
    }
    this.ms = null;
    this.sb = null;
    this.queue = [];
    this.queueBytes = 0;
    this.initSegment = null;
    this.initAppended = false;
    try {
      this.video.pause();
      this.video.playbackRate = 1.0;
      this.video.srcObject = null;
      this.video.removeAttribute('src');
      this.video.load();
    } catch {}
  }

  destroy() {
    this.destroyed = true;
    this.cleanupConnection();
  }
}
