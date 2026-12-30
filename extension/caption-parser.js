// 유튜브 플레이어 응답과 json3/XML 자막을 백엔드 Segment 형식으로 변환한다.

const CAPTION_MIN_CHARS = 60;
const MAX_SEGMENT_CHARS = 2000;
const MAX_CLIENT_CAPTIONS = 2000;

function formatTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** 문자열 따옴표와 이스케이프를 고려해 marker 뒤의 첫 JSON 객체({...})를 꺼낸다. */
function extractJsonObject(source, marker) {
  const markerIndex = source.indexOf(marker);
  if (markerIndex === -1) return null;
  const start = source.indexOf("{", markerIndex + marker.length);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function extractPlayerResponse(html) {
  if (typeof html !== "string" || !html) return null;
  const markers = [
    "var ytInitialPlayerResponse =",
    "window[\"ytInitialPlayerResponse\"] =",
    "ytInitialPlayerResponse =",
  ];
  for (const marker of markers) {
    const parsed = extractJsonObject(html, marker);
    if (parsed && typeof parsed === "object") return parsed;
  }
  return null;
}

function extractVideoMetadata(playerResponse) {
  const details = playerResponse?.videoDetails ?? {};
  const duration = Math.max(0, Math.floor(Number(details.lengthSeconds) || 0));
  const isLive = Boolean(details.isLive || (details.isLiveContent && duration === 0));
  return {
    title: typeof details.title === "string" ? details.title.trim() : "",
    duration,
    isLive,
  };
}

function isKoreanLanguage(lang) {
  return typeof lang === "string" && (lang === "ko" || lang.startsWith("ko-"));
}

/** 수동 한국어 자막을 우선하고, 없으면 자동 생성 한국어 자막(asr)을 고른다. */
function selectCaptionTrack(playerResponse) {
  const tracks = playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!Array.isArray(tracks) || tracks.length === 0) return null;

  const manual = tracks.find((t) => t?.baseUrl && t.kind !== "asr" && isKoreanLanguage(t.languageCode));
  if (manual) return { track: manual, kind: "manual" };

  const auto = tracks.find((t) => t?.baseUrl && t.kind === "asr" && isKoreanLanguage(t.languageCode));
  if (auto) return { track: auto, kind: "auto" };

  return null;
}

function captionJson3Url(baseUrl) {
  const url = new URL(baseUrl);
  url.searchParams.set("fmt", "json3");
  return url.toString();
}

function groupCaptionLines(lines) {
  const segments = [];
  let start = 0;
  let buffer = "";

  const flush = () => {
    if (!buffer) return;
    let remaining = buffer;
    while (remaining.length > 0 && segments.length < MAX_CLIENT_CAPTIONS) {
      segments.push({
        time: formatTime(start),
        text: remaining.slice(0, MAX_SEGMENT_CHARS),
        source: "caption",
      });
      remaining = remaining.slice(MAX_SEGMENT_CHARS).trim();
    }
    buffer = "";
  };

  for (const { startSeconds, text } of lines) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) continue;
    if (!buffer) start = startSeconds;
    const joined = buffer ? `${buffer} ${clean}` : clean;
    if (joined.length > MAX_SEGMENT_CHARS) {
      flush();
      start = startSeconds;
      buffer = clean;
    } else {
      buffer = joined;
    }
    if (buffer.length >= CAPTION_MIN_CHARS) {
      flush();
    }
    if (segments.length >= MAX_CLIENT_CAPTIONS) break;
  }
  flush();
  return segments;
}

function parseJson3(raw) {
  let payload = raw;
  if (typeof raw === "string") {
    try {
      payload = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!payload || !Array.isArray(payload.events)) return [];

  const lines = [];
  for (const event of payload.events) {
    if (!event || event.aAppend || !Array.isArray(event.segs)) continue;
    const joined = event.segs
      .map((seg) => (typeof seg?.utf8 === "string" ? seg.utf8 : ""))
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (joined) {
      lines.push({ startSeconds: (Number(event.tStartMs) || 0) / 1000, text: joined });
    }
  }
  return groupCaptionLines(lines);
}

function decodeXmlEntities(text) {
  return String(text || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function parseTimedTextXml(xml) {
  if (typeof xml !== "string" || !xml) return [];
  const lines = [];

  // srv1 (<text start="1.2" dur="3.4">...) 형식
  const textRegex = /<text\b[^>]*\bstart="([^"]+)"[^>]*>([\s\S]*?)<\/text>/g;
  for (const match of xml.matchAll(textRegex)) {
    const startSeconds = Number(match[1]) || 0;
    const text = decodeXmlEntities(match[2].replace(/<[^>]+>/g, " "));
    if (text.trim()) lines.push({ startSeconds, text });
  }
  if (lines.length > 0) return groupCaptionLines(lines);

  // srv3 (<p t="1200" d="3400">...) 형식
  const pRegex = /<p\b[^>]*\bt="([^"]+)"[^>]*>([\s\S]*?)<\/p>/g;
  for (const match of xml.matchAll(pRegex)) {
    const startSeconds = (Number(match[1]) || 0) / 1000;
    const text = decodeXmlEntities(match[2].replace(/<[^>]+>/g, " "));
    if (text.trim()) lines.push({ startSeconds, text });
  }
  return groupCaptionLines(lines);
}

if (typeof module !== "undefined") {
  module.exports = {
    CAPTION_MIN_CHARS,
    formatTime,
    extractJsonObject,
    extractPlayerResponse,
    extractVideoMetadata,
    selectCaptionTrack,
    captionJson3Url,
    parseJson3,
    parseTimedTextXml,
  };
}
