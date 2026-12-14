import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const modules = await build({
  entryPoints: [
    "src/shared/backend-v2/prepare.ts",
    "src/shared/backend-v2/import.ts",
    "src/shared/backend-v2/repository.ts",
  ],
  bundle: true, platform: "browser", format: "esm", splitting: false, write: false,
  outdir: "/tmp/v2-contract",
});
const bundled = modules.outputFiles.map(f => f.text);
const unpack = async text => await import(
  "data:text/javascript;base64," + Buffer.from(text).toString("base64")
);
const prep = await unpack(bundled.find(x => x.includes("prepareCommitV2") && x.includes("function createDraft")) ?? bundled[0]);
const imported = await unpack(bundled.find(x => x.includes("previewV2Import")) ?? bundled[1]);
const api = await unpack(bundled.find(x => x.includes("class HttpBackendRepository")) ?? bundled[2]);

const workspaceUuid = "11111111-2222-4333-8444-555555555555";
const token = "A".repeat(43);
const project = {
  localType: "project", label: "Projekt", businessEntityId: "68",
  fields: [
    {
      persistentKey: "name", localKey: "name", label: "Nazwa",
      businessEntityFieldId: "201", fieldVersionId: "301",
      definition: { type: "string" },
    },
    {
      persistentKey: "status", localKey: "status", label: "Status",
      businessEntityFieldId: "202", fieldVersionId: "302",
      definition: { type: "enum", enum_values: ["AKTYWNY", "PLANOWANY"] },
    },
  ],
};
const registry = {
  workspaceUuid, revisionId: "30", businessModelId: "26", name: "burbot",
  permissions: { commit: true, create: true, bindExisting: false },
  entities: [project], sources: [], aliases: {},
};
const identity = { localObjectId: "PR_V2_1", localType: "project" };
const op = "11111111-1111-4111-8111-111111111111";

test("v2 create drafts become one typed optimistic server transaction", () => {
  const draft = { ...prep.createDraft(workspaceUuid, "30", identity, {
    name: "Project A", status: "AKTYWNY",
  }), staged: true };
  const request = prep.prepareCommitV2(workspaceUuid, registry, [draft], op);
  assert.equal(request.operationId, op);
  assert.equal(request.changes[0].create, true);
  assert.deepEqual(request.changes[0].fields.map(f => f.persistentKey), ["name", "status"]);
  assert.ok(request.changes[0].fields.every(x => x.expectedValueId === null));
  assert.equal(request.schemaRevisionId, "30");
  assert.equal("localRevision" in request, false);
});

test("v2 update retains reviewed field heads and never silently overwrites", () => {
  const base = {
    identity, businessModelId: "26", schemaRevisionId: "30", businessEntityId: "68",
    businessObjectId: "9007199254740995", status: "SYNCED",
    objectFields: {
      name: {
        businessEntityFieldId: "201", businessObjectFieldId: "700",
        fieldVersionId: "301", valueId: "1000", value: "Before", collectionRevision: null,
      },
      status: {
        businessEntityFieldId: "202", businessObjectFieldId: "701",
        fieldVersionId: "302", valueId: "1001", value: "AKTYWNY", collectionRevision: null,
      },
    },
  };
  const draft = prep.editDraft(workspaceUuid, base);
  draft.values.name = "After";
  draft.staged = true;
  const request = prep.prepareCommitV2(workspaceUuid, registry, [draft], op);
  assert.equal(request.changes[0].create, false);
  assert.deepEqual(request.changes[0].fields, [{
    persistentKey: "name", fieldVersionId: "301",
    expectedValueId: "1000", value: "After",
  }]);
  assert.throws(() => prep.prepareCommitV2(
    workspaceUuid, { ...registry, revisionId: "31" }, [draft], op,
  ), /schema revision/i);
});

test("v2 import previews business-only data and blocks lossy formats", () => {
  const document = {
    format: "burbot-backend-v2", version: 1,
    objects: [{ identity, values: { name: "Imported project" } }],
  };
  const preview = imported.previewV2Import(document, workspaceUuid, registry);
  assert.equal(preview.drafts.length, 1);
  assert.equal(preview.drafts[0].staged, true);
  assert.throws(() => imported.previewV2Import({
    ...document, objects: [{ identity, values: { undocumented: "lost" } }],
  }, workspaceUuid, registry), /not available in server schema/);
  assert.throws(() => imported.previewV2Import({
    ...document, sources: [{ url: "https://example.org" }],
  }, workspaceUuid, registry), /unsupported top-level data/);
  assert.throws(() => imported.previewV2Import({
    ...document, objects: [{ identity, values: { name: "x" }, evidence: {} }],
  }, workspaceUuid, registry), /unsupported metadata/);
  assert.throws(() => imported.previewV2Import({
    version: 1, revision: 40, objects: [], rules: [],
  }, workspaceUuid, registry), /Old SQLite workspace backups/);
});

test("v2 repository sends POST with the exact idempotency operation UUID", async () => {
  const request = prep.prepareCommitV2(workspaceUuid, registry, [{
    ...prep.createDraft(workspaceUuid, "30", identity, { name: "Hello" }),
    staged: true,
  }], op);
  const calls = [];
  const repo = new api.HttpBackendRepository({
    origin: "http://127.0.0.1:8000", token,
  }, workspaceUuid, async (url, opts) => {
    calls.push({url, opts});
    return new Response(JSON.stringify({
      status: "SYNCED", operationId: op, schemaRevisionId: "30",
      created: ["9007199254740995"], objects: [],
    }), { status: 200 });
  });
  const result = await repo.commitV2(request);
  assert.equal(result.operationId, op);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.method, "POST");
  assert.ok(calls[0].url.endsWith("/api/v1/extension-sync/v2/commits"));
  assert.equal(JSON.parse(calls[0].opts.body).operationId, op);
  assert.equal(calls[0].opts.headers.Authorization, "Bearer " + token);
  await assert.rejects(repo.commitV2({
    ...request, workspaceUuid: "22222222-2222-4222-8222-222222222222",
  }), /different v2 workspace/);
});
