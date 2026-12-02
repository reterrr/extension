import {
  geographyEvidenceField,
  geographyFields,
} from "../domain/geography.js";
import type {
  ImportProvenance,
  ImportedEvidence,
  LegacyStorageState,
  LegacyStoredObject,
} from "../types/legacy-storage";
import { hasTextEvidence, sameEvidenceValue } from "./provenance.js";

const targetCollections = {
  funding: "financingRules",
  file_source: "fileSources",
  document: "documentRequirements",
  geography: "geographies",
  operator_contact: "operatorContacts",
} as const;

export type EvidenceTarget = { kind: string; id: string };

export function evidenceTargetValue(
  state: LegacyStorageState,
  object: LegacyStoredObject,
  field: string,
  target?: EvidenceTarget,
): {
  value: unknown;
  identity?: unknown;
  definition?: Record<string, unknown>;
  label?: string;
} {
  if (!target || target.kind === "object") {
    const definition = BurbotSchema[object.type]?.fields?.[field];
    return {
      value: object.values[field],
      definition,
      label: definition?.label,
    };
  }
  const collection =
    targetCollections[target.kind as keyof typeof targetCollections];
  const row = (collection ? state[collection] : undefined)?.find(
    (entry) =>
      entry.objectId === object.id &&
      String(
        entry.id ??
          ("document_type_key" in entry ? entry.document_type_key : undefined),
      ) === target.id,
  ) as Record<string, any> | undefined;
  if (!row) return { value: undefined };
  if (target.kind === "geography" && field === geographyEvidenceField) {
    return {
      value: row.name,
      identity: [
        geographyFields(row as Parameters<typeof geographyFields>[0]),
        row.operatorId,
        row.role,
      ],
      label: [row.name, row.terytCode ?? row.nutsCode]
        .filter(Boolean)
        .join(" · "),
    };
  }
  const definition =
    target.kind === "funding"
      ? BurbotFunding.fields[field]
      : target.kind === "document"
        ? BurbotDocuments.fields[field]
        : target.kind === "operator_contact"
          ? BurbotOperatorContacts.fields[row.kind as "EMAIL" | "PHONE"]?.value
          : undefined;
  const label =
    row.label ?? row.display_name ?? row.importKey ?? row.kind ?? target.kind;
  return {
    value: row[field],
    definition,
    label: `${label} · ${definition?.label ?? field}`,
  };
}

export function evidenceValueStatus(
  proof: ImportedEvidence,
  { value, definition }: ReturnType<typeof evidenceTargetValue>,
  state: LegacyStorageState,
): ImportProvenance["value_status"] {
  const provenance = proof.provenance;
  if (!provenance) return undefined;
  if (provenance.mode === "reference") return "supporting";
  if (!hasTextEvidence(proof)) return "needs_review";

  const normalize = (raw: unknown) => {
    if (typeof raw !== "string" && sameEvidenceValue(raw, value)) return raw;
    if (definition && definition.type !== "reference") {
      try {
        return BurbotCore.coerceField(raw, definition, state);
      } catch {
        return undefined;
      }
    }
    return raw;
  };
  if (provenance.mode === "copy") {
    const comparable = typeof value === "boolean" ? String(value) : value;
    return sameEvidenceValue(normalize(proof.rawValue), comparable) ||
      sameEvidenceValue(normalize(proof.rawValue), value)
      ? "verified"
      : "conflict";
  }
  const percentage =
    definition?.type === "percentage"
      ? /^(?:(?:maksymalnie|do|nie więcej niż)\s+)?(\d{1,3}(?:[.,]\d+)?\s*%)\.?$/i.exec(
          proof.rawValue.trim(),
        )?.[1]
      : undefined;
  const declared = provenance.claimed_value ?? percentage;
  const candidate = declared === undefined ? undefined : normalize(declared);
  if (candidate !== undefined && !sameEvidenceValue(candidate, value))
    return "conflict";
  return "needs_review";
}

export function labelEvidenceValue(value: unknown): string {
  return typeof value === "string"
    ? value
    : value === undefined
      ? ""
      : JSON.stringify(value);
}

export function staleEvidence(
  previous: LegacyStorageState,
  next: LegacyStorageState,
  objectId: string,
  nestedOnly = false,
) {
  const before = previous.objects.find((object) => object.id === objectId);
  const after = next.objects.find((object) => object.id === objectId);
  const changed = (field: string, target?: EvidenceTarget) => {
    if (!before || !after) return true;
    const old = evidenceTargetValue(previous, before, field, target);
    const current = evidenceTargetValue(next, after, field, target);
    return (
      !sameEvidenceValue(old.value, current.value) ||
      !sameEvidenceValue(old.identity, current.identity)
    );
  };
  if (!nestedOnly && after?.evidence) {
    const filtered = Object.fromEntries(
      Object.entries(after.evidence).filter(([field]) => !changed(field)),
    );
    if (Object.keys(filtered).length) after.evidence = filtered;
    else delete after.evidence;
  }
  if (next.importTargetEvidence)
    next.importTargetEvidence = next.importTargetEvidence.filter(
      (proof) =>
        proof.objectId !== objectId || !changed(proof.field, proof.target),
    );
}
