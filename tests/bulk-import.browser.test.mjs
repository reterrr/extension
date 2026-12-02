import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium, firefox } from "playwright";
import {
  installBrowserMock,
  reviewRuntime,
  state,
} from "./helpers/workspace-browser.mjs";

const root = resolve(import.meta.dirname, "..");
const host = "https://burbot.test";
const storage = await build({
  stdin: {
    resolveDir: root,
    contents: `
      export * from "./src/shared/import/approvalStore.ts";
      export * from "./src/shared/import/reviewStore.ts";
      export * from "./src/shared/commits/draftStore.ts";
    `,
  },
  bundle: true,
  write: false,
  format: "iife",
  globalName: "ApprovalTest",
  logLevel: "silent",
});

async function launch(t) {
  const browser =
    process.env.BURBOT_IMPORT_FIREFOX === "1"
      ? await firefox.launch({ headless: true })
      : await chromium.launch({
          headless: true,
          executablePath: process.env.BURBOT_CHROMIUM || undefined,
          args: ["--no-sandbox"],
        });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addInitScript({
    content:
      storage.outputFiles[0].text + "\nglobalThis.ApprovalTest = ApprovalTest;",
  });
  return context;
}

test("bulk persistence migrates active reviews and rolls back either write, with retry after reopening", async (t) => {
  const context = await launch(t);
  await context.route(`${host}/storage`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${host}/storage`);
  await page.evaluate(async () => {
    const before = {
      version: 1,
      revision: 1,
      objects: [{ id: "local", type: "project", values: { name: "Przed" } }],
      rules: [],
    };
    const session = {
      id: "legacy",
      fileName: "test.json",
      previewState: before,
      objectOrder: ["imported"],
      statusByObjectId: { imported: "PENDING" },
      approvedObjectIdByImportKey: {},
      importedFieldsByObjectId: {},
      importedFinancingFieldsByObjectId: {},
      selectedObjectId: "imported",
    };
    const old = await new Promise((resolve) => {
      const request = indexedDB.open("burbot-import-review", 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore("sessions");
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve) => {
      const transaction = old.transaction("sessions", "readwrite");
      transaction.objectStore("sessions").put(session, "active");
      transaction.oncomplete = resolve;
    });
    old.close();
    await ApprovalTest.writeActiveDraft({
      id: "draft",
      createdAt: "2026-12-02",
      updatedAt: "2026-12-02",
      baseRevision: 1,
      baseState: before,
      workingState: structuredClone(before),
      stagedObjectIds: [],
    });
  });
  const result = await page.evaluate(async () => {
    const snapshot = await ApprovalTest.readImportApprovalState();
    const draft = structuredClone(snapshot.draft);
    draft.workingState.objects[0].values.name = "Po";
    const session = {
      ...snapshot.session,
      statusByObjectId: { imported: "APPROVED" },
    };
    const status = async () => {
      const current = await ApprovalTest.readImportApprovalState();
      return [
        current.draft.workingState.objects[0].values.name,
        current.session.statusByObjectId.imported,
      ];
    };
    const failure = async (draft, session) => {
      try {
        await ApprovalTest.persistImportApproval(
          snapshot.versions,
          draft,
          session,
        );
      } catch (error) {
        return error.name;
      }
    };
    const a = await failure(
      { ...draft, workingState: { ...draft.workingState, invalid: () => {} } },
      session,
    );
    const afterDraftFailure = await status();
    const b = await failure(draft, {
      ...session,
      previewState: { ...session.previewState, invalid: () => {} },
    });
    const afterReviewFailure = await status();
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === "import-review" && key === "active") {
        this.transaction.abort();
        throw new DOMException(
          "Interrupted before finishing review",
          "AbortError",
        );
      }
      return put.call(this, value, key);
    };
    const interrupted = await failure(draft, session);
    IDBObjectStore.prototype.put = put;
    return {
      a,
      b,
      afterDraftFailure,
      afterReviewFailure,
      interrupted,
      legacy: snapshot.session.id,
    };
  });
  assert.deepEqual(result, {
    a: "DataCloneError",
    b: "DataCloneError",
    afterDraftFailure: ["Przed", "PENDING"],
    afterReviewFailure: ["Przed", "PENDING"],
    interrupted: "AbortError",
    legacy: "legacy",
  });

  await page.reload();
  const retry = await page.evaluate(async () => {
    const snapshot = await ApprovalTest.readImportApprovalState();
    const draft = structuredClone(snapshot.draft);
    draft.workingState.objects[0].values.name = "Po";
    const session = {
      ...snapshot.session,
      statusByObjectId: { imported: "APPROVED" },
    };
    const put = IDBObjectStore.prototype.put;
    const writes = [];
    IDBObjectStore.prototype.put = function (value, key) {
      if (key === "active") writes.push(this.name);
      return put.call(this, value, key);
    };
    await ApprovalTest.persistImportApproval(snapshot.versions, draft, session);
    IDBObjectStore.prototype.put = put;
    let staleError, staleDraftError;
    try {
      await ApprovalTest.persistImportApproval(
        snapshot.versions,
        draft,
        session,
      );
    } catch (error) {
      staleError = error.message;
    }
    try {
      await ApprovalTest.writeActiveDraft(snapshot.draft);
    } catch (error) {
      staleDraftError = error.message;
    }
    return { writes, staleError, staleDraftError };
  });
  assert.deepEqual(retry.writes, ["drafts", "import-review"]);
  assert.match(retry.staleError, /zmieniły się/);
  assert.match(retry.staleDraftError, /zmienił się/);
  await page.reload();
  const saved = await page.evaluate(async () => {
    const snapshot = await ApprovalTest.readImportApprovalState();
    const value = [
      snapshot.draft.workingState.objects[0].values.name,
      snapshot.session.statusByObjectId.imported,
    ];
    await ApprovalTest.clearImportReview();
    return value;
  });
  assert.deepEqual(saved, ["Po", "APPROVED"]);
  await page.reload();
  assert.equal(
    await page.evaluate(() => ApprovalTest.readImportReview()),
    null,
  );
  assert.deepEqual(errors, []);
});

test("Import Review shows before/after, requires bulk confirmation and publishes one View update", async (t) => {
  const context = await launch(t);
  const page = await context.newPage();
  await page.setViewportSize({ width: 650, height: 900 });
  const content = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
  };
  await page.route(`${host}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    const type = content[path.slice(path.lastIndexOf("."))];
    if (!type || !/^\/(?:chunks\/)?[\w.-]+$/.test(path))
      return route.fulfill({ status: 404 });
    return route.fulfill({
      contentType: type,
      path: resolve(root, "dist", path.slice(1)),
    });
  });
  await page.addInitScript({
    content:
      reviewRuntime.outputFiles[0].text +
      "\nglobalThis.ReviewTest = ReviewTest;\n(" +
      installBrowserMock.toString() +
      ")(" +
      JSON.stringify(state) +
      ");",
  });
  await page.goto(`${host}/sidepanel.html`);
  await page.getByRole("button", { name: /^Import$/ }).click();
  await page.locator(".import-review-shell").waitFor({ timeout: 10000 });
  const input = {
    version: 1,
    offset_unit: "unicode_codepoint",
    sources: [],
    objects: [
      {
        key: "call",
        type: "recruitment",
        data: {
          external_number: state.objects[2].values.external_number,
          status: "PLANOWANY",
        },
      },
      {
        key: "new-operator",
        type: "operator",
        data: { name: "Nowy operator z importu" },
      },
    ],
  };
  await page.locator("#import-file").setInputFiles({
    name: "bulk.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(input)),
  });
  const header = page.getByRole("button", {
    name: "Akceptuj wszystkie (2)",
    exact: true,
  });
  await header.waitFor();
  await page
    .locator(".import-review-list")
    .getByRole("button", { name: /Nabór 3/ })
    .click();
  const status = page
    .locator(".import-diff-field")
    .filter({ hasText: "Status naboru" });
  await status.getByText("Aktywny", { exact: true }).waitFor();
  await status.getByText("Planowany", { exact: true }).waitFor();

  await header.click();
  const summary = page.getByRole("dialog", { name: "Podsumowanie importu" });
  await summary.getByText("2 oczekujących obiektów").waitFor();
  assert.equal(
    await page.evaluate(
      async () => (await ApprovalTest.readImportApprovalState()).draft,
    ),
    null,
  );
  await summary.getByRole("button", { name: "Anuluj" }).click();
  await summary.waitFor({ state: "hidden" });
  await header.click();
  await page.evaluate(() => {
    window.__bulkWrites = [];
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (key === "active") window.__bulkWrites.push(this.name);
      return put.call(this, value, key);
    };
  });
  await summary
    .getByRole("button", { name: "Akceptuj wszystkie", exact: true })
    .click();
  await page.getByText(/Zatwierdzono w View/).waitFor();
  await page.waitForFunction(() =>
    window.__uiMessages.some(
      (message) => message.type === "BURBOT_WORKSPACE_STATE_CHANGED",
    ),
  );
  const approved = await page.evaluate(async () => {
    const result = await ApprovalTest.readImportApprovalState();
    return {
      approved: Object.values(result.session.statusByObjectId),
      status: result.draft.workingState.objects.find((row) => row.id === "call")
        .values.status,
      committed: result.draft.baseState.objects.find((row) => row.id === "call")
        .values.status,
      count: result.draft.workingState.objects.length,
      writes: window.__bulkWrites,
      publishes: window.__uiMessages.filter(
        (message) => message.type === "BURBOT_WORKSPACE_STATE_CHANGED",
      ).length,
      commits: window.__uiMessages.filter(
        (message) =>
          message.type === "BURBOT_COMMIT" && message.op === "COMMIT",
      ).length,
    };
  });
  assert.deepEqual(approved, {
    approved: ["APPROVED", "APPROVED"],
    status: "PLANOWANY",
    committed: "AKTYWNY",
    count: state.objects.length + 1,
    writes: ["drafts", "import-review"],
    publishes: 1,
    commits: 0,
  });
  await page.getByLabel("Pokaż obiekty").selectOption("APPROVED");
  assert.equal(
    await page.locator('.import-change-badge[data-status="APPROVED"]').count(),
    2,
  );
});
