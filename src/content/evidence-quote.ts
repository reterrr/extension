import type { SelectionQuote } from "../shared/types/extraction";

/** Find the exact live occurrence, using context only to resolve duplicates. */
export function uniqueEvidenceStart(
  text: string,
  { exact, prefix, suffix }: SelectionQuote,
): number | undefined {
  if (!exact) return undefined;
  const first = text.indexOf(exact);
  if (first < 0) return undefined;
  const second = text.indexOf(exact, first + 1);
  if (second < 0) return first;
  if (!prefix && !suffix) return undefined;

  let match: number | undefined;
  for (let index = first; index >= 0; index = text.indexOf(exact, index + 1)) {
    const end = index + exact.length;
    const before = text
      .slice(Math.max(0, index - prefix.length - 1), index)
      .trimEnd();
    const after = text.slice(end, end + suffix.length + 1).trimStart();
    if (
      (prefix && !before.endsWith(prefix)) ||
      (suffix && !after.startsWith(suffix))
    )
      continue;
    if (match !== undefined) return undefined;
    match = index;
  }
  return match;
}
