import { normalizePdfPageText } from "./textSelector";

type TextItemLike = { str?: string; hasEOL?: boolean };

export function canonicalTextFromItems(items: unknown[]): string {
  let text = "";
  for (const raw of items) {
    const item = raw as TextItemLike;
    if (typeof item.str !== "string" || !item.str) continue;

    if (
      text &&
      !text.endsWith("\n") &&
      !text.endsWith(" ") &&
      !/^[,.;:!?%)\]}]/.test(item.str)
    ) {
      text += " ";
    }
    text += item.str;
    if (item.hasEOL) text += "\n";
  }
  return normalizePdfPageText(text);
}
