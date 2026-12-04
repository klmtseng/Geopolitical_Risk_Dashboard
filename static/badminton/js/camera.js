// Camera / file source handling.

export async function openCamera({ facing = 'environment', height = 960, fps = 30, audio = true } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('此瀏覽器不支援相機存取（需要 HTTPS 或 localhost）。');
  }
  // Ask by *height*: on a phone the sensor is landscape-native, so constraining
  // width fights the orientation. Height keeps portrait and landscape sane.
  const video = {
    facingMode: { ideal: facing },
    height: { ideal: height },
    frameRate: { ideal: fps },
  };
  try {
    return await navigator.mediaDevices.getUserMedia({ video, audio });
  } catch (err) {
    if (audio && (err.name === 'NotFoundError' || err.name === 'NotAllowedError')) {
      // Retry without the microphone — some devices refuse the combined request.
      return navigator.mediaDevices.getUserMedia({ video, audio: false });
    }
    if (err.name === 'OverconstrainedError') {
      return navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing } }, audio: false });
    }
    throw err;
  }
}

export function stopStream(stream) {
  if (!stream) return;
  for (const t of stream.getTracks()) { try { t.stop(); } catch { /* noop */ } }
}

/** Resolve once the element actually has frames to read. */
export function waitForVideo(video) {
  return new Promise((resolve, reject) => {
    if (video.readyState >= 2 && video.videoWidth) return resolve();
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(new Error('影片載入失敗。')); };
    const cleanup = () => {
      video.removeEventListener('loadeddata', ok);
      video.removeEventListener('error', bad);
    };
    video.addEventListener('loadeddata', ok, { once: true });
    video.addEventListener('error', bad, { once: true });
  });
}

/**
 * Per-frame driver. Uses requestVideoFrameCallback where available so we run
 * once per *decoded frame* rather than once per display refresh — that keeps
 * pose timestamps monotonic and avoids feeding the model duplicate frames.
 */
export function driveFrames(video, cb) {
  let stopped = false;
  const hasRVFC = typeof video.requestVideoFrameCallback === 'function';
  if (hasRVFC) {
    const step = (now, meta) => {
      if (stopped) return;
      cb(now, meta);
      video.requestVideoFrameCallback(step);
    };
    video.requestVideoFrameCallback(step);
  } else {
    const step = (now) => {
      if (stopped) return;
      cb(now, null);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  return () => { stopped = true; };
}

/**
 * Screen capture. This is how you test against footage you cannot download:
 * play a match on YouTube (or any player) and point the app at that window.
 * Nothing is fetched or stored — the browser hands over the frames the user
 * explicitly picks, and analysis stays local as with any other source.
 *
 * `audio: true` lets Chrome offer "share tab audio"; Safari and Firefox
 * ignore it rather than failing, so no fallback is needed.
 */
export async function openScreen({ fps = 30 } = {}) {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('此瀏覽器不支援螢幕擷取（iOS Safari 目前沒有這個功能）。');
  }
  return navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: fps } },
    audio: true,
  });
}

/**
 * Fires when the user ends a capture from the browser's own "stop sharing"
 * bar rather than from our UI. Without this the app keeps painting the last
 * frame forever and looks frozen.
 */
export function onStreamEnded(stream, cb) {
  const tracks = stream.getVideoTracks();
  const handler = () => cb();
  tracks.forEach((t) => t.addEventListener('ended', handler, { once: true }));
  return () => tracks.forEach((t) => t.removeEventListener('ended', handler));
}
