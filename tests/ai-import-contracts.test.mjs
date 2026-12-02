import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const now = "2026-12-02T10:00:00.000Z";
const announcement = "https://example.org/nabor";
const regulation = "https://example.org/regulamin.pdf";
const alternative = "https://example.org/inny-regulamin.pdf";
const unavailable = "https://example.org/niedostepny.docx";
const conditions = "Dofinansowanie obejmuje do 80% kosztów usług rozwojowych.";
const pageSix = "Wprowadzenie\n§ 4 Mikroprzedsiębiorstwa\nmaksymalnie 80%";
const pageSeven = "§ 5 Dofinansowanie\nmaksymalnie 80%\nKarta Usługi BUR";
const points = (text) => Array.from(text).length;

let directory, modules, example;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "burbot-ai-import-"));
  const file = join(directory, "test.mjs");
  await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "ts",
      contents: `
        import "./src/shared/domain/schema.js";
        import "./src/shared/domain/geographyRuntime.ts";
        import "./src/shared/domain/core.js";
        export * from "./src/shared/import/format.ts";
        export * from "./src/shared/import/review.ts";
        export * from "./src/shared/import/bulkApproval.ts";
        export * from "./src/shared/import/stageReview.ts";
        export * from "./src/shared/import/resolveEvidence.ts";
        export * from "./src/shared/import/reviewSelection.ts";
        export * from "./src/shared/import/evidenceTargets.ts";
        export * from "./src/shared/import/selectorDraft.ts";
        export * from "./src/shared/selectors/repository.ts";
        export * from "./src/shared/commits/staging.ts";
        export * from "./src/shared/commits/review.ts";
        export * from "./src/shared/export/portableExport.js";
        export * from "./src/shared/backend-sync/sourceDiscovery.ts";
        export * from "./src/shared/selectorHighlights.js";
      `,
    },
    outfile: file,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  modules = await import(pathToFileURL(file));
  example = JSON.parse(
    await readFile("examples/ai-import-v1.example.json", "utf8"),
  );
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

const byKey = (document, key) =>
  document.objects.find((row) => (row.key ?? row.importKey) === key);
const recruitment = (document) => byKey(document, "RECRUITMENT_001");

function snapshot(url, type, text, pages, version = url) {
  return {
    id: version,
    importKey: version,
    type,
    url,
    importedAt: now,
    snapshot: {
      text,
      contentHash: version,
      capturedAt: now,
      parserVersion: "fixture-v1",
      ...(pages && { pages }),
    },
  };
}

const extracted = new Map([
  [
    announcement,
    snapshot(
      announcement,
      "HTML",
      `📍 Nabór\n${conditions}\nDla: województwo lubuskie\nKoniec.`,
    ),
  ],
  [
    regulation,
    snapshot(
      regulation,
      "PDF",
      `Regulamin naboru\n${pageSix}\n\n${pageSeven}`,
      [
        { page: 6, start: 0, end: points(`Regulamin naboru\n${pageSix}`) },
        {
          page: 7,
          start: points(`Regulamin naboru\n${pageSix}\n\n`),
          end: points(`Regulamin naboru\n${pageSix}\n\n${pageSeven}`),
        },
      ],
    ),
  ],
  [alternative, snapshot(alternative, "PDF", "maksymalnie 60%")],
  [
    "https://example.org/kontakt",
    snapshot(
      "https://example.org/kontakt",
      "HTML",
      "Kontakt: biuro@example.org",
    ),
  ],
]);
const uuid = () => crypto.randomUUID();

function create(document = example) {
  return modules.createImportReviewSession(document, "ai.json", uuid, now);
}

async function resolve(document = example, reuse = []) {
  const session = create(document);
  const reads = [];
  await modules.resolveImportEvidence(session.previewState, {
    available: reuse,
    capture: async (url) => {
      reads.push(url);
      return extracted.get(url) ?? null;
    },
  });
  return { session, reads };
}

