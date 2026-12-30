const YOUTUBE_HOSTS = new Set(["youtu.be", "youtube.com", "www.youtube.com", "m.youtube.com"]);
const VIDEO_ID_RE = /^[\w-]{11}$/;

function youtubeVideoId(address) {
  if (!address) return null;
  let url;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !YOUTUBE_HOSTS.has(url.hostname)) return null;

  let id = null;
  if (url.hostname === "youtu.be") {
    id = url.pathname.replace(/^\/+/, "").split("/")[0] || null;
  } else if (url.pathname === "/watch") {
    id = url.searchParams.get("v");
  } else {
    const parts = url.pathname.replace(/^\/+/, "").split("/");
    if (parts.length >= 2 && ["shorts", "live", "embed"].includes(parts[0])) {
      id = parts[1];
    }
  }
  return id && VIDEO_ID_RE.test(id) ? id : null;
}

function canonicalVideoUrl(videoId) {
  return "https://www.youtube.com/watch?v=" + videoId;
}

if (typeof module !== "undefined") {
  module.exports = { youtubeVideoId, canonicalVideoUrl };
}
