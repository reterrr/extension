import { readFileSync } from "node:fs";

export const WORKSPACE_SCHEMA_VERSION = 18;
export const WORKSPACE_SCHEMA = readFileSync(
  new URL("./schema.sql", import.meta.url),
  "utf8",
);

export function assertWorkspaceState(state) {
  if (
    !state ||
    state.version !== 1 ||
    !Number.isSafeInteger(state.revision) ||
    state.revision < 0 ||
    !Array.isArray(state.objects) ||
    !Array.isArray(state.rules) ||
    (state.geographies !== undefined && !Array.isArray(state.geographies))
  ) {
    throw new Error("Invalid Burbot workspace state.");
  }
}

export function readWorkspaceState(db) {
  const row = db
    .prepare("SELECT revision, state_json FROM workspace_state WHERE id = 1")
    .get();
  if (!row) return null;
  const state = JSON.parse(row.state_json);
  assertWorkspaceState(state);
  if (state.revision !== row.revision)
    throw new Error("Workspace JSON and SQLite revisions disagree.");
  return state;
}

export function writeWorkspaceState(db, state) {
  assertWorkspaceState(state);
  db.prepare(
    `
    INSERT INTO workspace_state(id, revision, state_json, updated_at)
    VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      revision = excluded.revision,
      state_json = excluded.state_json,
      updated_at = excluded.updated_at
  `,
  ).run(state.revision, JSON.stringify(state), new Date().toISOString());
}

export function setWorkspaceSchemaVersion(db) {
  db.pragma(`user_version = ${WORKSPACE_SCHEMA_VERSION}`);
  db.prepare(
    `
    INSERT INTO app_meta(key, value) VALUES ('schema_version', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `,
  ).run(String(WORKSPACE_SCHEMA_VERSION));
}
