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
        export * from "./src/shared/import/reviewSelection.ts";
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
const conflictFor = (diff, field, collection) => {
  const conflictId = changes(diff, collection).find(
    (row) => row.field === field && row.conflictId,
  )?.conflictId;
  const conflict = diff.conflicts.find((row) => row.id === conflictId);
  assert.ok(
    conflict,
    `Expected a conflict on ${collection ?? "object"}.${field}`,
  );
  return conflict;
};
const choose = (session, conflicts, side) =>
  importers.setImportConflictResolutions(session, conflicts, side, now);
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

test("one theirs and one ours apply only the chosen fields and retain unrelated View edits", async () => {
  const call = (data) => ({
    key: "call",
    type: "recruitment",
    data: { external_number: "01/2027", ...data },
  });
  const saved = (
    await prepare(
      review(
        document([
          call({
            status: "OGLOSZONY",
            notes: "SQLite",
            funding_conditions: "Stare finansowanie",
          }),
        ]),
      ),
    )
  ).workingState;
  const working = structuredClone(saved);
  Object.assign(byKey(working, "call").values, {
    status: "AKTYWNY",
    notes: "Moje notatki",
    application_instructions: "Zachowaj ten lokalny tekst",
  });
  const session = review(
    document([
      call({
        status: "PLANOWANY",
        notes: "Import",
        funding_conditions: "Zmienione finansowanie",
      }),
    ]),
  );
  const initial = await prepare(session, working, saved);
  const diff = findDiff(initial, "call");
  assert.equal(initial.summary.unresolvedConflicts, 2);

  const one = choose(session, [conflictFor(diff, "status")], "theirs");
  const waiting = await prepare(one, working, saved);
  assert.equal(waiting.summary.unresolvedConflicts, 1);
  assert.equal(waiting.summary.resolvedConflicts, 1);
  assert.equal(waiting.workingState, working);

  const mixed = choose(one, [conflictFor(diff, "notes")], "ours");
  const approved = await prepare(structuredClone(mixed), working, saved);
  assert.equal(approved.summary.unresolvedConflicts, 0);
  assert.equal(approved.summary.resolvedConflicts, 2);
  assert.equal(approved.summary.fieldsChanged, 2);
  assert.equal(approved.summary.blocked, 0);
  assert.deepEqual(byKey(approved.workingState, "call").values, {
    ...byKey(working, "call").values,
    status: "PLANOWANY",
    funding_conditions: "Zmienione finansowanie",
  });
  assert.equal(
    conflictFor(findDiff(approved, "call"), "status").side,
    "theirs",
  );
  assert.equal(conflictFor(findDiff(approved, "call"), "notes").side, "ours");
  assert.equal(byKey(saved, "call").values.status, "OGLOSZONY");

  const repeated = await prepare(
    approved.session,
    approved.workingState,
    saved,
  );
  assert.equal(repeated.summary.pending, 0);
  assert.deepEqual(repeated.approvedIds, []);
  assert.deepEqual(repeated.workingState, approved.workingState);
});

test("all value resolutions reach dependent objects while structural conflicts remain blocked", async () => {
  const data = (suffix) =>
    document([
      {
        key: "operator",
        type: "operator",
        data: { name: `Operator ${suffix}` },
      },
      {
        key: "project",
        type: "project",
        data: { name: `Projekt ${suffix}` },
        operators: [
          {
            key: "main",
            operator: { $ref: "operator" },
            operator_type: "GLOWNY",
          },
        ],
      },
      {
        key: "call",
        type: "recruitment",
        data: {
          external_number: "05/2027",
          project_id: { $ref: "project" },
          notes: suffix,
        },
      },
    ]);
  const saved = (await prepare(review(data("SQLite")))).workingState;
  const working = structuredClone(saved);
  byKey(working, "operator").values.name = "Operator View";
  byKey(working, "project").values.name = "Projekt View";
  byKey(working, "call").values.notes = "View";
  const session = review(data("Import"));
  const proposal = await prepare(session, working, saved, {
    draftStamp: "draft-1",
  });
  const conflicts = [...proposal.objects.values()].flatMap(
    (item) => item.conflicts,
  );
  assert.equal(conflicts.length, 3);
  const selected = choose(session, conflicts, "theirs");
  const approved = await prepare(selected, working, saved, {
    draftStamp: "draft-1",
  });
  assert.equal(approved.approvedIds.length, 3);
  assert.equal(approved.summary.resolvedConflicts, 3);
  assert.equal(
    byKey(approved.workingState, "operator").values.name,
    "Operator Import",
  );
  assert.equal(
    byKey(approved.workingState, "project").values.name,
    "Projekt Import",
  );
  assert.equal(byKey(approved.workingState, "call").values.notes, "Import");

  const freshView = structuredClone(working);
  byKey(freshView, "operator").values.name = "Nowsza edycja";
  const refreshed = await prepare(selected, freshView, saved, {
    draftStamp: "draft-2",
  });
  assert.equal(refreshed.summary.unresolvedConflicts, 3);
  assert.ok(findDiff(refreshed, "operator").conflicts[0].stale);
  assert.equal(
    byKey(refreshed.workingState, "operator").values.name,
    "Nowsza edycja",
  );

  const laterSaved = { ...saved, revision: saved.revision + 1 };
  const rebased = await prepare(selected, working, laterSaved, {
    draftStamp: "draft-1",
  });
  assert.equal(rebased.summary.unresolvedConflicts, 3);

  const invalid = structuredClone(selected);
  byKey(invalid.previewState, "call").values.project_id = "missing-project";
  const blocked = await prepare(invalid, working, saved, {
    draftStamp: "draft-1",
  });
  assert.match(
    findDiff(blocked, "call").structuralIssues[0],
    /missing-project/,
  );
  assert.equal(findDiff(blocked, "call").conflicts.length, 0);
  assert.equal(blocked.approvedIds.length, 0);
});

