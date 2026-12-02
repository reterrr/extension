import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const now = "2026-12-02T10:00:00.000Z";
let directory, importers, fixture;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "burbot-bulk-"));
  const file = join(directory, "import.mjs");
  await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import "./src/shared/domain/schema.js";
        import "./src/shared/domain/geographyRuntime.ts";
        import "./src/shared/domain/core.js";
        export * from "./src/shared/import/format.ts";
        export * from "./src/shared/import/review.ts";
        export * from "./src/shared/import/bulkApproval.ts";
        export * from "./src/shared/import/approvalDiff.ts";
        export * from "./src/shared/export/portableExport.js";
        export * from "./src/shared/commits/review.ts";
      `,
    },
    outfile: file,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  importers = await import(pathToFileURL(file));
  fixture = JSON.parse(
    await readFile("examples/portable-import-v1.example.json", "utf8"),
  );
});
after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

const uuid = () => crypto.randomUUID();
const document = (objects, sources = []) => ({
  version: 1,
  offset_unit: "unicode_codepoint",
  objects,
  sources,
});
const review = (input) =>
  importers.createImportReviewSession(input, "import.json", uuid, now);
const byKey = (state, key) =>
  state.objects.find((row) => (row.key ?? row.importKey) === key);
const findDiff = (plan, key) =>
  plan.objects.get(byKey(plan.session.previewState, key).id);
const changes = (diff, collection) =>
  diff.groups
    .filter((group) => group.collection === collection)
    .flatMap((group) => group.fields);
const prepare = (
  session,
  state = BurbotCore.empty(),
  committed = state,
  options = {},
) =>
  importers.prepareBulkImport(session, state, committed, {
    now,
    uuid,
    ...options,
  });

function bulkFixture(size) {
  const sources = [
    {
      key: "shared",
      type: "HTML",
      url: "https://example.org/shared",
      snapshot: { text: "📍 Nabór\n" + "Wspólny dokument ".repeat(60000) },
    },
  ];
  const project = {
    key: "project",
    type: "project",
    data: { name: "Projekt" },
    operators: [
      {
        key: "main-project",
        operator: { $ref: "operator" },
        operator_type: "GLOWNY",
      },
    ],
  };
  const operator = {
    key: "operator",
    type: "operator",
    data: { name: "Operator" },
  };
  const recruitments = Array.from({ length: size - 2 }, (_, index) => ({
    key: `recruitment-${index}`,
    type: "recruitment",
    data: {
      external_number: `${index}/2027`,
      project_id: { $ref: "project" },
      notes: "Nabór",
    },
    evidence: {
      notes: [
        { source: "shared", char_start: 2, char_end: 7, raw_value: "Nabór" },
      ],
    },
    operators: [
      { key: "main", operator: { $ref: "operator" }, operator_type: "GLOWNY" },
    ],
  }));
  return document([...recruitments, project, operator], sources);
}

test("245 new objects run as one dependency-aware batch and share a large verified source", async () => {
  const session = review(bulkFixture(245));
  session.objectOrder.reverse();
  const original = BurbotCore.empty();
  const progress = [];
  const plan = await prepare(session, original, original, {
    onProgress: (done, total) => progress.push([done, total]),
  });
  assert.equal(plan.summary.pending, 245);
  assert.equal(plan.summary.created, 245);
  assert.equal(plan.summary.blocked, 0);
  assert.equal(plan.approvedIds.length, 245);
  assert.equal(original.objects.length, 0);
  assert.ok(
    Object.values(session.statusByObjectId).every(
      (status) => status === "PENDING",
    ),
  );
  assert.ok(
    Object.values(plan.session.statusByObjectId).every(
      (status) => status === "APPROVED",
    ),
  );
  const state = plan.workingState;
  assert.equal(state.importSources.length, 1);
  assert.equal(state.objects[0].type, "operator");
  assert.equal(state.objects[1].type, "project");
  const project = byKey(state, "project");
  const operator = byKey(state, "operator");
  const call = byKey(state, "recruitment-42");
  assert.equal(call.values.project_id, project.id);
  assert.equal(
    state.operatorAssignments.find((row) => row.objectId === call.id)
      .operatorId,
    operator.id,
  );
  assert.equal(call.evidence.notes[0].sourceId, state.importSources[0].id);
  const saved = importers.applyReviewedChanges({
    id: "commit",
    createdAt: now,
    updatedAt: now,
    baseRevision: 0,
    baseState: original,
    workingState: state,
    stagedObjectIds: [],
    reviewVersion: 1,
  });
  assert.equal(saved.objects.length, 245);
  assert.equal(saved.importSources.length, 1);
  assert.equal(byKey(saved, "recruitment-42").values.project_id, project.id);
  assert.deepEqual(progress[0], [0, 245]);
  assert.deepEqual(progress.at(-1), [245, 245]);
  assert.ok(progress.length > 2 && progress.length < 245);
  const retry = await prepare(plan.session, state);
  assert.equal(retry.summary.pending, 0);
});

test("mixed batches reuse existing stable and natural identities, keep omitted fields and report unchanged rows", async () => {
  const first = await prepare(review(fixture));
  assert.equal(
    first.summary.blocked,
    0,
    JSON.stringify([...first.objects.values()].map(({ issues }) => issues)),
  );
  const base = first.workingState;
  const updated = structuredClone(fixture);
  const project = byKey(updated, "project-1");
  const operator = byKey(updated, "operator-1");
  operator.key = "same-nip";
  operator.data.name = "Nowa nazwa operatora";
  // A different import key still resolves through NIP.
  for (const owner of updated.objects)
    for (const row of [
      ...(owner.operators ?? []),
      ...(owner.geography ?? []),
    ]) {
      if (row.operator.$ref === "operator-1") row.operator.$ref = "same-nip";
    }
  delete project.data.documents_url;
  project.financing[0].data.refund_percent_max = 85;
  delete project.financing[0].data.max_per_person_pln;
  // Evidence for the old figure is not part of this input.
  delete project.financing[0].evidence?.refund_percent_max;
  delete project.financing[0].evidence?.max_per_person_pln;
  updated.objects.push({
    key: "new",
    type: "operator",
    data: { name: "Nowy operator" },
  });
  const result = await prepare(review(updated), base);
  assert.equal(result.summary.created, 1);
  assert.equal(result.summary.updated, 2);
  assert.equal(result.summary.unchanged, 2);
  assert.equal(result.summary.blocked, 0);
  assert.equal(result.workingState.objects.length, base.objects.length + 1);
  assert.equal(
    byKey(result.workingState, "operator-1").id,
    byKey(base, "operator-1").id,
  );
  assert.equal(
    byKey(result.workingState, "project-1").values.documents_url,
    project.data.documents_url ?? byKey(base, "project-1").values.documents_url,
  );
  const funding = changes(findDiff(result, "project-1"), "financingRules");
  const amount = funding.find((row) => row.field === "refund_percent_max");
  assert.deepEqual(
    [amount.before, amount.after, amount.status],
    [80, 85, "MODIFIED"],
  );
  assert.equal(
    funding.find((row) => row.field === "max_per_person_pln").status,
    "UNCHANGED",
  );
});

test("nested changes use stable rows across reordering and expose requirements, geography, roles, contacts and services", async () => {
  const base = (await prepare(review(fixture))).workingState;
  const updated = structuredClone(fixture);
  const project = byKey(updated, "project-1");
  const call = byKey(updated, "recruitment-1");
  const operator = byKey(updated, "operator-1");
  operator.contacts[0].value = "nowy@example.org";
  delete operator.contacts[0].evidence;
  project.files.reverse();
  const template = project.files.find((row) => row.key === "FILE_REGULATIONS");
  template.metadata.has_fields = true;
  template.metadata.client_requirement = "Warunkowy";
  template.metadata.condition =
    "Gdy uczestnik potrzebuje oryginalnego regulaminu.";
  delete template.evidence?.client_requirement;
  const requirement = project.files.find((row) => row.without_template);
  requirement.metadata.client_requirement = "Warunkowy";
  requirement.metadata.condition = "Gdy uczestnik może przedstawić kartę.";
  project.services.reverse();
  project.services.find((row) => row.key === "SERVICE_ADVISORY").label =
    "Wsparcie doradcze";
  call.geography.reverse();
  call.geography[0].role = "WYKLUCZA";
  call.geography.push({
    key: "extra",
    type: "POWIAT",
    name: "rzeszowski",
    terytCode: "1816",
    role: "OBEJMUJE",
    operator: { $ref: "operator-1" },
  });
  for (const row of call.operators)
    row.operator_type = row.operator_type === "GLOWNY" ? "DODATKOWY" : "GLOWNY";
  const result = await prepare(review(updated), base);
  assert.equal(result.summary.blocked, 0);
  const projectDiff = findDiff(result, "project-1");
  assert.ok(
    changes(projectDiff, "fileSources").some(
      (row) =>
        row.field === "has_fields" &&
        row.before === false &&
        row.after === true,
    ),
  );
  assert.ok(
    changes(projectDiff, "documentRequirements").some(
      (row) => row.field === "condition" && row.status === "ADDED",
    ),
  );
  assert.ok(
    changes(projectDiff, "fileSources").some(
      (row) =>
        row.field === "condition" && row.after === template.metadata.condition,
    ),
  );
  assert.ok(
    changes(projectDiff, "serviceCategories").some(
      (row) => row.field === "label" && row.after === "Wsparcie doradcze",
    ),
  );
  const callDiff = findDiff(result, "recruitment-1");
  assert.ok(
    changes(callDiff, "geographies").some(
      (row) => row.field === "terytCode" && row.after === "1816",
    ),
  );
  assert.ok(
    changes(callDiff, "operatorAssignments").some(
      (row) =>
        row.field === "operatorType" &&
        row.before === "GLOWNY" &&
        row.after === "DODATKOWY",
    ),
  );
  assert.ok(
    changes(findDiff(result, "operator-1"), "operatorContacts").some(
      (row) => row.field === "value" && row.after === "nowy@example.org",
    ),
  );
  assert.equal(result.workingState.fileSources.length, base.fileSources.length);
  assert.equal(
    result.workingState.documentRequirements.length,
    base.documentRequirements.length,
  );
  const wire = importers.createPortableExport({ state: result.workingState });
  assert.doesNotThrow(() => review(wire));
  template.metadata.client_requirement = "Informacyjny";
  delete template.metadata.condition;
  const removed = await prepare(review(updated), result.workingState);
  assert.ok(
    changes(findDiff(removed, "project-1"), "fileSources").some(
      (row) => row.field === "condition" && row.status === "REMOVED",
    ),
  );
});

test("unchanged values retain earlier evidence and add the new source separately", async () => {
  const object = {
    key: "op",
    type: "operator",
    data: { name: "Operator" },
    evidence: {
      name: [
        { source: "a", char_start: 0, char_end: 8, raw_value: "Operator" },
      ],
    },
  };
  const source = (key) => ({
    key,
    type: "HTML",
    url: `https://example.org/${key}`,
    snapshot: { text: "Operator" },
  });
  const base = (await prepare(review(document([object], [source("a")]))))
    .workingState;
  const next = structuredClone(object);
  next.evidence.name[0].source = "b";
  const input = document([next], [source("b")]);
  const result = await prepare(review(input), base);
  const group = findDiff(result, "op").groups.find(
    (item) => item.fields[0]?.field === "name",
  );
  assert.equal(group.fields[0].status, "UNCHANGED");
  assert.deepEqual(group.evidence, {
    added: ["https://example.org/b"],
    removed: [],
  });
  assert.equal(result.workingState.objects[0].evidence.name.length, 2);
  const repeated = await prepare(review(input), result.workingState);
  assert.equal(repeated.summary.unchanged, 1);
  assert.equal(repeated.workingState.importSources.length, 2);
  assert.equal(repeated.workingState.objects[0].evidence.name.length, 2);
  const old = structuredClone(repeated.workingState);
  const alias = { ...old.importSources[1], id: uuid() };
  old.importSources.push(alias);
  old.objects[0].evidence.name[1].sourceId = alias.id;
  const legacy = await prepare(review(input), old);
  assert.equal(legacy.summary.unchanged, 1);
  assert.equal(legacy.workingState.objects[0].evidence.name.length, 2);
});

