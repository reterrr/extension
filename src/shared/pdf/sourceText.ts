import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import { canonicalTextFromItems } from "./pageText";
import type { ImportedSourceSnapshot } from "../types/legacy-storage";

export async function capturePdfText(
  bytes: Uint8Array,
  limit: number,
): Promise<ImportedSourceSnapshot | null> {
  GlobalWorkerOptions.workerSrc = browser.runtime.getURL("pdf.worker.mjs");
  const task = getDocument({ data: bytes, stopAtErrors: true });
  const timer = setTimeout(() => {
    void task.destroy().catch(() => undefined);
  }, 12000);
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 200) return null;
    const pages = [];
    let text = "";
    let offset = 0;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const pageText = canonicalTextFromItems(content.items);
      const end = offset + Array.from(pageText).length;
      pages.push({ page: pageNumber, start: offset, end });
      text += pageText + "\n";
      if (text.length > limit) return null;
      offset = end + 1;
      page.cleanup();
    }
    return text.trim()
      ? { text, pages, parserVersion: "burbot-pdf-text-v1" }
      : null;
  } finally {
    clearTimeout(timer);
    await task.destroy().catch(() => undefined);
  }
}
