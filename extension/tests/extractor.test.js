const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { youtubeVideoId, canonicalVideoUrl } = require("../youtube.js");
const { normalizeSite, resultUrl } = require("../site.js");
const {
  formatTime,
  extractPlayerResponse,
  extractInitialData,
  extractInnertubeConfig,
  findTranscriptParams,
  parseTranscriptApiResponse,
  extractVideoMetadata,
  selectCaptionTrack,
  captionJson3Url,
  parseJson3,
  parseTimedTextXml,
} = require("../caption-parser.js");
const { computeFrameDiff, isMostlyBlank, buildSampleTimes } = require("../frame-capture.js");

test("manifest.json is valid MV3 JSON with bridge and extractor scripts", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes("tabs"));
  assert.ok(manifest.permissions.includes("scripting"));
  assert.ok(manifest.host_permissions.includes("https://www.youtube.com/*"));
  assert.equal(manifest.content_scripts.length, 2);
});

test("youtubeVideoId parses watch, shorts, youtu.be, live, embed and rejects invalid URLs", () => {
  assert.equal(youtubeVideoId("https://www.youtube.com/watch?v=UeXJQ7cA7lo&t=12s"), "UeXJQ7cA7lo");
  assert.equal(youtubeVideoId("https://m.youtube.com/watch?v=UeXJQ7cA7lo"), "UeXJQ7cA7lo");
  assert.equal(youtubeVideoId("https://youtu.be/UeXJQ7cA7lo?si=abc"), "UeXJQ7cA7lo");
  assert.equal(youtubeVideoId("https://www.youtube.com/shorts/UeXJQ7cA7lo"), "UeXJQ7cA7lo");
  assert.equal(youtubeVideoId("https://www.youtube.com/live/UeXJQ7cA7lo"), "UeXJQ7cA7lo");
  assert.equal(youtubeVideoId("https://www.youtube.com/embed/UeXJQ7cA7lo"), "UeXJQ7cA7lo");
  assert.equal(youtubeVideoId("http://youtu.be/UeXJQ7cA7lo"), null);
  assert.equal(youtubeVideoId("https://example.com/watch?v=UeXJQ7cA7lo"), null);
  assert.equal(youtubeVideoId("https://www.youtube.com/@channel"), null);
  assert.equal(canonicalVideoUrl("UeXJQ7cA7lo"), "https://www.youtube.com/watch?v=UeXJQ7cA7lo");
});

test("site helpers normalize origins and build result links", () => {
  assert.equal(normalizeSite("https://detect-heresy.onrender.com/path"), "https://detect-heresy.onrender.com");
  assert.equal(normalizeSite("http://localhost:3000/"), "http://localhost:3000");
  assert.equal(normalizeSite("javascript:alert(1)"), null);
  assert.equal(
    resultUrl("abc-123", "https://detect-heresy.onrender.com/"),
    "https://detect-heresy.onrender.com/result?analysis=abc-123",
  );
});

test("extractPlayerResponse parses nested JSON with escaped quotes and braces in strings", () => {
  const html = `
    <html><script>
      var ytInitialPlayerResponse = {"videoDetails":{"videoId":"AAAAAAAAAAA","title":"{설교} \\"보혜사\\" 강의","lengthSeconds":"245","isLive":false},"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=AAAAAAAAAAA&lang=ko","languageCode":"ko","kind":"asr"}]}}};
      var other = 123;
    </script></html>
  `;
  const parsed = extractPlayerResponse(html);
  assert.ok(parsed);
  assert.deepEqual(extractVideoMetadata(parsed), {
    title: '{설교} "보혜사" 강의',
    duration: 245,
    isLive: false,
  });
});

