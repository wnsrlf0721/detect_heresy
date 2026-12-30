// Chrome 확장 프로그램(extension/bridge.js)과 window.postMessage 로 통신한다.

import type { ClientExtraction } from "@/lib/api";

const WEB_CHANNEL = "detect-heresy-web";
const EXT_CHANNEL = "detect-heresy-extension";

export type ExtensionStatus = "checking" | "connected" | "unavailable";

function makeRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function hasExtensionBridge(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.dataset.detectHeresyExtension === "ready";
}

export function pingExtension(timeoutMs = 800): Promise<string | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const requestId = makeRequestId();
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.channel !== EXT_CHANNEL || data.requestId !== requestId || data.type !== "pong") return;
      cleanup();
      resolve(data.ok ? (data.version ?? "unknown") : null);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(null);
    }, timeoutMs);

    window.addEventListener("message", onMessage);
    window.postMessage(
      { channel: WEB_CHANNEL, type: "ping", requestId },
      window.location.origin,
    );
  });
}

export function extractVideoWithExtension(
  url: string,
  videoId: string,
  onProgress?: (line: string) => void,
  timeoutMs = 60_000,
): Promise<ClientExtraction> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("브라우저 환경에서만 확장 프로그램을 사용할 수 있습니다."));
  }
  return new Promise((resolve, reject) => {
    const requestId = makeRequestId();
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.channel !== EXT_CHANNEL || data.requestId !== requestId) return;
      if (data.type === "extract-progress" && typeof data.message === "string") {
        onProgress?.(data.message);
        return;
      }
      if (data.type === "extract-result") {
        cleanup();
        if (data.ok && data.extracted) {
          resolve(data.extracted as ClientExtraction);
        } else {
          reject(new Error(data.error || "확장 프로그램에서 영상을 추출하지 못했습니다."));
        }
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("확장 프로그램 응답 시간이 지났습니다. 확장 프로그램이 켜져 있는지 확인해 주세요."));
    }, timeoutMs);

    window.addEventListener("message", onMessage);
    window.postMessage(
      { channel: WEB_CHANNEL, type: "extract-video", requestId, url, videoId },
      window.location.origin,
    );
  });
}
