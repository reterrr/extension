import { stable } from "../commits/review";
import type { StoredReviewChange } from "../types/commit";
import type {
  ImportConflictReference,
  ImportConflictSide,
  ImportReviewSession,
} from "../types/importReview";
import type { LegacyStorageState } from "../types/legacy-storage";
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

export async function importConflictFingerprint(
  snapshot: unknown,
): Promise<string> {
  const bytes = new TextEncoder().encode(stable(snapshot));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export function setImportConflictResolutions(
  session: ImportReviewSession,
  conflicts: readonly ImportConflictReference[],
  side: ImportConflictSide,
  now: string,
): ImportReviewSession {
  if (
    conflicts.some(
      ({ objectId }) => session.statusByObjectId[objectId] !== "PENDING",
    )
  ) {
    throw new Error(
      "Niektóre konflikty zostały już zmienione. Odśwież porównanie.",
    );
  }
  const resolutions = { ...session.conflictResolutions };
  for (const { id, fingerprint } of conflicts) {
    resolutions[id] = { side, fingerprint };
  }
  return { ...session, conflictResolutions: resolutions, updatedAt: now };
}

type Row = Record<string, unknown>;
type AttachmentRows = Record<string, Row[]>;

/** Restore only the part of the staged proposal explicitly kept from View. */
export function keepImportChanges(
  proposed: LegacyStorageState,
  current: LegacyStorageState,
  kept: ReadonlyMap<StoredReviewChange, ReadonlySet<string> | null>,
) {
  const state = proposed as unknown as Row;
  for (const [change, fields] of kept) {
    const { target, before, after, objectId } = change;
    const object = proposed.objects.find((row) => row.id === objectId)!;
    const objectValues = object as unknown as Row;
    if (target.kind === "field") {
      for (const [map, key] of [
        ["values", "value"],
        ["evidence", "evidence"],
        ["manualFields", "manual"],
      ] as const) {
        if (before && Object.hasOwn(before, key)) {
          ((objectValues[map] ??= {}) as Row)[target.key] = before[key];
        } else if (objectValues[map]) {
          delete (objectValues[map] as Row)[target.key];
        }
      }
      if (BurbotSchema[object.type]?.primary === target.key) {
        object.label = current.objects.find(
          (row) => row.id === objectId,
        )?.label;
      }
    } else if (target.kind === "property") {
      if (before) objectValues[target.key] = before.value;
      else delete objectValues[target.key];
    } else if (target.kind === "row") {
      const local = before?.row as Row | undefined;
      const staged = after?.row as Row | undefined;
      const rows = state[target.collection!] as Row[] | undefined;
      if (fields && local && staged) {
        const row = { ...staged };
        for (const field of fields) {
          if (Object.hasOwn(local, field)) row[field] = local[field];
          else delete row[field];
        }
        state[target.collection!] = rows?.map((entry) =>
          entry === staged ? row : entry,
        );
      } else {
        state[target.collection!] = [
          ...(rows ?? []).filter((row) => row !== staged),
          ...(local ? [local] : []),
        ];
      }
    }

    const local = (before?.attachments ?? {}) as AttachmentRows;
    const staged = (after?.attachments ?? {}) as AttachmentRows;
    for (const collection of Object.keys({ ...local, ...staged })) {
      const included = (row: Row) => !fields || fields.has(String(row.field));
      const replaced = new Set((staged[collection] ?? []).filter(included));
      const retained = (local[collection] ?? []).filter(included);
      if (!replaced.size && !retained.length) continue;
      state[collection] = [
        ...((state[collection] ?? []) as Row[]).filter(
          (row) => !replaced.has(row),
        ),
        ...retained,
      ];
    }
  }
}