test("selectCaptionTrack prefers manual Korean over automatic Korean", () => {
  const withBoth = {
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          { baseUrl: "https://example.com/en", languageCode: "en" },
          { baseUrl: "https://example.com/ko-asr", languageCode: "ko", kind: "asr" },
          { baseUrl: "https://example.com/ko-manual", languageCode: "ko-KR" },
        ],
      },
    },
  };
  assert.deepEqual(selectCaptionTrack(withBoth), {
    track: { baseUrl: "https://example.com/ko-manual", languageCode: "ko-KR" },
    kind: "manual",
  });

  const autoOnly = {
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [{ baseUrl: "https://example.com/ko-asr", languageCode: "ko", kind: "asr" }],
      },
    },
  };
  assert.deepEqual(selectCaptionTrack(autoOnly), {
    track: { baseUrl: "https://example.com/ko-asr", languageCode: "ko", kind: "asr" },
    kind: "auto",
  });
  assert.equal(
    captionJson3Url("https://www.youtube.com/api/timedtext?v=AAAAAAAAAAA&lang=ko"),
    "https://www.youtube.com/api/timedtext?v=AAAAAAAAAAA&lang=ko&fmt=json3",
  );
});

test("parseJson3 merges fragments and skips aAppend events identically to backend", () => {
  const raw = JSON.stringify({
    events: [
      { tStartMs: 1000, segs: [{ utf8: "성경의" }, { utf8: " 비유는" }] },
      { tStartMs: 2000, aAppend: 1, segs: [{ utf8: "\n" }] },
      { tStartMs: 3000, segs: [{ utf8: "가".repeat(60) }] },
      { tStartMs: 65000, segs: [{ utf8: "마지막 줄" }] },
      { tStartMs: 70000 },
    ],
  });
  assert.deepEqual(parseJson3(raw), [
    { time: "00:01", text: "성경의 비유는 " + "가".repeat(60), source: "caption" },
    { time: "01:05", text: "마지막 줄", source: "caption" },
  ]);
  assert.equal(formatTime(3735), "1:02:15");
});

test("parseTimedTextXml parses srv1 and srv3 XML fallbacks with HTML entities", () => {
  const srv1 = `<transcript><text start="5.2" dur="2.0">보혜사 &amp; 성령님</text><text start="9.5" dur="3.0">${"나".repeat(60)}</text></transcript>`;
  const parsed = parseTimedTextXml(srv1);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].time, "00:05");
  assert.equal(parsed[0].text, "보혜사 & 성령님 " + "나".repeat(60));
  assert.equal(parsed[0].source, "caption");

  const srv3 = `<timedtext><body><p t="12000" d="2000"><s>요한복음 &#39;14장&#39;</s></p></body></timedtext>`;
  assert.deepEqual(parseTimedTextXml(srv3), [{ time: "00:12", text: "요한복음 '14장'", source: "caption" }]);
});

test("frame capture helpers compute diff, blank frames, and sample timestamps", () => {
  const a = new Uint8Array([10, 20, 30, 40]);
  const b = new Uint8Array([11, 21, 31, 41]);
  const c = new Uint8Array([50, 60, 70, 80]);
  assert.equal(computeFrameDiff(a, b), 1);
  assert.equal(computeFrameDiff(a, c), 40);

  assert.equal(isMostlyBlank(new Uint8Array([0, 0, 1, 2])), true);
  assert.equal(isMostlyBlank(new Uint8Array([10, 200, 15, 220])), false);

  const shortDense = buildSampleTimes(45, { dense: true, maxFrames: 20 });
  assert.ok(shortDense.length >= 8 && shortDense.length <= 20);
  assert.ok(shortDense.every((t, i) => t > 0 && t < 45 && (i === 0 || t > shortDense[i - 1])));

  const longLight = buildSampleTimes(1200, { dense: false, maxFrames: 12 });
  assert.ok(longLight.length <= 12 && longLight.length >= 8);
});

test("bridge.js ignores unrelated sites without detect-heresy-app meta tag", () => {
  const vm = require("node:vm");
  const code = fs.readFileSync(path.join(__dirname, "..", "bridge.js"), "utf8");
  let listeners = 0;
  const dataset = {};
  const sandbox = {
    document: {
      querySelector: () => null,
      documentElement: { dataset },
    },
    window: {
      location: { origin: "https://other.onrender.com" },
      addEventListener: () => {
        listeners += 1;
      },
      dispatchEvent: () => {},
      postMessage: () => {},
    },
    CustomEvent: class CustomEvent {
      constructor(name) {
        this.name = name;
      }
    },
    chrome: {
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async () => ({ ok: true }),
      },
    },
  };
  vm.runInNewContext(code, sandbox);
  assert.equal(dataset.detectHeresyExtension, undefined);
  assert.equal(listeners, 0);
});

