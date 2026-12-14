/** Pure schema-driven preparation. Refuse lossy or ambiguous imports. */
import type {
  FieldDefinition, Identity, Registry, ResolvedBusinessObject, ValueDefinition,
} from "../backend-sync/types";
import { identityKey } from "../backend-sync/records";
import type { V2CommitRequest, V2FieldPatch, V2ObjectChange } from "./repository";
import type { V2Draft } from "./workspace";

function different(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);
}

function parseValue(
  proposed: unknown,
  definition: ValueDefinition,
  field: FieldDefinition,
  imported: Map<string, Identity>,
  registry: Registry,
): unknown {
  if (proposed === null || proposed === "") return null;
  switch (definition.type) {
    case "list":
      if (!Array.isArray(proposed) || !definition.item) throw new Error(field.localKey + ": expected array.");
      return proposed.map(value => parseValue(value, definition.item!, field, imported, registry));
    case "reference": {
      if (typeof proposed === "object" && proposed !== null) {
        const ref = proposed as Partial<Identity>;
        if (typeof ref.localObjectId !== "string" || typeof ref.localType !== "string") {
          throw new Error(field.localKey + ": invalid reference identity.");
        }
        if (!imported.has(identityKey(ref as Identity))) {
          throw new Error(field.localKey + ": reference must belong to this v2 View.");
        }
        return proposed;
      }
      if (typeof proposed !== "string") throw new Error(field.localKey + ": expected reference.");
      if (/^[1-9]\d*$/.test(proposed)) return proposed;
      const match = [...imported.values()].find(x => x.localObjectId === proposed && x.localType === field.references);
      if (match) return match;
      throw new Error(field.localKey + ": unresolved reference " + proposed);
    }
    case "source":
      if (typeof proposed !== "string" || !registry.sources.some(s => s.sourceId === proposed)) {
        throw new Error(field.localKey + ": Source must already be granted to this workspace.");
      }
      return proposed;
    case "enum": {
      let normalized = field.aliases && Object.hasOwn(field.aliases, String(proposed))
        ? field.aliases[String(proposed)] : proposed;
      if (typeof normalized === "string" && definition.enum_values?.some(v => typeof v === "number")) {
        const numeric = Number(normalized);
        if (Number.isFinite(numeric)) normalized = numeric;
      }
      if (!definition.enum_values?.includes(normalized as string | number)) {
        throw new Error(field.localKey + ": unsupported enum value.");
      }
      return normalized;
    }
    case "decimal":
      if (typeof proposed !== "string" && typeof proposed !== "number") throw new Error(field.localKey + ": expected decimal.");
      if (!Number.isFinite(Number(proposed))) throw new Error(field.localKey + ": invalid decimal.");
      return String(proposed);
    case "integer":
    case "biginteger":
      if (typeof proposed !== "number" && typeof proposed !== "string") throw new Error(field.localKey + ": expected integer.");
      if (!/^-?\d+$/.test(String(proposed))) throw new Error(field.localKey + ": invalid integer.");
      if (definition.type === "biginteger") return String(proposed);
      if (!Number.isSafeInteger(Number(proposed))) throw new Error(field.localKey + ": integer exceeds safe precision.");
      return Number(proposed);
    case "boolean":
      if (typeof proposed !== "boolean") throw new Error(field.localKey + ": expected boolean.");
      return proposed;
    case "string":
    case "text":
    case "date":
    case "datetime":
    case "time":
    case "url":
      if (typeof proposed !== "string") throw new Error(field.localKey + ": expected text.");
      return proposed;
    default:
      return proposed;
  }
}

