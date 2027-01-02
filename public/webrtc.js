/**
 * WebRTC P2P Mesh & Media Engine for ShareMovie.
 * Handles high-fidelity audio capture, stereo Opus SDP tuning,
 * seamless track replacement / renegotiation, bitrate presets, and live stats.
 */

export const QUALITY_PRESETS = {
  low: { label: '省流 720p 30fps', maxBitrate: 2_500_000, minBitrateKbps: 1000, startBitrateKbps: 2000, maxFramerate: 30, degradation: 'balanced' },
  medium: { label: '电影 1080p 30fps', maxBitrate: 6_000_000, minBitrateKbps: 2000, startBitrateKbps: 4500, maxFramerate: 30, degradation: 'maintain-resolution' },
  high: { label: '高清 1080p 60fps', maxBitrate: 12_000_000, minBitrateKbps: 3500, startBitrateKbps: 8000, maxFramerate: 60, degradation: 'maintain-resolution' },
  ultra: { label: '原画拉满 60fps', maxBitrate: 20_000_000, minBitrateKbps: 5000, startBitrateKbps: 12000, maxFramerate: 60, degradation: 'maintain-resolution' },
};

/**
 * Tune video SDP bitrate hints & b=AS bandwidth line so Chrome unlocks full
 * bandwidth (up to 20 Mbps) and starts sharp at 1080p instead of 360p mud.
 */
function tuneVideoBitrateSdp(sdp, preset) {
  if (!sdp || !preset) return sdp;
  const maxKbps = Math.round(preset.maxBitrate / 1000);
  const minKbps = preset.minBitrateKbps || 1500;
  const startKbps = preset.startBitrateKbps || 4000;

  const lines = sdp.split('\r\n');
  const videoPayloads = new Set();
  for (const line of lines) {
    const m = line.match(/^a=rtpmap:(\d+)\s+(H264|VP9|VP8|AV1)\/90000/i);
    if (m) videoPayloads.add(m[1]);
  }
  if (videoPayloads.size === 0) return sdp;

  const updated = [];
  let inVideoSection = false;
  let bAsInserted = false;
  for (const line of lines) {
    if (line.startsWith('m=video ')) {
      inVideoSection = true;
      bAsInserted = false;
      updated.push(line);
      continue;
    }
    if (line.startsWith('m=') && !line.startsWith('m=video ')) {
      inVideoSection = false;
    }
    if (inVideoSection && line.startsWith('b=AS:')) {
      updated.push(`b=AS:${maxKbps}`);
      bAsInserted = true;
      continue;
    }
    if (inVideoSection && !bAsInserted && line.startsWith('c=IN ')) {
      updated.push(line);
      updated.push(`b=AS:${maxKbps}`);
      bAsInserted = true;
      continue;
    }

    const fmtp = line.match(/^a=fmtp:(\d+)\s+(.*)$/);
    if (fmtp && videoPayloads.has(fmtp[1])) {
      let out = line
        .replace(/;?x-google-min-bitrate=\d+/g, '')
        .replace(/;?x-google-start-bitrate=\d+/g, '')
        .replace(/;?x-google-max-bitrate=\d+/g, '');
      out += `;x-google-min-bitrate=${minKbps};x-google-start-bitrate=${startKbps};x-google-max-bitrate=${maxKbps}`;
      updated.push(out);
    } else {
      updated.push(line);
    }
  }
  return updated.join('\r\n');
}

