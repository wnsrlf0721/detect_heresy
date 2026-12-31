importScripts("site.js", "youtube.js", "caption-parser.js");

const POLL_ALARM = "poll-analyses";
const NOTIFICATION_PREFIX = "analysis:";
const ANALYSIS_ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const POLL_LIMIT_MS = 60 * 60 * 1000;
const EXTRACTION_REQUIRED_STATUS = 428;
const EXTRACT_HASH = "#detect-heresy-extract";

// 백그라운드 프레임 캡처용으로 직접 연 탭은 자동 분석 대상으로 삼지 않는다.
const captureTabIds = new Set();

// 새 영상, 상태 조회, ON/OFF가 같은 저장 데이터를 동시에 덮어쓰지 않도록 순서대로 처리한다.
let operations = Promise.resolve();
function enqueue(work) {
  const operation = operations.then(work);
  operations = operation.catch((error) => console.warn(new Date().toISOString(), "분석 상태 처리 실패", error));
  return operation;
}

async function request(path, options, siteOverride = null) {
  const site = siteOverride ?? (await getSite());
  const response = await fetch(site + "/api/videos" + path, {
    ...options,
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const detail = typeof body?.detail === "string" ? body.detail : null;
    const error = new Error(detail || `서버 응답 오류 (${response.status})`);
    error.status = response.status;
    throw error;
  }
  const job = await response.json();
  if (!ANALYSIS_ID.test(job.id) || !["pending", "running", "done", "failed"].includes(job.status)) {
    throw new Error("분석 서버의 응답 형식을 확인해 주세요.");
  }
  return job;
}

async function syncAlarm(pending) {
  const pollingJobs = Object.values(pending).filter((entry) => entry.id);
  if (pollingJobs.length === 0) {
    await chrome.alarms.clear(POLL_ALARM);
  } else if (!(await chrome.alarms.get(POLL_ALARM))) {
    await chrome.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 });
  }
}

async function notify(id) {
  try {
    await chrome.notifications.create(NOTIFICATION_PREFIX + id, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icon.png"),
      title: "영상 분석 완료",
      message: "알림을 클릭하면 분석 결과를 열 수 있습니다.",
    });
  } catch (error) {
    console.warn(new Date().toISOString(), "알림을 표시하지 못했습니다.", error);
  }
}

async function getPageContextFromTab(tabId, videoId) {
  if (!tabId) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: (expectedId) => {
        const player = document.querySelector("#movie_player");
        const fromPlayer = typeof player?.getPlayerResponse === "function" ? player.getPlayerResponse() : null;
        const playerResponse =
          fromPlayer?.videoDetails?.videoId === expectedId
            ? fromPlayer
            : window.ytInitialPlayerResponse?.videoDetails?.videoId === expectedId
              ? window.ytInitialPlayerResponse
              : null;
        const initialData =
          window.ytInitialData?.currentVideoEndpoint?.watchEndpoint?.videoId === expectedId
            ? window.ytInitialData
            : null;
        const apiKey = typeof window.ytcfg?.get === "function" ? window.ytcfg.get("INNERTUBE_API_KEY") : null;
        const context = typeof window.ytcfg?.get === "function" ? window.ytcfg.get("INNERTUBE_CONTEXT") : null;
        return {
          playerResponse,
          initialData,
          innertube: apiKey && context ? { apiKey, context } : null,
        };
      },
      args: [videoId],
    });
    return results?.[0]?.result ?? null;
  } catch {
    return null;
  }
}

async function fetchWatchPageBundle(videoId) {
  const response = await fetch(canonicalVideoUrl(videoId), {
    credentials: "include",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`유튜브 페이지를 불러오지 못했습니다 (${response.status}).`);
  }
  const html = await response.text();
  const playerResponse = extractPlayerResponse(html);
  const initialData = extractInitialData(html);
  const innertube = extractInnertubeConfig(html);
  if (!playerResponse && !initialData) {
    throw new Error("유튜브 영상 정보를 읽지 못했습니다. 비공개이거나 접근할 수 없는 영상일 수 있습니다.");
  }
  return { playerResponse, initialData, innertube };
}