function approve(session, state = BurbotCore.empty()) {
  for (const id of session.objectOrder) {
    const plan = modules.buildImportApprovalPlan(session, id, state);
    const result = modules.stageImportReviewObject(state, plan, uuid, now);
    state = result.state;
    modules.markImportObjectApproved(session, id, result.stagedObjectId, now);
  }
  return state;
}

function citations(session) {
  return modules.allImportReviewEvidenceViews(session);
}

test("AI example resolves exact Unicode ranges and preserves page, interpretation and every nested target", async () => {
  const { session, reads } = await resolve();
  const proof = recruitment(session.previewState).evidence
    .funding_conditions[0];
  const html = extracted.get(announcement).snapshot.text;
  assert.equal(proof.charStart, points("📍 Nabór\n"));
  assert.equal(proof.charEnd, proof.charStart + points(conditions));
  assert.equal(
    Array.from(html).slice(proof.charStart, proof.charEnd).join(""),
    conditions,
  );
  assert.equal(proof.provenance.value_status, "verified");
  assert.equal(reads.filter((url) => url === regulation).length, 1);
  const funding = citations(session).find(
    (entry) => entry.location.target?.kind === "funding",
  );
  assert.equal(funding.value, "80");
  assert.equal(funding.rawValue, "maksymalnie 80%");
  assert.equal(funding.provenance.matched_page, 7);
  assert.equal(funding.provenance.value_status, "needs_review");
  assert.equal(funding.sourceType, "PDF");
  const targets = session.previewState.importTargetEvidence;
  assert.deepEqual(
    new Set(targets.map((row) => row.target.kind)),
    new Set([
      "operator_contact",
      "geography",
      "funding",
      "file_source",
      "document",
    ]),
  );
  assert.ok(targets.every((row) => row.provenance.status === "resolved"));
  assert.equal(session.previewState.fileSources.length, 1);
  const geography = session.previewState.geographies[0];
  assert.equal(geography.name, "lubuskie");
  assert.equal(geography.terytCode, "08");
  assert.equal(geography.value, undefined);
  const owners = session.previewState.documentRequirements;
  assert.equal(owners.filter((row) => row.original_file_source_id).length, 1);
  assert.equal(
    owners.filter((row) => row.fulfillment_mode === "WITHOUT_OPERATOR_TEMPLATE")
      .length,
    1,
  );
  assert.equal(session.previewState.rules.length, 0);
});

