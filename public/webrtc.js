/**
 * WebRTC P2P Mesh & Media Engine for ShareMovie.
 * Handles high-fidelity audio capture, stereo Opus SDP tuning,
 * seamless track replacement / renegotiation, bitrate presets, and live stats.
 */

export const QUALITY_PRESETS = {
  low: { label: '省流 720p', maxBitrate: 2_000_000, maxFramerate: 30 },
  medium: { label: '电影 1080p', maxBitrate: 4_500_000, maxFramerate: 30 },
  high: { label: '高清 60fps', maxBitrate: 8_000_000, maxFramerate: 60 },
};

/**
 * Enhance Opus SDP parameters for stereo music/movie fidelity instead of mono speech.
 */
function tuneStereoAudioSdp(sdp) {
  if (!sdp) return sdp;
  const lines = sdp.split('\r\n');
  let opusPayload = null;
  for (const line of lines) {
    const match = line.match(/^a=rtpmap:(\d+)\s+opus\/48000\/2/i);
    if (match) {
      opusPayload = match[1];
      break;
    }
  }
  if (!opusPayload) return sdp;

  const fmtpPrefix = `a=fmtp:${opusPayload} `;
  let found = false;
  const updated = lines.map((line) => {
    if (!line.startsWith(fmtpPrefix)) return line;
    found = true;
    let out = line;
    if (!out.includes('stereo=')) out += ';stereo=1';
    if (!out.includes('sprop-stereo=')) out += ';sprop-stereo=1';
    if (!out.includes('maxaveragebitrate=')) out += ';maxaveragebitrate=128000';
    return out;
  });

  if (!found) {
    const rtpmapIdx = updated.findIndex((l) => l.startsWith(`a=rtpmap:${opusPayload} `));
    if (rtpmapIdx !== -1) {
      updated.splice(
        rtpmapIdx + 1,
        0,
        `${fmtpPrefix}minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000`
      );
    }
  }
  return updated.join('\r\n');
}

/**
 * Capture a browser tab (Bilibili, YouTube, etc.) or desktop player window with high-fidelity audio.
 */
export async function captureScreenOrTabStream() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    throw new Error('当前浏览器不支持共享网页/窗口（请使用 PC 版 Chrome/Edge 并在 localhost 或 HTTPS 下打开）');
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      frameRate: { ideal: 30, max: 60 },
      cursor: 'motion',
    },
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 2,
      sampleRate: 48000,
    },
    systemAudio: 'include',
    surfaceSwitching: 'include',
  });

  const videoTrack = stream.getVideoTracks()[0];
  if (videoTrack && 'contentHint' in videoTrack) {
    videoTrack.contentHint = 'motion';
  }
  return stream;
}

/**
 * Capture MediaStream directly from a local <video> element.
 */
export function captureVideoElementStream(videoEl) {
  const captureFn = videoEl.captureStream || videoEl.mozCaptureStream;
  if (!captureFn) {
    throw new Error('当前浏览器不支持本地视频直推，请改用「共享网页/窗口」模式或使用 Chrome/Edge');
  }
  const stream = captureFn.call(videoEl);
  const videoTrack = stream.getVideoTracks()[0];
  if (videoTrack && 'contentHint' in videoTrack) {
    videoTrack.contentHint = 'motion';
  }
  return stream;
}

export class RoomRTC {
  constructor({ role, iceServers, sendSignal, onRemoteStream, onStats, onPeerState }) {
    this.role = role; // 'host' | 'viewer'
    this.iceServers = iceServers || [];
    this.sendSignal = sendSignal;
    this.onRemoteStream = onRemoteStream;
    this.onStats = onStats;
    this.onPeerState = onPeerState;

    this.peers = new Map(); // peerId -> { pc, pendingCandidates, prevBytes, prevTimestamp, makingOffer }
    this.localStream = null;
    this.quality = 'medium';
    this._statsTimer = null;

    this._startStatsLoop();
  }