test("bridge.js activates on Detect Heresy app, handles ping and extract-video with progress relay", async () => {
  const vm = require("node:vm");
  const code = fs.readFileSync(path.join(__dirname, "..", "bridge.js"), "utf8");
  const dataset = {};
  const posted = [];
  let onWindowMessage = null;
  let onRuntimeMessage = null;
  let readyDispatched = false;

  const win = {
    location: { origin: "http://localhost:3000" },
    addEventListener: (type, fn) => {
      if (type === "message") onWindowMessage = fn;
    },
    dispatchEvent: (event) => {
      if (event.name === "detect-heresy-extension-ready") readyDispatched = true;
    },
    postMessage: (data, origin) => posted.push({ data, origin }),
  };

  const sandbox = {
    document: {
      querySelector: (selector) => (selector === 'meta[name="detect-heresy-app"]' ? { content: "1" } : null),
      documentElement: { dataset },
    },
    window: win,
    CustomEvent: class CustomEvent {
      constructor(name) {
        this.name = name;
      }
    },
    chrome: {
      runtime: {
        onMessage: {
          addListener: (fn) => {
            onRuntimeMessage = fn;
          },
        },
        sendMessage: async (msg) => {
          if (msg.type === "ping") return { ok: true, version: "0.2.0" };
          if (msg.type === "web-extract-video") {
            onRuntimeMessage({ type: "web-extract-progress", requestId: msg.requestId, message: "자막 추출 중" });
            return {
              ok: true,
              extracted: {
                title: "강의",
                duration: 60,
                caption_kind: "auto",
                captions: [{ time: "00:01", text: "발언", source: "caption" }],
                frames: [],
                warnings: [],
              },
            };
          }
          return { ok: false };
        },
      },
    },
  };

  vm.runInNewContext(code, sandbox);
  assert.equal(dataset.detectHeresyExtension, "ready");
  assert.equal(readyDispatched, true);

  onWindowMessage({ source: win, data: { channel: "detect-heresy-web", type: "ping", requestId: "req-1" } });
  onWindowMessage({
    source: win,
    data: {
      channel: "detect-heresy-web",
      type: "extract-video",
      requestId: "req-2",
      url: "https://youtu.be/AAAAAAAAAAA",
      videoId: "AAAAAAAAAAA",
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.ok(posted.every((p) => p.origin === "http://localhost:3000"));
  assert.deepEqual(
    { ...posted.find((p) => p.data.requestId === "req-1").data },
    { channel: "detect-heresy-extension", type: "pong", requestId: "req-1", ok: true, version: "0.2.0" },
  );
  assert.deepEqual(
    { ...posted.find((p) => p.data.type === "extract-progress").data },
    { channel: "detect-heresy-extension", type: "extract-progress", requestId: "req-2", message: "자막 추출 중" },
  );
  const resultMsg = posted.find((p) => p.data.type === "extract-result").data;
  assert.equal(resultMsg.ok, true);
  assert.equal(resultMsg.extracted.caption_kind, "auto");
  assert.equal(resultMsg.extracted.captions.length, 1);
});

test("captureSampledFrames captures frames without calling requestAnimationFrame (inactive tab safe)", async () => {
  const vm = require("node:vm");
  const parserCode = fs.readFileSync(path.join(__dirname, "..", "caption-parser.js"), "utf8");
  const captureCode = fs.readFileSync(path.join(__dirname, "..", "frame-capture.js"), "utf8");

  let drawCount = 0;
  let playCalled = false;
  let pauseCalled = false;
  let currentTime = 2;
  const listeners = new Map();

  const video = {
    readyState: 4,
    videoWidth: 1280,
    videoHeight: 720,
    duration: 120,
    muted: false,
    get currentTime() {
      return currentTime;
    },
    set currentTime(val) {
      currentTime = val;
      const fns = listeners.get("seeked") ?? [];
      listeners.delete("seeked");
      queueMicrotask(() => fns.forEach((fn) => fn()));
    },
    play: () => {
      playCalled = true;
      return Promise.resolve();
    },
    pause: () => {
      pauseCalled = true;
    },
    closest: () => null,
    addEventListener: (event, fn) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    removeEventListener: (event, fn) => {
      const list = listeners.get(event) ?? [];
      listeners.set(event, list.filter((f) => f !== fn));
    },
  };

  const sandbox = {
    Uint8Array,
    Math,
    Number,
    Date,
    Promise,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => {
      throw new Error("requestAnimationFrame must not be called in inactive background tabs");
    },
    document: {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: () => {
            drawCount += 1;
          },
          getImageData: (_x, _y, w, h) => {
            const data = new Uint8ClampedArray(w * h * 4);
            // 매 시크 시각마다 픽셀 패턴을 다르게 만들어 중복 제거를 통과시킨다.
            for (let i = 0; i < data.length; i += 4) {
              const v = ((i / 4) % 2 === 0 ? 20 : 200) + (Math.floor(currentTime) % 40);
              data[i] = v;
              data[i + 1] = v;
              data[i + 2] = v;
              data[i + 3] = 255;
            }
            return { data };
          },
        }),
        toDataURL: () => "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      }),
    },
  };

  vm.runInNewContext(parserCode + "\n" + captureCode, sandbox);
  const result = await sandbox.captureSampledFrames(video, { duration: 120, dense: false, maxFrames: 4, timeoutMs: 5000 });
  assert.equal(playCalled, true);
  assert.equal(pauseCalled, true);
  assert.equal(result.warnings.length, 0);
  assert.ok(result.frames.length >= 2 && result.frames.length <= 4);
  assert.ok(drawCount >= 4);
  assert.equal(result.frames[0].time, "00:02");
});

test("extractInitialData, extractInnertubeConfig, findTranscriptParams, and parseTranscriptApiResponse work end-to-end", () => {
  const html = `
    <script>
      ytcfg.set({"INNERTUBE_API_KEY":"AIzaTestKey","INNERTUBE_CONTEXT":{"client":{"clientName":"WEB","clientVersion":"2.20261201"}}});
      var ytInitialData = {"engagementPanels":[{"engagementPanelSectionListRenderer":{"targetId":"engagement-panel-searchable-transcript","content":{"continuationItemRenderer":{"continuationEndpoint":{"getTranscriptEndpoint":{"params":"CgtaWVgxMjM="}}}}}}]};
    </script>
  `;
  const cfg = extractInnertubeConfig(html);
  assert.equal(cfg.apiKey, "AIzaTestKey");
  assert.equal(cfg.context.client.clientName, "WEB");

  const initialData = extractInitialData(html);
  assert.equal(findTranscriptParams(initialData), "CgtaWVgxMjM=");

  const apiResponse = {
    actions: [
      {
        updateEngagementPanelAction: {
          content: {
            transcriptRenderer: {
              content: {
                transcriptSearchPanelRenderer: {
                  body: {
                    transcriptSegmentListRenderer: {
                      initialSegments: [
                        {
                          transcriptSegmentRenderer: {
                            startMs: "4000",
                            snippet: { runs: [{ text: "오늘의 말씀은 욕심에 대한 성경의 가르침입니다." }] },
                          },
                        },
                        {
                          transcriptSegmentRenderer: {
                            startMs: "12000",
                            snippet: { runs: [{ text: "가".repeat(60) }] },
                          },
                        },
                        {
                          transcriptSegmentRenderer: {
                            startTimeText: { simpleText: "2:05" },
                            snippet: { simpleText: "마지막 정리 문장입니다." },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
    ],
  };

  assert.deepEqual(parseTranscriptApiResponse(apiResponse), [
    { time: "00:04", text: "오늘의 말씀은 욕심에 대한 성경의 가르침입니다. " + "가".repeat(60), source: "caption" },
    { time: "02:05", text: "마지막 정리 문장입니다.", source: "caption" },
  ]);
});