/**
 * Enhance Opus SDP parameters for high-fidelity stereo movie audio and disable DTX
 * (DTX can cut off quiet/soft dialogue).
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
    let out = line.replace(/;?usedtx=1/g, '');
    if (!out.includes('stereo=')) out += ';stereo=1';
    if (!out.includes('sprop-stereo=')) out += ';sprop-stereo=1';
    if (!out.includes('usedtx=')) out += ';usedtx=0';
    if (!out.includes('useinbandfec=')) out += ';useinbandfec=1';
    if (!out.includes('maxaveragebitrate=')) out += ';maxaveragebitrate=192000';
    return out;
  });

  if (!found) {
    const rtpmapIdx = updated.findIndex((l) => l.startsWith(`a=rtpmap:${opusPayload} `));
    if (rtpmapIdx !== -1) {
      updated.splice(
        rtpmapIdx + 1,
        0,
        `${fmtpPrefix}minptime=10;useinbandfec=1;usedtx=0;stereo=1;sprop-stereo=1;maxaveragebitrate=192000`
      );
    }
  }
  return updated.join('\r\n');
}

let sharedAudioCtx = null;
const elementAudioGraphs = new WeakMap();

function getAudioContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new Ctx({ sampleRate: 48000 });
  }
  if (sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

/**
 * Downmix any multi-channel (e.g. 5.1 surround where dialogue lives on Center channel)
 * MediaStream audio cleanly into 2.0 stereo via ITU-R BS.775 speaker downmix.
 */
function downmixStreamAudioToStereo(rawStream) {
  const rawAudioTracks = rawStream.getAudioTracks();
  if (!rawAudioTracks.length) return { stream: rawStream, cleanup: null };

  const ctx = getAudioContext();
  if (!ctx) return { stream: rawStream, cleanup: null };

  try {
    const audioOnly = new MediaStream(rawAudioTracks);
    const source = ctx.createMediaStreamSource(audioOnly);
    const downmix = ctx.createGain();
    downmix.channelCount = 2;
    downmix.channelCountMode = 'explicit';
    downmix.channelInterpretation = 'speakers';
    downmix.gain.value = 1.0;

    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;
    dest.channelCountMode = 'explicit';
    dest.channelInterpretation = 'speakers';

    source.connect(downmix);
    downmix.connect(dest);

    const outAudioTrack = dest.stream.getAudioTracks()[0];
    if (outAudioTrack && 'contentHint' in outAudioTrack) {
      outAudioTrack.contentHint = 'music';
    }

    const combined = new MediaStream([
      ...rawStream.getVideoTracks(),
      ...(outAudioTrack ? [outAudioTrack] : rawAudioTracks),
    ]);

    const cleanup = () => {
      try { source.disconnect(); } catch {}
      try { downmix.disconnect(); } catch {}
      rawStream.getTracks().forEach((t) => t.stop());
    };
    return { stream: combined, cleanup };
  } catch {
    return { stream: rawStream, cleanup: null };
  }
}

/**
 * Capture a browser tab (Bilibili, YouTube, etc.) or desktop player window with high-fidelity audio.
 * Uses the raw display audio track directly (avoids Chromium's silent MediaStreamAudioSourceNode bug).
 */
export async function captureScreenOrTabStream() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    throw new Error('当前浏览器不支持共享网页/窗口（请使用 PC 版 Chrome/Edge 并在 localhost 或 HTTPS 下打开）');
  }
  const rawStream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      frameRate: { ideal: 60, max: 60 },
      cursor: 'motion',
    },
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 2 },
      sampleRate: 48000,
    },
    systemAudio: 'include',
    surfaceSwitching: 'include',
  });

  const videoTrack = rawStream.getVideoTracks()[0];
  if (videoTrack && 'contentHint' in videoTrack) {
    // 'detail' keeps crisp 1080p resolution & subtitles instead of downscaling to 360p
    videoTrack.contentHint = 'detail';
  }
  const rawAudioTrack = rawStream.getAudioTracks()[0];
  if (rawAudioTrack && 'contentHint' in rawAudioTrack) {
    rawAudioTrack.contentHint = 'music';
  }

  return rawStream;
}

/**
 * Capture system/tab audio alone (for attaching audio when sharing a Windows application window
 * that Chrome's Window picker does not capture audio for).
 */
export async function captureExtraSystemAudio() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    throw new Error('当前浏览器不支持采集系统音频');
  }
  const displayStream = await navigator.mediaDevices.getDisplayMedia({
    video: { width: { ideal: 320 }, height: { ideal: 180 }, frameRate: { max: 5 } },
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 2 },
      sampleRate: 48000,
    },
    systemAudio: 'include',
  });
  const audioTracks = displayStream.getAudioTracks();
  if (!audioTracks.length) {
    displayStream.getTracks().forEach((t) => t.stop());
    throw new Error('未采集到声音：请在弹窗选择「整个屏幕」或「标签页」，并勾选底部的「同时共享系统/标签页音频」');
  }
  audioTracks.forEach((t) => {
    if ('contentHint' in t) t.contentHint = 'music';
  });
  return {
    audioTrack: audioTracks[0],
    cleanup: () => displayStream.getTracks().forEach((t) => t.stop()),
  };
}

