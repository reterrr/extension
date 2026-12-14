/** Explicit import into v2 View. Never writes canonical state while parsing. */
import "../domain/schema.js";
import "../domain/core.js";
import { importDocumentIntoState } from "../import/format";
import { localRecords } from "../backend-sync/records";
import type { Registry, Identity } from "../backend-sync/types";
import type { LegacyStorageState } from "../types/legacy-storage";
import { createDraft, prepareCommitV2 } from "./prepare";
import type { V2Draft } from "./workspace";

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const nestedMetadata = new Set([
  "id", "objectId", "importKey", "createdAt", "updatedAt", "copiedAt",
  "copiedFromProjectId", "copiedFromGeographyId",
]);

export interface ImportPreview {
  drafts: V2Draft[];
  format: string;
}

export function previewV2Import(input: unknown, workspaceUuid: string, registry: Registry): ImportPreview {
  if (!isObject(input)) throw new Error("Expected a JSON document.");
  if (registry.workspaceUuid !== workspaceUuid) throw new Error("Import workspace mismatch.");
  if (isObject(input) && typeof input.revision === "number") {
    throw new Error("Old SQLite workspace backups cannot be imported into a fresh v2 workspace.");
  }

  let entries: Array<{ identity: Identity; values: Record<string, unknown> }>;
  let format: string;
  if (input.format === "burbot-backend-v2" && input.version === 1 && Array.isArray(input.objects)) {
    format = input.format;
    const allowedRoot = new Set(["format", "version", "objects"]);
    for (const key of Object.keys(input)) {
      if (!allowedRoot.has(key)) throw new Error("v2 import contains unsupported top-level data: " + key);
    }
    entries = input.objects.map((raw: unknown, index: number) => {
      if (!isObject(raw) || !isObject(raw.identity) || !isObject(raw.values)) {
        throw new Error("Invalid v2 import entry " + index);
      }
      for (const key of Object.keys(raw)) {
        if (!["identity", "values"].includes(key)) {
          throw new Error("v2 import entry contains unsupported metadata: " + key);
        }
      }
      for (const key of Object.keys(raw.identity)) {
        if (!["localObjectId", "localType", "target"].includes(key)) {
          throw new Error("Unexpected v2 identity property: " + key);
        }
      }
      if (isObject(raw.identity.target)) {
        for (const key of Object.keys(raw.identity.target)) {
          if (!["kind", "id"].includes(key)) throw new Error("Unsupported nested identity metadata: " + key);
        }
      }
      const identity = raw.identity as Identity;
      if (typeof identity.localObjectId !== "string" ||
          typeof identity.localType !== "string" || !identity.localObjectId ||
          (identity.target && (
            typeof identity.target.kind !== "string" || typeof identity.target.id !== "string"
          ))) {
        throw new Error("Invalid v2 import identity " + index);
      }
      return { identity, values: raw.values as Record<string, unknown> };
    });
  } else {
    format = "burbot-portable-v1";
    if (input.version !== 1 && input.format !== "burbot-ai-view") {
      throw new Error("Unsupported import format. Use burbot-backend-v2 v1 or a supported portable import.");
    }
    const state = importDocumentIntoState(
      BurbotCore.empty(), input, 0,
      () => crypto.randomUUID(), new Date().toISOString(),
    ) as LegacyStorageState;
    // Provenance is not disposable metadata. Until backend-first Sources,
    // Snapshot and Selector writes exist, block imports requiring them.
    const hasEvidence = (state.objects ?? []).some(o =>
      o.sourceUrl || Object.values(o.evidence ?? {}).some(x => x.length > 0),
    ) || (state.rules ?? []).length > 0 || (state.importSources ?? []).length > 0 ||
      (state.fieldEvidence ?? []).length > 0 ||
      (state.importTargetEvidence ?? []).length > 0;
    if (hasEvidence) {
      throw new Error(
        "Import contains Sources, snapshots or evidence. V2 cannot commit them safely yet; " +
        "nothing was imported. Use a business-only v2 JSON or wait for backend-first provenance support.",
      );
    }
    if ((state.fileSources ?? []).length > 0) {
      throw new Error(
        "Physical file sources require backend-first file storage. No data was imported.",
      );
    }
    entries = localRecords(state).map(record => {
      const kind = record.identity.target?.kind ?? record.identity.localType;
      const entity = registry.entities.find(x => x.localType === kind);
      if (!entity) throw new Error("Server has no v2 entity " + kind);
      const values: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record.values)) {
        if (nestedMetadata.has(key)) continue;
        if (key.endsWith("_owner")) continue; // Server owns nested relationships.
        const match = entity.fields.find(field => field.localKey === key || field.persistentKey === key);
        if (!match) {
          if (value !== undefined && value !== null && value !== "") {
            throw new Error(kind + "." + key + ": unsupported nonempty portable field; import blocked.");
          }
          continue;
        }
        if (Object.hasOwn(values, match.persistentKey)) {
          throw new Error(kind + "." + key + ": duplicate mapped field.");
        }
        values[match.persistentKey] = value;
      }
      return { identity: record.identity, values };
    });
  }
  if (!entries.length || entries.length > 200) {
    throw new Error("Import supports 1–200 reviewed v2 objects at once.");
  }
  const drafts = entries.map(({ identity, values }) => ({
    ...createDraft(workspaceUuid, registry.revisionId, identity, values),
    staged: true,
  }));
  // Schema validation before a single draft is saved. No source or evidence
  // is silently dropped; all canonical field types/references are checked.
  prepareCommitV2(workspaceUuid, registry, drafts, crypto.randomUUID());
  return { drafts, format };
}