test("repeat matches, contradicting citations and unavailable text remain visible and distinguishable", async () => {
  const input = structuredClone(example);
  const row = recruitment(input);
  const entries = row.evidence.funding_conditions;
  entries.push(
    { url: unavailable, quote: conditions, mode: "copy", status: "resolved" },
    { url: announcement, quote: "Cytatu nie ma", mode: "copy" },
    { url: announcement, quote: "Nabór", mode: "copy" },
    {
      url: announcement,
      quote: conditions,
      mode: "copy",
      char_start: 1,
      char_end: 1 + points(conditions),
    },
  );
  row.financing[0].evidence.refund_percent_max.push(
    { url: regulation, quote: "maksymalnie 80%", mode: "interpret" },
    {
      url: regulation,
      quote: "maksymalnie 80%",
      mode: "interpret",
      prefix: "§ 4 Mikroprzedsiębiorstwa",
    },
    {
      url: regulation,
      quote: "maksymalnie 80%",
      mode: "interpret",
      suffix: "Karta Usługi BUR",
    },
    { url: alternative, quote: "maksymalnie 60%", mode: "interpret" },
  );
  const { session, reads } = await resolve(input);
  const views = citations(session);
  const primary = views.filter((entry) => entry.field === "funding_conditions");
  assert.deepEqual(
    primary.map((entry) => entry.provenance.status),
    [
      "resolved",
      "reference_only",
      "unavailable",
      "not_found",
      "resolved",
      "not_found",
    ],
  );
  assert.equal(primary[2].sourceType, "DOCX");
  assert.equal(primary[2].exact, "");
  assert.equal(primary[2].rawValue, conditions);
  assert.equal(primary[2].charStart, undefined);
  assert.equal(primary[2].provenance.checked_snapshot, undefined);
  assert.deepEqual(primary[3].provenance.checked_snapshot, {
    captured_at: now,
    content_hash: announcement,
    parser_version: "fixture-v1",
  });
  assert.equal(primary[4].provenance.value_status, "conflict");
  assert.equal(primary[4].value, conditions);
  const funding = views.filter(
    (entry) => entry.location.target?.kind === "funding",
  );
  assert.deepEqual(
    funding.map((entry) => entry.provenance.status),
    ["resolved", "ambiguous", "resolved", "resolved", "resolved"],
  );
  assert.deepEqual(
    funding.map((entry) => entry.provenance.matched_page),
    [7, undefined, 6, 7, undefined],
  );
  assert.equal(funding.at(-1).provenance.value_status, "conflict");
  assert.ok(reads.includes(unavailable));
  const pending = primary[2];
  await modules.resolveImportEvidence(session.previewState, {
    only: pending.location,
    preferLive: true,
    capture: async (url) => snapshot(url, "DOCX", conditions),
  });
  assert.equal(
    citations(session).find((entry) => entry.id === pending.id).provenance
      .status,
    "resolved",
  );
  const exported = modules.createPortableExport({ state: approve(session) });
  const reopened = citations(create(exported)).find(
    (entry) => entry.provenance.status === "not_found",
  );
  assert.deepEqual(
    reopened.provenance.checked_snapshot,
    primary[3].provenance.checked_snapshot,
  );
});

test("source versions and optional ranges are honored, including advanced sources by key", async () => {
  const original = extracted.get(announcement);
  const older = snapshot(
    announcement,
    "HTML",
    conditions,
    undefined,
    "older-hash",
  );
  const { session, reads } = await resolve(example, [original, older]);
  assert.equal(
    recruitment(session.previewState).evidence.funding_conditions[0].sourceId,
    original.id,
  );
  assert.ok(
    reads.includes(announcement),
    "read the live page to choose between snapshots",
  );

  const ambiguous = create();
  await modules.resolveImportEvidence(ambiguous.previewState, {
    available: [original, older],
  });
  assert.equal(
    recruitment(ambiguous.previewState).evidence.funding_conditions[0]
      .provenance.status,
    "ambiguous",
  );

  const input = structuredClone(example);
  const storedSource = "printer-friendly";
  input.sources = [
    {
      key: storedSource,
      url: announcement,
      snapshot: { text: conditions, content_hash: "older-hash" },
    },
  ];
  recruitment(input).evidence.funding_conditions[0] = {
    source: storedSource,
    quote: conditions,
    mode: "copy",
    char_start: 0,
    char_end: points(conditions),
  };
  const advanced = create(input);
  await modules.resolveImportEvidence(advanced.previewState, {
    available: [original, older],
  });
  const proof = recruitment(advanced.previewState).evidence
    .funding_conditions[0];
  assert.equal(proof.charStart, 0);
  assert.equal(
    advanced.previewState.importSources.find((row) => row.id === proof.sourceId)
      .importKey,
    storedSource,
  );
  assert.throws(() => {
    recruitment(input).evidence.funding_conditions[0] = {
      url: "file:///tmp/private.txt",
      mode: "reference",
    };
    create(input);
  }, /HTTP/);
});

function stableRows(state) {
  const rows = [
    "objects",
    "fileSources",
    "documentRequirements",
    "financingRules",
    "operatorContacts",
    "geographies",
    "operatorAssignments",
    "importSources",
    "importTargetEvidence",
  ];
  return Object.fromEntries(
    rows.map((key) => [key, state[key].map((row) => row.id).sort()]),
  );
}

