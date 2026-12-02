import {
  evidenceTargetValue,
  evidenceValueStatus,
  type EvidenceTarget,
} from "./evidenceTargets";
import {
  hasTextEvidence,
  mergeProofs,
  sourceIdentity,
  sourceSignature,
} from "./provenance.js";
import type {
  ImportedEvidence,
  ImportedSource,
  ImportedSourceReference,
  ImportedTextEvidence,
  ImportProvenance,
  LegacyStorageState,
  LegacyStoredObject,
} from "../types/legacy-storage";

type SourceReader = (
  url: string,
  type?: ImportedSource["type"],
) => Promise<ImportedSource | null>;
type Range = { start: number; end: number; page?: number };

export interface EvidenceLocation {
  objectId: string;
  field: string;
  target?: EvidenceTarget;
  index?: number;
  id?: string;
}

type EvidenceMatch =
  { status: "resolved"; range: Range } | { status: "ambiguous" | "not_found" };

function offsets(text: string) {
  const result = new Uint32Array(text.length + 1);
  let index = 0;
  let points = 0;
  for (const character of text) {
    index += character.length;
    result[index] = ++points;
  }
  return result;
}

function sectionBoundaries(
  text: string,
  section: string,
): Array<[number, number]> {
  const headings = [
    ...text.matchAll(
      /^[ \t]*(?:§\s*\d+[a-z]?|(?:rozdział|sekcja|chapter|section|article)\s+(?:[ivxlcdm]+|\d+))\b[^\n]*$/gimu,
    ),
  ];
  return headings.flatMap((heading, index) => {
    const title = heading[0].trim();
    const matches =
      title === section ||
      (title.startsWith(section) &&
        /^[\s.:–-]/.test(title.slice(section.length)));
    return matches
      ? [[heading.index, headings[index + 1]?.index ?? text.length]]
      : [];
  });
}

export function locateEvidenceQuote(
  source: ImportedSource,
  citation: ImportProvenance,
  codePoints: Uint32Array = offsets(source.snapshot.text),
): EvidenceMatch {
  const text = source.snapshot.text;
  const quote = citation.quote;
  if (!quote || /[\uD800-\uDFFF]/u.test(quote)) return { status: "not_found" };

  const pages = source.snapshot.pages;
  const sections = citation.section
    ? sectionBoundaries(text, citation.section.trim())
    : undefined;
  const matches: Range[] = [];
  for (
    let index = text.indexOf(quote);
    index !== -1;
    index = text.indexOf(quote, index + 1)
  ) {
    const endIndex = index + quote.length;
    const start = codePoints[index];
    const end = codePoints[endIndex];
    if (
      citation.char_start !== undefined &&
      (start !== citation.char_start || end !== citation.char_end)
    )
      continue;
    if (sections && !sections.some(([a, b]) => index >= a && endIndex <= b))
      continue;
    const page = pages?.find(
      (range) => start >= range.start && end <= range.end,
    );
    if (
      pages?.length &&
      citation.page !== undefined &&
      page?.page !== citation.page
    )
      continue;
    if (
      citation.prefix &&
      !text
        .slice(Math.max(0, index - citation.prefix.length - 200), index)
        .trimEnd()
        .endsWith(citation.prefix.trimEnd())
    )
      continue;
    if (
      citation.suffix &&
      !text
        .slice(endIndex, endIndex + citation.suffix.length + 200)
        .trimStart()
        .startsWith(citation.suffix.trimStart())
    )
      continue;
    matches.push({ start, end, ...(page ? { page: page.page } : {}) });
    if (matches.length > 1) return { status: "ambiguous" };
  }
  return matches.length
    ? { status: "resolved", range: matches[0] }
    : { status: "not_found" };
}

function addSource(
  state: LegacyStorageState,
  source: ImportedSource,
): ImportedSource {
  const sources = (state.importSources ??= []);
  const signature = sourceSignature(source);
  const existing = sources.find(
    (entry) => sourceSignature(entry) === signature,
  );
  if (existing) return existing;
  const keys = new Set(sources.map((entry) => entry.importKey));
  let importKey = source.importKey;
  for (let suffix = 2; keys.has(importKey); suffix++)
    importKey = source.importKey + ":" + suffix;
  const result = { ...source, importKey };
  sources.push(result);
  return result;
}

