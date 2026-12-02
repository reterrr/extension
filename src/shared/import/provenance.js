export const maximumImportSourceText = 500_000;
const modes = new Set(["copy", "reference", "interpret"]);
const unresolved = new Set([
  "ambiguous",
  "not_found",
  "unavailable",
  "reference_only",
]);

/** @returns {boolean} */
export function isAiImport(input) {
  return input?.format === "burbot-ai-import";
}

export function evidenceUrl(value) {
  if (typeof value !== "string" || value.length > 4096)
    throw new Error("Provide an absolute HTTP(S) source URL.");
  const raw = value.trim();
  if (!/^https?:\/\/[^/?#]/i.test(raw) || /[\s\\]/.test(raw))
    throw new Error("Provide an absolute HTTP(S) source URL.");
  const url = new URL(raw);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error("Provide an HTTP(S) source URL without credentials.");
  return url.href;
}

export function sourceIdentity(value) {
  try {
    const url = new URL(evidenceUrl(value));
    // Keep fragment routes, even though regular anchors do not change the document.
    if (!/^#!?\//.test(url.hash)) url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

/** @param {unknown} value @returns {value is Record<string, any>} */
export function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function sameEvidenceValue(previous, next) {
  return JSON.stringify(previous) === JSON.stringify(next);
}

export function sourceVersionMetadata(source) {
  const snapshot = source.snapshot;
  return [
    source.type,
    sourceIdentity(source.url) || source.url,
    snapshot.contentHash,
    snapshot.parserVersion,
    snapshot.pages,
    snapshot.contentHash ? undefined : snapshot.capturedAt,
  ];
}

export function sourceSignature(source) {
  return JSON.stringify([...sourceVersionMetadata(source), source.snapshot.text]);
}

/** @param {import("../types/legacy-storage").ImportedEvidence} proof
 * @returns {proof is import("../types/legacy-storage").ImportedTextEvidence} */
export function hasTextEvidence(proof) {
  return proof.kind !== "source_reference";
}

function textHint(raw, key, max) {
  if (raw[key] === undefined) return undefined;
  if (typeof raw[key] !== "string" || !raw[key].trim() || raw[key].length > max)
    throw new Error(
      `Evidence ${key} must be a nonempty string of at most ${max} characters.`,
    );
  return raw[key];
}

/**
 * Read a source assertion. Caller supplies the status for new AI input
 * so claims in an AI file cannot attest to their own verification.
 * @returns {import("../types/legacy-storage").ImportProvenance}
 */
export function parseProvenance(raw, status = raw?.status) {
  if (!isRecord(raw)) throw new Error("Evidence provenance must be an object.");
  evidenceUrl(raw.url);
  const original = raw.url.trim();
  const mode = raw.mode ?? "reference";
  if (!modes.has(mode))
    throw new Error("Evidence mode must be copy, reference or interpret.");
  const quote = textHint(raw, "quote", 10000);
  if (!quote && mode !== "reference")
    throw new Error(`${mode} evidence requires a quote.`);
  if (status !== "resolved" && !unresolved.has(status))
    throw new Error("Invalid evidence resolution status.");
  if (
    (status === "resolved" && !quote) ||
    (status === "reference_only" && (quote || mode !== "reference"))
  )
    throw new Error(
      "Evidence resolution status disagrees with the source citation.",
    );
  const page = raw.page;
  if (page !== undefined && (!Number.isSafeInteger(page) || page <= 0))
    throw new Error("Evidence page must be a positive integer.");
  const hints = {};
  for (const [key, limit] of Object.entries({
    prefix: 500,
    suffix: 500,
    section: 500,
    explanation: 4000,
    content_hash: 200,
  })) {
    const value = textHint(raw, key, limit);
    if (value !== undefined) hints[key] = value;
  }
  const offsets = [raw.char_start, raw.char_end];
  if (offsets.some((value) => value !== undefined)) {
    const [start, end] = offsets;
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isSafeInteger(end) ||
      end <= start
    )
      throw new Error(
        "Evidence offsets must be a nonempty Unicode code-point range.",
      );
    hints.char_start = start;
    hints.char_end = end;
  }
  if (raw.claimed_value !== undefined) {
    if (!["string", "number", "boolean"].includes(typeof raw.claimed_value))
      throw new Error(
        "Evidence claimed_value must be text, a number or a boolean.",
      );
    hints.claimed_value = raw.claimed_value;
  }
  return {
    url: original,
    mode,
    status,
    ...(page === undefined ? {} : { page }),
    ...(quote ? { quote } : {}),
    ...hints,
  };
}

export function proofSignature(proof, canonicalSourceId = (id) => id) {
  const sourceId = proof.sourceId && canonicalSourceId(proof.sourceId);
  if (proof.kind === "source_reference") {
    const p = proof.provenance;
    return JSON.stringify([
      "source_reference",
      sourceIdentity(p.url),
      p.mode,
      p.quote,
      p.page,
      p.section,
      p.prefix,
      p.suffix,
      p.explanation,
      p.content_hash,
      p.claimed_value,
      p.char_start,
      p.char_end,
      sourceId,
    ]);
  }
  return JSON.stringify([
    sourceId,
    proof.charStart,
    proof.charEnd,
    proof.rawValue,
    proof.provenance?.mode,
    proof.provenance?.explanation,
    proof.provenance?.claimed_value,
    proof.provenance?.page,
    proof.provenance?.section,
    proof.normalizedValue,
  ]);
}

/**
 * @template {import("../types/legacy-storage").ImportedEvidence} T
 * @param {T[]} previous
 * @param {T[]} incoming
 * @param {(id: string) => string} [canonicalSourceId]
 * @returns {T[]}
 */
export function mergeProofs(previous, incoming, canonicalSourceId) {
  const identify = (proof) => proofSignature(proof, canonicalSourceId);
  const proofs = new Map(
    previous.map((proof) => [identify(proof), proof]),
  );
  for (const proof of incoming) {
    const key = identify(proof);
    const existing = proofs.get(key);
    // Keep durable row IDs and retain every independent source.
    proofs.set(
      key,
      existing?.kind === "source_reference"
        ? { ...existing, provenance: proof.provenance }
        : (existing ?? proof),
    );
  }
  const entries = [...proofs.values()];
  const matched = new Set(
    entries
      .filter(hasTextEvidence)
      .flatMap((proof) =>
        proof.provenance
          ? [
              identify({
                kind: "source_reference",
                provenance: proof.provenance,
              }),
              identify({
                kind: "source_reference",
                provenance: proof.provenance,
                sourceId: proof.sourceId,
              }),
            ]
          : [],
      ),
  );
  return entries.filter(
    (proof) => hasTextEvidence(proof) || !matched.has(identify(proof)),
  );
}

export function portableProof(proof, useSource) {
  if (!hasTextEvidence(proof))
    return {
      kind: "source_reference",
      ...proof.provenance,
      ...(proof.sourceId ? { source: useSource(proof.sourceId) } : {}),
    };
  return {
    source: useSource(proof.sourceId),
    char_start: proof.charStart,
    char_end: proof.charEnd,
    raw_value: proof.rawValue,
    ...(Object.hasOwn(proof, "normalizedValue")
      ? { normalized_value: proof.normalizedValue }
      : {}),
    ...(proof.provenance ? { provenance: proof.provenance } : {}),
  };
}

// Serializers and review use one field map while remapping targets. The
// portable envelope keeps strict text evidence readable by older v1 clients.
export function finishPortableEvidence(document) {
  for (const owner of evidenceOwners(document)) {
    if (!owner.evidence) continue;
    const evidence = Object.create(null);
    const references = Object.create(null);
    for (const [field, entries] of Object.entries(owner.evidence)) {
      for (const { kind, ...entry } of entries) {
        const map = kind === "source_reference" ? references : evidence;
        (map[field] ??= []).push(entry);
      }
    }
    if (Object.keys(evidence).length) owner.evidence = { ...evidence };
    else delete owner.evidence;
    if (Object.keys(references).length)
      owner.source_references = { ...references };
  }
  return document;
}

export function* evidenceOwners(document) {
  for (const object of document.objects ?? []) {
    if (!isRecord(object)) continue;
    yield object;
    for (const key of [
      "files",
      "documents",
      "financing",
      "geography",
      "contacts",
    ]) {
      if (!Array.isArray(object[key])) continue;
      for (const owner of object[key]) if (isRecord(owner)) yield owner;
    }
  }
}

export function portableSnapshot(snapshot) {
  return {
    text: snapshot.text,
    ...(snapshot.capturedAt ? { captured_at: snapshot.capturedAt } : {}),
    ...(snapshot.contentHash ? { content_hash: snapshot.contentHash } : {}),
    ...(snapshot.parserVersion
      ? { parser_version: snapshot.parserVersion }
      : {}),
    ...(snapshot.pages ? { pages: snapshot.pages } : {}),
  };
}
