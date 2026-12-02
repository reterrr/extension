import {
  groupOperatorRoles,
  importComparisonSnapshots,
  OMIT_REVIEW_DETAILS,
  stable,
} from "../commits/review";
import { indexReviewState } from "../commits/stateIndex";
import {
  geographyConditionKey,
  geographyRoles,
  geographyTypes,
} from "../domain/geography.js";
import type { StoredReviewChange } from "../types/commit";
import type {
  ImportConflictReference,
  ImportConflictSide,
  ImportReviewSession,
} from "../types/importReview";
import type {
  ImportedEvidence,
  LegacyStorageState,
  LegacyStoredObject,
} from "../types/legacy-storage";
import { evidenceIdentity, type ImportSourcePool } from "./approvalEvidence";
import { hasTextEvidence, mergeProofs, proofSignature } from "./provenance.js";
import { keepImportChanges } from "./reviewSelection";

type RecordValues = Record<string, unknown>;
export type ImportValueStatus =
  "ADDED" | "MODIFIED" | "UNCHANGED" | "REMOVED" | "CONFLICT";
export type ImportObjectChangeStatus =
  "NEW" | "MODIFIED" | "UNCHANGED" | "CONFLICT";

export interface ImportConflict extends ImportConflictReference {
  label: string;
  side?: ImportConflictSide;
  stale: boolean;
  evidence?: { sqlite: string[]; ours: string[]; theirs: string[] };
}

export interface ImportValueDiff {
  field: string;
  label: string;
  status: ImportValueStatus;
  before: unknown;
  after: unknown;
  committed: unknown;
  showCommitted: boolean;
  conflictId?: string;
  proposedLabel?: string;
  format?: Record<string, unknown>;
}

export interface ImportDiffGroup {
  key: string;
  label: string;
  category: string;
  collection?: string;
  status: ImportValueStatus;
  fields: ImportValueDiff[];
  evidence: { added: string[]; removed: string[] };
  conflictIds: string[];
}

export interface ImportObjectDiff {
  id: string;
  targetId?: string;
  targetLabel?: string;
  status: ImportObjectChangeStatus;
  fieldsChanged: number;
  groups: ImportDiffGroup[];
  issues: string[];
  conflicts: ImportConflict[];
  structuralIssues: string[];
}

const labels: Record<string, string> = {
  sourceUrl: "Strona źródłowa",
  fileType: "Typ pliku",
  url: "Adres pliku",
  sourcePageUrl: "Strona publikacji pliku",
  display_name: "Nazwa wyświetlana",
  name: "Nazwa",
  purpose: "Przeznaczenie",
  intended_use: "Cel dokumentu",
  client_requirement: "Wymagalność",
  signature_requirement: "Podpis",
  condition: "Kiedy dokument jest wymagany",
  has_fields: "Pola do wypełnienia",
  document_kind: "Rodzaj dokumentu",
  delivery_method: "Sposób dostarczenia",
  company_size: "Wielkość przedsiębiorstwa",
  variant_no: "Numer wariantu",
  service_category_id: "Usługa",
  operatorId: "Operator",
  operatorType: "Rola operatora",
  type: "Typ",
  role: "Zakres",
  terytCode: "TERYT",
  nutsCode: "NUTS",
  kind: "Rodzaj kontaktu",
  value: "Wartość",
  label: "Nazwa",
  original_file_source_id: "Plik operatora",
  source_file_source_ids: "Pliki źródłowe",
};

const extraMetadata = new Set([
  "sourceImportKey",
  "sourcePageImportKey",
  "document_type_key",
]);
function semanticValue(field: string, value: unknown) {
  if (value === "") return undefined;
  if (field === "source_file_source_ids" && Array.isArray(value))
    return [...new Set(value)].sort();
  return value;
}
const equals = (field: string, first: unknown, second: unknown) =>
  stable(semanticValue(field, first)) === stable(semanticValue(field, second));
const hasValue = (value: unknown) =>
  value !== undefined && value !== null && value !== "";

