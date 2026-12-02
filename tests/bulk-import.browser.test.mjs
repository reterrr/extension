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
const sqliteInfo = "http://127.0.0.1:8765/info";
const sqliteAtRevision = (revision) => (route) =>
  route.fulfill({
    json: {
      engine: "sqlite-file",
      schemaVersion: 1,
      bytes: 0,
      path: "test.sqlite",
      revision,
      objects: 4,
      rules: 0,
    },
    headers: { "access-control-allow-origin": "*" },
  });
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
  await context.route(sqliteInfo, sqliteAtRevision(state.revision));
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

async function openImportPanel(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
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
  await page.getByTitle("Import · Alt+3").click();
  await page.locator(".import-review-shell").waitFor({ timeout: 10000 });
  return page;
}

test("Import Review shows before/after, requires bulk confirmation and publishes one View update", async (t) => {
  const context = await launch(t);
  const page = await openImportPanel(context);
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

test("resolutions survive reopening, require fresh approval after changes, and apply all eleven conflicts to View", async (t) => {
  const context = await launch(t);
  const page = await openImportPanel(context);
  const fields = {
    status: ["OGLOSZONY", "AKTYWNY", "PLANOWANY"],
    year: [2025, 2026, 2027],
    sequence_number: [1, 2, 3],
    external_number: ["Zapisany nabór", "Lokalny nabór", "Importowany nabór"],
    source_number: ["SQLite", "View", "Import"],
    notes: ["Zapisane notatki", "Lokalne notatki", "Importowane notatki"],
    funding_conditions: [
      "Zapisane finansowanie",
      "Lokalne finansowanie",
      "Importowane finansowanie",
    ],
    application_instructions: [
      "Zapisane instrukcje",
      "Lokalne instrukcje",
      "Importowane instrukcje",
    ],
    eligible_entities: [
      "Zapisane podmioty",
      "Lokalne podmioty",
      "Importowane podmioty",
    ],
    dataRozpoczeciaOd: ["2027-01-01", "2027-01-02", "2027-01-03"],
    dataZakonczeniaDo: ["2027-02-01", "2027-02-02", "2027-02-03"],
  };
  const values = (side) =>
    Object.fromEntries(
      Object.entries(fields).map(([field, entries]) => [field, entries[side]]),
    );
  const committed = structuredClone(state);
  Object.assign(
    committed.objects.find((row) => row.id === "call").values,
    values(0),
  );
  const working = structuredClone(committed);
  Object.assign(
    working.objects.find((row) => row.id === "call").values,
    values(1),
    { continuous: true },
  );
  working.objects.find((row) => row.id === "project").values.name =
    "Niezależna lokalna edycja";
  await page.evaluate(
    async ({ committed, working }) => {
      const now = new Date().toISOString();
      await ApprovalTest.writeActiveDraft({
        id: "local-draft",
        createdAt: now,
        updatedAt: now,
        baseRevision: committed.revision,
        baseState: committed,
        workingState: working,
        stagedObjectIds: [],
      });
    },
    { committed, working },
  );
  await page.locator("#import-file").setInputFiles({
    name: "conflicting-ai.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        format: "burbot-ai-import",
        version: 1,
        objects: [{ key: "call", type: "recruitment", data: values(2) }],
      }),
    ),
  });

  const progress = (resolved) =>
    page.getByText(`Rozwiązano ${resolved} z 11 konfliktów`, { exact: true });
  await progress(0).waitFor();
  const status = page
    .locator(".import-diff-field")
    .filter({ hasText: "Status naboru" });
  for (const label of [
    "SQLite",
    "Ours",
    "Theirs",
    "Ogłoszony",
    "Aktywny",
    "Planowany",
  ]) {
    await status.getByText(label, { exact: true }).waitFor();
  }
  await status.getByRole("button", { name: "Keep ours", exact: true }).click();
  await progress(1).waitFor();
  await page.getByRole("checkbox", { name: /Zaznacz konflikt Rok/ }).check();
  await page
    .getByRole("checkbox", { name: /Zaznacz konflikt Numer kolejny/ })
    .check();
  await page
    .getByLabel("Decyzja dla zaznaczonych konfliktów")
    .selectOption("theirs");
  await page
    .getByRole("button", { name: "Resolve selected conflicts" })
    .click();
  await progress(3).waitFor();
  await page.reload();
  await page.getByTitle("Import · Alt+3").click();
  await progress(3).waitFor();
  assert.equal(
    await status
      .getByRole("button", { name: "Keep ours" })
      .getAttribute("aria-pressed"),
    "true",
  );

  await page.getByRole("button", { name: "Akceptuj wszystkie (1)" }).click();
  const summary = page.getByRole("dialog", { name: "Podsumowanie importu" });
  const confirm = summary.getByRole("button", {
    name: "Akceptuj wszystkie",
    exact: true,
  });
  await summary.waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await summary.getByRole("button", { name: "Resolve all as ours" }).click();
  await progress(11).waitFor();
  await summary.getByRole("button", { name: "Resolve all as theirs" }).click();
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll("dialog button")].find(
      (item) => item.textContent.trim() === "Akceptuj wszystkie",
    );
    return button && !button.disabled;
  });

  const sqliteChanged = sqliteAtRevision(committed.revision + 1);
  await context.route(sqliteInfo, sqliteChanged);
  await confirm.click();
  await summary
    .getByRole("alert")
    .filter({ hasText: /SQLite zmieniły się/ })
    .waitFor();
  await context.unroute(sqliteInfo, sqliteChanged);
  const refresh = summary.getByRole("button", { name: "Odśwież porównanie" });
  await refresh.click();
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll("dialog button")].find(
      (item) => item.textContent.trim() === "Akceptuj wszystkie",
    );
    return button && !button.disabled;
  });

  await page.evaluate(async () => {
    const { draft } = await ApprovalTest.readImportApprovalState();
    draft.workingState.objects.find((row) => row.id === "call").values.notes =
      "Jeszcze nowsza edycja View";
    await ApprovalTest.writeActiveDraft(draft);
  });
  await confirm.click();
  await summary
    .getByRole("alert")
    .filter({ hasText: /View lub import zmieniły się/ })
    .waitFor();
  await refresh.click();
  await progress(0).waitFor();
  assert.equal(await confirm.isDisabled(), true);
  const before = await page.evaluate(async () => {
    const { draft, session } = await ApprovalTest.readImportApprovalState();
    return [
      draft.workingState.objects.find((row) => row.id === "call").values.notes,
      ...Object.values(session.statusByObjectId),
    ];
  });
  assert.deepEqual(before, ["Jeszcze nowsza edycja View", "PENDING"]);
  await summary.getByRole("button", { name: "Resolve all as theirs" }).click();
  await progress(11).waitFor();
  await confirm.click();
  await page.getByText(/Zatwierdzono w View/).waitFor();

  const final = await page.evaluate(async () => {
    const { draft, session } = await ApprovalTest.readImportApprovalState();
    return {
      approved: Object.values(session.statusByObjectId),
      saved: draft.baseState.objects.find((row) => row.id === "call").values,
      view: draft.workingState.objects.find((row) => row.id === "call").values,
      project: draft.workingState.objects.find((row) => row.id === "project")
        .values.name,
      commits: window.__uiMessages.filter(
        (message) =>
          message.type === "BURBOT_COMMIT" && message.op === "COMMIT",
      ).length,
    };
  });
  assert.deepEqual(final.approved, ["APPROVED"]);
  for (const [field, [saved, , imported]] of Object.entries(fields)) {
    assert.equal(final.saved[field], saved);
    assert.equal(final.view[field], imported);
  }
  assert.equal(final.view.continuous, true);
  assert.equal(final.project, "Niezależna lokalna edycja");
  assert.equal(final.commits, 0);
});