test("View collisions show SQLite, View and the proposed change and block the batch", async () => {
  const data = (status) => ({
    key: "call",
    type: "recruitment",
    data: { external_number: "01/2027", status },
  });
  const baseline = (await prepare(review(document([data("OGLOSZONY")]))))
    .workingState;
  const working = structuredClone(baseline);
  byKey(working, "call").values.status = "AKTYWNY";
  const input = review(
    document([
      data("PLANOWANY"),
      { key: "project", type: "project", data: { name: "Projekt" } },
    ]),
  );
  const blocked = await prepare(input, working, baseline);
  assert.equal(blocked.summary.blocked, 1);
  assert.equal(blocked.summary.created, 1);
  const status = changes(findDiff(blocked, "call"), undefined).find(
    (row) => row.field === "status",
  );
  assert.deepEqual(
    [status.committed, status.before, status.after, status.status],
    ["OGLOSZONY", "AKTYWNY", "PLANOWANY", "CONFLICT"],
  );
  assert.equal(
    importers.displayImportDiffValue(status.after, status, working),
    "Planowany",
  );
  assert.equal(blocked.workingState, working);
  assert.equal(blocked.session, input);
  assert.deepEqual(blocked.approvedIds, []);
  const pendingDeletion = { ...baseline, objects: [] };
  const deleted = await prepare(input, pendingDeletion, baseline);
  assert.match(findDiff(deleted, "call").issues[0], /usunięcie w View/);
  assert.deepEqual(deleted.approvedIds, []);
  const retried = await prepare(input, baseline);
  assert.equal(retried.summary.blocked, 0);
});