/**
 * Real-time GPU WebGL HDR-to-SDR highlight & gamma tone-mapper.
 * Counteracts overexposed / washed-out Windows HDR screen captures.
 */
export function createHdrToneMapper(rawStream, mode = 'hdr') {
  const srcVideoTrack = rawStream.getVideoTracks()[0];
  if (!srcVideoTrack || mode === 'off') {
    return { stream: rawStream, setMode: () => {}, destroy: () => {} };
  }

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.srcObject = new MediaStream([srcVideoTrack]);
  video.play().catch(() => {});

  const canvas = document.createElement('canvas');
  const settings = srcVideoTrack.getSettings ? srcVideoTrack.getSettings() : {};
  canvas.width = settings.width || 1920;
  canvas.height = settings.height || 1080;

  const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: false, powerPreference: 'high-performance' })
    || canvas.getContext('webgl', { preserveDrawingBuffer: false, powerPreference: 'high-performance' });

  let currentMode = mode;
  let stopped = false;
  let rafId = null;

  const PRESETS = {
    // Tuned for Windows HDR overexposed/washed-out capture
    hdr: { exposure: 0.62, gamma: 1.38, saturation: 1.22, blackLift: -0.025 },
    'hdr-strong': { exposure: 0.48, gamma: 1.55, saturation: 1.30, blackLift: -0.04 },
  };

  let drawFrame;

  if (gl) {
    const vsSrc = `
      attribute vec2 a_pos;
      varying vec2 v_uv;
      void main() {
        v_uv = a_pos * 0.5 + 0.5;
        v_uv.y = 1.0 - v_uv.y;
        gl_Position = vec4(a_pos, 0.0, 1.0);
      }
    `;
    const fsSrc = `
      precision mediump float;
      uniform sampler2D u_tex;
      uniform float u_exposure;
      uniform float u_gamma;
      uniform float u_saturation;
      uniform float u_blackLift;
      varying vec2 v_uv;

      vec3 acesFilm(vec3 x) {
        const float a = 2.51;
        const float b = 0.03;
        const float c = 2.43;
        const float d = 0.59;
        const float e = 0.14;
        return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
      }

      void main() {
        vec3 col = texture2D(u_tex, v_uv).rgb;
        // Undo washed-out HDR brightness & lift
        col = max(col + u_blackLift, 0.0);
        // Apply gamma curve to restore shadow depth & skin tones
        col = pow(col, vec3(u_gamma));
        // Exposure + ACES filmic highlight roll-off
        col = acesFilm(col * u_exposure * 1.45);
        // Restore color richness lost in HDR->SDR clipping
        float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col = clamp(mix(vec3(luma), col, u_saturation), 0.0, 1.0);
        gl_FragColor = vec4(col, 1.0);
      }
    `;

    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      return sh;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    const uExposure = gl.getUniformLocation(prog, 'u_exposure');
    const uGamma = gl.getUniformLocation(prog, 'u_gamma');
    const uSat = gl.getUniformLocation(prog, 'u_saturation');
    const uBlack = gl.getUniformLocation(prog, 'u_blackLift');

    drawFrame = () => {
      if (video.readyState >= 2) {
        if (video.videoWidth && (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight)) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
        }
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        const p = PRESETS[currentMode] || PRESETS.hdr;
        gl.uniform1f(uExposure, p.exposure);
        gl.uniform1f(uGamma, p.gamma);
        gl.uniform1f(uSat, p.saturation);
        gl.uniform1f(uBlack, p.blackLift);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    };
  } else {
    const ctx2d = canvas.getContext('2d');
    drawFrame = () => {
      if (video.readyState >= 2 && ctx2d) {
        if (video.videoWidth && (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight)) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
        }
        ctx2d.filter = currentMode === 'hdr-strong'
          ? 'brightness(0.68) contrast(1.28) saturate(1.28)'
          : 'brightness(0.78) contrast(1.20) saturate(1.20)';
        ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
      }
    };
  }

  const loop = () => {
    if (stopped) return;
    drawFrame();
    if (typeof video.requestVideoFrameCallback === 'function') {
      video.requestVideoFrameCallback(loop);
    } else {
      rafId = requestAnimationFrame(loop);
    }
  };
  loop();

  const outStream = canvas.captureStream(60);
  const outTrack = outStream.getVideoTracks()[0];
  if (outTrack && 'contentHint' in outTrack) {
    outTrack.contentHint = 'detail';
  }

  return {
    videoTrack: outTrack,
    setMode: (nextMode) => { currentMode = nextMode; },
    destroy: () => {
      stopped = true;
      if (rafId) cancelAnimationFrame(rafId);
      outTrack?.stop();
      video.pause();
      video.srcObject = null;
    },
  };
}

