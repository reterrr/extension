import { sourceFileTypeFromUrl } from "../sources/remoteFile";
import {
  evidenceOwners,
  evidenceUrl,
  finishPortableEvidence,
  isRecord,
  parseProvenance,
  sourceIdentity,
} from "./provenance.js";

const maxCitations = 5000;

export function prepareAiImport(input: unknown) {
  if (!isRecord(input) || input.version !== 1 || !Array.isArray(input.objects))
    throw new Error("AI Import requires version 1 and an objects array.");
  if (input.sources !== undefined && !Array.isArray(input.sources))
    throw new Error("AI Import sources must be an array.");

  const document = {
    version: 1,
    offset_unit: "unicode_codepoint",
    objects: structuredClone(input.objects),
    sources: structuredClone(input.sources ?? []) as Record<string, unknown>[],
  };
  const declared = new Map<string, Record<string, unknown>>();
  for (const source of document.sources) {
    if (
      !isRecord(source) ||
      typeof source.key !== "string" ||
      !source.key ||
      declared.has(source.key)
    )
      throw new Error("Each declared AI Import source must have a unique key.");
    if (source.url !== undefined) source.url = evidenceUrl(source.url);
    source.type ??= sourceType(source.url);
    // This is the existing portable attachment record for an uncaptured file.
    source.snapshot ??= { text: "" };
    declared.set(source.key, source);
  }

  function registerUrl(raw: unknown, type: unknown) {
    const url = evidenceUrl(raw);
    const existing = document.sources.find(
      (source) => source.url === url && source.type === type,
    );
    if (existing) return existing.key;
    let key = `source:${type}:${url}`;
    const base = key;
    for (let suffix = 2; declared.has(key); suffix++) key = base + ":" + suffix;
    const source = { key, url, type, snapshot: { text: "" } };
    document.sources.push(source);
    declared.set(key, source);
    return key;
  }

  for (const object of document.objects) {
    for (const file of Array.isArray(object?.files) ? object.files : []) {
      if (!isRecord(file)) continue;
      if (file.url !== undefined) {
        if (file.without_template || file.source !== undefined)
          throw new Error(
            "A direct file URL requires a physical attachment and replaces the source key.",
          );
        file.source = registerUrl(
          file.url,
          file.file_type ?? sourceType(file.url),
        );
      }
      if (file.source_page_url !== undefined) {
        if (file.source_page !== undefined)
          throw new Error("Provide only one attachment source page.");
        file.source_page = registerUrl(file.source_page_url, "HTML");
      }
    }
  }

  let count = 0;
  for (const owner of evidenceOwners(document)) {
    if (owner.evidence === undefined) continue;
    if (!isRecord(owner.evidence))
      throw new Error("AI Import evidence must be a field map.");
    const entriesByField: Record<string, unknown[]> = Object.create(null);
    for (const [field, entries] of Object.entries(owner.evidence)) {
      if (!Array.isArray(entries))
        throw new Error(`Evidence for ${field} must be an array.`);
      entriesByField[field] = entries.map((entry) => {
        if (++count > maxCitations)
          throw new Error("AI Import contains too many citations.");
        if (!isRecord(entry)) throw new Error(`Invalid evidence for ${field}.`);
        const source =
          typeof entry.source === "string"
            ? declared.get(entry.source)
            : undefined;
        if (entry.source !== undefined && !source)
          throw new Error(`Unknown evidence source ${entry.source}.`);
        const url = entry.url ?? source?.url;
        if (source?.url && sourceIdentity(url) !== sourceIdentity(source.url))
          throw new Error(
            "Evidence source key and URL identify different documents.",
          );
        const quote = entry.quote ?? entry.raw_value;
        const provenance = parseProvenance(
          {
            ...entry,
            url,
            quote,
            claimed_value: entry.claimed_value ?? entry.normalized_value,
          },
          quote === undefined ? "reference_only" : "unavailable",
        );
        return {
          kind: "source_reference",
          ...provenance,
          ...(source ? { source: source.key } : {}),
        };
      });
    }
    owner.evidence = entriesByField;
  }
  return finishPortableEvidence(document);
}

export function sourceType(url: unknown) {
  return typeof url === "string"
    ? (sourceFileTypeFromUrl(url) ?? "HTML")
    : "HTML";
}