test("invalid references, duplicate identities and invalid financing are reported per object", async () => {
  const missing = review(fixture);
  const call = byKey(missing.previewState, "recruitment-1");
  call.values.project_id = "missing-project";
  missing.previewState.operatorAssignments.find(
    (row) => row.objectId === call.id,
  ).operatorId = "missing-operator";
  missing.previewState.financingRules[0].company_size = "INVALID";
  const duplicate = byKey(missing.previewState, "operator-2");
  duplicate.importKey = "operator-1";
  const blocked = await prepare(missing);
  assert.ok(blocked.summary.blocked >= 3);
  assert.ok(
    blocked.objects
      .get(call.id)
      .issues.some((issue) => issue.includes("missing-project")),
  );
  assert.ok(
    blocked.objects
      .get(call.id)
      .issues.some((issue) => issue.includes("missing-operator")),
  );
  assert.ok(
    blocked.objects
      .get(duplicate.id)
      .issues.some((issue) => issue.includes("Powtórzony klucz")),
  );
  assert.equal(blocked.workingState.objects.length, 0);

  const invalidVariant = review(fixture);
  invalidVariant.previewState.financingRules[0].company_size = "INVALID";
  const rejected = await prepare(invalidVariant);
  assert.match(
    findDiff(rejected, "project-1").issues.join(" "),
    /company_size/i,
  );

  const baseline = BurbotCore.empty();
  baseline.objects.push(
    {
      id: "local-1",
      type: "operator",
      values: { name: "One", nip: "1234567890" },
    },
    {
      id: "local-2",
      type: "operator",
      values: { name: "Two", nip: "1234567890" },
    },
  );
  const ambiguous = await prepare(review(fixture), baseline);
  assert.match(findDiff(ambiguous, "operator-1").issues.join(" "), /NIP/);
  const duplicateNip = structuredClone(fixture);
  byKey(duplicateNip, "operator-2").data.nip = "1234567890";
  const conflicting = await prepare(review(duplicateNip));
  assert.match(
    findDiff(conflicting, "operator-2").issues.join(" "),
    /Powtórzona tożsamość/,
  );
});

