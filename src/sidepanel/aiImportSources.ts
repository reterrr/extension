import {
  evidenceUrl,
  maximumImportSourceText,
  sourceIdentity,
} from "../shared/import/provenance.js";
import { sourceType } from "../shared/import/aiInput";
import type {
  ImportedSource,
  ImportedSourceSnapshot,
} from "../shared/types/legacy-storage";

const maximumPdfBytes = 10 * 1024 * 1024;

export function eligibleSourceUrl(value: string): boolean {
  const host = new URL(evidenceUrl(value)).hostname
    .toLowerCase()
    .replace(/\.$/, "");
  return (
    host.includes(".") &&
    !/^[\d.]+$/.test(host) &&
    !host.startsWith("[") &&
    !/\.(?:localhost|local|internal|lan|home|corp|localdomain|onion|arpa)$/.test(
      host,
    )
  );
}

async function downloadOpenPdf(url: string): Promise<Uint8Array | null> {
  const response = await fetch(url, {
    credentials: "include",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(12000),
  });
  const reader = response.body?.getReader();
  if (!reader) return null;
  try {
    if (
      !response.ok ||
      Number(response.headers.get("content-length")) > maximumPdfBytes
    )
      return null;
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maximumPdfBytes) return null;
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder().decode(bytes.subarray(0, 5)) === "%PDF-"
      ? bytes
      : null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Capture content from a matching Firefox tab in the current window. */
export function createBrowserSourceReader() {
  let tabs: Promise<browser.tabs.Tab[]> | undefined;
  return async (
    url: string,
    type = sourceType(url),
  ): Promise<ImportedSource | null> => {
    if (!eligibleSourceUrl(url)) return null;
    const key = sourceIdentity(url);
    tabs ??= browser.tabs.query({ currentWindow: true });
    const matched = (await tabs).filter(
      (tab) =>
        tab.id !== undefined &&
        tab.status === "complete" &&
        sourceIdentity(tab.url) === key,
    );
    const tab =
      matched.find((entry) => entry.active) ??
      (matched.length === 1 ? matched[0] : undefined);
    if (!tab?.url || tab.id === undefined || !eligibleSourceUrl(tab.url))
      return null;

    let snapshot: ImportedSourceSnapshot;
    if (type === "PDF") {
      // Reuse the normal Firefox cookie context for an already open PDF.
      if (
        tab.incognito ||
        (tab.cookieStoreId && tab.cookieStoreId !== "firefox-default")
      )
        return null;
      const bytes = await downloadOpenPdf(key);
      if (!bytes) return null;
      const { capturePdfText } = await import("../shared/pdf/sourceText");
      const captured = await capturePdfText(bytes, maximumImportSourceText);
      if (!captured) return null;
      snapshot = captured;
    } else if (type === "HTML") {
      const target = { tabId: tab.id };
      const request = { type: "BURBOT_CAPTURE_IMPORT_SOURCE", url: tab.url };
      const text: unknown = await browser.tabs
        .sendMessage(tab.id, request)
        .catch(async () => {
          await browser.scripting.executeScript({
            target,
            files: ["evidence-locator.js"],
          });
          return browser.tabs.sendMessage(target.tabId, request);
        });
      if (
        typeof text !== "string" ||
        !text.trim() ||
        text.length > maximumImportSourceText
      )
        return null;
      snapshot = { text, parserVersion: "firefox-innerText-v1" };
    } else return null;

    const observed = await browser.tabs.get(tab.id);
    if (sourceIdentity(observed.url) !== key || observed.status !== "complete")
      return null;
    const capturedAt = new Date().toISOString();
    const hashInput = new TextEncoder().encode(
      JSON.stringify([snapshot.text, snapshot.pages ?? null]),
    );
    const contentHash = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", hashInput)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    return {
      id: crypto.randomUUID(),
      importKey: `source:${type}:${contentHash}`,
      type,
      url: observed.url,
      importedAt: capturedAt,
      snapshot: { ...snapshot, capturedAt, contentHash },
    };
  };
}
