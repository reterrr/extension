// The backend's optional cross-repository test supplies a disposable registry on stdin.
// Produce a self-contained v18 fixture with the real local queue. Never start a worker.
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { createBackendSyncStore } from "../../scripts/db/backend-sync.mjs";
import {
  WORKSPACE_SCHEMA,
  writeWorkspaceState,
} from "../../scripts/db/workspace-state.mjs";

const { registry, count } = JSON.parse(readFileSync(0, "utf8"));
const db = new Database(":memory:");
db.exec(WORKSPACE_SCHEMA);
const store = createBackendSyncStore(db);
const origin = "https://fixture.invalid";
store.registry({ origin, registry });
store.continuous.configure({ origin, enabled: false });
const state = {
  version: 1,
  revision: 1,
  objects: [],
  operatorContacts: [],
  rules: [],
};
const putObject = db.prepare(
  "INSERT INTO workspace_objects(object_id,object_type,values_json) VALUES(?,?,?)",
);
const putContact = db.prepare(
  "INSERT INTO operator_contacts VALUES (?,?,?,?,?)",
);
for (let i = 0; i < count; i++) {
  const id = "operator-" + i;
  const values = { name: "Synthetic operator " + i };
  state.objects.push({ id, type: "operator", values });
  putObject.run(id, "operator", JSON.stringify(values));
  for (let n = 1; n <= 10; n++) {
    const row = {
      id: id + "-contact-" + n,
      objectId: id,
      kind: "EMAIL",
      variant_no: n,
      value: "private-" + n + "@example.invalid",
    };
    state.operatorContacts.push(row);
    putContact.run(row.id, id, row.kind, n, row.value);
  }
}
writeWorkspaceState(db, state);
store.continuous.enqueue(null, state);
process.stdout.write(db.serialize());
db.close();