export async function resolveImportEvidence(
  state: LegacyStorageState,
  {
    available = [],
    capture,
    only,
    preferLive = false,
  }: {
    available?: ImportedSource[];
    capture?: SourceReader;
    only?: EvidenceLocation;
    preferLive?: boolean;
  } = {},
): Promise<void> {
  const byId = new Map(
    (state.importSources ?? []).map((source) => [source.id, source]),
  );
  const snapshots = new Map<string, Map<string, ImportedSource>>();
  for (const source of [...byId.values(), ...available]) {
    const key = sourceIdentity(source.url);
    if (!key || !source.snapshot.text) continue;
    const versions = snapshots.get(key) ?? new Map();
    const signature = sourceSignature(source);
    if (!versions.has(signature)) versions.set(signature, source);
    snapshots.set(key, versions);
  }
  const captured = new Map<string, Promise<ImportedSource | null>>();
  const codePointsBySource = new Map<ImportedSource, Uint32Array>();
  const getCapture = (url: string, type?: ImportedSource["type"]) => {
    const identity = sourceIdentity(url);
    const key = JSON.stringify([identity, type]);
    if (!capture) return Promise.resolve(null);
    if (!captured.has(key)) {
      // Bound the amount of source content read by one import.
      if (captured.size >= 24) return Promise.resolve(null);
      captured.set(
        key,
        capture(url, type)
          .then((source) =>
            source && sourceIdentity(source.url) === identity ? source : null,
          )
          .catch(() => null),
      );
    }
    return captured.get(key)!;
  };

  async function resolve(
    proof: ImportedSourceReference,
    object: LegacyStoredObject,
    field: string,
    target?: EvidenceTarget,
  ): Promise<ImportedEvidence> {
    const assertion = proof.provenance;
    if (assertion.status === "reference_only") return proof;
    const compatible = (
      source: ImportedSource | null | undefined,
    ): source is ImportedSource =>
      !!source?.snapshot.text &&
      (!assertion.content_hash ||
        source.snapshot.contentHash === assertion.content_hash);
    const pinned = proof.sourceId && byId.get(proof.sourceId);
    const versions = [
      ...(snapshots.get(sourceIdentity(assertion.url))?.values() ?? []),
    ].filter(compatible);
    let source = pinned && compatible(pinned) ? pinned : undefined;
    if (!source && (preferLive || versions.length !== 1)) {
      const current = await getCapture(assertion.url, assertion.source_type);
      if (compatible(current)) source = current;
    }
    if (!source && versions.length === 1) source = versions[0];

    let resolved: ImportedEvidence = proof;
    if (!source) {
      resolved = {
        ...proof,
        provenance: {
          ...assertion,
          status: versions.length > 1 ? "ambiguous" : "unavailable",
        },
      };
    } else {
      let codePoints = codePointsBySource.get(source);
      if (!codePoints) {
        codePoints = offsets(source.snapshot.text);
        codePointsBySource.set(source, codePoints);
      }
      const result = locateEvidenceQuote(source, assertion, codePoints);
      const { checked_snapshot: _previousCheck, ...hints } = assertion;
      const provenance = {
        ...hints,
        status: result.status,
        source_type: source.type,
      };
      if (result.status === "resolved") {
        const capturedSource = addSource(state, source);
        const { start, end, page } = result.range;
        resolved = {
          sourceId: capturedSource.id,
          charStart: start,
          charEnd: end,
          rawValue: assertion.quote!,
          provenance: {
            ...provenance,
            ...(page ? { matched_page: page } : {}),
          },
        } satisfies ImportedTextEvidence;
        if (!target && !object.sourceUrl && source.url)
          object.sourceUrl = source.url;
      } else {
        const { capturedAt, contentHash, parserVersion } = source.snapshot;
        resolved = {
          ...proof,
          provenance: {
            ...provenance,
            ...(capturedAt || contentHash || parserVersion
              ? {
                  checked_snapshot: {
                    ...(capturedAt ? { captured_at: capturedAt } : {}),
                    ...(contentHash ? { content_hash: contentHash } : {}),
                    ...(parserVersion ? { parser_version: parserVersion } : {}),
                  },
                }
              : {}),
          },
        };
      }
    }
    const value = evidenceTargetValue(state, object, field, target);
    if (resolved.provenance)
      resolved.provenance.value_status = evidenceValueStatus(
        resolved,
        value,
        state,
      );
    return resolved;
  }

  for (const object of state.objects) {
    if (only && (only.objectId !== object.id || only.target)) continue;
    for (const [field, entries] of Object.entries(object.evidence ?? {})) {
      if (only && only.field !== field) continue;
      for (const [index, proof] of entries.entries()) {
        if (!hasTextEvidence(proof) && (!only || only.index === index))
          entries[index] = await resolve(proof, object, field);
      }
      object.evidence![field] = mergeProofs([], entries);
    }
  }
  const owners = new Map(state.objects.map((object) => [object.id, object]));
  const nested = state.importTargetEvidence ?? [];
  for (const [index, proof] of nested.entries()) {
    if (hasTextEvidence(proof) || (only && only.id !== proof.id)) continue;
    const object = owners.get(proof.objectId);
    if (object)
      nested[index] = {
        ...(await resolve(proof, object, proof.field, proof.target)),
        id: proof.id,
        objectId: proof.objectId,
        field: proof.field,
        target: proof.target,
        targetImportKey: proof.targetImportKey,
      };
  }
}