function values(
  change: StoredReviewChange,
  side: "before" | "after",
): RecordValues {
  if (change.target.kind === "row")
    return (change[side]?.row ?? {}) as RecordValues;
  return { [change.target.key]: change[side]?.value };
}

function definitionFor(
  change: StoredReviewChange,
  field: string,
  row: RecordValues,
): RecordValues | undefined {
  if (change.target.kind === "field")
    return BurbotSchema[change.objectType]?.fields?.[field];
  const options = (label: string, values: Record<string, string>) => ({
    label,
    type: "enum",
    options: values,
  });
  switch (change.target.collection) {
    case "financingRules":
      return field === "company_size"
        ? options(labels[field], BurbotFunding.sizes)
        : BurbotFunding.fields[field];
    case "documentRequirements":
      return BurbotDocuments.fields[field];
    case "geographies":
      if (field === "type") return options(labels[field], geographyTypes);
      if (field === "role") return options(labels[field], geographyRoles);
      break;
    case "operatorAssignments":
      if (field === "operatorType")
        return options(labels[field], {
          GLOWNY: "Główny",
          DODATKOWY: "Dodatkowy",
        });
      break;
    case "operatorContacts":
      if (field === "kind")
        return options(labels[field], BurbotOperatorContacts.kinds);
      if (field === "value")
        return BurbotOperatorContacts.fields[row.kind as "EMAIL" | "PHONE"]
          ?.value;
      break;
  }
  return undefined;
}

interface ComparedProof {
  field: string;
  label: string;
  description?: string;
  manual?: boolean;
  imported?: ImportedEvidence;
}

function proofs(
  change: StoredReviewChange,
  snapshot: RecordValues | null,
  sources: ImportSourcePool,
) {
  const evidence = new Map<string, ComparedProof>();
  if (!snapshot) return evidence;
  const attachments = (snapshot.attachments ?? {}) as Record<
    string,
    RecordValues[]
  >;
  const add = (entry: RecordValues, manual: boolean) => {
    const field = String(entry.field ?? change.target.key);
    const normalized = Object.fromEntries(
      Object.entries(entry).filter(([key]) => !OMIT_REVIEW_DETAILS.has(key)),
    );
    const proof = normalized as unknown as ImportedEvidence;
    const source = entry.sourceId
      ? sources.canonical(String(entry.sourceId))
      : undefined;
    const key = stable([field, evidenceIdentity(proof, sources)]);
    const provenance = entry.provenance as
      { url?: string; quote?: string } | undefined;
    const label = String(
      provenance?.url ?? source?.url ?? entry.pageUrl ?? "Zapisany dowód",
    );
    evidence.set(key, {
      field,
      label,
      description: [
        label,
        entry.selector,
        entry.rawValue ?? provenance?.quote ?? entry.sampleValue,
      ]
        .filter(Boolean)
        .join(" · "),
      ...(manual ? { manual } : { imported: proof }),
    });
  };
  for (const proof of (snapshot.evidence ?? []) as RecordValues[])
    add(proof, false);
  for (const [collection, entries] of Object.entries(attachments))
    for (const entry of entries)
      add(entry, collection !== "importTargetEvidence");

  const row = snapshot.row as RecordValues | undefined;
  for (const field of ["sourceImportKey", "sourcePageImportKey"]) {
    if (!row?.[field]) continue;
    const identity = String(row[field]);
    const source = sources.canonical(identity);
    evidence.set(stable([field, source?.id ?? identity]), {
      field,
      label: source?.url ?? source?.importKey ?? identity,
    });
  }
  return evidence;
}

