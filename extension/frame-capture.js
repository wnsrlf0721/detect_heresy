// 유튜브 <video> 요소에서 <canvas>로 주요 화면 프레임을 캡처하고 변화가 적은 중복 화면을 걸러낸다.

const SAME_FRAME_DIFF = 2.0;
const THUMB_WIDTH = 160;
const THUMB_HEIGHT = 90;
const MAX_FRAME_SIDE = 960;
const JPEG_QUALITY = 0.78;
const MAX_FRAME_BASE64_CHARS = 500_000;

function computeFrameDiff(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 255;
  let total = 0;
  for (let i = 0; i < a.length; i += 1) {
    total += Math.abs(a[i] - b[i]);
  }
  return total / a.length;
}

function isMostlyBlank(gray) {
  if (!gray || gray.length === 0) return true;
  let min = 255;
  let max = 0;
  for (let i = 0; i < gray.length; i += 1) {
    const v = gray[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return max - min < 12;
}

function buildSampleTimes(duration, { dense = false, maxFrames = dense ? 20 : 12 } = {}) {
  const total = Math.floor(Number(duration) || 0);
  if (total <= 0) return [0];
  if (total <= 3) return [Math.floor(total / 2)];
  if (total <= 10) {
    const picks = [1, 4, 7].filter((t) => t < total);
    return picks.length > 0 ? picks : [1];
  }

  const start = Math.min(2, Math.floor(total * 0.05));
  const end = Math.max(start, total - 2);
  const span = Math.max(1, end - start);
  const minStep = dense ? 4 : 20;
  const step = Math.max(minStep, Math.ceil(span / Math.max(1, maxFrames)));

  const times = [];
  for (let t = start; t <= end && times.length < maxFrames; t += step) {
    times.push(t);
  }
  if (times.length === 0) times.push(start);
  return times;
}

function _grayscaleThumb(video, canvas) {
  canvas.width = THUMB_WIDTH;
  canvas.height = THUMB_HEIGHT;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, THUMB_WIDTH, THUMB_HEIGHT);
  const pixels = ctx.getImageData(0, 0, THUMB_WIDTH, THUMB_HEIGHT).data;
  const gray = new Uint8Array(THUMB_WIDTH * THUMB_HEIGHT);
  for (let i = 0, j = 0; i < pixels.length; i += 4, j += 1) {
    gray[j] = Math.round(0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]);
  }
  return gray;
}

function captureSingleFrame(video, lastThumb = null, timeOverride = null) {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
    return null;
  }
  try {
    const thumbCanvas = document.createElement("canvas");
    const thumb = _grayscaleThumb(video, thumbCanvas);
    if (isMostlyBlank(thumb)) return null;
    if (lastThumb && computeFrameDiff(thumb, lastThumb) < SAME_FRAME_DIFF) {
      return null;
    }

    const scale = Math.min(1, MAX_FRAME_SIDE / Math.max(video.videoWidth, video.videoHeight));
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    const frameCanvas = document.createElement("canvas");
    frameCanvas.width = width;
    frameCanvas.height = height;
    const ctx = frameCanvas.getContext("2d");
    ctx.drawImage(video, 0, 0, width, height);

    const dataUrl = frameCanvas.toDataURL("image/jpeg", JPEG_QUALITY);
    const prefix = "data:image/jpeg;base64,";
    if (!dataUrl.startsWith(prefix)) return null;
    const imageBase64 = dataUrl.slice(prefix.length);
    if (!imageBase64 || imageBase64.length > MAX_FRAME_BASE64_CHARS) return null;

    const seconds = timeOverride !== null ? timeOverride : video.currentTime;
    return {
      frame: { time: formatTime(seconds), image_base64: imageBase64 },
      thumb,
    };
  } catch {
    return null;
  }
}

function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function _seekTo(video, seconds, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener("seeked", onSeeked);
      resolve(ok);
    };
    const onSeeked = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    video.addEventListener("seeked", onSeeked, { once: true });
    try {
      video.currentTime = seconds;
    } catch {
      finish(false);
    }
  });
}

async function captureSampledFrames(
  video,
  { duration = 0, dense = false, maxFrames = dense ? 20 : 12, timeoutMs = 25_000 } = {},
) {
  if (!video) {
    return { frames: [], warnings: ["영상 플레이어를 찾지 못해 화면 글자 캡처를 건너뛰었습니다."] };
  }
  const deadline = Date.now() + timeoutMs;
  const adWaitDeadline = Math.min(deadline, Date.now() + 6000);

  while (Date.now() < adWaitDeadline) {
    const adShowing = Boolean(video.closest(".ad-showing"));
    if (!adShowing && video.readyState >= 2 && video.videoWidth > 0) break;
    await _sleep(250);
  }
  if (video.closest(".ad-showing")) {
    return { frames: [], warnings: ["광고 재생 중이라 화면 프레임 캡처를 건너뛰었습니다."] };
  }
  if (video.readyState < 2 || !video.videoWidth) {
    return { frames: [], warnings: ["영상 화면이 준비되지 않아 화면 프레임 캡처를 건너뛰었습니다."] };
  }

  video.muted = true;
  video.pause();

  const effectiveDuration =
    Number.isFinite(video.duration) && video.duration > 0 ? Math.floor(video.duration) : duration;
  const times = buildSampleTimes(effectiveDuration, { dense, maxFrames });
  const frames = [];
  let lastThumb = null;

  for (const targetTime of times) {
    if (Date.now() >= deadline) break;
    const seeked = await _seekTo(video, targetTime, Math.min(3000, Math.max(500, deadline - Date.now())));
    if (!seeked) continue;
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const captured = captureSingleFrame(video, lastThumb, targetTime);
    if (captured) {
      frames.push(captured.frame);
      lastThumb = captured.thumb;
    }
  }

  return { frames, warnings: [] };
}

if (typeof module !== "undefined") {
  module.exports = {
    SAME_FRAME_DIFF,
    computeFrameDiff,
    isMostlyBlank,
    buildSampleTimes,
    captureSingleFrame,
    captureSampledFrames,
  };
}