test("nested field decisions preserve local financing evidence and independent document metadata", async () => {
  const saved = (await prepare(review(fixture))).workingState;
  const working = structuredClone(saved);
  const projectId = byKey(working, "project-1").id;
  const financing = working.financingRules.find(
    (row) => row.objectId === projectId,
  );
  const requirementKey = byKey(fixture, "project-1").files.find(
    (row) => row.without_template,
  ).key;
  const documentRow = working.documentRequirements.find(
    (row) => row.objectId === projectId && row.importKey === requirementKey,
  );
  financing.refund_percent_max = 72;
  documentRow.required_evidence = "Lokalny opis dowodu";
  documentRow.label = "Lokalna nazwa";
  const proof = {
    id: uuid(),
    objectId: projectId,
    field: "refund_percent_max",
    target: { kind: "funding", id: financing.id },
    kind: "source_reference",
    provenance: {
      url: "https://example.org/local",
      mode: "reference",
      status: "reference_only",
    },
  };
  (working.importTargetEvidence ??= []).push(proof);
  const updated = structuredClone(fixture);
  const project = byKey(updated, "project-1");
  project.financing[0].data.refund_percent_max = 85;
  delete project.financing[0].evidence?.refund_percent_max;
  project.financing[0].data.max_per_person_pln = 4000;
  delete project.financing[0].evidence?.max_per_person_pln;
  const requirement = project.files.find((row) => row.without_template);
  requirement.metadata.required_evidence = "Importowany opis dowodu";
  requirement.metadata.display_name = "Importowana nazwa";
  delete requirement.evidence?.required_evidence;
  delete requirement.evidence?.display_name;

  const session = review(updated);
  const initial = await prepare(session, working, saved);
  const diff = findDiff(initial, "project-1");
  const fundingChoice = conflictFor(
    diff,
    "refund_percent_max",
    "financingRules",
  );
  const evidenceChoice = conflictFor(
    diff,
    "required_evidence",
    "documentRequirements",
  );
  const labelChoice = conflictFor(diff, "label", "documentRequirements");
  assert.ok(fundingChoice.evidence.ours.includes(proof.provenance.url));
  assert.notEqual(evidenceChoice.id, labelChoice.id);
  let resolutions = choose(session, [fundingChoice, labelChoice], "ours");
  resolutions = choose(resolutions, [evidenceChoice], "theirs");
  const result = await prepare(resolutions, working, saved);
  assert.equal(result.summary.blocked, 0);
  const finalFunding = result.workingState.financingRules.find(
    (row) => row.id === financing.id,
  );
  assert.deepEqual(
    [finalFunding.refund_percent_max, finalFunding.max_per_person_pln],
    [72, 4000],
  );
  const finalDoc = result.workingState.documentRequirements.find(
    (row) => row.id === documentRow.id,
  );
  assert.deepEqual(
    [finalDoc.label, finalDoc.required_evidence],
    ["Lokalna nazwa", "Importowany opis dowodu"],
  );
  assert.deepEqual(
    result.workingState.importTargetEvidence.find((row) => row.id === proof.id),
    proof,
  );
});