function losesProvenance(
  key: string,
  proof: ComparedProof,
  saved: Map<string, ComparedProof>,
  proposed: Map<string, ComparedProof>,
  sources: ImportSourcePool,
) {
  if (proposed.has(key)) return false;
  // A capture or rule is independent of the import. Replacing it always
  // requires a choice, including when it was already saved in SQLite.
  if (proof.manual) return true;
  if (saved.has(key)) return false;
  const original = proof.imported;
  if (!original) return true;
  const canonical = (id: string) => sources.canonical(id)?.id ?? id;
  const signature = proofSignature(original, canonical);
  const incoming = [...proposed.values()].flatMap((entry) =>
    entry.field === proof.field && entry.imported ? [entry.imported] : [],
  );
  if (incoming.some((entry) => proofSignature(entry, canonical) === signature))
    return false;
  // A stricter verification of the same citation carries the provenance forward.
  return (
    hasTextEvidence(original) ||
    mergeProofs([original], incoming, canonical).some(
      (entry) => proofSignature(entry, canonical) === signature,
    )
  );
}

function rowIdentities(
  collection: string | undefined,
  row: RecordValues,
  saved = false,
) {
  const keys = row.importKey ? [stable(["importKey", row.importKey])] : [];
  let natural: unknown;
  switch (collection) {
    case "fileSources":
      natural = row.url;
      break;
    case "documentRequirements":
      natural = row.document_type_key;
      if (row.original_file_source_id)
        keys.push(stable(["file", row.original_file_source_id]));
      break;
    case "geographies":
      natural = geographyConditionKey(
        row as Parameters<typeof geographyConditionKey>[0],
      );
      break;
    case "operatorAssignments":
      natural = row.operatorId;
      break;
    case "operatorContacts":
      natural = row.kind && [row.kind, row.variant_no];
      break;
    case "financingRules":
      natural = (!saved || !row.importKey) &&
        row.company_size && [row.company_size, row.variant_no];
      break;
    case "serviceCategories":
      natural =
        typeof row.label === "string" &&
        row.label.trim().toLocaleLowerCase("pl-PL");
      break;
  }
  if (natural) keys.push(stable(["natural", natural]));
  return keys;
}

function savedRowsByIdentity(changes: StoredReviewChange[]) {
  const identities = new Map<string, StoredReviewChange | null>();
  for (const change of changes) {
    if (
      change.target.kind !== "row" ||
      !change.before?.row ||
      change.after?.row
    )
      continue;
    for (const identity of rowIdentities(
      change.target.collection,
      change.before.row as RecordValues,
      true,
    )) {
      const key = stable([change.target.collection, identity]);
      identities.set(key, identities.has(key) ? null : change);
    }
  }
  return identities;
}

const documentCondition = new Set(["requirement", "condition"]);
const fileOrigin = new Set(["url", "fileType", "name", "sourceImportKey"]);
const atomicCollections = new Set([
  "geographies",
  "operatorAssignments",
  "operatorContacts",
]);
const referenceFields = new Set([
  "operatorId",
  "service_category_id",
  "original_file_source_id",
  "source_file_source_ids",
]);
const documentFileFields: Record<string, string> = {
  display_name: "label",
  intended_use: "purpose",
  client_requirement: "condition",
  condition: "condition",
  signature_requirement: "signature_requirement",
};

interface MergeScope {
  label: string;
  parts: Map<StoredReviewChange, Set<string> | null>;
  conflict: boolean;
  evidence?: ImportConflict["evidence"];
}