test("approval is idempotent and keeps stronger evidence until the associated value changes", async () => {
  const initial = approve((await resolve()).session);
  const { session, reads } = await resolve(example, initial.importSources);
  assert.equal(reads.length, 0);
  let state = approve(session, initial);
  assert.deepEqual(stableRows(state), stableRows(initial));
  let object = recruitment(state);
  assert.equal(object.evidence.funding_conditions.length, 2);

  const update = structuredClone(example);
  recruitment(update).evidence.funding_conditions = [
    { url: alternative, mode: "reference" },
  ];
  state = approve((await resolve(update, state.importSources)).session, state);
  object = recruitment(state);
  assert.equal(object.evidence.funding_conditions.length, 3);
  assert.ok(
    object.evidence.funding_conditions.some(
      (proof) => proof.rawValue === conditions,
    ),
  );
  assert.equal(
    modules.buildImportedEvidenceAnchorRequests(state, announcement).length,
    2,
  );
  assert.ok(
    modules
      .buildStoredSelectorHighlights(state, announcement)
      .every((item) => item.id.startsWith("file-source:")),
    "AI text evidence needs a live range",
  );

  recruitment(update).data.funding_conditions = "Nowe zasady.";
  recruitment(update).financing[0].data.refund_percent_max = 60;
  recruitment(update).financing[0].evidence = {};
  const oldFile = state.fileSources[0];
  recruitment(update).files[0].url = "https://example.org/nowy-regulamin.pdf";
  state = approve((await resolve(update, state.importSources)).session, state);
  object = recruitment(state);
  assert.equal(object.evidence.funding_conditions.length, 1);
  assert.equal(object.evidence.funding_conditions[0].kind, "source_reference");
  assert.ok(
    !state.importTargetEvidence.some(
      (proof) => proof.target.kind === "funding",
    ),
  );
  assert.equal(state.fileSources.length, 1);
  assert.equal(state.fileSources[0].id, oldFile.id);
  assert.equal(state.fileSources[0].url, recruitment(update).files[0].url);
  assert.ok(
    !modules
      .buildImportedEvidenceAnchorRequests(state, announcement)
      .some((item) => item.field === "funding_conditions"),
  );
});

test("review can omit a value or attachment while preserving its neighbors", async () => {
  const { session } = await resolve();
  const evidence = citations(session);
  const root = evidence.find((entry) => entry.field === "funding_conditions");
  const nested = evidence.find(
    (entry) => entry.location.target?.kind === "file_source",
  );
  const projectId = byKey(session.previewState, "PROJECT_001").id;
  assert.throws(
    () =>
      modules.setReviewFieldExcluded(
        session,
        { objectId: projectId, field: "name" },
        true,
        now,
      ),
    /pominąć/,
  );
  for (const entry of [root, nested])
    modules.setReviewFieldExcluded(session, entry.location, true, now);
  const state = approve(session);
  assert.equal(recruitment(state).values.funding_conditions, undefined);
  assert.equal(recruitment(state).evidence?.funding_conditions, undefined);
  assert.equal(state.fileSources?.length ?? 0, 0);
  assert.equal(state.documentRequirements.length, 1);
  assert.equal(state.financingRules[0].refund_percent_max, 80);
});