/**
 * Build an explicit ITU-R BS.775 7.1 (8ch) & 5.1 (6ch) -> 2.0 stereo downmix graph.
 * Web Audio's built-in `speakers` downmix only supports up to 6ch (5.1) and silently
 * truncates 8ch (7.1) to FL/FR only—dropping Channel 2 (Center dialogue)!
 */
function buildSurroundDownmixer(ctx, sourceNode) {
  const splitter = ctx.createChannelSplitter(8);
  const merger = ctx.createChannelMerger(2);

  const wire = (srcCh, dstCh, gainVal) => {
    const g = ctx.createGain();
    g.gain.value = gainVal;
    splitter.connect(g, srcCh);
    g.connect(merger, 0, dstCh);
  };

  // Standard 5.1 / 7.1 order: 0=FL, 1=FR, 2=FC(Dialogue), 3=LFE, 4=BL, 5=BR, 6=SL, 7=SR
  // For 2.0 stereo inputs, channels 2..7 are silent zeros so stereo passes through cleanly.
  wire(0, 0, 1.0);   // FL -> L
  wire(1, 1, 1.0);   // FR -> R
  wire(2, 0, 0.90);  // FC (Dialogue) -> L
  wire(2, 1, 0.90);  // FC (Dialogue) -> R
  wire(3, 0, 0.25);  // LFE -> L
  wire(3, 1, 0.25);  // LFE -> R
  wire(4, 0, 0.65);  // BL -> L
  wire(5, 1, 0.65);  // BR -> R
  wire(6, 0, 0.65);  // SL (7.1) -> L
  wire(7, 1, 0.65);  // SR (7.1) -> R

  // Gentle limiter prevents clipping when 8 channels sum during loud scenes
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -3;
  limiter.knee.value = 12;
  limiter.ratio.value = 8;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.15;

  sourceNode.connect(splitter);
  merger.connect(limiter);
  return limiter;
}

/**
 * Capture MediaStream from a local <video> element with explicit 7.1 / 5.1 -> 2.0 stereo
 * downmix so Center-channel movie dialogue is never dropped for either Host or Viewers.
 */