export function prepareCommitV2(
  workspaceUuid: string, registry: Registry, drafts: V2Draft[], operationId: string,
): V2CommitRequest {
  if (registry.workspaceUuid !== workspaceUuid || !registry.permissions.commit) {
    throw new Error("v2 workspace or write permission mismatch.");
  }
  if (!drafts.length || drafts.length > 200) throw new Error("Select between 1 and 200 objects.");
  const identities = new Map<string, Identity>();
  for (const draft of drafts) {
    if (!draft.staged || draft.workspaceUuid !== workspaceUuid ||
        draft.schemaRevisionId !== registry.revisionId) {
      throw new Error("View schema revision or workspace changed; review again.");
    }
    const key = identityKey(draft.identity);
    if (identities.has(key)) throw new Error("Duplicate v2 identity in View.");
    identities.set(key, draft.identity);
  }
  const changes: V2ObjectChange[] = drafts.map(draft => {
    const kind = draft.identity.target?.kind ?? draft.identity.localType;
    const entity = registry.entities.find(item => item.localType === kind);
    if (!entity) throw new Error("Unknown v2 entity " + kind);
    if (draft.create && !registry.permissions.create) throw new Error("v2 creation permission denied.");
    if (!draft.create && (!draft.base?.businessObjectId || draft.base.businessEntityId !== entity.businessEntityId)) {
      throw new Error("Existing object requires a reviewed canonical base.");
    }
    if (draft.create && draft.base) throw new Error("New v2 object cannot use an old object head.");
    if (draft.identity.target) {
      const parent = identities.get(identityKey({
        localObjectId: draft.identity.localObjectId,
        localType: draft.identity.localType,
      }));
      // A nested edit is also valid when its server parent already exists.
      if (!parent && draft.create) {
        // Backend verifies existing parent binding; server may have it already.
      }
    }
    const fields: V2FieldPatch[] = [];
    const registered = new Map(entity.fields.map(f => [f.persistentKey, f]));
    for (const [key, raw] of Object.entries(draft.values)) {
      const field = registered.get(key);
      if (!field) throw new Error(kind + "." + key + ": not available in server schema.");
      const baseline = draft.base?.objectFields[key];
      if (field.readonly || field.definition.system || key.endsWith("_owner")) {
        // Existing server system values can be present in an edit snapshot.
        // Leave unchanged values alone; never attempt to write them.
        if (!draft.create && baseline && !different(raw, baseline.value)) continue;
        throw new Error(kind + "." + key + ": server-managed/read-only field.");
      }
      if (!draft.create && !baseline) throw new Error(kind + "." + key + ": missing original field head.");
      const value = parseValue(raw, field.definition, field, identities, registry);
      if (!draft.create && !different(value, baseline?.value)) continue;
      fields.push({
        persistentKey: key,
        fieldVersionId: field.fieldVersionId,
        expectedValueId: baseline?.valueId ?? null,
        ...(field.definition.type === "list"
          ? { expectedCollectionRevision: baseline?.collectionRevision ?? 0 } : {}),
        value,
      });
    }
    if (!fields.length) throw new Error(kind + ": no changed business fields in staged View.");
    return { identity: draft.identity, create: draft.create, fields };
  });
  return { workspaceUuid, schemaRevisionId: registry.revisionId, operationId, changes };
}

/** Copy a server object into a local editable View without overwriting canonical state. */
export function editDraft(workspaceUuid: string, object: ResolvedBusinessObject): V2Draft {
  const values = Object.fromEntries(
    Object.entries(object.objectFields)
      .filter(([key]) => !key.endsWith("_owner"))
      .map(([key, slot]) => [key, slot.value]),
  );
  return {
    workspaceUuid, identity: object.identity, create: false,
    schemaRevisionId: object.schemaRevisionId,
    base: object, values, staged: false,
    updatedAt: new Date().toISOString(),
  };
}

export function createDraft(
  workspaceUuid: string, schemaRevisionId: string, identity: Identity,
  values: Record<string, unknown> = {},
): V2Draft {
  return {
    workspaceUuid, schemaRevisionId, identity,
    create: true, base: null, values,
    staged: false, updatedAt: new Date().toISOString(),
  };
}