test("a template transition resolves the document, file, and local proof together", async () => {
  const project = (file, status = "AKTYWNY") => ({
    format: "burbot-ai-import",
    version: 1,
    objects: [
      {
        key: "project",
        type: "project",
        data: { name: "Projekt", status },
        files: [file],
      },
    ],
  });
  const saved = (
    await prepare(
      review(
        project({
          key: "template",
          url: "https://example.org/form.docx",
          metadata: { display_name: "Wzór", client_requirement: "Obowiązkowy" },
        }),
      ),
    )
  ).workingState;
  const working = structuredClone(saved);
  const file = working.fileSources[0];
  file.display_name = "Lokalna nazwa pliku";
  const capture = {
    id: uuid(),
    objectId: file.objectId,
    field: "display_name",
    target: { kind: "file_source", id: file.id },
    pageUrl: "https://example.org/local",
    selector: "h1",
    extraction: { type: "text" },
    rawValue: file.display_name,
    createdAt: now,
  };
  (working.fieldEvidence ??= []).push(capture);
  const session = review(
    project(
      {
        key: "template",
        without_template: true,
        metadata: {
          display_name: "Dokument klienta",
          client_requirement: "Obowiązkowy",
          required_evidence: "Oryginał",
        },
      },
      "ZAKONCZONY",
    ),
  );
  const initial = await prepare(session, working, saved);
  const conflict = conflictFor(
    findDiff(initial, "project"),
    "display_name",
    "fileSources",
  );
  assert.equal(initial.summary.unresolvedConflicts, 1);
  assert.deepEqual(conflict.evidence.ours, [
    [capture.pageUrl, capture.selector, capture.rawValue].join(" · "),
  ]);

  const kept = await prepare(
    choose(session, [conflict], "ours"),
    working,
    saved,
  );
  assert.equal(kept.summary.blocked, 0);
  assert.equal(
    kept.workingState.fileSources[0].display_name,
    file.display_name,
  );
  assert.equal(
    kept.workingState.documentRequirements[0].original_file_source_id,
    file.id,
  );
  assert.deepEqual(kept.workingState.fieldEvidence, [capture]);
  assert.equal(byKey(kept.workingState, "project").values.status, "ZAKONCZONY");

  const taken = await prepare(
    choose(session, [conflict], "theirs"),
    working,
    saved,
  );
  assert.equal(taken.summary.blocked, 0);
  assert.equal(taken.workingState.fileSources.length, 0);
  assert.deepEqual(taken.workingState.fieldEvidence, []);
  assert.equal(
    taken.workingState.documentRequirements[0].fulfillment_mode,
    "WITHOUT_OPERATOR_TEMPLATE",
  );
});

test("evidence-only decisions protect an existing selector and leave independent captures intact", async () => {
  const data = document([
    {
      key: "project",
      type: "project",
      data: { name: "Projekt", notes: "Tekst" },
    },
  ]);
  const saved = (await prepare(review(data))).workingState;
  const object = byKey(saved, "project");
  const rule = {
    id: uuid(),
    objectId: object.id,
    field: "notes",
    pageUrl: "https://example.org/saved",
    selector: ".existing",
    extraction: { type: "text" },
    createdAt: now,
  };
  saved.rules.push(rule);
  const working = structuredClone(saved);
  const capture = {
    ...rule,
    id: uuid(),
    selector: "blockquote",
    rawValue: "Tekst",
  };
  (working.fieldEvidence ??= []).push(capture);
  const session = review(data);
  session.previewState.rules.push({
    ...rule,
    id: uuid(),
    objectId: byKey(session.previewState, "project").id,
    pageUrl: "https://example.org/import",
    selector: ".suggested",
  });
  const initial = await prepare(session, working, saved);
  const [conflict] = findDiff(initial, "project").conflicts;
  assert.equal(initial.summary.unresolvedConflicts, 1);
  assert.ok(
    conflict.evidence.sqlite.some((proof) => proof.includes(rule.selector)),
  );
  assert.ok(
    conflict.evidence.theirs.some((proof) => proof.includes(".suggested")),
  );
  const kept = await prepare(
    choose(session, [conflict], "ours"),
    working,
    saved,
  );
  assert.equal(kept.summary.blocked, 0);
  assert.deepEqual(kept.workingState.rules, [rule]);
  assert.deepEqual(kept.workingState.fieldEvidence, [capture]);
  const taken = await prepare(
    choose(session, [conflict], "theirs"),
    working,
    saved,
  );
  assert.equal(taken.summary.blocked, 0);
  assert.equal(taken.workingState.rules[0].selector, ".suggested");
  assert.deepEqual(taken.workingState.fieldEvidence, [capture]);
  assert.equal(taken.summary.fieldsChanged, 0);
});

