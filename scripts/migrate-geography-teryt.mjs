import { config } from "dotenv";
import Database from "better-sqlite3";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { mkdtempSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { geographyKey } from "../src/shared/domain/geography.js";
import {
  convertGeographyInput,
  geographyCatalogSources,
  GeographyResolutionError,
} from "../src/shared/domain/geographyCatalog.js";
import {
  duplicateGeographyConditions,
  insertGeographyObject,
  syncGeographies,
  validateGeographies,
} from "./db/geography.mjs";
import {
  readWorkspaceState,
  setWorkspaceSchemaVersion,
  WORKSPACE_SCHEMA,
  WORKSPACE_SCHEMA_VERSION,
  writeWorkspaceState,
} from "./db/workspace-state.mjs";

config({ quiet: true });

const legacyTables = {
  POLSKA: "polska_objects",
  WOJEWODZTWO: "wojewodztwo_objects",
  PODREGION: "podregion_objects",
  POWIAT: "powiat_objects",
  GMINA: "gmina_objects",
  MIASTO_NA_PRAWACH_POWIATU: "miasto_na_prawach_powiatu_objects",
};

function verifyIntegrity(db) {
  const integrity = db.pragma("integrity_check");
  if (integrity.length !== 1 || integrity[0].integrity_check !== "ok")
    throw new Error(
      `SQLite integrity_check failed: ${JSON.stringify(integrity)}`,
    );
  const foreignKeys = db.pragma("foreign_key_check");
  if (foreignKeys.length)
    throw new Error(
      `SQLite foreign_key_check failed: ${JSON.stringify(foreignKeys)}`,
    );
}

function verifySchema(db) {
  const version = db.pragma("user_version", { simple: true });
  const expectedColumns = new Map([
    ["workspace_state", ["id", "revision", "state_json"]],
    ["workspace_objects", ["object_id"]],
    ["geography_groups", ["id", "object_id"]],
    [
      "geographies",
      [
        "id",
        "legacy_id",
        "object_id",
        "geography_group_id",
        "type",
        "role",
        "geography_object_id",
        "operator_object_id",
        ...(version === WORKSPACE_SCHEMA_VERSION
          ? ["name", "teryt_code", "nuts_code"]
          : ["value"]),
      ],
    ],
    ...(version === WORKSPACE_SCHEMA_VERSION
      ? [
          [
            "geography_objects",
            ["id", "type", "name", "teryt_code", "nuts_code"],
          ],
        ]
      : Object.values(legacyTables).map((table) => [table, ["id", "value"]])),
  ]);
  if (version !== 17 && version !== WORKSPACE_SCHEMA_VERSION)
    throw new Error(
      `Unsupported SQLite schema version ${version}. Expected 17 or ${WORKSPACE_SCHEMA_VERSION}.`,
    );
  for (const [table, columns] of expectedColumns) {
    const actual = new Set(
      db.pragma(`table_info(${table})`).map((row) => row.name),
    );
    if (
      columns.some((name) => !actual.has(name)) ||
      (version === WORKSPACE_SCHEMA_VERSION &&
        table === "geographies" &&
        actual.has("value"))
    ) {
      throw new Error(
        `Unexpected columns in the ${table} table for schema version ${version}.`,
      );
    }
  }
  const metadata = db
    .prepare("SELECT value FROM app_meta WHERE key = 'schema_version'")
    .get();
  if (metadata && metadata.value !== String(version))
    throw new Error("SQLite schema version and app_meta disagree.");
  return version;
}

// A stopped service is required. Detect the configured HTTP service as well as
// guarding the backup-to-transaction interval against concurrent SQLite writes.
async function verifyServiceStopped(databasePath) {
  const host = process.env.BURBOT_DB_HOST || "127.0.0.1";
  const port = process.env.BURBOT_DB_PORT || "8765";
  let info;
  try {
    const response = await fetch(`http://${host}:${port}/info`, {
      signal: AbortSignal.timeout(1000),
    });
    if (response.ok) info = await response.json();
  } catch {
    return;
  }
  if (
    info?.engine === "sqlite-file" &&
    typeof info.path === "string" &&
    realpathSync(info.path) === realpathSync(databasePath)
  ) {
    throw new Error(
      "Stop the Burbot DB service using this database before applying the migration.",
    );
  }
}

function reportFailure(report, location, error) {
  const issue = {
    ...location,
    reason:
      error instanceof GeographyResolutionError
        ? error.reason
        : "invalid-record",
    message: error.message,
    ...(error.candidates?.length ? { candidates: error.candidates } : {}),
  };
  report.issues.push(issue);
  if (issue.reason === "ambiguous") report.ambiguousMappings.push(issue);
  if (issue.reason === "invalid-code") report.invalidCodes.push(issue);
  if (issue.reason === "missing-code")
    report.recordsWithMissingCodes.push(issue);
}

function readDictionary(db, version, report) {
  const byId = new Map();
  const byIdentity = new Map();
  const dictionaries =
    version === 17
      ? Object.entries(legacyTables).flatMap(([type, table]) =>
          db
            .prepare(`SELECT id, value FROM ${table} ORDER BY id`)
            .all()
            .map((row) => ({ type, ...row })),
        )
      : db
          .prepare("SELECT * FROM geography_objects ORDER BY type, id")
          .all()
          .map(({ id, type, name, teryt_code, nuts_code }) => ({
            id,
            type,
            name,
            terytCode: teryt_code,
            ...(nuts_code === null ? {} : { nutsCode: nuts_code }),
          }));
  for (const row of dictionaries) {
    const location = {
      storage: "dictionary",
      type: row.type,
      id: row.id,
      value: row.value,
    };
    try {
      const identity = convertGeographyInput(row);
      if (version !== 17 && row.name !== identity.name)
        throw new Error(
          "Stored dictionary name differs from the official name.",
        );
      const key = geographyKey(identity);
      if (byIdentity.has(key)) {
        const ids = [byIdentity.get(key), row.id];
        report.duplicateIdentities.push({ storage: "dictionary", key, ids });
        throw new Error(
          `Dictionary IDs ${ids.join(", ")} refer to the same official identity.`,
        );
      }
      byIdentity.set(key, row.id);
      byId.set(`${row.type}:${row.id}`, { id: row.id, ...identity });
    } catch (error) {
      reportFailure(report, location, error);
    }
  }
  return byId;
}

function otherFields(row) {
  const { value, name, terytCode, nutsCode, ...rest } = row;
  return rest;
}

function planWorkspace(db, version, report) {
  const state = readWorkspaceState(db);
  report.revisionBefore = report.revisionAfter = state?.revision ?? 0;
  const rows = state?.geographies ?? [];
  report.totalGeographicalRecords = rows.length;
  const migrated = [];
  for (const row of rows) {
    const location = {
      storage: "workspace",
      id: row?.id,
      type: row?.type,
      value: row?.value,
    };
    try {
      const identity = convertGeographyInput(row);
      const next = { ...otherFields(row), ...identity };
      if (isDeepStrictEqual(row, next)) report.alreadyCanonical++;
      else if (version === WORKSPACE_SCHEMA_VERSION)
        throw new Error("Row is not in the canonical format.");
      migrated.push(next);
      if (next.type === "POLSKA") report.countryRecordsWithoutTerc++;
    } catch (error) {
      reportFailure(report, location, error);
    }
  }
  const candidate =
    state &&
    ("geographies" in state
      ? { ...state, geographies: migrated }
      : { ...state });
  if (candidate && !report.issues.length) {
    try {
      // Existing duplicate assignments keep their individual IDs and evidence.
      validateGeographies(candidate, candidate);
    } catch (error) {
      reportFailure(report, { storage: "workspace" }, error);
    }
  }
  for (const { key, ids } of duplicateGeographyConditions(migrated))
    report.duplicateIdentities.push({ storage: "workspace", key, ids });

  const dictionaries = readDictionary(db, version, report);
  const oldRows = db.prepare("SELECT * FROM geographies ORDER BY id").all();
  const oldById = new Map(oldRows.map((row) => [row.legacy_id, row]));
  const canonicalById = new Map(migrated.map((row) => [row.id, row]));
  const originalIds = new Set(rows.map((row) => row?.id));
  const groups = new Map(
    db
      .prepare("SELECT id, object_id FROM geography_groups")
      .all()
      .map(({ id, object_id }) => [id, object_id]),
  );
  for (const stored of oldRows) {
    const row = canonicalById.get(stored.legacy_id);
    if (!row && originalIds.has(stored.legacy_id)) continue; // Already reported.
    const location = {
      storage: "materialized",
      id: stored.legacy_id,
      type: stored.type,
      value: stored.value,
    };
    try {
      if (!row)
        throw new Error("SQLite geography has no matching Workspace record.");
      const dictionary = dictionaries.get(
        `${stored.type}:${stored.geography_object_id}`,
      );
      const sameIdentity =
        version === 17
          ? geographyKey(
              convertGeographyInput({ type: stored.type, value: stored.value }),
            ) === geographyKey(row)
          : stored.name === row.name &&
            stored.teryt_code === row.terytCode &&
            stored.nuts_code === (row.nutsCode ?? null);
      if (
        !dictionary ||
        geographyKey(dictionary) !== geographyKey(row) ||
        !sameIdentity ||
        stored.object_id !== row.objectId ||
        stored.role !== row.role ||
        stored.operator_object_id !== (row.operatorId || null) ||
        groups.get(stored.geography_group_id) !== row.objectId
      ) {
        throw new Error(
          "SQLite geography disagrees with its Workspace identity or relationships.",
        );
      }
    } catch (error) {
      reportFailure(report, location, error);
    }
  }

  report.materializedRowsToCreate = migrated.filter(
    (row) => !oldById.has(row.id),
  ).length;
  if (version === WORKSPACE_SCHEMA_VERSION && report.materializedRowsToCreate)
    reportFailure(
      report,
      { storage: "materialized" },
      new Error("Canonical geography rows are missing in SQLite."),
    );
  report.preservedRelationships = {
    geographyRows: migrated.length,
    geographyGroups: groups.size,
    dictionaryRows: dictionaries.size,
    operatorReferences: migrated.filter((row) => row.operatorId).length,
    independentCopies: migrated.filter(
      (row) => row.copiedFromProjectId || row.copiedFromGeographyId,
    ).length,
    selectorRules: (state?.rules ?? []).filter(
      (row) => row.target?.kind === "geography",
    ).length,
    fieldEvidence: (state?.fieldEvidence ?? []).filter(
      (row) => row.target?.kind === "geography",
    ).length,
    importedEvidence: (state?.importTargetEvidence ?? []).filter(
      (row) => row.target?.kind === "geography",
    ).length,
  };
  const sequence = db
    .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'geographies'")
    .get()?.seq;
  return { candidate, dictionaries, oldRows, oldById, groups, sequence };
}

function applyPlan(db, plan, report) {
  db.exec(
    `DROP TABLE geographies; ${Object.values(legacyTables)
      .map((table) => `DROP TABLE ${table};`)
      .join("\n")}`,
  );
  db.exec(WORKSPACE_SCHEMA);
  if (plan.sequence !== undefined) {
    db.prepare(
      "INSERT INTO sqlite_sequence(name, seq) VALUES ('geographies', ?)",
    ).run(plan.sequence);
  }
  for (const row of plan.dictionaries.values())
    insertGeographyObject(db, row.id, row);
  const state = plan.candidate;
  if (state) {
    state.revision++;
    const rowIds = new Map(
      plan.oldRows.map(({ id, legacy_id }) => [legacy_id, id]),
    );
    const groupByObject = syncGeographies(db, state, {
      rowIds,
      pruneGroups: false,
    });
    // Normal databases already have these links. Repair missing links when
    // serialized geography needs to be materialized for the first time.
    for (const table of ["projects", "recruitments"]) {
      const linkGroup = db.prepare(
        `UPDATE ${table} SET geography_group_id = ? WHERE object_id = ? AND geography_group_id IS NULL`,
      );
      for (const [objectId, groupId] of groupByObject)
        linkGroup.run(groupId, objectId);
    }
    writeWorkspaceState(db, state);
  }
  setWorkspaceSchemaVersion(db);

  const actual = db.prepare("SELECT * FROM geographies").all();
  const expected = new Map(
    (state?.geographies ?? []).map((row) => [row.id, row]),
  );
  const groups = new Map(
    db
      .prepare("SELECT id, object_id FROM geography_groups")
      .all()
      .map(({ id, object_id }) => [id, object_id]),
  );
  if (
    actual.length !== expected.size ||
    !isDeepStrictEqual(readWorkspaceState(db), state)
  )
    throw new Error(
      "The migrated geography count or Workspace JSON failed verification.",
    );
  for (const row of actual) {
    const next = expected.get(row.legacy_id);
    const old = plan.oldById.get(row.legacy_id);
    if (
      !next ||
      row.name !== next.name ||
      row.type !== next.type ||
      row.role !== next.role ||
      row.teryt_code !== next.terytCode ||
      row.nuts_code !== (next.nutsCode ?? null) ||
      row.object_id !== next.objectId ||
      row.operator_object_id !== (next.operatorId || null) ||
      groups.get(row.geography_group_id) !== next.objectId ||
      (old &&
        (old.id !== row.id ||
          old.geography_group_id !== row.geography_group_id ||
          old.geography_object_id !== row.geography_object_id))
    ) {
      throw new Error(
        `The migrated geography ${row.legacy_id} failed verification.`,
      );
    }
  }
  for (const [id, objectId] of plan.groups) {
    if (groups.get(id) !== objectId)
      throw new Error(`Geography group ${id} changed.`);
  }
  verifyIntegrity(db);
  return state?.revision ?? report.revisionBefore;
}

async function main() {
  const report = {
    status: "failed",
    database: null,
    mode: null,
    sources: geographyCatalogSources,
    schemaVersionBefore: null,
    schemaVersionAfter: null,
    revisionBefore: null,
    revisionAfter: null,
    backupPath: null,
    totalGeographicalRecords: 0,
    recordsMigrated: 0,
    recordsToMigrate: 0,
    alreadyCanonical: 0,
    countryRecordsWithoutTerc: 0,
    recordsWithMissingCodes: [],
    ambiguousMappings: [],
    duplicateIdentities: [],
    invalidCodes: [],
    issues: [],
    preservedRelationships: null,
  };
  let db;
  try {
    const { values } = parseArgs({
      options: {
        db: { type: "string" },
        "dry-run": { type: "boolean" },
        apply: { type: "boolean" },
      },
    });
    if (Boolean(values.apply) === Boolean(values["dry-run"]))
      throw new Error("Specify exactly one of --dry-run or --apply.");
    report.mode = values.apply ? "apply" : "dry-run";
    report.database = resolve(
      values.db ?? process.env.BURBOT_DB_PATH ?? "./data/burbot.sqlite",
    );
    if (values.apply) await verifyServiceStopped(report.database);
    db = new Database(report.database, {
      fileMustExist: true,
      readonly: !values.apply,
    });
    db.pragma("foreign_keys = ON");
    const dataVersion = db.pragma("data_version", { simple: true });
    const version = verifySchema(db);
    report.schemaVersionBefore = report.schemaVersionAfter = version;
    verifyIntegrity(db);

    if (values.apply && version === 17) {
      const backupDirectory = mkdtempSync(
        join(dirname(report.database), "burbot-geography-backup-"),
      );
      const path = join(backupDirectory, "burbot.sqlite");
      const backup = await db.backup(path);
      if (backup.remainingPages !== 0)
        throw new Error("SQLite backup did not finish.");
      const copy = new Database(path, { fileMustExist: true, readonly: true });
      try {
        verifyIntegrity(copy);
      } finally {
        copy.close();
      }
      report.backupPath = path;
    }

    const processDatabase = db.transaction(() => {
      if (db.pragma("data_version", { simple: true }) !== dataVersion)
        throw new Error(
          "Another connection changed SQLite. Stop the service and retry.",
        );
      const plan = planWorkspace(db, version, report);
      report.recordsToMigrate =
        (plan.candidate?.geographies?.length ?? 0) - report.alreadyCanonical;
      if (report.issues.length) return "blocked";
      if (version === WORKSPACE_SCHEMA_VERSION) return "already-applied";
      if (!values.apply) return "dry-run";
      return { revision: applyPlan(db, plan, report) };
    });
    const outcome = values.apply
      ? processDatabase.immediate()
      : processDatabase.deferred();
    if (typeof outcome === "string") {
      report.status = outcome;
    } else {
      report.status = "applied";
      report.schemaVersionAfter = WORKSPACE_SCHEMA_VERSION;
      report.revisionAfter = outcome.revision;
      report.recordsMigrated = report.recordsToMigrate;
    }
  } catch (error) {
    reportFailure(report, { storage: "database" }, error);
  } finally {
    db?.close();
  }
  console.log(JSON.stringify(report, null, 2));
  if (report.status === "failed" || report.status === "blocked")
    process.exitCode = 1;
}

await main();
