// 유튜브 탭에서 재생 감지(자동 분석)와 백그라운드 프레임 캡처 요청을 처리한다.

const EXTRACT_HASH = "#detect-heresy-extract";

let enabled = false;
let navigating = false;
let lastReported = null;

function isExtractTab() {
  return location.hash === EXTRACT_HASH;
}

function currentVideo() {
  const selector = location.pathname.startsWith("/shorts/")
    ? "ytd-reel-video-renderer[is-active] video"
    : "#movie_player video.html5-main-video";
  return document.querySelector(selector);
}

async function waitForVideoElement(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const video = currentVideo();
    if (video) return video;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

function reportPlayback(video) {
  if (isExtractTab()) return;
  if (!enabled || navigating || !video || video.paused || video.ended) return;
  const id = youtubeVideoId(location.href);
  if (!id || id === lastReported) return;
  if (video !== currentVideo() || video.closest(".ad-showing")) return;
  lastReported = id;

  // 사용자 재생을 방해하지 않도록 현재 화면 한 장만 즉시 캡처해 함께 보낸다.
  const currentCapture = captureSingleFrame(video);
  chrome.runtime
    .sendMessage({
      type: "video-playing",
      videoId: id,
      currentFrame: currentCapture?.frame ?? null,
    })
    .then(
      (response) => {
        if (!response?.ok && lastReported === id) lastReported = null;
      },
      () => {
        if (lastReported === id) lastReported = null;
      },
    );
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "capture-frames") {
    void (async () => {
      try {
        const video = await waitForVideoElement();
        const result = await captureSampledFrames(video, {
          duration: message.duration,
          dense: Boolean(message.dense),
          maxFrames: message.maxFrames,
          timeoutMs: message.timeoutMs,
        });
        sendResponse({ ok: true, frames: result.frames, warnings: result.warnings });
      } catch (error) {
        sendResponse({
          ok: false,
          frames: [],
          warnings: [`화면 프레임 캡처에 실패했습니다: ${error?.message || error}`],
        });
      }
    })();
    return true;
  }

  if (message?.type === "capture-current-frame") {
    const video = currentVideo();
    const captured = video && !video.closest(".ad-showing") ? captureSingleFrame(video) : null;
    sendResponse({ ok: true, frame: captured?.frame ?? null });
    return false;
  }
});

if (!isExtractTab()) {
  document.addEventListener("playing", (event) => reportPlayback(event.target), true);
  // 유튜브가 광고에서 본 영상으로 전환할 때 같은 video 요소를 재사용할 수 있다.
  document.addEventListener("timeupdate", (event) => reportPlayback(event.target), true);
  document.addEventListener("yt-navigate-start", () => {
    navigating = true;
  });
  document.addEventListener("yt-navigate-finish", () => {
    navigating = false;
    if (lastReported !== youtubeVideoId(location.href)) lastReported = null;
    reportPlayback(currentVideo());
  });

  function setEnabled(value) {
    enabled = value === true;
    if (enabled) reportPlayback(currentVideo());
    else lastReported = null;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.enabled) setEnabled(changes.enabled.newValue);
  });
  chrome.storage.local.get("enabled").then(({ enabled: value }) => setEnabled(value));
}
