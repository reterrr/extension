import { stable } from "../commits/review";
import { geographyConditionKey } from "../domain/geography.js";
import type {
  ImportedEvidence,
  ImportedSource,
  ImportedTargetEvidence,
  LegacyStorageState,
} from "../types/legacy-storage";

export class ImportSourcePool {
  readonly sources: ImportedSource[];
  private readonly keys = new Set<string>();
  private readonly equivalents = new Map<string, ImportedSource>();
  private readonly versions = new Map<string, Map<string, ImportedSource>>();

  constructor(sources: ImportedSource[] = []) {
    this.sources = [...sources];
    for (const source of sources) {
      this.keys.add(source.importKey);
      const versions = this.versionsFor(source);
      const canonical = versions.get(source.snapshot.text) ?? source;
      versions.set(source.snapshot.text, canonical);
      this.equivalents.set(source.id, canonical);
      if (!this.equivalents.has(source.importKey))
        this.equivalents.set(source.importKey, canonical);
    }
  }

  canonical(reference: string) {
    return this.equivalents.get(reference);
  }

  private versionsFor(source: ImportedSource) {
    const { text: _text, ...version } = source.snapshot;
    const identity = stable([source.type, source.url, version]);
    let versions = this.versions.get(identity);
    if (!versions) this.versions.set(identity, (versions = new Map()));
    return versions;
  }

  adopt(state: LegacyStorageState) {
    const byId = new Map<string, string>();
    const byKey = new Map<string, string>();
    for (const source of state.importSources ?? []) {
      const versions = this.versionsFor(source);
      let stored = versions.get(source.snapshot.text);
      if (!stored) {
        let importKey = source.importKey;
        for (let suffix = 2; this.keys.has(importKey); suffix++) {
          importKey = `${source.importKey}:${suffix}`;
        }
        stored = { ...source, importKey };
        this.keys.add(importKey);
        this.equivalents.set(stored.id, stored);
        this.equivalents.set(stored.importKey, stored);
        versions.set(source.snapshot.text, stored);
        this.sources.push(stored);
      }
      byId.set(source.id, stored.id);
      byKey.set(source.importKey, stored.importKey);
    }
    const remap = (entry: ImportedEvidence) => {
      const sourceId = entry.sourceId && byId.get(entry.sourceId);
      if (sourceId) entry.sourceId = sourceId;
    };
    for (const object of state.objects) {
      for (const entries of Object.values(object.evidence ?? {})) {
        for (const entry of entries) remap(entry);
      }
    }
    for (const entry of state.importTargetEvidence ?? []) remap(entry);
    for (const file of state.fileSources ?? []) {
      if (file.sourceImportKey)
        file.sourceImportKey =
          byKey.get(file.sourceImportKey) ?? file.sourceImportKey;
      if (file.sourcePageImportKey)
        file.sourcePageImportKey =
          byKey.get(file.sourcePageImportKey) ?? file.sourcePageImportKey;
    }
  }
}

export function evidenceIdentity(
  entry: ImportedEvidence,
  sources?: ImportSourcePool,
) {
  const {
    id: _id,
    objectId: _owner,
    target: _target,
    targetImportKey: _key,
    field: _field,
    ...proof
  } = entry as ImportedTargetEvidence;
  if (proof.sourceId && sources) {
    return stable({
      ...proof,
      sourceId: sources.canonical(proof.sourceId)?.id ?? proof.sourceId,
    });
  }
  return stable(proof);
}

export function mergeImportEvidence<T extends ImportedEvidence>(
  existing: T[],
  incoming: T[],
  sources: ImportSourcePool,
): T[] {
  const keys = new Set(
    existing.map((proof) => evidenceIdentity(proof, sources)),
  );
  const result = [...existing];
  for (const entry of incoming) {
    const key = evidenceIdentity(entry, sources);
    if (keys.has(key)) continue;
    keys.add(key);
    result.push(entry);
  }
  return result;
}

const collections = {
  funding: "financingRules",
  geography: "geographies",
  document: "documentRequirements",
  file_source: "fileSources",
  operator_contact: "operatorContacts",
} as const;

export function nestedEvidenceValue(
  state: LegacyStorageState,
  entry: ImportedTargetEvidence,
) {
  const key = collections[entry.target.kind as keyof typeof collections];
  const row = (key ? (state[key] ?? []) : []).find(
    (row) =>
      row.objectId === entry.objectId &&
      (row.id === entry.target.id ||
        ("document_type_key" in row &&
          row.document_type_key === entry.target.id)),
  );
  if (!row) return undefined;
  if (key === "geographies" && entry.field === "value") {
    return geographyConditionKey(
      row as NonNullable<LegacyStorageState["geographies"]>[number],
    );
  }
  return (row as unknown as Record<string, unknown>)[entry.field];
}