async function fetchTranscriptViaInnertube(innertube, initialData, captionKind) {
  if (!innertube?.apiKey || !innertube?.context || !initialData) return null;
  const params = findTranscriptParams(initialData);
  if (!params) return null;

  try {
    const clientContext = {
      ...innertube.context,
      client: {
        ...(innertube.context.client ?? {}),
        hl: "ko",
      },
    };
    const headers = {
      "Content-Type": "application/json",
      "X-YouTube-Client-Name": "1",
    };
    if (clientContext.client?.clientVersion) {
      headers["X-YouTube-Client-Version"] = String(clientContext.client.clientVersion);
    }
    const response = await fetch(
      `https://www.youtube.com/youtubei/v1/get_transcript?key=${encodeURIComponent(innertube.apiKey)}&prettyPrint=false`,
      {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({ context: clientContext, params }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) return null;
    const data = await response.json();
    const captions = parseTranscriptApiResponse(data);
    if (captions.length === 0) return null;
    return {
      caption_kind: captionKind || "auto",
      captions,
      warnings: [],
    };
  } catch {
    return null;
  }
}

/** 유튜브 페이지 MAIN 월드에서 same-origin 쿠키·Origin 으로 get_transcript 를 호출한다. */
async function fetchTranscriptInTab(tabId, params, captionKind) {
  if (!tabId || !params) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: async (transcriptParams) => {
        const apiKey = window.ytcfg?.get?.("INNERTUBE_API_KEY");
        const baseCtx = window.ytcfg?.get?.("INNERTUBE_CONTEXT");
        if (!apiKey || !baseCtx) return null;
        const context = { ...baseCtx, client: { ...(baseCtx.client ?? {}), hl: "ko" } };
        const res = await fetch(`/youtubei/v1/get_transcript?key=${encodeURIComponent(apiKey)}&prettyPrint=false`, {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "X-YouTube-Client-Name": "1",
            ...(context.client?.clientVersion ? { "X-YouTube-Client-Version": String(context.client.clientVersion) } : {}),
          },
          body: JSON.stringify({ context, params: transcriptParams }),
        });
        if (!res.ok) return null;
        return await res.json();
      },
      args: [params],
    });
    const data = results?.[0]?.result;
    if (!data) return null;
    const captions = parseTranscriptApiResponse(data);
    if (captions.length === 0) return null;
    return { caption_kind: captionKind || "auto", captions, warnings: [] };
  } catch {
    return null;
  }
}

/** 유튜브 페이지 MAIN 월드에서 플레이어 자체의 pot 서명 timedtext 응답을 가로챈다. */
async function fetchLivePlayerCaptionsInTab(tabId, selectedTrack) {
  if (!tabId || !selectedTrack?.track) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: async (languageCode, kind) => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const isTimedText = (url) => typeof url === "string" && url.includes("/api/timedtext");

        // 플레이어가 아직 DOM에 붙지 않았으면 짧게 대기한다.
        for (let i = 0; i < 15; i += 1) {
          if (document.querySelector("#movie_player")) break;
          await sleep(200);
        }

        // 1) 이미 플레이어가 pot 서명 timedtext 를 요청한 기록이 있으면 그대로 다시 읽는다.
        const perfEntries = performance
          .getEntriesByType("resource")
          .map((e) => e.name)
          .filter((name) => isTimedText(name) && name.includes("pot="));
        for (const signedUrl of perfEntries.reverse()) {
          try {
            const u = new URL(signedUrl);
            u.searchParams.set("fmt", "json3");
            const r = await fetch(u.toString(), { credentials: "include" });
            if (r.ok) {
              const text = await r.text();
              if (text.trim()) return text;
            }
          } catch {
            // 다음 후보 시도
          }
        }

        // 2) 잠시 fetch / XHR 을 감시하면서 플레이어의 자막 모듈을 켜 pot 서명 요청을 유도한다.
        const origFetch = window.fetch;
        const origOpen = XMLHttpRequest.prototype.open;
        const origSend = XMLHttpRequest.prototype.send;
        let resolved = false;
        let resolveCapture;
        const capturedPromise = new Promise((resolve) => {
          resolveCapture = (body) => {
            if (resolved) return;
            resolved = true;
            resolve(body);
          };
        });

        window.fetch = function (...args) {
          const reqUrl = typeof args[0] === "string" ? args[0] : args[0]?.url;
          const promise = origFetch.apply(this, args);
          if (isTimedText(reqUrl)) {
            promise
              .then((res) => res.clone().text())
              .then((text) => {
                if (text && text.trim()) resolveCapture(text);
              })
              .catch(() => {});
          }
          return promise;
        };

        XMLHttpRequest.prototype.open = function (method, url, ...rest) {
          this.__dhTimedTextUrl = typeof url === "string" && isTimedText(url) ? url : null;
          return origOpen.call(this, method, url, ...rest);
        };
        XMLHttpRequest.prototype.send = function (...args) {
          if (this.__dhTimedTextUrl) {
            this.addEventListener(
              "load",
              () => {
                if (typeof this.responseText === "string" && this.responseText.trim()) {
                  resolveCapture(this.responseText);
                }
              },
              { once: true },
            );
          }
          return origSend.apply(this, args);
        };

        const timer = setTimeout(() => resolveCapture(null), 6500);
        try {
          const player = document.querySelector("#movie_player");
          if (player) {
            try {
              player.mute?.();
              player.playVideo?.();
              player.loadModule?.("captions");
              const trackSpec = kind === "auto" ? { languageCode, kind: "asr" } : { languageCode };
              player.setOption?.("captions", "track", trackSpec);
            } catch {
              // 버튼 토글로 폴백
            }
          }
          const subBtn = document.querySelector(".ytp-subtitles-button");
          if (subBtn && subBtn.getAttribute("aria-pressed") === "false") {
            subBtn.click();
          }
          return await capturedPromise;
        } finally {
          clearTimeout(timer);
          window.fetch = origFetch;
          XMLHttpRequest.prototype.open = origOpen;
          XMLHttpRequest.prototype.send = origSend;
        }
      },
      args: [selectedTrack.track.languageCode || "ko", selectedTrack.kind],
    });
    const rawBody = results?.[0]?.result;
    if (typeof rawBody !== "string" || !rawBody.trim()) return null;
    const fromJson3 = parseJson3(rawBody);
    const parsed = fromJson3.length > 0 ? fromJson3 : parseTimedTextXml(rawBody);
    if (parsed.length === 0) return null;
    return { caption_kind: selectedTrack.kind, captions: parsed, warnings: [] };
  } catch {
    return null;
  }
}