  _createPeer(peerId) {
    const existing = this.peers.get(peerId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });

    const entry = {
      peerId,
      pc,
      pendingCandidates: [],
      prevBytes: 0,
      prevTimestamp: 0,
      makingOffer: false,
    };
    this.peers.set(peerId, entry);

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.sendSignal(peerId, { kind: 'candidate', candidate: ev.candidate.toJSON() });
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.onPeerState) {
        this.onPeerState(peerId, pc.connectionState);
      }
    };

    pc.ontrack = (ev) => {
      if (this.role === 'viewer' && this.onRemoteStream) {
        const stream = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
        this.onRemoteStream(stream);
      }
    };

    if (this.role === 'host' && this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }

    return entry;
  }

  /**
   * Host calls this when a new viewer joins (or to initiate streaming to a peer).
   */
  async connectToViewer(viewerId) {
    if (this.role !== 'host') return;
    const entry = this._createPeer(viewerId);
    await this._renegotiate(entry);
  }

  /**
   * Host replaces or sets the outgoing MediaStream for all connected viewers seamlessly.
   */
  async setLocalStream(stream) {
    this.localStream = stream;
    if (this.role !== 'host') return;

    const newVideo = stream ? stream.getVideoTracks()[0] || null : null;
    const newAudio = stream ? stream.getAudioTracks()[0] || null : null;

    for (const entry of this.peers.values()) {
      const { pc } = entry;
      const senders = pc.getSenders();
      let needRenegotiate = false;

      const videoSender = senders.find((s) => s.track && s.track.kind === 'video')
        || pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'video')?.sender;
      const audioSender = senders.find((s) => s.track && s.track.kind === 'audio')
        || pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'audio')?.sender;

      if (newVideo) {
        if (videoSender) {
          await videoSender.replaceTrack(newVideo);
        } else {
          pc.addTrack(newVideo, stream);
          needRenegotiate = true;
        }
      } else if (videoSender && videoSender.track) {
        await videoSender.replaceTrack(null);
      }

      if (newAudio) {
        if (audioSender) {
          await audioSender.replaceTrack(newAudio);
        } else {
          pc.addTrack(newAudio, stream);
          needRenegotiate = true;
        }
      } else if (audioSender && audioSender.track) {
        await audioSender.replaceTrack(null);
      }

      await this._applyQualityToPeer(pc);

      if (needRenegotiate) {
        await this._renegotiate(entry);
      }
    }
  }

  async setQuality(presetKey) {
    if (!QUALITY_PRESETS[presetKey]) return;
    this.quality = presetKey;
    for (const entry of this.peers.values()) {
      await this._applyQualityToPeer(entry.pc);
    }
  }

  async _applyQualityToPeer(pc) {
    const preset = QUALITY_PRESETS[this.quality] || QUALITY_PRESETS.medium;
    for (const sender of pc.getSenders()) {
      if (!sender.track || sender.track.kind !== 'video') continue;
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = preset.maxBitrate;
        params.encodings[0].maxFramerate = preset.maxFramerate;
        await sender.setParameters(params);
      } catch {
        // Ignore browser-specific parameter restrictions
      }
    }
  }

  async _renegotiate(entry) {
    if (entry.makingOffer) return;
    const { pc, peerId } = entry;
    if (!this.localStream || this.localStream.getTracks().length === 0) {
      return;
    }
    entry.makingOffer = true;
    try {
      const offer = await pc.createOffer();
      offer.sdp = tuneStereoAudioSdp(offer.sdp);
      await pc.setLocalDescription(offer);
      await this._applyQualityToPeer(pc);
      this.sendSignal(peerId, { kind: 'offer', sdp: pc.localDescription.toJSON() });
    } finally {
      entry.makingOffer = false;
    }
  }

  async handleSignal(fromId, data) {
    if (!data || !data.kind) return;
    const entry = this._createPeer(fromId);
    const { pc } = entry;

    if (data.kind === 'offer') {
      await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      await this._flushCandidates(entry);
      const answer = await pc.createAnswer();
      answer.sdp = tuneStereoAudioSdp(answer.sdp);
      await pc.setLocalDescription(answer);
      this.sendSignal(fromId, { kind: 'answer', sdp: pc.localDescription.toJSON() });
      return;
    }

    if (data.kind === 'answer') {
      if (pc.signalingState === 'have-local-offer') {
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        await this._flushCandidates(entry);
      }
      return;
    }

    if (data.kind === 'candidate' && data.candidate) {
      const cand = new RTCIceCandidate(data.candidate);
      if (pc.remoteDescription && pc.remoteDescription.type) {
        try {
          await pc.addIceCandidate(cand);
        } catch {
          // Ignore stale candidates
        }
      } else {
        entry.pendingCandidates.push(cand);
      }
    }
  }

  async _flushCandidates(entry) {
    while (entry.pendingCandidates.length > 0) {
      const cand = entry.pendingCandidates.shift();
      try {
        await entry.pc.addIceCandidate(cand);
      } catch {
        // Ignore stale candidates
      }
    }
  }

  removePeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    try {
      entry.pc.close();
    } catch {
      // ignore
    }
    this.peers.delete(peerId);
  }

  _startStatsLoop() {
    this._statsTimer = window.setInterval(async () => {
      if (!this.onStats || this.peers.size === 0) return;

      const entries = Array.from(this.peers.values());
      const primary = entries.find((e) => e.pc.connectionState === 'connected') || entries[0];
      if (!primary) return;

      try {
        const stats = await primary.pc.getStats();
        let rttMs = null;
        let width = 0;
        let height = 0;
        let fps = 0;
        let bitrateKbps = 0;
        let isRelay = false;
        const candidates = new Map();

        stats.forEach((r) => {
          if (r.type === 'local-candidate' || r.type === 'remote-candidate') {
            candidates.set(r.id, r);
          }
        });

        stats.forEach((r) => {
          if (r.type === 'candidate-pair' && (r.nominated || r.state === 'succeeded')) {
            if (typeof r.currentRoundTripTime === 'number') {
              rttMs = Math.round(r.currentRoundTripTime * 1000);
            }
            const localCand = candidates.get(r.localCandidateId);
            const remoteCand = candidates.get(r.remoteCandidateId);
            if (localCand?.candidateType === 'relay' || remoteCand?.candidateType === 'relay') {
              isRelay = true;
            }
          }

          const wantType = this.role === 'viewer' ? 'inbound-rtp' : 'outbound-rtp';
          if (r.type === wantType && r.kind === 'video') {
            width = r.frameWidth || width;
            height = r.frameHeight || height;
            fps = Math.round(r.framesPerSecond || fps);
            const bytes = this.role === 'viewer' ? r.bytesReceived : r.bytesSent;
            if (typeof bytes === 'number' && typeof r.timestamp === 'number') {
              if (primary.prevTimestamp > 0 && r.timestamp > primary.prevTimestamp) {
                const dt = (r.timestamp - primary.prevTimestamp) / 1000;
                const dBytes = Math.max(0, bytes - primary.prevBytes);
                bitrateKbps = Math.round((dBytes * 8) / (dt * 1000));
              }
              primary.prevBytes = bytes;
              primary.prevTimestamp = r.timestamp;
            }
          }
        });

        this.onStats({
          rttMs,
          width,
          height,
          fps,
          bitrateKbps,
          transport: isRelay ? 'TURN 中转' : 'P2P 直连',
          state: primary.pc.connectionState,
        });
      } catch {
        // Ignore transient stats errors
      }
    }, 1000);
  }

  destroy() {
    if (this._statsTimer) {
      clearInterval(this._statsTimer);
      this._statsTimer = null;
    }
    for (const peerId of Array.from(this.peers.keys())) {
      this.removePeer(peerId);
    }
    this.localStream = null;
  }
}