export function captureVideoElementStream(videoEl) {
  const captureFn = videoEl.captureStream || videoEl.mozCaptureStream;
  if (!captureFn) {
    throw new Error('当前浏览器不支持本地视频直推，请改用「共享网页/窗口」模式或使用 Chrome/Edge');
  }
  const rawStream = captureFn.call(videoEl);
  const videoTracks = rawStream.getVideoTracks();
  if (videoTracks[0] && 'contentHint' in videoTracks[0]) {
    videoTracks[0].contentHint = 'detail';
  }

  const ctx = getAudioContext();
  if (ctx) {
    try {
      let graph = elementAudioGraphs.get(videoEl);
      if (!graph) {
        const source = ctx.createMediaElementSource(videoEl);
        const mixedOut = buildSurroundDownmixer(ctx, source);

        // Local monitor path so host also hears the proper 7.1/5.1->2.0 dialogue mix
        const monitorGain = ctx.createGain();
        monitorGain.gain.value = 1.0;
        mixedOut.connect(monitorGain);
        monitorGain.connect(ctx.destination);

        // Stereo stream path for WebRTC viewers
        const dest = ctx.createMediaStreamDestination();
        dest.channelCount = 2;
        dest.channelCountMode = 'explicit';
        dest.channelInterpretation = 'speakers';
        mixedOut.connect(dest);

        graph = { source, mixedOut, monitorGain, dest };
        elementAudioGraphs.set(videoEl, graph);
      }

      graph.monitorGain.gain.value = 1.0;
      const stereoAudioTrack = graph.dest.stream.getAudioTracks()[0];
      if (stereoAudioTrack) {
        if ('contentHint' in stereoAudioTrack) {
          stereoAudioTrack.contentHint = 'music';
        }
        const combined = new MediaStream([...videoTracks, stereoAudioTrack]);
        combined._cleanupAudio = () => {
          graph.monitorGain.gain.value = 0.0;
          videoTracks.forEach((t) => t.stop());
        };
        return combined;
      }
    } catch {
      // Fallback to raw captureStream if Web Audio routing fails
    }
  }

  const rawAudio = rawStream.getAudioTracks()[0];
  if (rawAudio && 'contentHint' in rawAudio) {
    rawAudio.contentHint = 'music';
  }
  return rawStream;
}

/**
 * List available videoinput (e.g. OBS Virtual Camera) and audioinput devices.
 * Prompts for temporary permission if labels are hidden by browser privacy rules.
 */
export async function enumerateMediaDevices(requestPermission = false) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
    throw new Error('当前浏览器不支持枚举摄像机/采集设备（请使用 PC 版 Chrome/Edge 并在 HTTPS 下打开）');
  }
  let devices = await navigator.mediaDevices.enumerateDevices();
  const hasLabels = devices.some((d) => d.label && d.label.trim().length > 0);

  if (requestPermission && !hasLabels && navigator.mediaDevices.getUserMedia) {
    let temp = null;
    try {
      temp = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    } catch {
      try {
        temp = await navigator.mediaDevices.getUserMedia({ video: true });
      } catch {
        // User denied or no camera; continue with whatever enumerateDevices returns
      }
    } finally {
      if (temp) temp.getTracks().forEach((t) => t.stop());
    }
    devices = await navigator.mediaDevices.enumerateDevices();
  }

  return {
    videoDevices: devices.filter((d) => d.kind === 'videoinput'),
    audioDevices: devices.filter((d) => d.kind === 'audioinput'),
  };
}

/**
 * Capture OBS Virtual Camera (or any capture card / camera) at up to 1080p60,
 * optionally combined with either a selected audio input device (VB-Cable / Stereo Mix)
 * or system/tab audio captured via getDisplayMedia (no virtual audio cable needed).
 */
export async function captureObsDeviceStream({ videoDeviceId, audioChoice }) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('当前浏览器不支持调用 OBS 虚拟摄像机（请确保通过 HTTPS 打开）');
  }

  const videoConstraints = {
    width: { ideal: 1920 },
    height: { ideal: 1080 },
    frameRate: { ideal: 60, max: 60 },
  };
  if (videoDeviceId) {
    videoConstraints.deviceId = { exact: videoDeviceId };
  }

  let videoStream;
  try {
    videoStream = await navigator.mediaDevices.getUserMedia({
      video: videoConstraints,
      audio: false,
    });
  } catch (err) {
    // Fallback to relaxed constraints if strict 1080p60 fails on some virtual cams
    if (err.name === 'OverconstrainedError') {
      videoStream = await navigator.mediaDevices.getUserMedia({
        video: videoDeviceId ? { deviceId: { exact: videoDeviceId } } : true,
        audio: false,
      });
    } else if (err.name === 'NotReadableError') {
      throw new Error('无法读取 OBS 虚拟摄像机：请先点击 OBS 右下角的「启动虚拟摄像机」（按钮变成「停止虚拟摄像机」后），再点开始推流！');
    } else {
      throw err;
    }
  }

  const videoTrack = videoStream.getVideoTracks()[0];
  if (videoTrack && 'contentHint' in videoTrack) {
    videoTrack.contentHint = 'detail';
  }

  let audioSourceStream = null;
  let audioCleanup = null;
  let finalAudioTracks = [];

  try {
    if (audioChoice === '__system__') {
      const extra = await captureExtraSystemAudio();
      finalAudioTracks = [extra.audioTrack];
      audioCleanup = extra.cleanup;
    } else if (audioChoice && audioChoice !== '__none__') {
      const micStream = await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: {
          deviceId: { exact: audioChoice },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: { ideal: 2 },
          sampleRate: 48000,
        },
      });
      audioSourceStream = micStream;
      micStream.getAudioTracks().forEach((t) => {
        if ('contentHint' in t) t.contentHint = 'music';
      });
      finalAudioTracks = micStream.getAudioTracks();
      audioCleanup = () => micStream.getTracks().forEach((t) => t.stop());
    }
  } catch (err) {
    videoStream.getTracks().forEach((t) => t.stop());
    if (audioSourceStream) audioSourceStream.getTracks().forEach((t) => t.stop());
    throw err;
  }

  const combined = new MediaStream([
    ...(videoTrack ? [videoTrack] : []),
    ...finalAudioTracks,
  ]);
  combined._cleanupAudio = () => {
    videoStream.getTracks().forEach((t) => t.stop());
    if (audioCleanup) audioCleanup();
  };
  return combined;
}