test("bulk approval honors AI review exclusions and retains resolved and unresolved citations", async () => {
  const input = structuredClone(example);
  const nip = "1234567890";
  byKey(input, "OP_001").data.nip = nip;
  const requirement = recruitment(input).files.find(
    (row) => row.without_template,
  );
  requirement.evidence.required_evidence.push({
    url: unavailable,
    quote: "Karta Usługi BUR",
    mode: "copy",
  });
  const { session } = await resolve(input);
  const call = recruitment(session.previewState);
  const operator = byKey(session.previewState, "OP_001");
  const project = byKey(session.previewState, "PROJECT_001");
  modules.setReviewFieldExcluded(
    session,
    { objectId: call.id, field: "project_id" },
    true,
    now,
  );
  modules.setReviewFieldExcluded(
    session,
    { objectId: operator.id, field: "nip" },
    true,
    now,
  );
  modules.markImportObjectRejected(session, project.id, now);

  const base = BurbotCore.empty();
  base.objects.push({
    id: "saved-operator",
    type: "operator",
    values: { name: "Stary operator", nip },
  });
  const plan = await modules.prepareBulkImport(session, base, base, {
    uuid,
    now,
  });
  assert.equal(
    plan.summary.blocked,
    0,
    JSON.stringify([...plan.objects.values()].map(({ issues }) => issues)),
  );
  assert.equal(plan.summary.created, 1);
  assert.equal(plan.summary.updated, 1);
  assert.equal(plan.session.statusByObjectId[project.id], "REJECTED");
  const state = plan.workingState;
  assert.equal(state.objects.length, 2);
  assert.equal(byKey(state, "OP_001").id, "saved-operator");
  assert.equal(byKey(state, "OP_001").values.nip, nip);
  assert.equal(recruitment(state).values.project_id, undefined);
  const exported = recruitment(modules.createPortableExport({ state }));
  assert.equal(exported.evidence.funding_conditions[0].raw_value, conditions);
  assert.equal(
    exported.source_references.funding_conditions[0].status,
    "reference_only",
  );
  const exportedRequirement = exported.files.find(
    (row) => row.key === requirement.key,
  );
  assert.equal(
    exportedRequirement.evidence.required_evidence[0].raw_value,
    "Karta Usługi BUR",
  );
  assert.equal(
    exportedRequirement.source_references.required_evidence[0].url,
    unavailable,
  );
});

test("updating a conditional operator file retains its condition and citations through Portable reimport", async () => {
  const input = structuredClone(example);
  const template = recruitment(input).files[0];
  const first = "Gdy przedsiębiorca deleguje pracownika na usługę BUR.";
  const revised = "Gdy przedsiębiorca deleguje pracownika na szkolenie.";
  const source = snapshot(
    "https://example.org/warunki",
    "HTML",
    `${first}\n${revised}`,
  );
  template.metadata.client_requirement = "Warunkowy";
  template.metadata.condition = first;
  template.evidence.condition = [
    { url: source.url, quote: first, mode: "copy" },
  ];
  template.evidence.url = [{ url: template.url, mode: "reference" }];

  const { session } = await resolve(input, [source]);
  assert.ok(
    citations(session).some(
      (entry) =>
        entry.location.field === "url" &&
        entry.provenance.status === "reference_only",
    ),
  );
  let state = approve(session);
  const fileId = state.fileSources[0].id;
  const requirement = () =>
    state.documentRequirements.find(
      (row) => row.original_file_source_id === fileId,
    );
  const requirementId = requirement().id;
  assert.equal(requirement().condition, first);

  template.metadata.condition = revised;
  template.evidence.condition[0].quote = revised;
  state = approve((await resolve(input, state.importSources)).session, state);
  assert.equal(state.fileSources.length, 1);
  assert.equal(state.fileSources[0].condition, revised);
  assert.equal(requirement().id, requirementId);
  assert.equal(requirement().condition, revised);
  const portable = modules.createPortableExport({ state });
  const exported = recruitment(portable).files.find(
    (row) => row.key === template.key,
  );
  assert.equal(exported.metadata.condition, revised);
  assert.deepEqual(
    exported.evidence.condition.map((proof) => proof.raw_value),
    [revised],
  );
  assert.equal(exported.source_references.url[0].url, template.url);
  assert.deepEqual(
    modules.createPortableExport({ state: approve(create(portable)) }),
    portable,
  );

  template.metadata.client_requirement = "Obowiązkowy";
  delete template.metadata.condition;
  delete template.evidence.condition;
  state = approve((await resolve(input, state.importSources)).session, state);
  assert.equal(state.fileSources[0].condition, undefined);
  assert.equal(requirement().condition, undefined);
  assert.ok(
    !state.importTargetEvidence.some(
      (entry) => entry.target.id === fileId && entry.field === "condition",
    ),
  );
});