test("a previously deleted financing row can stay deleted despite a fresh candidate ID", async () => {
  const saved = (await prepare(review(fixture))).workingState;
  const working = structuredClone(saved);
  const projectId = byKey(working, "project-1").id;
  const removed = working.financingRules.find(
    (row) => row.objectId === projectId,
  );
  working.financingRules = working.financingRules.filter(
    (row) => row !== removed,
  );
  const session = review(fixture);
  const initial = await prepare(session, working, saved);
  const conflict = conflictFor(
    findDiff(initial, "project-1"),
    "refund_percent_max",
    "financingRules",
  );
  const kept = await prepare(
    choose(session, [conflict], "ours"),
    working,
    saved,
  );
  assert.equal(kept.summary.blocked, 0);
  assert.equal(
    kept.workingState.financingRules.some(
      (row) => row.importKey === removed.importKey,
    ),
    false,
  );
  const taken = await prepare(
    choose(session, [conflict], "theirs"),
    working,
    saved,
  );
  assert.equal(taken.summary.blocked, 0);
  assert.equal(
    taken.workingState.financingRules.filter(
      (row) => row.importKey === removed.importKey,
    ).length,
    1,
  );
});

test("the main operator handover is resolved as a unit while geography is resolved separately", async () => {
  const saved = (await prepare(review(fixture))).workingState;
  const working = structuredClone(saved);
  const callId = byKey(working, "recruitment-1").id;
  const assignments = working.operatorAssignments.filter(
    (row) => row.objectId === callId,
  );
  for (const row of assignments)
    row.operatorType = row.operatorType === "GLOWNY" ? "DODATKOWY" : "GLOWNY";
  const geography = working.geographies.find(
    (row) => row.importKey === "recruitment-op1-lubuskie",
  );
  geography.name = "małopolskie";
  geography.terytCode = "12";

  const updated = structuredClone(fixture);
  const region = byKey(updated, "recruitment-1").geography[0];
  region.name = "mazowieckie";
  region.terytCode = "14";
  const session = review(updated);
  const initial = await prepare(session, working, saved);
  const diff = findDiff(initial, "recruitment-1");
  const roles = changes(diff, "operatorAssignments").filter(
    (row) => row.field === "operatorType" && row.conflictId,
  );
  assert.equal(roles.length, 2);
  assert.equal(roles[0].conflictId, roles[1].conflictId);
  const assignmentChoice = conflictFor(
    diff,
    "operatorType",
    "operatorAssignments",
  );
  const geographyChoice = conflictFor(diff, "terytCode", "geographies");
  assert.equal(geographyChoice.id, conflictFor(diff, "name", "geographies").id);
  let decided = choose(session, [assignmentChoice], "ours");
  decided = choose(decided, [geographyChoice], "theirs");
  const approved = await prepare(decided, working, saved);
  assert.equal(approved.summary.blocked, 0);
  assert.deepEqual(
    approved.workingState.operatorAssignments.filter(
      (row) => row.objectId === callId,
    ),
    assignments,
  );
  assert.deepEqual(
    approved.workingState.geographies.find((row) => row.id === geography.id),
    {
      ...geography,
      name: "mazowieckie",
      terytCode: "14",
    },
  );
});

test("mixed decisions cannot create duplicate geography conditions", async () => {
  const region = (key, name, terytCode) => ({
    key,
    type: "WOJEWODZTWO",
    role: "OBEJMUJE",
    name,
    terytCode,
  });
  const project = (geography) =>
    document([
      { key: "operator", type: "operator", data: { name: "Operator" } },
      {
        key: "project",
        type: "project",
        data: { name: "Projekt" },
        operators: [
          { key: "main", operator: { $ref: "operator" }, operator_type: "GLOWNY" },
        ],
        geography,
      },
    ]);
  const saved = (
    await prepare(review(project([region("one", "małopolskie", "12")])))
  ).workingState;
  const working = structuredClone(saved);
  Object.assign(working.geographies[0], { name: "lubuskie", terytCode: "08" });
  const session = review(
    project([
      region("one", "mazowieckie", "14"),
      region("two", "lubuskie", "08"),
    ]),
  );
  const initial = await prepare(session, working, saved);
  const conflict = conflictFor(
    findDiff(initial, "project"),
    "name",
    "geographies",
  );
  const blocked = await prepare(
    choose(session, [conflict], "ours"),
    working,
    saved,
  );
  assert.match(
    findDiff(blocked, "project").structuralIssues[0],
    /powtórzone przypisanie geograficzne/,
  );
  assert.equal(blocked.approvedIds.length, 0);
  const approved = await prepare(
    choose(session, [conflict], "theirs"),
    working,
    saved,
  );
  assert.equal(approved.summary.blocked, 0);
  assert.deepEqual(
    approved.workingState.geographies.map((row) => row.terytCode).sort(),
    ["08", "14"],
  );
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
