const DEFAULT_SITE = "http://localhost:3000";
const SITE = DEFAULT_SITE;

function normalizeSite(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

async function getSite() {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return DEFAULT_SITE;
  const { siteUrl } = await chrome.storage.local.get("siteUrl");
  return normalizeSite(siteUrl) ?? DEFAULT_SITE;
}

function resultUrl(id, site = DEFAULT_SITE) {
  const origin = normalizeSite(site) ?? DEFAULT_SITE;
  return origin + "/result?analysis=" + encodeURIComponent(id);
}

if (typeof module !== "undefined") {
  module.exports = { DEFAULT_SITE, SITE, normalizeSite, getSite, resultUrl };
}