test("one stable document key supports adding and withdrawing a physical template", async () => {
  let state = approve((await resolve()).session);
  const input = structuredClone(example);
  const physical = recruitment(input).files[0];
  const original = state.documentRequirements.find(
    (row) => row.importKey === physical.key,
  );
  recruitment(input).files[0] = {
    key: physical.key,
    without_template: true,
    metadata: { display_name: physical.metadata.display_name },
    evidence: physical.evidence,
  };
  state = approve((await resolve(input, state.importSources)).session, state);
  assert.equal(state.fileSources.length, 0);
  assert.equal(state.documentRequirements.length, 2);
  assert.equal(
    state.documentRequirements.find((row) => row.id === original.id)
      .fulfillment_mode,
    "WITHOUT_OPERATOR_TEMPLATE",
  );
  state = approve((await resolve(example, state.importSources)).session, state);
  assert.equal(state.fileSources.length, 1);
  assert.equal(state.documentRequirements.length, 2);
  assert.equal(
    state.documentRequirements.find((row) => row.id === original.id)
      .original_file_source_id,
    state.fileSources[0].id,
  );
  assert.equal(
    recruitment(modules.createPortableExport({ state })).files.length,
    2,
  );
});

test("selector drafts preserve the active version and reject a different source or value", async () => {
  const state = approve((await resolve()).session);
  const object = recruitment(state);
  const field = "funding_conditions";
  const version = () => ({
    uuid: uuid(),
    selectorUuid: uuid(),
    versionNo: 1,
    status: "draft",
    createdFromSnapshotUuid: null,
    artifactType: "rendered_dom",
    createdAt: now,
    recipes: [
      {
        uuid: uuid(),
        order: 0,
        parts: [
          {
            uuid: uuid(),
            order: 0,
            extraction: { type: "selection", quote: { exact: conditions } },
            locators: [
              {
                uuid: uuid(),
                kind: "css_path",
                order: 0,
                selector: "#conditions",
              },
            ],
          },
        ],
      },
    ],
  });
  const candidate = version();
  const drafted = modules.draftEvidenceSelector(
    state,
    object,
    field,
    undefined,
    announcement,
    candidate,
    conditions,
    now,
  );
  const [rule] = drafted.rules;
  assert.equal(rule.selectorTree.selector.activeVersionUuid, null);
  assert.equal(rule.selectorTree.versions[0].status, "draft");
  assert.equal(state.rules.length, 0);
  const active = modules.mutateSelectorState(
    drafted,
    {
      op: "SELECTOR_ACTIVATE_DRAFT",
      objectId: object.id,
      ruleId: rule.id,
      versionUuid: candidate.uuid,
      expectedRevision: drafted.revision,
    },
    now,
  );
  const nextCandidate = version();
  const revised = modules.draftEvidenceSelector(
    active,
    object,
    field,
    undefined,
    announcement,
    nextCandidate,
    conditions,
    now,
  );
  const [tree] = revised.rules.map((entry) => entry.selectorTree);
  assert.equal(tree.selector.activeVersionUuid, candidate.uuid);
  assert.deepEqual(
    tree.versions.map((row) => [row.versionNo, row.status]),
    [
      [1, "active"],
      [2, "draft"],
    ],
  );
  assert.throws(
    () =>
      modules.draftEvidenceSelector(
        active,
        object,
        field,
        undefined,
        announcement + "?other=1",
        version(),
        conditions,
        now,
      ),
    /innego źródła/,
  );
  assert.throws(
    () =>
      modules.draftEvidenceSelector(
        active,
        object,
        field,
        undefined,
        announcement,
        version(),
        "Inny tekst",
        now,
      ),
    /aktualnej wartości/,
  );
});

