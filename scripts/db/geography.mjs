import {
  geographyConditionKey,
  geographyKey,
  geographyRoles,
} from "../../src/shared/domain/geography.js";
import { resolveGeography } from "../../src/shared/domain/geographyCatalog.js";

export function duplicateGeographyConditions(rows) {
  const idsByCondition = new Map();
  for (const row of rows) {
    const key = geographyConditionKey(row);
    const ids = idsByCondition.get(key) ?? [];
    ids.push(row.id);
    idsByCondition.set(key, ids);
  }
  return [...idsByCondition]
    .filter(([, ids]) => ids.length > 1)
    .map(([key, ids]) => ({ key, ids }));
}

export function validateGeographies(state, previous) {
  const rows = state.geographies ?? [];
  const ids = new Set();
  const objects = new Map(state.objects.map((object) => [object.id, object]));
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || !row.id || ids.has(row.id))
      throw new Error("Geography rows must have unique, nonempty IDs.");
    ids.add(row.id);
    const identity = resolveGeography(row);
    if (
      Object.hasOwn(row, "value") ||
      row.name !== identity.name ||
      row.nutsCode !== identity.nutsCode
    )
      throw new Error(
        `Geography ${row.id} must use its canonical name and code fields.`,
      );
    if (!Object.hasOwn(geographyRoles, row.role))
      throw new Error(`Geography ${row.id} has an invalid role.`);
    if (!["project", "recruitment"].includes(objects.get(row.objectId)?.type))
      throw new Error(
        `Geography ${row.id} must reference a project or recruitment.`,
      );
    if (row.operatorId && objects.get(row.operatorId)?.type !== "operator")
      throw new Error(
        `Geography ${row.id} must reference an existing operator.`,
      );
  }

  const allowed = new Map(
    duplicateGeographyConditions(previous?.geographies ?? []).map(
      ({ key, ids }) => [key, new Set(ids)],
    ),
  );
  for (const { key, ids } of duplicateGeographyConditions(rows)) {
    if (!ids.every((id) => allowed.get(key)?.has(id)))
      throw new Error(`Duplicate geography condition: ${ids.join(", ")}.`);
  }
}

export function insertGeographyObject(db, id, row) {
  db.prepare(
    `
    INSERT INTO geography_objects(id, type, name, teryt_code, nuts_code)
    VALUES (?, ?, ?, ?, ?)
  `,
  ).run(id, row.type, row.name, row.terytCode, row.nutsCode ?? null);
}

/**
 * Materialize only geography. Groups and dictionary IDs are reused for the
 * same object and code; the migration may also supply the old assignment IDs.
 */
export function syncGeographies(
  db,
  state,
  { rowIds = new Map(), pruneGroups = true } = {},
) {
  const groupByObject = new Map();
  const groups = new Map(
    db
      .prepare("SELECT id, object_id FROM geography_groups")
      .all()
      .map(({ id, object_id }) => [object_id, id]),
  );
  const dictionaryIds = new Map();
  const maxIdByType = new Map();
  for (const { id, type, teryt_code, nuts_code } of db
    .prepare("SELECT * FROM geography_objects")
    .all()) {
    dictionaryIds.set(
      geographyKey({ type, terytCode: teryt_code, nutsCode: nuts_code }),
      id,
    );
    maxIdByType.set(type, Math.max(id, maxIdByType.get(type) ?? 0));
  }
  const insertGroup = db.prepare(
    "INSERT INTO geography_groups(object_id) VALUES (?)",
  );
  const save = db.prepare(`
    INSERT INTO geographies(
      id, legacy_id, object_id, geography_group_id, type, role,
      geography_object_id, name, teryt_code, nuts_code, operator_object_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(legacy_id) DO UPDATE SET
      object_id = excluded.object_id,
      geography_group_id = excluded.geography_group_id,
      type = excluded.type,
      role = excluded.role,
      geography_object_id = excluded.geography_object_id,
      name = excluded.name,
      teryt_code = excluded.teryt_code,
      nuts_code = excluded.nuts_code,
      operator_object_id = excluded.operator_object_id
  `);
  const wanted = new Set();
  for (const row of state.geographies ?? []) {
    const { id, objectId, type, role, name, terytCode, nutsCode, operatorId } =
      row;
    let group = groupByObject.get(objectId);
    if (group === undefined) {
      group =
        groups.get(objectId) ??
        Number(insertGroup.run(objectId).lastInsertRowid);
      groupByObject.set(objectId, group);
    }
    const key = geographyKey(row);
    let dictionaryId = dictionaryIds.get(key);
    if (dictionaryId === undefined) {
      dictionaryId = (maxIdByType.get(type) ?? 0) + 1;
      insertGeographyObject(db, dictionaryId, row);
      maxIdByType.set(type, dictionaryId);
      dictionaryIds.set(key, dictionaryId);
    }
    save.run(
      rowIds.get(id) ?? null,
      id,
      objectId,
      group,
      type,
      role,
      dictionaryId,
      name,
      terytCode,
      nutsCode ?? null,
      operatorId || null,
    );
    wanted.add(id);
  }

  const remove = db.prepare("DELETE FROM geographies WHERE legacy_id = ?");
  for (const { legacy_id } of db
    .prepare("SELECT legacy_id FROM geographies")
    .all()) {
    if (!wanted.has(legacy_id)) remove.run(legacy_id);
  }
  if (pruneGroups)
    db.exec(`
    DELETE FROM geography_groups
    WHERE NOT EXISTS (SELECT 1 FROM geographies WHERE geography_group_id = geography_groups.id)
  `);
  return groupByObject;
}
