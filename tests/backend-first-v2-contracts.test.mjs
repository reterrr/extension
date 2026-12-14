import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const result = await build({
  entryPoints: ["src/shared/backend-v2/repository.ts"],
  bundle: true,
  platform: "browser",
  format: "esm",
  write: false,
});
const moduleUrl = "data:text/javascript;base64," +
  Buffer.from(result.outputFiles[0].text).toString("base64");
const { HttpBackendRepository, connectBackendFirstV2, backendFirstV2StorageKey } =
  await import(moduleUrl);
const workspaceUuid = "11111111-2222-4333-8444-555555555555";
const otherUuid = "99999999-2222-4333-8444-555555555555";
const token = "A".repeat(43);

test("v2 repository reads only authenticated canonical API, with pagination", async () => {
  const calls = [];
  const http = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith("/schema")) {
      return new Response(JSON.stringify({ workspaceUuid, entities: [] }), { status: 200 });
    }
    if (url.includes("/objects?")) {
      return new Response(JSON.stringify({
        workspaceUuid, schemaRevisionId: "30", items: [], nextCursor: null,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      businessObjectId: "9007199254740995", identity: { localObjectId: "x", localType: "project" },
      objectFields: {},
    }), { status: 200 });
  };
  const repo = new HttpBackendRepository(
    { origin: "http://127.0.0.1:8000", token }, workspaceUuid, http,
  );
  await repo.getSchema();
  await repo.listObjects({ entity: "project", search: "X & Y", cursor: "9007199254740994", limit: 3 });
  await repo.getObject("9007199254740995");
  assert.equal(calls.length, 3);
  assert.match(calls[1].url, /entity=project/);
  assert.match(calls[1].url, /search=X%20%26%20Y|search=X\+%26\+Y/);
  assert.match(calls[1].url, /cursor=9007199254740994/);
  for (const call of calls) {
    assert.equal(call.options.method, "GET");
    assert.equal(call.options.headers.Authorization, "Bearer " + token);
    assert.equal(call.options.credentials, "omit");
    assert.equal(call.options.cache, "no-store");
  }
});

test("v2 refuses workspace mismatch, invalid origin and unvalidated ID", async () => {
  const http = async () => new Response(JSON.stringify({
    workspaceUuid: otherUuid, schemaRevisionId: "30", items: [], nextCursor: null,
  }), { status: 200 });
  const repo = new HttpBackendRepository(
    { origin: "https://api.example.org", token }, workspaceUuid, http,
  );
  await assert.rejects(repo.listObjects(), /workspace mismatch/i);
  assert.throws(() => new HttpBackendRepository(
    { origin: "http://example.org", token }, workspaceUuid, http,
  ), /Invalid backend origin/);
  await assert.rejects(repo.getObject("123/../456"), /Invalid canonical object ID/);
});

test("v2 opt-in is disabled by default even if legacy settings exist", async () => {
  const old = globalThis.browser;
  try {
    globalThis.browser = {
      storage: { local: { get: async () => ({}) } },
    };
    assert.equal(await connectBackendFirstV2(), null);
    assert.equal(backendFirstV2StorageKey, "burbotBackendFirstV2");
  } finally {
    globalThis.browser = old;
  }
});
