import {
  importComparisonSnapshots,
  OMIT_REVIEW_DETAILS,
  stable,
} from "../commits/review";
import { geographyRoles, geographyTypes } from "../domain/geography.js";
import type { StoredReviewChange } from "../types/commit";
import type {
  LegacyStorageState,
  LegacyStoredObject,
} from "../types/legacy-storage";
import { evidenceIdentity, type ImportSourcePool } from "./approvalEvidence";

type RecordValues = Record<string, unknown>;
export type ImportValueStatus =
  "ADDED" | "MODIFIED" | "UNCHANGED" | "REMOVED" | "CONFLICT";
export type ImportObjectChangeStatus =
  "NEW" | "MODIFIED" | "UNCHANGED" | "CONFLICT";

export interface ImportValueDiff {
  field: string;
  label: string;
  status: ImportValueStatus;
  before: unknown;
  after: unknown;
  committed: unknown;
  showCommitted: boolean;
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
}

export interface ImportObjectDiff {
  id: string;
  targetId?: string;
  targetLabel?: string;
  status: ImportObjectChangeStatus;
  fieldsChanged: number;
  groups: ImportDiffGroup[];
  issues: string[];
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

function proofs(
  snapshot: RecordValues | null,
  sources: ImportSourcePool,
  manualOnly = false,
) {
  const evidence = new Map<string, string>();
  if (!snapshot) return evidence;
  const attachments = snapshot.attachments as
    | Record<string, RecordValues[]>
    | undefined;
  const entries = manualOnly
    ? [...(attachments?.rules ?? []), ...(attachments?.fieldEvidence ?? [])]
    : [
        ...((snapshot.evidence ?? []) as RecordValues[]),
        ...Object.values(attachments ?? {}).flat(),
      ];
  for (const entry of entries) {
    const key = stable([
      entry.field,
      evidenceIdentity(
        entry as unknown as Parameters<typeof evidenceIdentity>[0],
        sources,
      ),
    ]);
    const source = entry.sourceId
      ? sources.canonical(String(entry.sourceId))
      : undefined;
    const address = source?.url ?? source?.importKey;
    const provenance = entry.provenance as { url?: string } | undefined;
    evidence.set(
      key,
      String(provenance?.url ?? address ?? entry.pageUrl ?? "Zapisany dowód"),
    );
  }
  if (manualOnly) return evidence;
  const row = snapshot.row as RecordValues | undefined;
  for (const key of ["sourceImportKey", "sourcePageImportKey"]) {
    if (row?.[key]) {
      const identity = String(row[key]);
      const source = sources.canonical(identity);
      evidence.set(
        stable([key, source?.id ?? identity]),
        source?.url ?? source?.importKey ?? identity,
      );
    }
  }
  return evidence;
}

export function compareImportObject(
  preview: LegacyStoredObject,
  objectId: string,
  current: LegacyStorageState,
  proposed: LegacyStorageState,
  committed: LegacyStorageState,
  fields: string[],
  sources: ImportSourcePool,
): ImportObjectDiff {
  const existing = current.objects.find((object) => object.id === objectId);
  const sqliteSnapshots = new Map(
    importComparisonSnapshots(committed, current, objectId).map((change) => [
      change.id,
      change,
    ]),
  );
  const selectedFields = new Set(fields);
  const groups: ImportDiffGroup[] = [];
  let fieldsChanged = 0;
  let collisions = 0;

  for (const change of importComparisonSnapshots(current, proposed, objectId)) {
    if (change.target.kind === "object" || change.target.key === "importKey")
      continue;
    const old = values(change, "before");
    const next = values(change, "after");
    const sqlite = sqliteSnapshots.get(change.id);
    const base = sqlite ? values(sqlite, "before") : {};
    const previousProofs = proofs(change.before, sources);
    const nextProofs = proofs(change.after, sources);
    const previousManual = proofs(change.before, sources, true);
    const nextManual = proofs(change.after, sources, true);
    const baseManual = proofs(sqlite?.before ?? null, sources, true);
    const removesLocalProof = Array.from(previousManual.keys()).some(
      (key) => !nextManual.has(key) && !baseManual.has(key),
    );
    if (removesLocalProof) collisions++;
    const evidence = {
      added: [...nextProofs]
        .filter(([key]) => !previousProofs.has(key))
        .map(([, value]) => value),
      removed: [...previousProofs]
        .filter(([key]) => !nextProofs.has(key))
        .map(([, value]) => value),
    };
    const differences: ImportValueDiff[] = [];
    for (const field of new Set([...Object.keys(old), ...Object.keys(next)])) {
      if (
        change.target.kind === "row" &&
        (OMIT_REVIEW_DETAILS.has(field) || extraMetadata.has(field))
      )
        continue;
      const before = old[field];
      const after = next[field];
      if (!hasValue(before) && !hasValue(after)) continue;
      const changed = !equals(field, before, after);
      const local = !equals(field, base[field], before);
      if (
        !changed &&
        change.target.kind === "field" &&
        !selectedFields.has(field) &&
        !evidence.added.length &&
        !evidence.removed.length
      )
        continue;
      const status = !changed
        ? "UNCHANGED"
        : existing && local
          ? "CONFLICT"
          : !hasValue(before)
            ? "ADDED"
            : !hasValue(after)
              ? "REMOVED"
              : "MODIFIED";
      if (changed) fieldsChanged++;
      if (status === "CONFLICT") collisions++;
      const format = definitionFor(change, field, { ...old, ...next });
      differences.push({
        field,
        label: String(format?.label ?? labels[field] ?? field),
        status,
        before,
        after,
        committed: base[field],
        showCommitted: !!existing && local,
        ...(format ? { format } : {}),
      });
    }
    if (
      !differences.length &&
      !evidence.added.length &&
      !evidence.removed.length
    )
      continue;
    const row = change.target.kind === "row";
    const status =
      removesLocalProof ||
      differences.some((field) => field.status === "CONFLICT")
        ? "CONFLICT"
        : row && !change.before?.row
          ? "ADDED"
          : row && !change.after?.row
            ? "REMOVED"
            : differences.some((field) => field.status !== "UNCHANGED") ||
                evidence.added.length ||
                evidence.removed.length
              ? "MODIFIED"
              : "UNCHANGED";
    groups.push({
      key: change.id,
      category: change.group,
      label: row
        ? change.label
        : (differences[0]?.label ?? labels[change.label] ?? change.label),
      collection: change.target.collection,
      fields: differences,
      evidence,
      status,
    });
  }

  return {
    id: preview.id,
    ...(existing
      ? { targetId: existing.id, targetLabel: BurbotCore.displayName(existing) }
      : {}),
    status: collisions
      ? "CONFLICT"
      : !existing
        ? "NEW"
        : groups.some((group) => group.status !== "UNCHANGED")
          ? "MODIFIED"
          : "UNCHANGED",
    fieldsChanged,
    groups,
    issues: collisions
      ? [
          `Import nadpisałby lokalne zmiany w View (${collisions}). Porównaj je z wartościami zapisanymi w SQLite.`,
        ]
      : [],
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
  if (
    [
      "operatorId",
      "service_category_id",
      "original_file_source_id",
      "source_file_source_ids",
    ].includes(field.field)
  ) {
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
