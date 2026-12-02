import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const schema = readFileSync(resolve(root, "scripts/db/schema.sql"), "utf8");

function openMemoryDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(schema);
  return db;
}

test("SQLite schema creates typed business and provenance tables", () => {
  const db = openMemoryDb();
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name),
  );

  for (const table of [
    "workspace_state",
    "workspace_objects",
    "projects",
    "operators",
    "operator_contacts",
    "recruitments",
    "projects_operators",
    "recruitment_operators",
    "geography_groups",
    "geography_objects",
    "geographies",
    "extraction_rules",
    "field_evidence",
    "local_file_blobs",
    "file_sources",
    "import_sources",
    "financing_rules",
    "document_requirements",
  ]) {
    assert.ok(tables.has(table), `missing table ${table}`);
  }

  const projectColumns = new Set(
    db.prepare("PRAGMA table_info(projects)").all().map((row) => row.name),
  );
  assert.ok(projectColumns.has("refund_percent_min"));
  assert.ok(projectColumns.has("refund_percent_max"));
  for (const column of [
    "project_url",
    "documents_url",
    "documents_link_direct",
    "notes",
    "schedule_note",
    "technical_notes",
    "eligible_entities",
    "funding_conditions",
    "application_instructions",
    "funding_rules",
    "funding_verified_at",
    "funding_verification_url",
    "last_checked_at",
  ]) {
    assert.ok(projectColumns.has(column), `missing projects.${column}`);
  }
  assert.equal(projectColumns.has("operator_id"), false);

  const recruitmentColumns = new Set(
    db.prepare("PRAGMA table_info(recruitments)").all().map((row) => row.name),
  );
  assert.ok(recruitmentColumns.has("refund_percent_min"));
  assert.ok(recruitmentColumns.has("refund_percent_max"));
  assert.ok(recruitmentColumns.has("continuous"));
  assert.ok(recruitmentColumns.has("operator_id"));
  assert.ok(recruitmentColumns.has("source_number"));
  assert.ok(recruitmentColumns.has("start_time"));
  assert.ok(recruitmentColumns.has("end_time"));
  for (const column of [
    "planned_start_low_date",
    "planned_start_ceil_date",
    "planned_start_time",
    "planned_start_low_time",
    "planned_start_ceil_time",
    "planned_end_low_date",
    "planned_end_ceil_date",
    "planned_end_time",
    "planned_end_low_time",
    "planned_end_ceil_time",
    "planned_start_low_year",
    "planned_start_ceil_year",
    "planned_start_low_month",
    "planned_start_ceil_month",
    "planned_start_low_week",
    "planned_start_ceil_week",
    "planned_start_low_quarter",
    "planned_start_ceil_quarter",
    "planned_end_low_year",
    "planned_end_ceil_year",
    "planned_end_low_month",
    "planned_end_ceil_month",
    "planned_end_low_week",
    "planned_end_ceil_week",
    "planned_end_low_quarter",
    "planned_end_ceil_quarter",
  ]) {
    assert.ok(recruitmentColumns.has(column), `missing recruitments.${column}`);
  }
  assert.ok(recruitmentColumns.has("action_code"));
  assert.ok(recruitmentColumns.has("documents_url"));
  assert.ok(recruitmentColumns.has("data_source_url"));
  assert.ok(recruitmentColumns.has("direct_recruitment_link"));
  assert.ok(recruitmentColumns.has("notes"));
  assert.ok(recruitmentColumns.has("eligible_entities"));
  assert.ok(recruitmentColumns.has("funding_conditions"));
  assert.ok(recruitmentColumns.has("application_instructions"));
  assert.ok(recruitmentColumns.has("funding_rules"));
  assert.ok(recruitmentColumns.has("funding_verified_at"));
  assert.ok(recruitmentColumns.has("funding_verification_url"));
  assert.ok(recruitmentColumns.has("last_checked_at"));

  const operatorColumns = new Set(
    db.prepare("PRAGMA table_info(operators)").all().map((row) => row.name),
  );
  for (const column of [
    "role",
    "address",
    "email",
    "phone",
    "website",
    "notes",
    "created_at",
    "updated_at",
    "last_checked_at",
  ]) {
    assert.ok(operatorColumns.has(column), `missing operators.${column}`);
  }
  assert.ok(projectColumns.has("created_at"));
  assert.ok(projectColumns.has("updated_at"));
  assert.ok(recruitmentColumns.has("created_at"));
  assert.ok(recruitmentColumns.has("updated_at"));

  const workspaceColumns = new Set(
    db.prepare("PRAGMA table_info(workspace_objects)").all().map((row) => row.name),
  );
  assert.ok(workspaceColumns.has("last_checked_at"));

  const geographyColumns = new Set(
    db.prepare("PRAGMA table_info(geographies)").all().map((row) => row.name),
  );
  assert.ok(geographyColumns.has("operator_object_id"));
  assert.ok(geographyColumns.has("name"));
  assert.ok(geographyColumns.has("teryt_code"));
  assert.ok(geographyColumns.has("nuts_code"));
  assert.ok(!geographyColumns.has("value"));

  const recruitmentOperatorColumns = new Set(
    db
      .prepare("PRAGMA table_info(recruitment_operators)")
      .all()
      .map((row) => row.name),
  );
  for (const column of [
    "recruitment_id",
    "operator_id",
    "operator_type",
  ]) {
    assert.ok(
      recruitmentOperatorColumns.has(column),
      `missing recruitment_operators.${column}`,
    );
  }

  const localFileColumns = new Set(
    db.prepare("PRAGMA table_info(local_file_blobs)").all().map((row) => row.name),
  );
  for (const column of [
    "file_id",
    "name",
    "mime_type",
    "size_bytes",
    "content",
    "uploaded_at",
  ]) {
    assert.ok(localFileColumns.has(column), `missing local_file_blobs.${column}`);
  }

  const evidenceColumns = new Set(
    db.prepare("PRAGMA table_info(field_evidence)").all().map((row) => row.name),
  );
  for (const column of [
    "evidence_id",
    "object_id",
    "field",
    "target_kind",
    "target_id",
    "page_url",
    "selector_json",
    "extraction_json",
    "raw_value",
    "value_at_capture_json",
    "created_at",
  ]) {
    assert.ok(evidenceColumns.has(column), `missing field_evidence.${column}`);
  }

  assert.equal(db.pragma("user_version", { simple: true }), 18);
  db.close();
});

test("typed project row can share stable numeric id with workspace object", () => {
  const db = openMemoryDb();
  db.prepare(
    "INSERT INTO workspace_objects(object_id, object_type, values_json) VALUES (?, ?, ?)",
  ).run("project-uuid", "project", "{}");

  const { db_id: id } = db
    .prepare("SELECT db_id FROM workspace_objects WHERE object_id = ?")
    .get("project-uuid");

  db.prepare(
    `INSERT INTO projects(
       id, object_id, name, status, refund_percent_min, refund_percent_max
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    "project-uuid",
    "Generator Kompetencji 3.0",
    "AKTYWNY",
    50,
    80,
  );

  const row = db
    .prepare(
      "SELECT id, name, status, refund_percent_min, refund_percent_max FROM projects",
    )
    .get();
  assert.deepEqual(row, {
    id,
    name: "Generator Kompetencji 3.0",
    status: "AKTYWNY",
    refund_percent_min: 50,
    refund_percent_max: 80,
  });
  db.close();
});
