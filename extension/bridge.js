// 웹 앱(Next.js)과 Chrome 확장 프로그램(background.js) 사이의 안전한 브리지.
// Detect Heresy 웹 앱 메타 태그가 있는 페이지에서만 동작한다.

const WEB_CHANNEL = "detect-heresy-web";
const EXT_CHANNEL = "detect-heresy-extension";

function isDetectHeresyApp() {
  return document.querySelector('meta[name="detect-heresy-app"]')?.content === "1";
}

if (isDetectHeresyApp()) {
  document.documentElement.dataset.detectHeresyExtension = "ready";
  window.dispatchEvent(new CustomEvent("detect-heresy-extension-ready"));

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== "web-extract-progress") return;
    window.postMessage(
      {
        channel: EXT_CHANNEL,
        type: "extract-progress",
        requestId: message.requestId,
        message: message.message,
      },
      window.location.origin,
    );
  });

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.channel !== WEB_CHANNEL || !data.requestId) return;

    if (data.type === "ping") {
      chrome.runtime.sendMessage({ type: "ping" }).then(
        (response) => {
          window.postMessage(
            {
              channel: EXT_CHANNEL,
              type: "pong",
              requestId: data.requestId,
              ok: Boolean(response?.ok),
              version: response?.version ?? null,
            },
            window.location.origin,
          );
        },
        () => {
          window.postMessage(
            { channel: EXT_CHANNEL, type: "pong", requestId: data.requestId, ok: false },
            window.location.origin,
          );
        },
      );
      return;
    }

    if (data.type === "extract-video") {
      chrome.runtime
        .sendMessage({
          type: "web-extract-video",
          requestId: data.requestId,
          url: data.url,
          videoId: data.videoId,
        })
        .then(
          (response) => {
            window.postMessage(
              {
                channel: EXT_CHANNEL,
                type: "extract-result",
                requestId: data.requestId,
                ok: Boolean(response?.ok),
                extracted: response?.extracted ?? null,
                error: response?.error ?? null,
              },
              window.location.origin,
            );
          },
          (error) => {
            window.postMessage(
              {
                channel: EXT_CHANNEL,
                type: "extract-result",
                requestId: data.requestId,
                ok: false,
                extracted: null,
                error: error?.message || "확장 프로그램과 통신하지 못했습니다.",
              },
              window.location.origin,
            );
          },
        );
    }
  });
}
