import type { ImportReviewSession } from "../types/importReview";
import type { EvidenceLocation } from "./resolveEvidence";

const collections = {
  file_source: "fileSources",
  document: "documentRequirements",
  geography: "geographies",
  operator_contact: "operatorContacts",
  funding: "financingRules",
} as const;

export function reviewFieldKey(location: EvidenceLocation) {
  const { objectId, target, field } = location;
  return JSON.stringify([
    objectId,
    target?.kind,
    target?.id,
    target && target.kind !== "funding" ? null : field,
  ]);
}

export function canExcludeReviewField(
  session: ImportReviewSession,
  location: EvidenceLocation,
) {
  const object = session.previewState.objects.find(
    (row) => row.id === location.objectId,
  );
  return (
    !!object &&
    (location.target !== undefined ||
      BurbotSchema[object.type]?.primary !== location.field)
  );
}

export function setReviewFieldExcluded(
  session: ImportReviewSession,
  location: EvidenceLocation,
  excluded: boolean,
  now: string,
) {
  if (
    session.statusByObjectId[location.objectId] !== "PENDING" ||
    !canExcludeReviewField(session, location)
  )
    throw new Error("Tę wartość można pominąć razem z całym obiektem.");
  const key = reviewFieldKey(location);
  const fields = (session.excludedFields ?? []).filter(
    (entry) => reviewFieldKey(entry) !== key,
  );
  session.excludedFields = excluded ? [...fields, location] : fields;
  session.updatedAt = now;
}

export function acceptedReviewValues(
  session: ImportReviewSession,
  objectId: string,
): ImportReviewSession {
  const excluded = session.excludedFields?.filter(
    (entry) => entry.objectId === objectId,
  );
  if (!excluded?.length) return session;
  const keys = new Set(excluded.map(reviewFieldKey));
  const preview = session.previewState;
  const state = {
    ...preview,
    objects: preview.objects.map((object) =>
      object.id === objectId ? structuredClone(object) : object,
    ),
  };
  const object = state.objects.find((row) => row.id === objectId)!;
  const excludedFiles = new Set(
    excluded.flatMap((entry) =>
      entry.target?.kind === "file_source" ? [entry.target.id] : [],
    ),
  );
  for (const { field, target } of excluded) {
    if (!target) {
      delete object.values[field];
      delete object.evidence?.[field];
      delete object.manualFields?.[field];
      continue;
    }
    const collection = collections[target.kind as keyof typeof collections];
    if (!collection) continue;
    const rows = state[collection] ?? [];
    const matches = (entry: {
      objectId?: unknown;
      id?: unknown;
      document_type_key?: unknown;
    }) =>
      entry.objectId === objectId &&
      String(entry.id ?? entry.document_type_key) === target.id;
    if (collection === "financingRules") {
      state.financingRules = state.financingRules?.map((row) => {
        if (!matches(row)) return row;
        const copy = { ...row };
        delete copy[field];
        return copy;
      });
      continue;
    }
    (state as unknown as Record<string, unknown>)[collection] = rows.filter(
      (entry) => !matches(entry),
    );
  }
  if (excludedFiles.size) {
    state.documentRequirements = state.documentRequirements
      ?.filter(
        (row) =>
          row.objectId !== objectId ||
          !excludedFiles.has(row.original_file_source_id ?? ""),
      )
      .map((row) =>
        row.objectId === objectId &&
        row.source_file_source_ids?.some((id) => excludedFiles.has(id))
          ? {
              ...row,
              source_file_source_ids: row.source_file_source_ids.filter(
                (id) => !excludedFiles.has(id),
              ),
            }
          : row,
      );
  }
  state.importTargetEvidence = preview.importTargetEvidence?.filter(
    (row) =>
      !keys.has(reviewFieldKey(row)) &&
      (row.objectId !== objectId ||
        row.target.kind !== "document" ||
        state.documentRequirements?.some(
          (entry) => entry.objectId === objectId && entry.id === row.target.id,
        )),
  );
  return { ...session, previewState: state };
}
