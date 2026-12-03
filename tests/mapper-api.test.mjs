import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createPortableExport } from "../src/shared/export/portableExport.js";

const token = "mapper-disposable-fixture-access-token";
const auth = { Authorization: "Bearer " + token };
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function service(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "burbot-mapper-api-"));
  const path = join(directory, "workspace.sqlite");
  options.seed?.(path);
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  const child = spawn(process.execPath, ["scripts/db-server.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, BURBOT_DB_PATH: path, BURBOT_DB_HOST: "127.0.0.1", BURBOT_DB_PORT: String(port),
      BURBOT_MAPPER_TOKEN: options.enabled === false ? "" : token },
  });
  const exit = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exit;
    await rm(directory, { recursive: true, force: true });
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  try {
    await Promise.race([
      once(child.stdout, "data", { signal: AbortSignal.timeout(8_000) }),
      exit.then(() => { throw new Error(stderr); }),
    ]);
  } catch (error) {
    throw new Error("Burbot service did not start. " + stderr, { cause: error });
  }
  const origin = "http://127.0.0.1:" + port;
  return { path, read: (route, options) => fetch(origin + route, { signal: AbortSignal.timeout(10_000), ...options }) };
}

async function problem(response, status, code) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).error.code, code);
}

test("mapper file reads are authorized, scoped, streamed, and work for old SQLite rows", async (t) => {
  const oldId = randomUUID();
  const oldContent = Buffer.from("%PDF-1.7\nlegacy file\n%%EOF");
  const { read, path } = await service(t, { seed(path) {
    const db = new Database(path);
    db.exec("CREATE TABLE local_file_blobs (file_id TEXT PRIMARY KEY, name TEXT NOT NULL, mime_type TEXT, size_bytes INTEGER NOT NULL, content BLOB NOT NULL, uploaded_at TEXT NOT NULL)");
    db.prepare("INSERT INTO local_file_blobs VALUES (?, ?, ?, ?, ?, ?)").run(oldId, "legacy.pdf", "application/pdf", oldContent.length, oldContent, "2026-01-01");
    db.close();
  } });
  await problem(await read("/api/mapper/health"), 401, "BURBOT_AUTH_REQUIRED");
  await problem(await read("/api/mapper/health", { headers: { ...auth, Origin: "https://example.test" } }), 403, "BURBOT_FORBIDDEN");
  assert.deepEqual(await (await read("/api/mapper/health", { headers: auth })).json(), { ok: true, version: 1 });
  await problem(await read("/api/mapper/files/manifest", { headers: auth }), 404, "BURBOT_ROUTE_NOT_FOUND");
  await problem(await read("/api/mapper/files/" + randomUUID(), { headers: auth }), 404, "BURBOT_FILE_NOT_FOUND");
  await problem(await read("/api/mapper/files/" + oldId, { method: "DELETE", headers: auth }), 404, "BURBOT_ROUTE_NOT_FOUND");

  const legacy = await read("/api/mapper/files/" + oldId, { headers: auth });
  assert.equal(legacy.headers.get("x-burbot-sha256"), null);
  assert.deepEqual(Buffer.from(await legacy.arrayBuffer()), oldContent);
  assert.deepEqual(Buffer.from(await (await read("/files/" + oldId + "/legacy.pdf")).arrayBuffer()), oldContent);

  const bytes = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(6 * 1024 * 1024, 97), Buffer.from("\n%%EOF")]);
  const upload = await read("/files?name=matching.pdf", { method: "POST",
    headers: { "Content-Type": "application/pdf" }, body: bytes });
  assert.equal(upload.status, 201);
  const { id, url } = await upload.json();
  const endpoint = "/api/mapper/files/" + id;
  const metadata = await read(endpoint, { method: "HEAD", headers: auth });
  assert.equal(metadata.headers.get("x-burbot-file-type"), "PDF");
  assert.equal(metadata.headers.get("x-burbot-source-url"), url);
  assert.equal(metadata.headers.get("content-length"), String(bytes.length));
  assert.equal(metadata.headers.get("x-burbot-sha256"), digest(bytes));
  const response = await read(endpoint, { headers: auth });
  const received = createHash("sha256");
  for await (const chunk of response.body) received.update(chunk);
  assert.equal(received.digest("hex"), digest(bytes));
  const db = new Database(path, { readonly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM local_file_blobs").get().count, 2);
  db.close();
});

test("dependency reads confirm workspace revision and only return explicitly linked parent identities", async (t) => {
  const { read } = await service(t);
  const state = {
    version: 1, revision: 0, rules: [], objects: [
      { id: "local-round", importKey: "ROUND", type: "recruitment", values: { external_number: "Selected", project_id: "local-project" } },
      { id: "local-project", importKey: "PROJECT", type: "project", values: { name: "Parent", number: "01", notes: "Private details" } },
      { id: "local-operator", importKey: "OPERATOR", type: "operator", values: { name: "Klar", website: "https://operator.test" } },
      { id: "local-other", importKey: "OTHER", type: "project", values: { name: "Unrelated" } },
    ],
    operatorAssignments: [{ id: "local-link", importKey: "MAIN", objectId: "local-project", operatorId: "local-operator", operatorType: "GLOWNY" }],
  };
  const initial = await read("/state", { method: "PUT", body: JSON.stringify(state) });
  assert.equal(initial.status, 200);
  const { workspace } = createPortableExport({ state, view: { objectIds: ["ROUND"] }, includeWorkspaceProof: true });
  const request = (workspace, references) => read("/api/mapper/dependencies", { method: "POST",
    headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ workspace, references }) });
  const refs = [
    { owner: "ROUND", key: "PROJECT", type: "project" },
    { owner: "ROUND", key: "OTHER", type: "project" },
    { owner: "ROUND", key: "OPERATOR", type: "operator" },
    { owner: "PROJECT", key: "MISSING", type: "operator" },
  ];
  const response = await request(workspace, refs);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.objects, [{ key: "PROJECT", type: "project", data: { name: "Parent", number: "01" },
    operators: [{ key: "MAIN", operator: { $ref: "OPERATOR" }, operator_type: "GLOWNY" }] }]);
  assert.deepEqual(data.problems.map(({ code }) => code), [
    "BURBOT_DEPENDENCY_RELATION_CONFLICT", "BURBOT_DEPENDENCY_RELATION_CONFLICT", "BURBOT_DEPENDENCY_NOT_FOUND",
  ]);
  const transitive = await request(workspace, [{ owner: "PROJECT", key: "OPERATOR", type: "operator" }]);
  assert.equal((await transitive.json()).objects[0].key, "OPERATOR");
  await problem(await request({ ...workspace, fingerprint: "a".repeat(64) }, refs), 409, "BURBOT_WORKSPACE_CONFLICT");
  await problem(await request({ ...workspace, revision: 7 }, refs), 409, "BURBOT_WORKSPACE_CONFLICT");
  assert.equal((await (await read("/state")).json()).revision, 0);
});

test("the mapper API is disabled unless a token is configured", async (t) => {
  const { read } = await service(t, { enabled: false });
  await problem(await read("/api/mapper/health", { headers: auth }), 404, "BURBOT_MAPPER_DISABLED");
});