async function startService(t, path) {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const child = spawn(process.execPath, ["scripts/db-server.mjs"], {
    env: {
      ...process.env,
      BURBOT_DB_HOST: "127.0.0.1",
      BURBOT_DB_PORT: String(port),
      BURBOT_DB_PATH: path,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await once(child, "exit");
  };
  t.after(stop);
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`SQLite startup timed out. ${errors}`)),
      15000,
    );
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(errors));
    });
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("Burbot DB service:")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return { url: `http://127.0.0.1:${port}`, stop };
}

test("View and SQLite Commit retain unresolved root and nested references across restart and Portable reimport", async (t) => {
  const input = structuredClone(example);
  recruitment(input).files[1].evidence.required_evidence.push({
    url: unavailable,
    quote: "Karta Usługi BUR",
    mode: "reference",
  });
  recruitment(input).files[0].evidence.url = [
    { url: regulation, mode: "reference" },
  ];
  const workingState = approve((await resolve(input)).session);
  const baseState = BurbotCore.empty();
  const state = modules.applyStagedObjects({
    id: "commit",
    createdAt: now,
    updatedAt: now,
    baseRevision: 0,
    baseState,
    workingState,
    stagedObjectIds: workingState.objects.map((row) => row.id),
    reviewVersion: 1,
  });
  state.revision = 1;
  const path = join(directory, "ai-import.sqlite");
  let service = await startService(t, path);
  const commit = await fetch(`${service.url}/state/commit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ state, expectedRevision: baseState.revision }),
  });
  assert.equal(commit.status, 200, await commit.text());
  await service.stop();
  service = await startService(t, path);
  const reloaded = await fetch(`${service.url}/state`).then((response) =>
    response.json(),
  );
  const portable = modules.createPortableExport({ state: reloaded });
  const output = recruitment(portable);
  assert.equal(portable.offset_unit, "unicode_codepoint");
  assert.equal(output.evidence.funding_conditions[0].raw_value, conditions);
  assert.deepEqual(output.source_references.funding_conditions, [
    {
      url: regulation,
      mode: "reference",
      status: "reference_only",
      source_type: "PDF",
      value_status: "supporting",
    },
  ]);
  assert.equal(output.documents, undefined);
  assert.equal(output.files.length, 2);
  const attachment = output.files.find((row) => !row.without_template);
  assert.equal(attachment.source_references.url[0].url, regulation);
  const required = output.files.find((row) => row.without_template);
  assert.equal(
    required.source_references.required_evidence[0].status,
    "unavailable",
  );
  assert.equal(
    required.source_references.required_evidence[0].char_start,
    undefined,
  );
  assert.equal(
    portable.sources.find((row) => row.snapshot.pages).snapshot.pages[1].page,
    7,
  );
  const imported = create(portable);
  assert.ok(
    citations(imported).some(
      (entry) =>
        entry.provenance?.status === "unavailable" &&
        entry.location.target.kind === "document",
    ),
  );
  assert.deepEqual(
    modules.createPortableExport({ state: approve(imported) }),
    portable,
  );
  assert.ok(
    modules
      .discoverSources(reloaded)
      .sources.some((row) => row.url === unavailable),
  );
});

test("unextended Portable v1 still validates its original evidence and includes no synthetic citations", async () => {
  const legacy = JSON.parse(
    await readFile("examples/portable-import-v1.example.json", "utf8"),
  );
  const preview = create(legacy);
  assert.ok(citations(preview).length);
  assert.ok(citations(preview).every((entry) => !entry.provenance));
  const broken = structuredClone(legacy);
  const object = broken.objects.find((row) => row.evidence);
  Object.values(object.evidence)[0][0].char_start += 1;
  assert.throws(() => create(broken), /Evidence mismatch|out of bounds|range/);
});