export function setVideoMonitorMuted(videoEl, muted) {
  const graph = elementAudioGraphs.get(videoEl);
  if (graph) {
    graph.monitorGain.gain.value = muted ? 0.0 : 1.0;
  }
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
    this.quality = 'high';
    this._statsTimer = null;

    this._startStatsLoop();
  }

  _createPeer(peerId) {
    const existing = this.peers.get(peerId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 4,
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
      iceRestarts: 0,
      disconnectTimer: null,
    };
    this.peers.set(peerId, entry);

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.sendSignal(peerId, { kind: 'candidate', candidate: ev.candidate.toJSON() });
      }
    };

    const scheduleRecovery = (delayMs) => {
      clearTimeout(entry.disconnectTimer);
      entry.disconnectTimer = setTimeout(() => {
        if (this.peers.get(peerId) !== entry) return;
        const st = pc.iceConnectionState;
        if (st === 'connected' || st === 'completed') return;
        if (entry.iceRestarts >= 5) return;
        entry.iceRestarts += 1;
        if (this.role === 'host') {
          this._renegotiate(entry, { iceRestart: true }).catch(() => {});
        } else if (this.role === 'viewer') {
          this.sendSignal(peerId, { kind: 'request-reconnect' });
        }
      }, delayMs);
    };

    pc.oniceconnectionstatechange = () => {
      const st = pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') {
        entry.iceRestarts = 0;
        clearTimeout(entry.disconnectTimer);
        return;
      }
      if (st === 'failed') {
        scheduleRecovery(500);
      } else if (st === 'disconnected') {
        // Auto-recover if disconnected lasts more than 4 seconds
        scheduleRecovery(4000);
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        entry.iceRestarts = 0;
        clearTimeout(entry.disconnectTimer);
        if (this.role === 'host') {
          this._applyQualityToPeer(pc);
        }
      } else if (pc.connectionState === 'failed') {
        scheduleRecovery(500);
      }
      if (this.onPeerState) {
        this.onPeerState(peerId, pc.connectionState);
      }
    };

    pc.ontrack = (ev) => {
      if (this.role === 'viewer' && this.onRemoteStream) {
        if (!entry.remoteStream) {
          entry.remoteStream = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream();
        }
        const stream = ev.streams && ev.streams[0] ? ev.streams[0] : entry.remoteStream;
        if (!stream.getTracks().some((t) => t.id === ev.track.id)) {
          stream.addTrack(ev.track);
        }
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
      if (this.role === 'host' && this.localStream) {
        await this._renegotiate(entry);
      }
    }
  }

  _preferHardwareCodec(pc) {
    try {
      if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return;
      const caps = RTCRtpSender.getCapabilities('video');
      if (!caps || !caps.codecs) return;
      // Prefer GPU-accelerated H264 first, then VP9, then VP8, keeping RTX/FEC intact
      const rank = (c) => {
        const mime = (c.mimeType || '').toLowerCase();
        if (mime === 'video/h264') return 0;
        if (mime === 'video/vp9') return 1;
        if (mime === 'video/vp8') return 2;
        if (mime === 'video/rtx' || mime === 'video/red' || mime === 'video/ulpfec') return 3;
        return 4;
      };
      const sorted = [...caps.codecs].sort((a, b) => rank(a) - rank(b));
      for (const t of pc.getTransceivers()) {
        if (t.sender?.track?.kind === 'video' && typeof t.setCodecPreferences === 'function') {
          t.setCodecPreferences(sorted);
        }
      }
    } catch {
      // Ignore if browser does not allow codec preference reordering
    }
  }

  async _applyQualityToPeer(pc) {
    const preset = QUALITY_PRESETS[this.quality] || QUALITY_PRESETS.high;
    for (const sender of pc.getSenders()) {
      if (!sender.track || sender.track.kind !== 'video') continue;
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.degradationPreference = preset.degradation || 'maintain-resolution';
        params.encodings[0].maxBitrate = preset.maxBitrate;
        params.encodings[0].maxFramerate = preset.maxFramerate;
        params.encodings[0].scaleResolutionDownBy = 1.0;
        params.encodings[0].networkPriority = 'high';
        await sender.setParameters(params);
      } catch {
        // Ignore browser-specific parameter restrictions
      }
    }
  }

  async _renegotiate(entry, { iceRestart = false } = {}) {
    if (entry.makingOffer) return;
    const { pc, peerId } = entry;
    if (!this.localStream || this.localStream.getTracks().length === 0) {
      return;
    }
    entry.makingOffer = true;
    try {
      this._preferHardwareCodec(pc);
      const preset = QUALITY_PRESETS[this.quality] || QUALITY_PRESETS.high;
      const offer = await pc.createOffer({ iceRestart });
      offer.sdp = tuneVideoBitrateSdp(tuneStereoAudioSdp(offer.sdp), preset);
      await pc.setLocalDescription(offer);
      await this._applyQualityToPeer(pc);
      this.sendSignal(peerId, { kind: 'offer', sdp: pc.localDescription.toJSON() });
    } finally {
      entry.makingOffer = false;
    }
  }

  /**
   * Viewer requests a fresh PeerConnection + Offer from Host when ICE stalls.
   */
  requestReconnect(hostId) {
    if (this.role !== 'viewer' || !hostId) return;
    this.removePeer(hostId);
    this.sendSignal(hostId, { kind: 'request-reconnect' });
  }

  async handleSignal(fromId, data) {
    if (!data || !data.kind) return;

    if (data.kind === 'request-reconnect' && this.role === 'host') {
      this.removePeer(fromId);
      const fresh = this._createPeer(fromId);
      await this._renegotiate(fresh);
      return;
    }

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
        const preset = QUALITY_PRESETS[this.quality] || QUALITY_PRESETS.high;
        const tunedSdp = tuneVideoBitrateSdp(tuneStereoAudioSdp(data.sdp.sdp), preset);
        await pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: tunedSdp }));
        await this._flushCandidates(entry);
        await this._applyQualityToPeer(pc);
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
    clearTimeout(entry.disconnectTimer);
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
        let limitReason = null;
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
            if (r.qualityLimitationReason && r.qualityLimitationReason !== 'none') {
              limitReason = r.qualityLimitationReason;
            }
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

        const connState = primary.pc.connectionState;
        const iceState = primary.pc.iceConnectionState;
        let transportLabel = isRelay ? 'TURN 中转' : 'P2P 直连';
        if (connState === 'new' || connState === 'connecting' || iceState === 'checking') {
          transportLabel = 'P2P 打洞中…';
        } else if (connState === 'failed' || iceState === 'failed') {
          transportLabel = 'P2P 失败(点重连)';
        } else if (connState === 'disconnected' || iceState === 'disconnected') {
          transportLabel = 'P2P 中断…';
        }

        this.onStats({
          rttMs,
          width,
          height,
          fps,
          bitrateKbps,
          limitReason,
          transport: transportLabel,
          state: connState,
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