test("a dependency cycle stops staging without placeholders", async () => {
  const session = review(
    document([
      { key: "first", type: "project", data: { name: "Pierwszy" } },
      { key: "second", type: "project", data: { name: "Drugi" } },
    ]),
  );
  const [first, second] = session.previewState.objects;
  first.values.depends = second.id;
  second.values.depends = first.id;
  const schema = globalThis.BurbotSchema;
  globalThis.BurbotSchema = {
    ...schema,
    project: {
      ...schema.project,
      fields: {
        ...schema.project.fields,
        depends: {
          type: "reference",
          references: "project",
          label: "Powiązanie",
        },
      },
    },
  };
  try {
    const plan = await prepare(session);
    assert.equal(plan.summary.blocked, 2);
    assert.ok(
      [...plan.objects.values()].every((item) =>
        item.issues[0].includes("Cykl"),
      ),
    );
    assert.equal(plan.workingState.objects.length, 0);
  } finally {
    globalThis.BurbotSchema = schema;
  }
});

test("cancellation returns control before completion and keeps the inputs available for retry", async () => {
  const input = review(bulkFixture(245));
  const state = BurbotCore.empty();
  const controller = new AbortController();
  await assert.rejects(
    prepare(input, state, state, {
      signal: controller.signal,
      onProgress: (done) => {
        if (done > 0) controller.abort();
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(state.objects.length, 0);
  assert.equal(
    Object.values(input.statusByObjectId).filter(
      (value) => value === "APPROVED",
    ).length,
    0,
  );
  const retried = await prepare(input, state);
  assert.equal(retried.approvedIds.length, 245);
});