async function fetchCaptionsDirect(playerResponse) {
  const selected = selectCaptionTrack(playerResponse);
  if (!selected) {
    return {
      caption_kind: "none",
      captions: [],
      warnings: ["이 영상에는 한국어 자막이 없습니다."],
    };
  }

  const urls = [captionJson3Url(selected.track.baseUrl), selected.track.baseUrl];
  let lastError = "자막이 비어 있습니다.";
  for (const url of urls) {
    try {
      const response = await fetch(url, {
        credentials: "include",
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        continue;
      }
      const body = await response.text();
      if (!body.trim()) continue;
      const segments = url.includes("fmt=json3") ? parseJson3(body) : parseTimedTextXml(body);
      const parsed = segments.length > 0 ? segments : parseTimedTextXml(body);
      if (parsed.length > 0) {
        return { caption_kind: selected.kind, captions: parsed, warnings: [] };
      }
    } catch (error) {
      lastError = error?.message || String(error);
    }
  }
  return {
    caption_kind: "none",
    captions: [],
    warnings: [`자막을 가져오지 못했습니다: ${lastError}`],
  };
}

function waitForTabComplete(tabId, timeoutMs = 12_000) {
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (fn, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      fn(value);
    };
    const onUpdated = (updatedId, info) => {
      if (updatedId === tabId && info.status === "complete") finish(resolve, true);
    };
    const onRemoved = (removedId) => {
      if (removedId === tabId) finish(reject, new Error("캡처 창이 닫혔습니다."));
    };
    const timer = setTimeout(() => finish(resolve, false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.get(tabId).then(
      (tab) => {
        if (tab?.status === "complete") finish(resolve, true);
      },
      () => {},
    );
  });
}

/**
 * 유튜브 페이지 MAIN 월드에서 #movie_player API(mute/playVideo/seekTo/pauseVideo)로
 * 실제 MSE 영상 프레임을 버퍼링하고 <canvas>로 중복 제거 캡처한다.
 */
async function captureFramesInMainWorld(tabId, { duration, dense, maxFrames, timeoutMs }) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: async (opts) => {
      const SAME_FRAME_DIFF = 2.0;
      const THUMB_WIDTH = 160;
      const THUMB_HEIGHT = 90;
      const MAX_FRAME_SIDE = 960;
      const JPEG_QUALITY = 0.78;
      const MAX_FRAME_BASE64_CHARS = 500_000;

      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const formatTime = (sec) => {
        const total = Math.max(0, Math.floor(Number(sec) || 0));
        const h = Math.floor(total / 3600);
        const m = String(Math.floor((total % 3600) / 60)).padStart(2, "0");
        const s = String(total % 60).padStart(2, "0");
        return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`;
      };
      const computeDiff = (a, b) => {
        if (!a || !b || a.length !== b.length || a.length === 0) return 255;
        let sum = 0;
        for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
        return sum / a.length;
      };
      const isBlank = (gray) => {
        let min = 255;
        let max = 0;
        for (let i = 0; i < gray.length; i += 1) {
          if (gray[i] < min) min = gray[i];
          if (gray[i] > max) max = gray[i];
        }
        return max - min < 12;
      };
      const buildTimes = (totalSec, dense, maxFrames) => {
        const total = Math.floor(Number(totalSec) || 0);
        if (total <= 0) return [0];
        if (total <= 3) return [Math.floor(total / 2)];
        if (total <= 10) {
          const picks = [1, 4, 7].filter((t) => t < total);
          return picks.length > 0 ? picks : [1];
        }
        const start = Math.min(2, Math.floor(total * 0.05));
        const end = Math.max(start, total - 2);
        const span = Math.max(1, end - start);
        const step = Math.max(dense ? 4 : 20, Math.ceil(span / Math.max(1, maxFrames)));
        const times = [];
        for (let t = start; t <= end && times.length < maxFrames; t += step) times.push(t);
        return times.length > 0 ? times : [start];
      };

      const deadline = Date.now() + (opts.timeoutMs || 18_000);
      let player = null;
      let video = null;
      const mountDeadline = Math.min(deadline, Date.now() + 7000);
      while (Date.now() < mountDeadline) {
        player = document.querySelector("#movie_player");
        video =
          document.querySelector("#movie_player video.html5-main-video") ||
          document.querySelector("video");
        if (video) break;
        await sleep(200);
      }
      if (!video) {
        return { frames: [], warnings: ["영상 플레이어를 찾지 못해 화면 글자 캡처를 건너뛰었습니다."] };
      }

      // 유튜브 플레이어 API 로 음소거 재생을 시작해 MSE 버퍼링을 확실히 유도한다.
      try {
        video.muted = true;
        player?.mute?.();
        player?.playVideo?.();
        const p = video.play();
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch {
        // 무시하고 readyState 확인 진행
      }

      const readyDeadline = Math.min(deadline, Date.now() + 8000);
      while (Date.now() < readyDeadline) {
        const adShowing = Boolean(video.closest(".ad-showing") || player?.classList?.contains("ad-showing"));
        if (!adShowing && video.readyState >= 2 && video.videoWidth > 0) break;
        await sleep(250);
      }
      if (video.closest(".ad-showing") || player?.classList?.contains("ad-showing")) {
        player?.pauseVideo?.();
        video.pause();
        return { frames: [], warnings: ["광고 재생 중이라 화면 프레임 캡처를 건너뛰었습니다."] };
      }
      if (video.readyState < 2 || !video.videoWidth) {
        player?.pauseVideo?.();
        video.pause();
        return { frames: [], warnings: ["영상 화면이 준비되지 않아 화면 프레임 캡처를 건너뛰었습니다."] };
      }

      const playerDuration = typeof player?.getDuration === "function" ? Math.floor(player.getDuration() || 0) : 0;
      const videoDuration = Number.isFinite(video.duration) && video.duration > 0 ? Math.floor(video.duration) : 0;
      const effectiveDuration = playerDuration || videoDuration || opts.duration || 0;
      const times = buildTimes(effectiveDuration, Boolean(opts.dense), opts.maxFrames || 8);

      const seekToTime = (seconds, budgetMs) => {
        if (Math.abs((video.currentTime || 0) - seconds) < 0.25 && video.readyState >= 2) {
          return Promise.resolve(true);
        }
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
          const timer = setTimeout(() => finish(Math.abs((video.currentTime || 0) - seconds) < 1.5), budgetMs);
          video.addEventListener("seeked", onSeeked, { once: true });
          try {
            if (typeof player?.seekTo === "function") {
              player.seekTo(seconds, true);
            } else {
              video.currentTime = seconds;
            }
          } catch {
            try {
              video.currentTime = seconds;
            } catch {
              finish(false);
            }
          }
        });
      };

      const thumbCanvas = document.createElement("canvas");
      thumbCanvas.width = THUMB_WIDTH;
      thumbCanvas.height = THUMB_HEIGHT;
      const thumbCtx = thumbCanvas.getContext("2d", { willReadFrequently: true });
      const frameCanvas = document.createElement("canvas");
      const frameCtx = frameCanvas.getContext("2d");

      const frames = [];
      let lastThumb = null;

      for (const targetTime of times) {
        if (Date.now() >= deadline) break;
        const seeked = await seekToTime(targetTime, Math.min(2500, Math.max(500, deadline - Date.now())));
        if (!seeked) continue;

        const decodeEnd = Math.min(deadline, Date.now() + 800);
        while (video.readyState < 2 && Date.now() < decodeEnd) {
          await sleep(80);
        }
        if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) continue;

        try {
          thumbCtx.drawImage(video, 0, 0, THUMB_WIDTH, THUMB_HEIGHT);
          const pixels = thumbCtx.getImageData(0, 0, THUMB_WIDTH, THUMB_HEIGHT).data;
          const gray = new Uint8Array(THUMB_WIDTH * THUMB_HEIGHT);
          for (let i = 0, j = 0; i < pixels.length; i += 4, j += 1) {
            gray[j] = Math.round(0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]);
          }
          if (isBlank(gray)) continue;
          if (lastThumb && computeDiff(gray, lastThumb) < SAME_FRAME_DIFF) continue;

          const scale = Math.min(1, MAX_FRAME_SIDE / Math.max(video.videoWidth, video.videoHeight));
          const w = Math.max(1, Math.round(video.videoWidth * scale));
          const h = Math.max(1, Math.round(video.videoHeight * scale));
          frameCanvas.width = w;
          frameCanvas.height = h;
          frameCtx.drawImage(video, 0, 0, w, h);

          const dataUrl = frameCanvas.toDataURL("image/jpeg", JPEG_QUALITY);
          const prefix = "data:image/jpeg;base64,";
          if (!dataUrl.startsWith(prefix)) continue;
          const imageBase64 = dataUrl.slice(prefix.length);
          if (!imageBase64 || imageBase64.length > MAX_FRAME_BASE64_CHARS) continue;

          frames.push({ time: formatTime(targetTime), image_base64: imageBase64 });
          lastThumb = gray;
        } catch {
          // 다음 프레임 계속
        }
      }

      try {
        player?.pauseVideo?.();
        video.pause();
      } catch {
        // 무시
      }
      return { frames, warnings: [] };
    },
    args: [{ duration, dense, maxFrames, timeoutMs }],
  });
  return results?.[0]?.result ?? { frames: [], warnings: [] };
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function extractInHelperWindow(
  videoId,
  { duration, dense, maxFrames, retryCaptions = false, selectedTrack = null, fallbackTranscriptParams = null },
) {
  let helperWindow = null;
  let helperTabId = null;
  try {
    // 비활성 탭(active: false)은 visibilityState=hidden 이라 유튜브가 영상 디코딩을 막는다.
    // 포커스를 뺏지 않는 작은 음소거 팝업 창을 잠깐 열어 실제 프레임을 디코딩하고 즉시 닫는다.
    helperWindow = await chrome.windows.create({
      url: canonicalVideoUrl(videoId) + EXTRACT_HASH,
      type: "popup",
      width: 480,
      height: 320,
      focused: false,
    });
    helperTabId = helperWindow?.tabs?.[0]?.id ?? null;
    if (!helperTabId) {
      throw new Error("화면 캡처 보조 창을 열지 못했습니다.");
    }
    captureTabIds.add(helperTabId);
    await chrome.tabs.update(helperTabId, { muted: true }).catch(() => {});
    await waitForTabComplete(helperTabId);

    let liveMetadata = null;
    let liveCaptions = null;
    if (retryCaptions) {
      const pageCtx = await getPageContextFromTab(helperTabId, videoId);
      const livePlayer = pageCtx?.playerResponse ?? null;
      if (livePlayer) {
        liveMetadata = extractVideoMetadata(livePlayer);
        selectedTrack = selectedTrack ?? selectCaptionTrack(livePlayer);
      }
      if (!liveMetadata?.isLive) {
        // 1차: 유튜브 탭 내부 same-origin InnerTube get_transcript
        const transcriptParams = findTranscriptParams(pageCtx?.initialData) ?? fallbackTranscriptParams;
        if (transcriptParams) {
          liveCaptions = await fetchTranscriptInTab(helperTabId, transcriptParams, selectedTrack?.kind ?? "auto");
        }
        // 2차: 플레이어 자체의 pot 서명 timedtext 요청 가로채기
        if (!liveCaptions && selectedTrack) {
          liveCaptions = await fetchLivePlayerCaptionsInTab(helperTabId, selectedTrack);
        }
      }
    }

    const effectiveDense = liveCaptions ? false : dense;
    const effectiveMaxFrames = liveCaptions ? 8 : maxFrames;
    const effectiveDuration = liveMetadata?.duration || duration;
    const captureBudgetMs = effectiveDense ? 20_000 : 15_000;
    const captured = await withTimeout(
      captureFramesInMainWorld(helperTabId, {
        duration: effectiveDuration,
        dense: effectiveDense,
        maxFrames: effectiveMaxFrames,
        timeoutMs: captureBudgetMs,
      }),
      captureBudgetMs + 6000,
      "화면 프레임 캡처 시간이 지났습니다.",
    );
    return {
      frames: Array.isArray(captured?.frames) ? captured.frames : [],
      warnings: Array.isArray(captured?.warnings) ? captured.warnings : [],
      liveMetadata,
      liveCaptions,
    };
  } catch (error) {
    return {
      frames: [],
      warnings: [`화면 프레임 캡처에 실패했습니다: ${error?.message || error}`],
      liveMetadata: null,
      liveCaptions: null,
    };
  } finally {
    if (helperTabId) captureTabIds.delete(helperTabId);
    if (helperWindow?.id) {
      await chrome.windows.remove(helperWindow.id).catch(() => {});
    } else if (helperTabId) {
      await chrome.tabs.remove(helperTabId).catch(() => {});
    }
  }
}

async function extractVideoData(
  videoId,
  { tabId = null, currentFrame = null, captureFullFrames = false, onProgress = () => {} } = {},
) {
  onProgress("브라우저에서 유튜브 영상 정보와 자막을 확인하는 중입니다.");
  const tabContext = await getPageContextFromTab(tabId, videoId);
  let bundle = tabContext?.playerResponse ? tabContext : null;

  if (!bundle || !bundle.initialData || !bundle.innertube) {
    try {
      const fetched = await fetchWatchPageBundle(videoId);
      bundle = {
        playerResponse: bundle?.playerResponse ?? fetched.playerResponse,
        initialData: bundle?.initialData ?? fetched.initialData,
        innertube: bundle?.innertube ?? fetched.innertube,
      };
    } catch (error) {
      if (!bundle?.playerResponse && !captureFullFrames) throw error;
    }
  }

  const playerResponse = bundle?.playerResponse ?? null;
  let metadata = playerResponse ? extractVideoMetadata(playerResponse) : { title: "", duration: 0, isLive: false };
  if (metadata.isLive) {
    throw new Error("실시간 방송은 분석할 수 없습니다.");
  }

  const selectedTrack = playerResponse ? selectCaptionTrack(playerResponse) : null;
  const watchTranscriptParams = findTranscriptParams(bundle?.initialData);
  let captionData = null;

  // 1차: 유튜브 내장 스크립트 API(get_transcript, pot 토큰 불필요)
  if (bundle?.innertube && bundle?.initialData) {
    captionData = await fetchTranscriptViaInnertube(
      bundle.innertube,
      bundle.initialData,
      selectedTrack?.kind ?? "auto",
    );
  }
  // 2차: 활성 유튜브 탭이 있으면 플레이어 자체의 pot 서명 timedtext 가로채기
  if (!captionData && tabId && selectedTrack) {
    captionData = await fetchLivePlayerCaptionsInTab(tabId, selectedTrack);
  }
  // 3차: 기존 timedtext baseUrl 직접 조회
  if (!captionData && playerResponse) {
    captionData = await fetchCaptionsDirect(playerResponse);
  }
  if (!captionData) {
    captionData = { caption_kind: "none", captions: [], warnings: [] };
  }

  let warnings = [...captionData.warnings];
  if (captionData.captions.length > 0) {
    const label = captionData.caption_kind === "manual" ? "수동 자막" : "자동 자막";
    onProgress(`브라우저에서 ${label} ${captionData.captions.length}구간을 가져왔습니다.`);
  } else {
    onProgress("자막을 보조 창에서 다시 확인하고 주요 화면 글자를 캡처합니다.");
  }

  let frames = [];
  const needHelperWindow = captureFullFrames || captionData.captions.length === 0;
  if (needHelperWindow) {
    const dense = captionData.captions.length === 0;
    onProgress(
      dense
        ? "보조 창에서 자막 확인 및 주요 화면 캡처를 진행하는 중입니다."
        : "판서·자막 확인을 위해 보조 창에서 주요 화면을 캡처하는 중입니다.",
    );
    const captured = await extractInHelperWindow(videoId, {
      duration: metadata.duration,
      dense,
      maxFrames: dense ? 16 : 8,
      retryCaptions: captionData.captions.length === 0,
      selectedTrack,
      fallbackTranscriptParams: watchTranscriptParams,
    });
    if (captured.liveMetadata) {
      if (captured.liveMetadata.isLive) {
        throw new Error("실시간 방송은 분석할 수 없습니다.");
      }
      metadata = {
        title: metadata.title || captured.liveMetadata.title,
        duration: metadata.duration || captured.liveMetadata.duration,
        isLive: false,
      };
    }
    if (captured.liveCaptions && captured.liveCaptions.captions.length > 0) {
      captionData = captured.liveCaptions;
      warnings = [];
      const label = captionData.caption_kind === "manual" ? "수동 자막" : "자동 자막";
      onProgress(`브라우저에서 ${label} ${captionData.captions.length}구간을 가져왔습니다.`);
    }
    frames = captured.frames;
    warnings.push(...captured.warnings);
    if (frames.length > 0) {
      onProgress(`영상 화면 ${frames.length}장을 캡처했습니다.`);
    }
  } else if (currentFrame) {
    frames = [currentFrame];
  }

  if (captionData.captions.length === 0 && frames.length === 0) {
    const reason = warnings.filter(Boolean).join(" / ");
    throw new Error(reason || "이 영상에서 자막이나 화면 글자를 추출하지 못했습니다.");
  }

  return {
    title: metadata.title,
    duration: metadata.duration,
    caption_kind: captionData.caption_kind,
    captions: captionData.captions,
    frames,
    warnings,
  };
}

async function updatePendingProgress(videoId, progress) {
  const { enabled, pending = {} } = await chrome.storage.local.get(["enabled", "pending"]);
  if (!enabled || !pending[videoId]) return;
  pending[videoId] = { ...pending[videoId], progress };
  await chrome.storage.local.set({ pending });
}

async function start(videoId, { tabId = null, currentFrame = null } = {}) {
  const { enabled, pending = {}, captureFramesOnAuto = false } = await chrome.storage.local.get([
    "enabled",
    "pending",
    "captureFramesOnAuto",
  ]);
  if (!enabled || pending[videoId]) return;

  const site = await getSite();
  const url = canonicalVideoUrl(videoId);
  let job;
  try {
    // 먼저 저장된 캐시나 진행 중인 작업이 있는지 가볍게 확인한다.
    job = await request(
      "",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      },
      site,
    );
  } catch (error) {
    if (error.status !== EXTRACTION_REQUIRED_STATUS) {
      await chrome.storage.local.set({
        last: { message: error.status ? error.message : "분석 서버에 연결하지 못했습니다." },
      });
      return;
    }

    // 서버에 캐시가 없으면 브라우저에서 자막과 화면 프레임을 추출해 보낸다.
    pending[videoId] = {
      id: null,
      submittedAt: Date.now(),
      status: "extracting",
      progress: "브라우저에서 자막과 화면을 추출하는 중입니다.",
    };
    await chrome.storage.local.set({ pending, last: null });

    let extracted;
    try {
      extracted = await extractVideoData(videoId, {
        tabId,
        currentFrame,
        captureFullFrames: captureFramesOnAuto === true,
        onProgress: (line) => {
          void updatePendingProgress(videoId, line);
        },
      });
      await updatePendingProgress(videoId, "추출한 데이터를 분석 서버로 보내는 중입니다.");
      job = await request(
        "",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, extracted }),
        },
        site,
      );
    } catch (extractError) {
      const state = await chrome.storage.local.get(["enabled", "pending"]);
      if (!state.enabled) return;
      const currentPending = state.pending ?? {};
      delete currentPending[videoId];
      await chrome.storage.local.set({
        pending: currentPending,
        last: { message: extractError?.message || "영상 추출에 실패했습니다." },
      });
      await syncAlarm(currentPending);
      return;
    }
  }

  const latestState = await chrome.storage.local.get(["enabled", "pending"]);
  if (!latestState.enabled) return;
  const latest = latestState.pending ?? {};
  if (job.status === "done") {
    delete latest[videoId];
    await chrome.storage.local.set({
      pending: latest,
      last: { id: job.id, message: "저장된 분석 결과를 열 수 있습니다." },
    });
    await syncAlarm(latest);
    await notify(job.id);
  } else if (job.status === "failed") {
    delete latest[videoId];
    await chrome.storage.local.set({ pending: latest, last: { message: "영상 분석에 실패했습니다." } });
    await syncAlarm(latest);
  } else {
    latest[videoId] = {
      id: job.id,
      submittedAt: latest[videoId]?.submittedAt ?? Date.now(),
      status: job.status,
      progress: job.progress,
    };
    await chrome.storage.local.set({ pending: latest, last: null });
    await syncAlarm(latest);
  }
}

async function poll() {
  const { enabled, pending = {} } = await chrome.storage.local.get(["enabled", "pending"]);
  if (!enabled) return syncAlarm({});
  const site = await getSite();
  const updates = await Promise.all(
    Object.entries(pending).map(async ([videoId, entry]) => {
      if (!entry.id) return null; // 아직 브라우저에서 추출 중
      if (Date.now() - entry.submittedAt >= POLL_LIMIT_MS) {
        return { videoId, message: "분석 상태 확인 시간이 지났습니다." };
      }
      try {
        const job = await request("/" + entry.id + "/status", undefined, site);
        if (job.status === "done") return { videoId, id: job.id, message: "영상 분석이 완료되었습니다." };
        if (job.status === "failed") return { videoId, message: "영상 분석에 실패했습니다." };
        if (job.status !== entry.status || job.progress !== entry.progress) {
          return { videoId, pendingEntry: { ...entry, status: job.status, progress: job.progress } };
        }
      } catch (error) {
        if (error.status === 404) return { videoId, message: "서버에서 분석 작업을 찾을 수 없습니다." };
      }
      return null;
    }),
  );

  let last;
  const completed = [];
  for (const update of updates) {
    if (!update) continue;
    const { videoId, pendingEntry, ...message } = update;
    if (pendingEntry) {
      pending[videoId] = pendingEntry;
    } else {
      delete pending[videoId];
      last = message;
      if (message.id) completed.push(message.id);
    }
  }
  if (updates.some(Boolean)) await chrome.storage.local.set(last ? { pending, last } : { pending });
  for (const id of completed) await notify(id);
  await syncAlarm(pending);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "ping") {
    sendResponse({ ok: true, version: chrome.runtime.getManifest().version });
    return false;
  }

  if (message?.type === "web-extract-video" && sender.tab && sender.frameId === 0) {
    const id = youtubeVideoId(message.url) || (VIDEO_ID_RE.test(message.videoId ?? "") ? message.videoId : null);
    if (!id) {
      sendResponse({ ok: false, error: "유효한 유튜브 영상 주소가 아닙니다." });
      return false;
    }
    const tabId = sender.tab.id;
    const requestId = message.requestId;
    void (async () => {
      try {
        const extracted = await extractVideoData(id, {
          captureFullFrames: true,
          onProgress: (line) => {
            if (!tabId) return;
            chrome.tabs.sendMessage(tabId, { type: "web-extract-progress", requestId, message: line }).catch(() => {});
          },
        });
        sendResponse({ ok: true, extracted });
      } catch (error) {
        sendResponse({ ok: false, error: error?.message || "브라우저에서 영상을 추출하지 못했습니다." });
      }
    })();
    return true;
  }

  if (message?.type === "video-playing" && sender.tab && sender.frameId === 0) {
    if (captureTabIds.has(sender.tab.id)) {
      sendResponse({ ok: true });
      return false;
    }
    const id = youtubeVideoId(sender.url);
    if (!id || id !== message.videoId) return;
    enqueue(() => start(id, { tabId: sender.tab.id, currentFrame: message.currentFrame ?? null })).then(
      () => sendResponse({ ok: true }),
      () => sendResponse({ ok: false }),
    );
    return true;
  }

  if (sender.url !== chrome.runtime.getURL("popup.html")) return;
  if (message?.type === "refresh-progress") {
    enqueue(poll).then(
      () => sendResponse({ ok: true }),
      () => sendResponse({ ok: false }),
    );
    return true;
  }
  if (message?.type === "set-enabled") {
    enqueue(async () => {
      if (message.enabled === true) {
        await chrome.storage.local.set({ enabled: true });
      } else {
        await chrome.storage.local.set({ enabled: false, pending: {}, last: null });
        await syncAlarm({});
      }
    }).then(
      () => sendResponse({ ok: true }),
      () => sendResponse({ ok: false }),
    );
    return true;
  }
  if (message?.type === "set-settings") {
    enqueue(async () => {
      const updates = {};
      if (typeof message.captureFramesOnAuto === "boolean") {
        updates.captureFramesOnAuto = message.captureFramesOnAuto;
      }
      if (typeof message.siteUrl === "string") {
        const normalized = normalizeSite(message.siteUrl);
        if (!normalized) throw new Error("올바른 서버 주소(http/https)를 입력해 주세요.");
        updates.siteUrl = normalized;
      }
      await chrome.storage.local.set(updates);
    }).then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: error?.message || "설정을 저장하지 못했습니다." }),
    );
    return true;
  }
});

function restoreAlarm() {
  void enqueue(async () => {
    const { enabled, pending = {} } = await chrome.storage.local.get(["enabled", "pending"]);
    await syncAlarm(enabled ? pending : {});
  });
}

chrome.runtime.onInstalled.addListener(restoreAlarm);
chrome.runtime.onStartup.addListener(restoreAlarm);
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === POLL_ALARM) void enqueue(poll);
});
chrome.notifications.onClicked.addListener((notificationId) => {
  if (!notificationId.startsWith(NOTIFICATION_PREFIX)) return;
  const id = notificationId.slice(NOTIFICATION_PREFIX.length);
  if (ANALYSIS_ID.test(id)) {
    void getSite().then((site) => chrome.tabs.create({ url: resultUrl(id, site) }));
  }
});
