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

async function getPlayerResponseFromTab(tabId, videoId) {
  if (!tabId) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: (expectedId) => {
        const player = document.querySelector("#movie_player");
        const fromPlayer = typeof player?.getPlayerResponse === "function" ? player.getPlayerResponse() : null;
        if (fromPlayer?.videoDetails?.videoId === expectedId) return fromPlayer;
        const initial = window.ytInitialPlayerResponse;
        if (initial?.videoDetails?.videoId === expectedId) return initial;
        return null;
      },
      args: [videoId],
    });
    return results?.[0]?.result ?? null;
  } catch {
    return null;
  }
}

async function fetchPlayerResponseFromWatch(videoId) {
  const response = await fetch(canonicalVideoUrl(videoId), {
    credentials: "include",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`유튜브 페이지를 불러오지 못했습니다 (${response.status}).`);
  }
  const html = await response.text();
  const parsed = extractPlayerResponse(html);
  if (!parsed) {
    throw new Error("유튜브 영상 정보를 읽지 못했습니다. 비공개이거나 접근할 수 없는 영상일 수 있습니다.");
  }
  return parsed;
}

async function fetchCaptions(playerResponse) {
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

function waitForTabComplete(tabId, timeoutMs = 10_000) {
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
      if (removedId === tabId) finish(reject, new Error("캡처 탭이 닫혔습니다."));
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

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function sendTabMessageWithRetry(tabId, payload, attempts = 8, totalTimeoutMs = 25_000) {
  const deadline = Date.now() + totalTimeoutMs;
  for (let i = 0; i < attempts; i += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("화면 캡처 응답 시간이 지났습니다.");
    try {
      return await withTimeout(
        chrome.tabs.sendMessage(tabId, payload),
        remaining,
        "화면 캡처 응답 시간이 지났습니다.",
      );
    } catch (error) {
      if (i === attempts - 1 || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  return null;
}

async function captureFramesInBackgroundTab(
  videoId,
  { duration, dense, maxFrames, retryCaptions = false },
) {
  let tab = null;
  try {
    tab = await chrome.tabs.create({
      url: canonicalVideoUrl(videoId) + EXTRACT_HASH,
      active: false,
    });
    captureTabIds.add(tab.id);
    await chrome.tabs.update(tab.id, { muted: true }).catch(() => {});
    await waitForTabComplete(tab.id);

    let liveMetadata = null;
    let liveCaptions = null;
    if (retryCaptions) {
      const livePlayer = await getPlayerResponseFromTab(tab.id, videoId);
      if (livePlayer) {
        liveMetadata = extractVideoMetadata(livePlayer);
        if (!liveMetadata.isLive) {
          const fetched = await fetchCaptions(livePlayer);
          if (fetched.captions.length > 0) liveCaptions = fetched;
        }
      }
    }

    const effectiveDense = liveCaptions ? false : dense;
    const effectiveMaxFrames = liveCaptions ? 8 : maxFrames;
    const effectiveDuration = liveMetadata?.duration || duration;
    const captureBudgetMs = effectiveDense ? 20_000 : 15_000;
    const response = await sendTabMessageWithRetry(
      tab.id,
      {
        type: "capture-frames",
        duration: effectiveDuration,
        dense: effectiveDense,
        maxFrames: effectiveMaxFrames,
        timeoutMs: captureBudgetMs,
      },
      8,
      captureBudgetMs + 6000,
    );
    return {
      frames: Array.isArray(response?.frames) ? response.frames : [],
      warnings: Array.isArray(response?.warnings) ? response.warnings : [],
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
    if (tab?.id) {
      captureTabIds.delete(tab.id);
      await chrome.tabs.remove(tab.id).catch(() => {});
    }
  }
}

async function extractVideoData(
  videoId,
  { tabId = null, currentFrame = null, captureFullFrames = false, onProgress = () => {} } = {},
) {
  onProgress("브라우저에서 유튜브 영상 정보와 자막을 확인하는 중입니다.");
  let playerResponse = await getPlayerResponseFromTab(tabId, videoId);
  if (!playerResponse) {
    try {
      playerResponse = await fetchPlayerResponseFromWatch(videoId);
    } catch (error) {
      if (!captureFullFrames) throw error;
    }
  }

  let metadata = playerResponse ? extractVideoMetadata(playerResponse) : { title: "", duration: 0, isLive: false };
  if (metadata.isLive) {
    throw new Error("실시간 방송은 분석할 수 없습니다.");
  }

  let captionData = playerResponse
    ? await fetchCaptions(playerResponse)
    : { caption_kind: "none", captions: [], warnings: [] };
  let warnings = [...captionData.warnings];
  if (captionData.captions.length > 0) {
    const label = captionData.caption_kind === "manual" ? "수동 자막" : "자동 자막";
    onProgress(`브라우저에서 ${label} ${captionData.captions.length}구간을 가져왔습니다.`);
  } else {
    onProgress("한국어 자막을 찾지 못해 백그라운드 탭에서 자막과 화면 글자를 확인합니다.");
  }

  let frames = [];
  const needBackgroundCapture = captureFullFrames || captionData.captions.length === 0;
  if (needBackgroundCapture) {
    const dense = captionData.captions.length === 0;
    onProgress(
      dense
        ? "자막 확인 및 주요 화면 캡처를 진행하는 중입니다."
        : "판서·자막 확인을 위해 주요 화면을 캡처하는 중입니다.",
    );
    const captured = await captureFramesInBackgroundTab(videoId, {
      duration: metadata.duration,
      dense,
      maxFrames: dense ? 16 : 8,
      retryCaptions: captionData.captions.length === 0,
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
    throw new Error(warnings[0] || "이 영상에서 자막이나 화면 글자를 추출하지 못했습니다.");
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