export async function compareImportObject(
  preview: LegacyStoredObject,
  objectId: string,
  current: LegacyStorageState,
  proposed: LegacyStorageState,
  committed: LegacyStorageState,
  fields: string[],
  sources: ImportSourcePool,
  resolutions: ImportReviewSession["conflictResolutions"],
  fingerprint: () => Promise<string>,
): Promise<ImportObjectDiff> {
  const existing = current.objects.find((object) => object.id === objectId);
  const savedChanges = importComparisonSnapshots(committed, current, objectId);
  const sqliteSnapshots = new Map(
    savedChanges.map((change) => [change.id, change]),
  );
  const deletedRows = savedRowsByIdentity(savedChanges);
  const selectedFields = new Set(fields);
  const scopes = new Map<string, MergeScope>();
  const groups: ImportDiffGroup[] = [];
  const groupScopes = new Map<
    ImportDiffGroup,
    { changed: Set<string>; evidenceChanged: Set<string> }
  >();
  const candidates = importComparisonSnapshots(current, proposed, objectId);
  const groupId = (...parts: string[]) =>
    JSON.stringify([preview.id, ...parts]);
  const savedFor = (change: StoredReviewChange) => {
    const direct = sqliteSnapshots.get(change.id);
    if (change.target.kind !== "row" || direct?.before?.row) return direct;
    const collection = change.target.collection;
    for (const identity of rowIdentities(
      collection,
      values(change, change.before?.row ? "before" : "after"),
    )) {
      const match = deletedRows.get(stable([collection, identity]));
      if (match) return match;
    }
    return direct;
  };

  const linkedDocuments = new Map<unknown, string>();
  const atomicRows = new Map<string, { id: string; label: string }>();
  const fileChanges = new Map(
    candidates
      .filter((change) => change.target.collection === "fileSources")
      .map((change) => [change.target.key, change]),
  );
  for (const change of candidates) {
    if (change.target.collection !== "documentRequirements") continue;
    const local = values(change, "before");
    const imported = values(change, "after");
    const ours = local.original_file_source_id;
    const theirs = imported.original_file_source_id;
    if (
      ours === theirs &&
      local.fulfillment_mode === imported.fulfillment_mode
    ) {
      if (ours) linkedDocuments.set(ours, change.target.key);
      continue;
    }
    const transition = {
      id: groupId(
        "document-template",
        savedFor(change)?.target.key ?? change.target.key,
      ),
      label: change.label,
    };
    atomicRows.set(change.id, transition);
    for (const file of [ours, theirs]) {
      const dependent = fileChanges.get(String(file));
      if (dependent && (!dependent.before?.row || !dependent.after?.row)) {
        atomicRows.set(dependent.id, transition);
      }
    }
  }
  const assignmentChanges = candidates.filter(
    (change) =>
      change.target.collection === "operatorAssignments" &&
      stable(change.before?.row) !== stable(change.after?.row),
  );
  for (const change of groupOperatorRoles(
    [indexReviewState(current), indexReviewState(proposed)],
    assignmentChanges,
  )) {
    if (change.members) {
      const transition = { id: groupId("operator-roles"), label: change.label };
      for (const member of change.members)
        atomicRows.set(member.id, transition);
    }
  }

  for (const change of candidates) {
    const { target } = change;
    if (target.kind === "object" || target.key === "importKey") continue;
    const row = target.kind === "row";
    const old = values(change, "before");
    const next = values(change, "after");
    const sqlite = savedFor(change);
    const base = sqlite ? values(sqlite, "before") : {};
    const rowKey =
      !change.before?.row && sqlite?.before?.row
        ? sqlite.target.key
        : target.key;
    const added = row && !change.before?.row;
    const removed = row && !change.after?.row;
    const wholeRow =
      row &&
      (added || removed || atomicCollections.has(target.collection ?? ""));
    const transition = atomicRows.get(change.id);
    const linkedDocument = linkedDocuments.get(target.key);
    const changedScopes = new Set<string>();
    const evidenceScopes = new Set<string>();
    const fieldScopes = new Map<string, string>();

    const track = (field: string, label: string, collision: boolean) => {
      const collection = target.collection ?? target.kind;
      let id = transition?.id;
      if (!id) {
        if (wholeRow) id = groupId(collection, rowKey);
        else if (collection === "documentRequirements") {
          const key = documentCondition.has(field) ? "condition" : field;
          id = groupId(collection, rowKey, key);
        } else if (
          collection === "fileSources" &&
          linkedDocument &&
          documentFileFields[field]
        ) {
          id = groupId(
            "documentRequirements",
            linkedDocument,
            documentFileFields[field],
          );
        } else {
          const key =
            collection === "fileSources" && fileOrigin.has(field)
              ? "url"
              : collection === "fileSources" && field === "sourcePageImportKey"
                ? "sourcePageUrl"
                : collection === "fileSources" && field === "client_requirement"
                  ? "condition"
                  : field;
          id = groupId(collection, rowKey, key);
        }
      }
      let scope = scopes.get(id);
      if (!scope) {
        scope = {
          label:
            transition?.label ??
            (wholeRow
              ? change.label
              : row
                ? `${change.label} · ${label}`
                : label),
          parts: new Map(),
          conflict: false,
        };
        scopes.set(id, scope);
      }
      if (wholeRow || transition || !row) {
        scope.parts.set(change, null);
      } else {
        const members = scope.parts.get(change) ?? new Set<string>();
        members.add(field);
        scope.parts.set(change, members);
      }
      scope.conflict ||= collision;
      fieldScopes.set(field, id);
      return { id, scope };
    };

    const differences: ImportValueDiff[] = [];
    for (const field of new Set([...Object.keys(old), ...Object.keys(next)])) {
      if (row && (OMIT_REVIEW_DETAILS.has(field) || extraMetadata.has(field)))
        continue;
      const before = old[field];
      const after = next[field];
      if (!hasValue(before) && !hasValue(after)) continue;
      const changed = !equals(field, before, after);
      const local = !equals(field, base[field], before);
      if (!changed && target.kind === "field" && !selectedFields.has(field))
        continue;
      const status = !changed
        ? "UNCHANGED"
        : !hasValue(before)
          ? "ADDED"
          : !hasValue(after)
            ? "REMOVED"
            : "MODIFIED";
      const format = definitionFor(change, field, { ...old, ...next });
      const label = String(format?.label ?? labels[field] ?? field);
      if (changed) {
        const { id } = track(
          field,
          label,
          !!existing && (local || (added && !!sqlite?.before?.row)),
        );
        changedScopes.add(id);
      }
      const difference: ImportValueDiff = {
        field,
        label,
        status,
        before,
        after,
        committed: base[field],
        showCommitted: !!existing && local,
        ...(format ? { format } : {}),
      };
      if (format?.type === "reference" || referenceFields.has(field)) {
        difference.proposedLabel = displayImportDiffValue(
          after,
          difference,
          proposed,
        );
      }
      differences.push(difference);
    }

    const ours = proofs(change, change.before, sources);
    const theirs = proofs(change, change.after, sources);
    const saved = proofs(change, sqlite?.before ?? null, sources);
    const addedProofs = [...theirs].filter(([key]) => !ours.has(key));
    const removedProofs = [...ours].filter(([key]) => !theirs.has(key));
    const lost = new Set(
      removedProofs
        .filter(([key, proof]) =>
          losesProvenance(key, proof, saved, theirs, sources),
        )
        .map(([key]) => key),
    );
    for (const [key, proof] of [...addedProofs, ...removedProofs]) {
      const { id, scope } = track(
        proof.field,
        labels[proof.field] ?? proof.field,
        lost.has(key),
      );
      evidenceScopes.add(id);
      if (!lost.has(key)) continue;
      scope.evidence ??= { sqlite: [], ours: [], theirs: [] };
      for (const [side, entries] of [
        ["sqlite", saved],
        ["ours", ours],
        ["theirs", theirs],
      ] as const) {
        for (const entry of entries.values()) {
          const description = entry.description ?? entry.label;
          if (
            entry.field === proof.field &&
            !scope.evidence[side].includes(description)
          ) {
            scope.evidence[side].push(description);
          }
        }
      }
    }

    const evidence = {
      added: addedProofs.map(([, proof]) => proof.label),
      removed: removedProofs.map(([, proof]) => proof.label),
    };
    if (
      !differences.length &&
      !evidence.added.length &&
      !evidence.removed.length
    )
      continue;
    for (const field of differences)
      field.conflictId = fieldScopes.get(field.field);
    const group: ImportDiffGroup = {
      key: change.id,
      category: change.group,
      label: row
        ? change.label
        : (differences[0]?.label ?? labels[change.label] ?? change.label),
      collection: target.collection,
      fields: differences,
      evidence,
      conflictIds: [...new Set(fieldScopes.values())],
      status: added ? "ADDED" : removed ? "REMOVED" : "UNCHANGED",
    };
    groupScopes.set(group, {
      changed: changedScopes,
      evidenceChanged: evidenceScopes,
    });
    groups.push(group);
  }

  const conflicts = new Map<string, ImportConflict>();
  const contested = [...scopes].filter(([, scope]) => scope.conflict);
  const version = contested.length ? await fingerprint() : "";
  const kept = new Map<StoredReviewChange, Set<string> | null>();
  for (const [id, scope] of contested) {
    const choice = resolutions?.[id];
    const side = choice?.fingerprint === version ? choice.side : undefined;
    conflicts.set(id, {
      id,
      objectId: preview.id,
      label: scope.label,
      fingerprint: version,
      side,
      stale: !!choice && !side,
      evidence: scope.evidence,
    });
    if (side !== "ours") continue;
    for (const [change, fields] of scope.parts) {
      if (fields === null) kept.set(change, null);
      else if (kept.get(change) !== null) {
        const existingFields = kept.get(change) ?? new Set<string>();
        for (const field of fields) existingFields.add(field);
        kept.set(change, existingFields);
      }
    }
  }

  let fieldsChanged = 0;
  for (const group of groups) {
    const { changed, evidenceChanged } = groupScopes.get(group)!;
    group.conflictIds = group.conflictIds.filter((id) => conflicts.has(id));
    for (const field of group.fields) {
      const scopeId = field.conflictId;
      const conflict = scopeId ? conflicts.get(scopeId) : undefined;
      field.conflictId = conflict?.id;
      if (conflict) field.showCommitted = true;
      if (field.status !== "UNCHANGED" && conflict?.side !== "ours")
        fieldsChanged++;
      if (conflict && !conflict.side) field.status = "CONFLICT";
      if (conflict?.side === "ours") field.status = "UNCHANGED";
    }
    if (group.conflictIds.some((id) => !conflicts.get(id)?.side)) {
      group.status = "CONFLICT";
    } else {
      const applied = [...changed, ...evidenceChanged].some(
        (id) => conflicts.get(id)?.side !== "ours",
      );
      if (!applied) group.status = "UNCHANGED";
      else if (group.status === "UNCHANGED") group.status = "MODIFIED";
    }
  }

  keepImportChanges(proposed, current, kept);
  const unresolved = [...conflicts.values()].filter(
    (entry) => !entry.side,
  ).length;
  return {
    id: preview.id,
    ...(existing
      ? { targetId: existing.id, targetLabel: BurbotCore.displayName(existing) }
      : {}),
    status: unresolved
      ? "CONFLICT"
      : !existing
        ? "NEW"
        : groups.some((group) => group.status !== "UNCHANGED")
          ? "MODIFIED"
          : "UNCHANGED",
    fieldsChanged,
    groups,
    issues: unresolved
      ? [
          `Import nadpisałby lokalne zmiany w View (${unresolved}). Wybierz wartości do zachowania.`,
        ]
      : [],
    conflicts: [...conflicts.values()],
    structuralIssues: [],
  };
}

export function displayImportDiffValue(
  value: unknown,
  field: ImportValueDiff,
  state: LegacyStorageState,
): string {
  if (!hasValue(value)) return "Nie ustawiono";
  if (field.format) return BurbotCore.formatValue(value, field.format, state);
  if (typeof value === "boolean") return value ? "Tak" : "Nie";
  if (referenceFields.has(field.field)) {
    const titles = (Array.isArray(value) ? value : [value]).map((id) => {
      const object = state.objects.find((entry) => entry.id === id);
      const file = state.fileSources?.find((entry) => entry.id === id);
      const service = state.serviceCategories?.find((entry) => entry.id === id);
      return object
        ? BurbotCore.displayName(object)
        : (file?.display_name ?? file?.name ?? service?.label ?? String(id));
    });
    return titles.join(", ") || "Nie ustawiono";
  }
  if (typeof value === "object") return JSON.stringify(value, null, 2);
  return String(value);
}
