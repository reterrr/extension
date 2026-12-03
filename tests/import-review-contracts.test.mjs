import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
let outputDir;
let reviewModule;
let stageModule;
let formatModule;
let viewSelectionModule;

before(async () => {
  outputDir = await mkdtemp(join(tmpdir(), "burbot-import-review-"));
  await build({
    absWorkingDir: root,
    entryPoints: {
      schema: "src/shared/domain/schema.js",
      geography: "src/shared/domain/geographyRuntime.ts",
      core: "src/shared/domain/core.js",
      format: "src/shared/import/format.ts",
      review: "src/shared/import/review.ts",
      stage: "src/shared/import/stageReview.ts",
      viewSelection: "src/shared/import/viewSelection.ts",
    },
    outdir: outputDir,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    logLevel: "silent",
  });

  await import(pathToFileURL(join(outputDir, "schema.js")).href);
  await import(pathToFileURL(join(outputDir, "geography.js")).href);
  await import(pathToFileURL(join(outputDir, "core.js")).href);
  formatModule = await import(pathToFileURL(join(outputDir, "format.js")).href);
  reviewModule = await import(pathToFileURL(join(outputDir, "review.js")).href);
  stageModule = await import(pathToFileURL(join(outputDir, "stage.js")).href);
  viewSelectionModule = await import(
    pathToFileURL(join(outputDir, "viewSelection.js")).href
  );
});

after(async () => {
  if (outputDir) await rm(outputDir, { recursive: true, force: true });
});

function ids() {
  let value = 0;
  return () => `id-${++value}`;
}

function range(text, exact) {
  const codepoints = Array.from(text);
  const needle = Array.from(exact);
  const start = codepoints.join("").indexOf(exact);
  assert.notEqual(start, -1);
  const charStart = Array.from(codepoints.join("").slice(0, start)).length;
  return {
    char_start: charStart,
    char_end: charStart + needle.length,
    raw_value: exact,
  };
}

function documentFixture() {
  const sourceText =
    "Projekt Generator Kompetencji 3.0. Harmonogram: Nabór 3/2026 dla przedsiębiorców.";
  return {
    version: 1,
    offset_unit: "unicode_codepoint",
    sources: [
      {
        key: "project-page",
        type: "HTML",
        url: "https://example.test/project",
        snapshot: { text: sourceText },
      },
      {
        key: "project-regulations",
        type: "PDF",
        url: "https://example.test/files/regulamin.pdf",
        snapshot: { text: "Regulamin projektu" },
      },
    ],
    objects: [
      {
        key: "project-1",
        type: "project",
        data: { name: "Generator Kompetencji 3.0" },
        evidence: {
          name: [
            {
              source: "project-page",
              ...range(sourceText, "Generator Kompetencji 3.0"),
            },
          ],
        },
        files: [
          {
            source: "project-regulations",
            source_page: "project-page",
            name: "regulamin.pdf",
          },
        ],
        financing: [
          {
            key: "micro-default",
            company_size: "MICRO",
            data: {
              refund_percent_min: 60,
              refund_percent_avg: 70,
              refund_percent_max: 80,
              max_amount_pln: 100000,
              own_contribution_form: "CASH",
              notes: "Podstawowy wariant",
            },
          },
        ],
      },
      {
        key: "recruitment-1",
        type: "recruitment",
        data: {
          external_number: "Nabór 3/2026",
          project_id: { $ref: "project-1" },
          continuous: true,
        },
        evidence: {
          external_number: [
            {
              source: "project-page",
              ...range(sourceText, "Nabór 3/2026"),
            },
          ],
        },
        financing: [
          {
            key: "small-recruitment",
            company_size: "SMALL",
            data: {
              refund_percent_min: 70,
              refund_percent_avg: 75,
              refund_percent_max: 80,
            },
          },
        ],
      },
    ],
  };
}

test("AI import keeps informational physical files distinct from no-template documents", () => {
  const document = documentFixture();
  const project = document.objects[0];
  project.files[0].key = "FILE_REGULAMIN";
  project.files[0].metadata = {
    display_name: "Regulamin projektu",
    purpose: "Regulamin",
    has_fields: false,
    intended_use: "Opis zasad programu",
    client_requirement: "Informacyjny",
    signature_requirement: "Nie jest wymagany",
    // Delivery fields belong to the no-template workflow. The official source
    // also applies to physical operator templates.
    condition: "Dla wszystkich uczestników",
    delivery_stage: "ZŁOŻENIE WNIOSKU",
    responsibility: "CLIENT",
    required_evidence: "Wydruk dokumentu",
    source_url: "https://example.test/project",
  };
  project.files.push({
    key: "DOC_BEZ_WZORU",
    without_template: true,
    metadata: {
      display_name: "Karta Usługi BUR",
      purpose: "Inny dokument",
      intended_use: "Potwierdza zgłoszoną usługę",
      has_fields: true, // Bad legacy metadata must not become file metadata.
      client_requirement: "Warunkowy",
      condition: "Jeżeli wybrano usługę w BUR",
      signature_requirement: "Nie jest wymagany",
      delivery_stage: "ZGLOSZENIE",
      responsibility: "CLIENT",
      required_evidence: "Karta Usługi z BUR",
      source_url: "https://example.test/project",
    },
  });

  const session = reviewModule.createImportReviewSession(
    document, "ai-two-document-modes.json", ids(), "2026-10-28T11:00:00Z",
  );
  const projectObject = session.previewState.objects.find(
    (object) => object.importKey === "project-1",
  );
  const docs = (session.previewState.documentRequirements ?? []).filter(
    (row) => row.objectId === projectObject.id,
  );
  const template = docs.find((row) => row.importKey === "FILE_REGULAMIN");
  const without = docs.find((row) => row.importKey === "DOC_BEZ_WZORU");
  assert.ok(template);
  assert.ok(without);
  assert.equal(template.requirement, "INFORMATIONAL");
  assert.equal(template.fulfillment_mode, "OPERATOR_TEMPLATE");
  assert.ok(template.original_file_source_id);
  assert.equal(template.delivery_stage, undefined);
  assert.equal(template.responsibility, undefined);
  assert.equal(template.required_evidence, undefined);
  assert.equal(template.condition, undefined);
  assert.equal(template.source_url, "https://example.test/project");

  assert.equal(without.fulfillment_mode, "WITHOUT_OPERATOR_TEMPLATE");
  assert.equal(without.original_file_source_id, undefined);
  assert.equal(without.condition, "Jeżeli wybrano usługę w BUR");
  assert.equal(without.required_evidence, "Karta Usługi z BUR");
  assert.equal(without.source_url, "https://example.test/project");
  assert.equal((session.previewState.fileSources ?? []).filter(
    (row) => row.objectId === projectObject.id,
  ).length, 1);

  const approval = reviewModule.buildImportApprovalPlan(session, projectObject.id);
  const exported = approval.document.objects.find((row) => row.key === "project-1");
  const physical = exported.files.find((row) => row.key === "FILE_REGULAMIN");
  const standalone = exported.files.find((row) => row.key === "DOC_BEZ_WZORU");
  assert.ok(physical.source);
  assert.equal(physical.without_template, undefined);
  for (const field of ["condition", "delivery_stage", "responsibility",
    "required_evidence", "source_description"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(physical.metadata, field), false, field);
  }
  assert.equal(physical.metadata.source_url, "https://example.test/project");
  assert.equal(physical.metadata.has_fields, false);
  assert.equal(standalone.without_template, true);
  assert.equal(standalone.source, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(standalone.metadata, "has_fields"), false);
  assert.equal(standalone.metadata.required_evidence, "Karta Usługi z BUR");
});

test("conditional operator PDF preserves its condition through review approval and re-import", () => {
  const document = documentFixture();
  const file = document.objects[0].files[0];
  file.key = "FILE_CONDITIONAL";
  file.metadata = {
    display_name: "Zaświadczenie o zatrudnieniu",
    purpose: "Formularz do uzupełnienia",
    intended_use: "Potwierdzenie zatrudnienia uczestnika.",
    has_fields: true,
    client_requirement: "Warunkowy",
    condition: "Gdy przedsiębiorca deleguje pracownika na usługę BUR.",
    signature_requirement: "Wymagany podpisany plik",
  };

  const session = reviewModule.createImportReviewSession(
    document, "conditional-file.json", ids(), "2026-12-02T12:00:00Z",
  );
  const project = session.previewState.objects.find((row) => row.importKey === "project-1");
  const row = session.previewState.documentRequirements.find(
    (entry) => entry.objectId === project.id && entry.importKey === "FILE_CONDITIONAL",
  );
  const source = session.previewState.fileSources.find(
    (entry) => entry.objectId === project.id && entry.importKey === "FILE_CONDITIONAL",
  );
  assert.equal(row.condition, file.metadata.condition);
  assert.equal(source.condition, file.metadata.condition);
  const review = reviewModule.importReviewView(session);
  assert.ok(review.documents.some(
    (entry) => entry.fields.some(
      (field) => field.label === "Kiedy dokument jest wymagany" &&
        field.value === file.metadata.condition,
    ),
  ));

  const approval = reviewModule.buildImportApprovalPlan(session, project.id);
  const exported = approval.document.objects.find((entry) => entry.key === "project-1");
  const physical = exported.files.find((entry) => entry.key === "FILE_CONDITIONAL");
  assert.equal(physical.metadata.condition, file.metadata.condition);
  assert.equal(physical.without_template, undefined);

  const repeated = reviewModule.createImportReviewSession(
    approval.document, "conditional-repeat.json", ids(), "2026-12-02T12:00:00Z",
  );
  assert.equal(repeated.previewState.documentRequirements.find(
    (entry) => entry.importKey === "FILE_CONDITIONAL",
  ).condition, file.metadata.condition);
});

test("import JSON can set Active View without applying imported data", () => {
  const session = reviewModule.createImportReviewSession(
    documentFixture(),
    "view.json",
    ids(),
    "2026-10-09T10:00:00.000Z",
  );
  const state = {
    version: 1,
    revision: 7,
    objects: [
      {
        id: "project-existing",
        importKey: "project-1",
        type: "project",
        label: "Stary projekt",
        values: { name: "Stary projekt w bazie" },
      },
      {
        id: "recruitment-existing",
        importKey: "recruitment-1",
        type: "recruitment",
        label: "Stary nabór",
        values: { external_number: "Stary nabór w bazie" },
      },
    ],
    rules: [],
  };
  const beforeState = structuredClone(state);
  const beforeSession = structuredClone(session);

  const resolved = viewSelectionModule.createObjectViewFromImportReview(
    session,
    state,
    "2026-10-09T10:01:00.000Z",
  );

  assert.deepEqual(resolved.view.objectIds, [
    "project-existing",
    "recruitment-existing",
  ]);
  assert.equal(resolved.view.query, "");
  assert.equal(resolved.view.type, "all");
  assert.equal(resolved.matchedObjects.length, 2);
  assert.equal(resolved.unresolvedObjects.length, 0);

  assert.deepEqual(state, beforeState, "setting View must not alter workspace data");
  assert.deepEqual(
    session,
    beforeSession,
    "setting View must not approve or mutate Import Review",
  );
});

test("Set View from JSON uses only existing ids/import keys and ignores invalid import payload details", () => {
  const document = {
    version: 1,
    offset_unit: "unicode_codepoint",
    objects: [
      {
        key: "PR_EXISTING_KEY",
        type: "project",
        data: { name: "Nazwa z pliku, której View nie powinien importować" },
        files: [
          {
            key: "BROKEN_NO_TEMPLATE",
            without_template: true,
            metadata: {},
          },
        ],
      },
      {
        id: "recruitment-db-id",
        type: "recruitment",
        data: { external_number: "Inna wartość z JSON" },
      },
    ],
  };
  const state = {
    version: 1,
    revision: 3,
    objects: [
      {
        id: "project-db-id",
        importKey: "PR_EXISTING_KEY",
        type: "project",
        label: "Projekt z bazy",
        values: {
          name: "PEŁNA AKTUALNA NAZWA Z BAZY",
          funding_conditions: "Aktualne warunki z bazy",
        },
      },
      {
        id: "recruitment-db-id",
        importKey: "NAB_EXISTING_KEY",
        type: "recruitment",
        label: "Nabór z bazy",
        values: {
          external_number: "NABÓR Z BAZY",
          eligible_entities: "Aktualne dane naboru z bazy",
        },
      },
    ],
    rules: [],
  };
  const before = structuredClone(state);

  const resolved = viewSelectionModule.createObjectViewFromJsonDocument(
    document,
    state,
    "2026-10-15T12:30:00.000Z",
  );

  assert.deepEqual(resolved.view.objectIds, [
    "project-db-id",
    "recruitment-db-id",
  ]);
  assert.equal(resolved.unresolvedSelectors.length, 0);
  assert.equal(
    resolved.matchedObjects[0].values.name,
    "PEŁNA AKTUALNA NAZWA Z BAZY",
  );
  assert.equal(
    resolved.matchedObjects[1].values.eligible_entities,
    "Aktualne dane naboru z bazy",
  );
  assert.deepEqual(
    state,
    before,
    "Set View from JSON must never import values/files from the selected JSON",
  );
});

test("Set View skips new import objects instead of importing them", () => {
  const document = documentFixture();
  document.objects.push({
    key: "operator-new",
    type: "operator",
    data: { name: "Nowy operator", nip: "1234567890" },
  });
  const session = reviewModule.createImportReviewSession(
    document,
    "view-with-new.json",
    ids(),
    "2026-10-09T10:00:00.000Z",
  );
  const state = {
    version: 1,
    revision: 1,
    objects: [
      {
        id: "project-existing",
        importKey: "project-1",
        type: "project",
        values: { name: "Projekt" },
      },
      {
        id: "recruitment-existing",
        importKey: "recruitment-1",
        type: "recruitment",
        values: { external_number: "Nabór" },
      },
    ],
    rules: [],
  };

  const resolved = viewSelectionModule.createObjectViewFromImportReview(
    session,
    state,
    "2026-10-09T10:01:00.000Z",
  );

  assert.deepEqual(resolved.view.objectIds, [
    "project-existing",
    "recruitment-existing",
  ]);
  assert.equal(resolved.unresolvedObjects.length, 1);
  assert.equal(resolved.unresolvedObjects[0].importKey, "operator-new");
  assert.equal(
    state.objects.some((object) => object.importKey === "operator-new"),
    false,
  );
});

test("Set View refuses a file containing only objects absent from the database", () => {
  const document = documentFixture();
  document.objects = [
    {
      key: "project-new",
      type: "project",
      data: { name: "Całkiem nowy projekt" },
    },
  ];
  const session = reviewModule.createImportReviewSession(
    document,
    "new-only.json",
    ids(),
    "2026-10-09T10:00:00.000Z",
  );
  const state = {
    version: 1,
    revision: 1,
    objects: [],
    rules: [],
  };

  assert.throws(
    () =>
      viewSelectionModule.createObjectViewFromImportReview(
        session,
        state,
        "2026-10-09T10:01:00.000Z",
      ),
    /nie istnieje w bieżącej bazie/,
  );
});

test("repository portable-import example stays importable", async () => {
  const document = JSON.parse(
    await readFile(
      resolve(root, "examples/portable-import-v1.example.json"),
      "utf8",
    ),
  );
  const session = reviewModule.createImportReviewSession(
    document,
    "portable-import-v1.example.json",
    ids(),
    "2026-09-25T12:30:00.000Z",
  );

  assert.equal(session.objectOrder.length, 4);

  const project = session.previewState.objects.find(
    (object) => object.importKey === "project-1",
  );
  assert.ok(project);

  const files = (session.previewState.fileSources ?? []).filter(
    (entry) => entry.objectId === project.id,
  );
  assert.equal(files.length, 2);
  assert.equal(files[0].display_name, "Regulamin projektu");
  assert.equal(files[0].purpose, "Regulamin");
  assert.equal(files[0].has_fields, false);
  assert.equal(files[0].client_requirement, "Informacyjny");
  assert.equal(files[0].signature_requirement, "Nie jest wymagany");

  assert.equal(files[1].fileType, "DOCX");
  assert.equal(files[1].purpose, "Formularz do uzupełnienia");
  assert.equal(files[1].has_fields, true);

  assert.equal(files[0].importKey, "FILE_REGULATIONS");
  assert.equal(files[1].importKey, "FILE_APPLICATION");

  const documents = (session.previewState.documentRequirements ?? []).filter(
    (entry) => entry.objectId === project.id,
  );
  assert.equal(documents.length, 3);

  const regulations = documents.find(
    (entry) => entry.importKey === "FILE_REGULATIONS",
  );
  const application = documents.find(
    (entry) => entry.importKey === "FILE_APPLICATION",
  );
  const serviceCard = documents.find(
    (entry) => entry.importKey === "DOC_BUR_SERVICE_CARD",
  );
  assert.ok(regulations);
  assert.ok(application);
  assert.ok(serviceCard);

  assert.equal(regulations.requirement, "INFORMATIONAL");
  assert.equal(regulations.fulfillment_mode, "OPERATOR_TEMPLATE");
  assert.equal(regulations.original_file_source_id, files[0].id);
  assert.deepEqual(regulations.source_file_source_ids, [files[0].id]);

  assert.equal(application.requirement, "REQUIRED");
  assert.equal(application.fulfillment_mode, "OPERATOR_TEMPLATE");
  assert.equal(application.original_file_source_id, files[1].id);
  assert.deepEqual(application.source_file_source_ids, [files[1].id]);

  assert.equal(serviceCard.fulfillment_mode, "WITHOUT_OPERATOR_TEMPLATE");
  assert.equal(serviceCard.original_file_source_id, undefined);
  assert.equal(serviceCard.required_evidence, "Karta Usługi pobrana z BUR dla wybranej usługi.");
  assert.equal(serviceCard.delivery_stage, "ZGLOSZENIE");

  const projectAssignments = (session.previewState.operatorAssignments ?? []).filter(
    (entry) => entry.objectId === project.id,
  );
  assert.equal(projectAssignments.length, 2);
  assert.deepEqual(
    projectAssignments.map((entry) => entry.operatorType),
    ["GLOWNY", "DODATKOWY"],
  );

  const recruitment = session.previewState.objects.find(
    (object) => object.importKey === "recruitment-1",
  );
  assert.ok(recruitment);
  const recruitmentAssignments = (
    session.previewState.operatorAssignments ?? []
  ).filter((entry) => entry.objectId === recruitment.id);
  assert.equal(recruitmentAssignments.length, 2);

  const recruitmentGeography = (session.previewState.geographies ?? []).filter(
    (entry) => entry.objectId === recruitment.id,
  );
  assert.equal(recruitmentGeography.length, 2);
  assert.deepEqual(
    new Set(recruitmentGeography.map((entry) => entry.operatorId)),
    new Set(recruitmentAssignments.map((entry) => entry.operatorId)),
  );

  assert.ok((session.previewState.importTargetEvidence ?? []).length >= 10);
});

test("dynamic documents support operator templates and no-template requirements", () => {
  const document = documentFixture();
  const project = document.objects.find((object) => object.type === "project");
  project.files[0].key = "FILE_RULES";
  project.documents = [
    {
      key: "DOC_FORM",
      data: {
        label: "Formularz operatora",
        purpose: "Formularz wymagany przy zgłoszeniu.",
        requirement: "CONDITIONAL",
        condition: "Gdy wnioskodawca korzysta z pomocy de minimis.",
        fulfillment_mode: "OPERATOR_TEMPLATE",
        delivery_stage: "ZGLOSZENIE",
        responsibility: "CLIENT",
        required_evidence: "Wypełniony formularz.",
        signature_requirement: "REQUIRED_FILE",
      },
      original_file: "FILE_RULES",
      source_files: ["FILE_RULES"],
    },
    {
      key: "DOC_BANK",
      data: {
        label: "Potwierdzenie rachunku bankowego",
        purpose: "Potwierdza rachunek wnioskodawcy.",
        requirement: "REQUIRED",
        fulfillment_mode: "WITHOUT_OPERATOR_TEMPLATE",
        delivery_stage: "ZGLOSZENIE",
        responsibility: "CLIENT",
        required_evidence:
          "Zaświadczenie o prowadzeniu rachunku albo kopia umowy rachunku.",
        source_url: "https://example.test/project",
        source_description: "Wymóg wynikający z regulaminu.",
        version_label: "2026",
        signature_requirement: "NOT_REQUIRED",
      },
      source_files: ["FILE_RULES"],
    },
  ];

  const session = reviewModule.createImportReviewSession(
    document,
    "documents.json",
    ids(),
    "2026-10-12T13:00:00.000Z",
  );
  const importedProject = session.previewState.objects.find(
    (object) => object.importKey === "project-1",
  );
  assert.ok(importedProject);

  const file = session.previewState.fileSources.find(
    (entry) => entry.objectId === importedProject.id,
  );
  assert.ok(file);
  assert.equal(file.importKey, "FILE_RULES");

  const rows = session.previewState.documentRequirements.filter(
    (entry) => entry.objectId === importedProject.id,
  );
  assert.equal(rows.length, 2);

  const form = rows.find((entry) => entry.importKey === "DOC_FORM");
  const bank = rows.find((entry) => entry.importKey === "DOC_BANK");
  assert.ok(form);
  assert.ok(bank);

  assert.equal(form.fulfillment_mode, "OPERATOR_TEMPLATE");
  assert.equal(form.original_file_source_id, file.id);
  assert.deepEqual(form.source_file_source_ids, [file.id]);
  assert.equal(form.condition, "Gdy wnioskodawca korzysta z pomocy de minimis.");
  assert.equal(form.signature_requirement, "REQUIRED_FILE");

  assert.equal(bank.fulfillment_mode, "WITHOUT_OPERATOR_TEMPLATE");
  assert.equal(bank.original_file_source_id, undefined);
  assert.equal(bank.delivery_stage, "ZGLOSZENIE");
  assert.equal(bank.responsibility, "CLIENT");
  assert.equal(
    bank.required_evidence,
    "Zaświadczenie o prowadzeniu rachunku albo kopia umowy rachunku.",
  );

  const reviewView = reviewModule.importReviewView(session);
  assert.equal(reviewView.files.length, 0);
  assert.equal(reviewView.documents.length, 2);
  assert.equal(reviewView.objects[0].fileCount, 0);
  assert.equal(reviewView.objects[0].documentCount, 2);
  assert.equal(reviewView.documents[0].label, "Formularz operatora");
  assert.equal(reviewView.documents[0].physicalFileName, "regulamin.pdf");
  assert.equal(reviewView.documents[0].isOperatorTemplate, true);
  for (const hiddenField of [
    "fulfillment_mode",
    "delivery_stage",
    "responsibility",
    "required_evidence",
  ]) {
    assert.equal(
      reviewView.documents[0].fields.some(
        (field) => field.field === hiddenField,
      ),
      false,
    );
  }
  assert.equal(
    reviewView.documents[1].fields.some((field) => field.field === "version_label"),
    false,
  );
  assert.ok(
    reviewView.documents[1].fields.some(
      (field) =>
        field.label === "Co należy dostarczyć" &&
        field.value.includes("Zaświadczenie"),
    ),
  );

  const approval = reviewModule.buildImportApprovalPlan(
    session,
    importedProject.id,
  );
  const portableProject = approval.document.objects.find(
    (object) => object.key === "project-1",
  );
  assert.ok(portableProject);

  assert.equal(portableProject.files.length, 2);
  assert.equal(portableProject.files[0].key, "FILE_RULES");
  assert.equal(portableProject.files[0].without_template, undefined);
  assert.equal(portableProject.files[0].attachment_only, true);
  assert.equal(portableProject.documents.length, 1);
  const [portableForm] = portableProject.documents;
  assert.equal(portableForm.key, "DOC_FORM");
  assert.equal(portableForm.original_file, "FILE_RULES");
  assert.deepEqual(portableForm.source_files, ["FILE_RULES"]);
  assert.equal(portableForm.data.requirement, "CONDITIONAL");
  assert.equal(portableForm.data.condition, "Gdy wnioskodawca korzysta z pomocy de minimis.");
  for (const field of ["required_evidence", "delivery_stage", "responsibility"]) {
    assert.equal(Object.hasOwn(portableForm.data, field), false, field);
  }
  assert.equal(portableProject.files[1].key, "DOC_BANK");
  assert.equal(portableProject.files[1].without_template, true);
  assert.equal(portableProject.files[1].source, undefined);
  assert.equal(
    portableProject.files[1].metadata.display_name,
    "Potwierdzenie rachunku bankowego",
  );

  const staged = stageModule.stageImportReviewObject(
    BurbotCore.empty(),
    approval,
    ids(),
    "2026-10-12T13:01:00.000Z",
  );
  const stagedDocs = staged.state.documentRequirements.filter(
    (entry) => entry.objectId === staged.stagedObjectId,
  );
  const stagedForm = stagedDocs.find((entry) => entry.importKey === "DOC_FORM");
  const stagedBank = stagedDocs.find((entry) => entry.importKey === "DOC_BANK");
  assert.ok(stagedForm);
  assert.ok(stagedBank);

  const stagedFile = staged.state.fileSources.find(
    (entry) => entry.objectId === staged.stagedObjectId,
  );
  assert.ok(stagedFile);
  assert.equal(stagedForm.original_file_source_id, stagedFile.id);
  assert.equal(stagedBank.original_file_source_id, undefined);
});

test("operator-template documents reject missing physical template references", () => {
  const document = documentFixture();
  const project = document.objects.find((object) => object.type === "project");
  project.documents = [
    {
      key: "DOC_FORM",
      data: {
        label: "Formularz operatora",
        requirement: "REQUIRED",
        fulfillment_mode: "OPERATOR_TEMPLATE",
        signature_requirement: "REQUIRED_FILE",
      },
    },
  ];

  assert.throws(
    () =>
      reviewModule.createImportReviewSession(
        document,
        "invalid-document.json",
        ids(),
        "2026-10-12T13:00:00.000Z",
      ),
    /uses OPERATOR_TEMPLATE but has no original_file/,
  );
});

test("portable import accepts NGO financing and recruitment condition fields", () => {
  const document = documentFixture();
  const recruitment = document.objects.find(
    (object) => object.type === "recruitment",
  );
  const project = document.objects.find((object) => object.type === "project");

  recruitment.data.eligible_entities = "Organizacje pozarządowe";
  recruitment.data.funding_conditions = "Refundacja do 85%";
  recruitment.data.application_instructions =
    "Złóż formularz elektronicznie w systemie operatora.";
  project.data.eligible_entities = "MŚP objęte projektem";
  project.data.funding_conditions = "Projektowo refundacja do 80%";
  project.data.application_instructions =
    "Zgłoszenie zgodnie z procedurą projektu.";
  project.data.project_url = "https://example.test/project/home";
  project.data.announcements_site_url =
    "https://example.test/project/announcements";

  project.financing.push({
    key: "ngo-project",
    company_size: "NGO",
    data: { refund_percent_max: 85 },
  });
  recruitment.financing.push({
    key: "ngo-recruitment",
    company_size: "NGO",
    data: { refund_percent_max: 85 },
  });

  const session = reviewModule.createImportReviewSession(
    document,
    "ngo-fields.json",
    ids(),
    "2026-10-02T10:00:00.000Z",
  );
  const importedRecruitment = session.previewState.objects.find(
    (object) => object.importKey === "recruitment-1",
  );
  const importedProject = session.previewState.objects.find(
    (object) => object.importKey === "project-1",
  );

  assert.equal(
    importedRecruitment.values.eligible_entities,
    "Organizacje pozarządowe",
  );
  assert.equal(
    importedRecruitment.values.funding_conditions,
    "Refundacja do 85%",
  );
  assert.equal(
    importedRecruitment.values.application_instructions,
    "Złóż formularz elektronicznie w systemie operatora.",
  );
  assert.equal(
    importedProject.values.eligible_entities,
    "MŚP objęte projektem",
  );
  assert.equal(
    importedProject.values.funding_conditions,
    "Projektowo refundacja do 80%",
  );
  assert.equal(
    importedProject.values.application_instructions,
    "Zgłoszenie zgodnie z procedurą projektu.",
  );
  assert.equal(
    importedProject.values.project_url,
    "https://example.test/project/home",
  );
  assert.equal(
    importedProject.values.announcements_site_url,
    "https://example.test/project/announcements",
  );

  const ngoRows = (session.previewState.financingRules ?? []).filter(
    (row) => row.company_size === "NGO",
  );
  assert.equal(ngoRows.length, 2);
  assert.deepEqual(
    new Set(ngoRows.map((row) => row.objectId)),
    new Set([importedProject.id, importedRecruitment.id]),
  );
});

test("portable import accepts employer funding groups", () => {
  const document = documentFixture();
  const project = document.objects.find((object) => object.type === "project");
  const recruitment = document.objects.find(
    (object) => object.type === "recruitment",
  );

  project.financing.push(
    {
      key: "non-public-employer-project",
      company_size: "NON_PUBLIC_FINANCE_EMPLOYER",
      data: { max_amount_pln: 50000 },
    },
    {
      key: "other-employer-project",
      company_size: "OTHER_EMPLOYER",
      data: { max_amount_pln: 35000 },
    },
  );
  recruitment.financing.push(
    {
      key: "non-public-employer-recruitment",
      company_size: "NON_PUBLIC_FINANCE_EMPLOYER",
      data: { max_amount_pln: 50000 },
    },
    {
      key: "other-employer-recruitment",
      company_size: "OTHER_EMPLOYER",
      data: { max_amount_pln: 35000 },
    },
  );

  const session = reviewModule.createImportReviewSession(
    document,
    "employer-groups.json",
    ids(),
    "2026-10-14T14:40:00.000Z",
  );

  const rows = session.previewState.financingRules ?? [];
  assert.equal(
    rows.filter(
      (row) => row.company_size === "NON_PUBLIC_FINANCE_EMPLOYER",
    ).length,
    2,
  );
  assert.equal(
    rows.filter((row) => row.company_size === "OTHER_EMPLOYER").length,
    2,
  );
  assert.equal(
    rows.find(
      (row) => row.company_size === "NON_PUBLIC_FINANCE_EMPLOYER",
    ).max_amount_pln,
    50000,
  );
  assert.equal(
    rows.find((row) => row.company_size === "OTHER_EMPLOYER").max_amount_pln,
    35000,
  );
});

test("legacy file name becomes display_name when metadata display_name is absent", () => {
  const session = reviewModule.createImportReviewSession(
    documentFixture(),
    "legacy-file-name.burbot-import.json",
    ids(),
    "2026-09-25T13:00:00.000Z",
  );

  const project = session.previewState.objects.find(
    (object) => object.importKey === "project-1",
  );
  assert.ok(project);

  const fileSource = (session.previewState.fileSources ?? []).find(
    (entry) => entry.objectId === project.id,
  );
  assert.ok(fileSource);
  assert.equal(fileSource.name, "regulamin.pdf");
  assert.equal(fileSource.display_name, "regulamin.pdf");
});

test("remote filename becomes display_name when import has no file name at all", () => {
  const document = documentFixture();
  delete document.objects[0].files[0].name;

  const session = reviewModule.createImportReviewSession(
    document,
    "minimal-file.burbot-import.json",
    ids(),
    "2026-09-25T13:01:00.000Z",
  );

  const project = session.previewState.objects.find(
    (object) => object.importKey === "project-1",
  );
  const fileSource = (session.previewState.fileSources ?? []).find(
    (entry) => entry.objectId === project.id,
  );

  assert.equal(fileSource.display_name, "regulamin.pdf");
});

test("import review exposes selected object evidence, file attachments and financing", () => {
  const uuid = ids();
  const session = reviewModule.createImportReviewSession(
    documentFixture(),
    "generator.burbot-import.json",
    uuid,
    "2026-09-16T18:00:00.000Z",
  );
  const view = reviewModule.importReviewView(session);

  assert.equal(view.active, true);
  assert.equal(view.pendingCount, 2);
  assert.equal(view.approvedCount, 0);
  assert.equal(view.objects.length, 2);
  assert.equal(view.objects[0].label, "Generator Kompetencji 3.0");
  assert.equal(view.objects[0].fileCount, 1);
  assert.equal(view.objects[0].financingCount, 1);
  assert.equal(view.evidence.length, 1);
  assert.equal(view.evidence[0].rawValue, "Generator Kompetencji 3.0");
  assert.equal(view.evidence[0].sourceUrl, "https://example.test/project");
  assert.equal(view.files.length, 1);
  assert.equal(view.files[0].name, "regulamin.pdf");
  assert.equal(view.financing.length, 1);
  assert.equal(view.financing[0].companySize, "MICRO");
  assert.equal(
    view.financing[0].fields.find((field) => field.field === "refund_percent_min")
      ?.editorValue,
    "60",
  );
  assert.equal(
    view.financing[0].fields.find((field) => field.field === "refund_percent_avg")
      ?.editorValue,
    "70",
  );
  assert.equal(
    view.financing[0].fields.find((field) => field.field === "refund_percent_max")
      ?.editorValue,
    "80",
  );
  assert.equal(
    view.financing[0].fields.some((field) => field.field === "refund_percent"),
    false,
  );
  assert.equal(
    view.financing[0].fields.find((field) => field.field === "max_amount_pln")
      ?.editorValue,
    "100000",
  );
});

test("refund range belongs to financing variants, not normal project/recruitment fields", () => {
  const uuid = ids();
  const session = reviewModule.createImportReviewSession(
    documentFixture(),
    "generator.burbot-import.json",
    uuid,
    "2026-09-16T18:00:00.000Z",
  );

  const projectView = reviewModule.importReviewView(session);
  const projectFields = new Map(
    projectView.fields.map((field) => [field.field, field]),
  );
  assert.equal(projectFields.get("operator_id")?.value, "Nie ustawiono");
  assert.equal(projectFields.get("last_checked_at")?.value, "Nie ustawiono");
  assert.equal(projectFields.has("refund_percent_min"), false);
  assert.equal(projectFields.has("refund_percent_avg"), false);
  assert.equal(projectFields.has("refund_percent_max"), false);
  assert.ok(projectFields.has("announcements_site_url"));
  assert.equal(projectFields.has("amount"), false);
  assert.equal(
    projectView.financing[0].fields.find((field) => field.field === "refund_percent_min")
      ?.editorValue,
    "60",
  );
  assert.equal(
    projectView.financing[0].fields.find((field) => field.field === "refund_percent_avg")
      ?.editorValue,
    "70",
  );
  assert.equal(
    projectView.financing[0].fields.find((field) => field.field === "refund_percent_max")
      ?.editorValue,
    "80",
  );

  const recruitment = session.previewState.objects.find(
    (object) => object.importKey === "recruitment-1",
  );
  assert.ok(recruitment);
  session.selectedObjectId = recruitment.id;
  const recruitmentView = reviewModule.importReviewView(session);
  const recruitmentFields = new Map(
    recruitmentView.fields.map((field) => [field.field, field]),
  );
  assert.ok(recruitmentFields.has("dataRozpoczeciaOd"));
  assert.ok(recruitmentFields.has("dataZakonczeniaDo"));
  assert.equal(recruitmentFields.has("dataRozpoczeciaDo"), false);
  assert.equal(recruitmentFields.has("dataZakonczeniaOd"), false);
  assert.ok(recruitmentFields.has("godzinaRozpoczecia"));
  assert.ok(recruitmentFields.has("godzinaZakonczenia"));
  assert.ok(recruitmentFields.has("planned_start_low_date"));
  assert.ok(recruitmentFields.has("planned_start_ceil_date"));
  assert.ok(recruitmentFields.has("planned_start_time"));
  assert.ok(recruitmentFields.has("planned_end_low_date"));
  assert.ok(recruitmentFields.has("planned_end_ceil_date"));
  assert.ok(recruitmentFields.has("planned_end_time"));
  assert.equal(recruitmentFields.has("planned_start_low_time"), false);
  assert.equal(recruitmentFields.has("planned_start_ceil_time"), false);
  assert.equal(recruitmentFields.has("planned_end_low_time"), false);
  assert.equal(recruitmentFields.has("planned_end_ceil_time"), false);
  assert.ok(recruitmentFields.has("planned_start_low_week"));
  assert.ok(recruitmentFields.has("planned_start_ceil_week"));
  assert.ok(recruitmentFields.has("planned_end_low_week"));
  assert.ok(recruitmentFields.has("planned_end_ceil_week"));
  assert.equal(recruitmentFields.has("planned_start_date"), false);
  assert.equal(recruitmentFields.has("planowanyStartTydzien"), false);
  assert.equal(recruitmentFields.has("refund_percent_min"), false);
  assert.equal(recruitmentFields.has("refund_percent_avg"), false);
  assert.equal(recruitmentFields.has("refund_percent_max"), false);
  assert.ok(recruitmentFields.has("dataRozpoczeciaOd"));
  assert.equal(recruitmentFields.get("continuous")?.value, "Tak");
  assert.equal(recruitmentFields.get("last_checked_at")?.value, "Nie ustawiono");
  assert.equal(recruitmentFields.has("start_date"), false);
  assert.equal(recruitmentView.financing.length, 1);
  assert.equal(recruitmentView.financing[0].companySize, "SMALL");
  assert.equal(
    recruitmentView.financing[0].fields.find(
      (field) => field.field === "refund_percent_min",
    )?.editorValue,
    "70",
  );
  assert.equal(
    recruitmentView.financing[0].fields.find(
      (field) => field.field === "refund_percent_avg",
    )?.editorValue,
    "75",
  );
  assert.equal(
    recruitmentView.financing[0].fields.find(
      (field) => field.field === "refund_percent_max",
    )?.editorValue,
    "80",
  );
});

test("review edits change staged data and invalidate stale object evidence", () => {
  const uuid = ids();
  const now = "2026-09-16T18:00:00.000Z";
  const session = reviewModule.createImportReviewSession(
    documentFixture(),
    "generator.burbot-import.json",
    uuid,
    now,
  );
  const project = session.previewState.objects.find(
    (object) => object.importKey === "project-1",
  );
  assert.ok(project);
  const financing = session.previewState.financingRules.find(
    (row) => row.objectId === project.id,
  );
  const file = session.previewState.fileSources.find(
    (row) => row.objectId === project.id,
  );
  assert.ok(financing);
  assert.ok(file);

  reviewModule.editImportReviewObjectField(
    session,
    project.id,
    "name",
    "Generator Kompetencji 3.1",
    now,
  );
  reviewModule.editImportReviewFinancingField(
    session,
    project.id,
    String(financing.id),
    "max_amount_pln",
    "120000",
    now,
  );
  const view = reviewModule.importReviewView(session);
  assert.equal(view.objects[0].label, "Generator Kompetencji 3.1");
  assert.equal(view.evidence.length, 0);
  assert.equal(view.fields.find((field) => field.field === "name")?.evidenceCount, 0);
  assert.equal(view.files[0].name, "regulamin.pdf");
  assert.equal(
    view.financing[0].fields.find((field) => field.field === "max_amount_pln")
      ?.editorValue,
    "120000",
  );

  const plan = reviewModule.buildImportApprovalPlan(session, project.id);
  const staged = stageModule.stageImportReviewObject(
    BurbotCore.empty(),
    plan,
    uuid,
    now,
  );
  const stagedProject = staged.state.objects.find(
    (object) => object.id === staged.stagedObjectId,
  );
  assert.ok(stagedProject);
  assert.equal(stagedProject.values.name, "Generator Kompetencji 3.1");
  assert.equal(staged.state.fileSources.length, 1);
  assert.equal(staged.state.fileSources[0].name, "regulamin.pdf");
  assert.equal(staged.state.financingRules.length, 1);
  assert.equal(staged.state.financingRules[0].refund_percent_min, 60);
  assert.equal(staged.state.financingRules[0].refund_percent_avg, 70);
  assert.equal(staged.state.financingRules[0].refund_percent_max, 80);
  assert.equal(staged.state.financingRules[0].max_amount_pln, 120000);
});

test("referenced objects must be approved first and each approval stages only one real object", () => {
  const uuid = ids();
  const now = "2026-09-16T18:00:00.000Z";
  const session = reviewModule.createImportReviewSession(
    documentFixture(),
    "generator.burbot-import.json",
    uuid,
    now,
  );
  const project = session.previewState.objects.find(
    (object) => object.importKey === "project-1",
  );
  const recruitment = session.previewState.objects.find(
    (object) => object.importKey === "recruitment-1",
  );
  assert.ok(project);
  assert.ok(recruitment);

  assert.throws(
    () => reviewModule.buildImportApprovalPlan(session, recruitment.id),
    /Approve referenced object/,
  );

  const projectPlan = reviewModule.buildImportApprovalPlan(session, project.id);
  assert.equal(projectPlan.referencePatches.length, 0);
  assert.equal(projectPlan.temporaryDependencyImportKeys.length, 0);

  const stagedProject = stageModule.stageImportReviewObject(
    BurbotCore.empty(),
    projectPlan,
    uuid,
    now,
  );
  assert.equal(stagedProject.state.objects.length, 1);
  assert.equal(stagedProject.state.objects[0].importKey, "project-1");
  assert.equal(stagedProject.state.fileSources.length, 1);
  assert.equal(stagedProject.state.financingRules.length, 1);

  reviewModule.markImportObjectApproved(
    session,
    project.id,
    stagedProject.stagedObjectId,
    now,
  );
  assert.equal(session.selectedObjectId, recruitment.id);

  const recruitmentView = reviewModule.importReviewView(session);
  assert.equal(recruitmentView.evidence.length, 1);
  assert.equal(recruitmentView.evidence[0].rawValue, "Nabór 3/2026");

  const recruitmentPlan = reviewModule.buildImportApprovalPlan(
    session,
    recruitment.id,
  );
  assert.deepEqual(recruitmentPlan.referencePatches, [
    {
      field: "project_id",
      targetObjectId: stagedProject.stagedObjectId,
    },
  ]);
  assert.deepEqual(recruitmentPlan.temporaryDependencyImportKeys, ["project-1"]);

  const stagedRecruitment = stageModule.stageImportReviewObject(
    stagedProject.state,
    recruitmentPlan,
    uuid,
    now,
  );

  assert.equal(stagedRecruitment.state.objects.length, 2);
  assert.equal(stagedRecruitment.state.financingRules.length, 2);
  const finalRecruitment = stagedRecruitment.state.objects.find(
    (object) => object.id === stagedRecruitment.stagedObjectId,
  );
  assert.ok(finalRecruitment);
  assert.equal(finalRecruitment.importKey, "recruitment-1");
  assert.equal(
    finalRecruitment.values.project_id,
    stagedProject.stagedObjectId,
  );
  assert.equal(finalRecruitment.values.continuous, true);
  assert.equal(
    stagedRecruitment.state.objects.filter(
      (object) => object.importKey === "project-1",
    ).length,
    1,
  );
});

test("recruitment reference reuses an existing workspace project instead of duplicating it", () => {
  const uuid = ids();
  const now = "2026-09-20T14:50:00.000Z";
  const session = reviewModule.createImportReviewSession(
    documentFixture(),
    "existing-project-reference.burbot-import.json",
    uuid,
    now,
  );
  const project = session.previewState.objects.find(
    (object) => object.importKey === "project-1",
  );
  const recruitment = session.previewState.objects.find(
    (object) => object.importKey === "recruitment-1",
  );
  assert.ok(project);
  assert.ok(recruitment);

  const existingState = BurbotCore.empty();
  existingState.objects.push({
    id: "existing-project-id",
    type: "project",
    importKey: "project-1",
    label: "Generator Kompetencji 3.0",
    values: {
      name: "Generator Kompetencji 3.0",
      number: "FEPK.01.01-TEST",
    },
    createdAt: now,
    updatedAt: now,
  });

  const plan = reviewModule.buildImportApprovalPlan(
    session,
    recruitment.id,
    existingState,
  );

  assert.deepEqual(plan.referencePatches, [
    {
      field: "project_id",
      targetObjectId: "existing-project-id",
    },
  ]);
  assert.deepEqual(plan.existingReferenceLinks, [
    {
      importKey: "project-1",
      targetObjectId: "existing-project-id",
    },
  ]);

  const staged = stageModule.stageImportReviewObject(
    existingState,
    plan,
    uuid,
    now,
  );

  assert.equal(staged.state.objects.length, 2);
  assert.equal(
    staged.state.objects.filter((object) => object.type === "project").length,
    1,
  );
  const stagedRecruitment = staged.state.objects.find(
    (object) => object.id === staged.stagedObjectId,
  );
  assert.ok(stagedRecruitment);
  assert.equal(
    stagedRecruitment.values.project_id,
    "existing-project-id",
  );

  reviewModule.markImportObjectLinked(
    session,
    "project-1",
    "existing-project-id",
    now,
  );
  assert.equal(session.statusByObjectId[project.id], "APPROVED");
  assert.equal(
    session.approvedObjectIdByImportKey["project-1"],
    "existing-project-id",
  );
});

test("existing project can be resolved by unique project number when import keys differ", () => {
  const uuid = ids();
  const now = "2026-09-20T14:50:00.000Z";
  const document = documentFixture();
  document.objects[0].data.number = "FEDS.09.01-IP.02-0007/23";

  const session = reviewModule.createImportReviewSession(
    document,
    "project-number-reference.burbot-import.json",
    uuid,
    now,
  );
  const recruitment = session.previewState.objects.find(
    (object) => object.importKey === "recruitment-1",
  );
  assert.ok(recruitment);

  const existingState = BurbotCore.empty();
  existingState.objects.push({
    id: "database-project-id",
    type: "project",
    importKey: "legacy-project-key",
    label: "Existing project",
    values: {
      name: "Existing project",
      number: "FEDS.09.01-IP.02-0007/23",
    },
    createdAt: now,
    updatedAt: now,
  });

  const plan = reviewModule.buildImportApprovalPlan(
    session,
    recruitment.id,
    existingState,
  );
  assert.equal(
    plan.referencePatches[0]?.targetObjectId,
    "database-project-id",
  );
});

test("approving an existing imported object updates it in place without duplicating it", () => {
  const uuid = ids();
  const now = "2026-09-21T12:00:00.000Z";
  const sourceText =
    "Generator Kompetencji 3.1. Maksymalna refundacja wynosi 85%.";

  const document = {
    version: 1,
    offset_unit: "unicode_codepoint",
    sources: [
      {
        key: "project-update-page",
        type: "HTML",
        url: "https://example.test/project-update",
        snapshot: { text: sourceText },
      },
    ],
    objects: [
      {
        key: "project-1",
        type: "project",
        data: {
          name: "Generator Kompetencji 3.1",
        },
        evidence: {
          name: [
            {
              source: "project-update-page",
              ...range(sourceText, "Generator Kompetencji 3.1"),
            },
          ],
        },
        financing: [
          {
            key: "micro-default",
            company_size: "MICRO",
            data: {
              refund_percent_max: 85,
            },
          },
        ],
      },
    ],
  };

  const session = reviewModule.createImportReviewSession(
    document,
    "existing-project-update.burbot-import.json",
    uuid,
    now,
  );
  const imported = session.previewState.objects[0];

  const existingState = BurbotCore.empty();
  existingState.objects.push({
    id: "existing-project-id",
    type: "project",
    importKey: "project-1",
    label: "Generator Kompetencji 3.0",
    values: {
      name: "Generator Kompetencji 3.0",
      number: "FEPK.01.01-KEEP",
      status: "AKTYWNY",
    },
    evidence: {
      number: [
        {
          sourceId: "old-source",
          charStart: 0,
          charEnd: 4,
          rawValue: "KEEP",
        },
      ],
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  existingState.financingRules = [
    {
      id: "existing-funding-id",
      objectId: "existing-project-id",
      importKey: "micro-default",
      company_size: "MICRO",
      variant_no: 1,
      refund_percent_max: 80,
      max_amount_pln: 130000,
      own_contribution_form: "CASH",
    },
  ];

  const plan = reviewModule.buildImportApprovalPlan(
    session,
    imported.id,
    existingState,
  );

  assert.equal(plan.existingTargetObjectId, "existing-project-id");
  assert.deepEqual(plan.selectedDataFields, ["name"]);
  assert.deepEqual(plan.financingFieldsByImportKey["micro-default"], [
    "refund_percent_max",
  ]);

  const staged = stageModule.stageImportReviewObject(
    existingState,
    plan,
    uuid,
    now,
  );

  assert.equal(staged.updatedExisting, true);
  assert.equal(staged.stagedObjectId, "existing-project-id");
  assert.equal(staged.state.objects.length, 1);

  const project = staged.state.objects[0];
  assert.equal(project.id, "existing-project-id");
  assert.equal(project.values.name, "Generator Kompetencji 3.1");
  assert.equal(project.values.number, "FEPK.01.01-KEEP");
  assert.equal(project.values.status, "AKTYWNY");
  assert.equal(project.label, "Generator Kompetencji 3.1");
  assert.equal(project.evidence.number[0].rawValue, "KEEP");
  assert.equal(project.evidence.name[0].rawValue, "Generator Kompetencji 3.1");

  assert.equal(staged.state.financingRules.length, 1);
  const funding = staged.state.financingRules[0];
  assert.equal(funding.id, "existing-funding-id");
  assert.equal(funding.refund_percent_max, 85);
  assert.equal(funding.max_amount_pln, 130000);
  assert.equal(funding.own_contribution_form, "CASH");

  assert.equal(staged.state.importSources.length, 1);
  assert.equal(
    staged.state.importSources[0].importKey,
    "project-update-page",
  );
});

test("existing object IDs and legacy financing rows are reused when stable import keys are absent", () => {
  const uuid = ids();
  const now = "2026-09-21T12:05:00.000Z";
  const document = {
    version: 1,
    offset_unit: "unicode_codepoint",
    sources: [],
    objects: [
      {
        key: "existing-project-id",
        type: "project",
        data: {
          name: "Updated project",
        },
        financing: [
          {
            key: "micro-1",
            company_size: "MICRO",
            data: {
              refund_percent_max: 90,
            },
          },
        ],
      },
    ],
  };

  const session = reviewModule.createImportReviewSession(
    document,
    "legacy-existing-update.burbot-import.json",
    uuid,
    now,
  );
  const existingState = BurbotCore.empty();
  existingState.objects.push({
    id: "existing-project-id",
    type: "project",
    label: "Old project",
    values: {
      name: "Old project",
      number: "UNCHANGED",
    },
  });
  existingState.financingRules = [
    {
      id: "legacy-finance-id",
      objectId: "existing-project-id",
      company_size: "MICRO",
      variant_no: 1,
      refund_percent_max: 75,
      max_amount_pln: 200000,
      own_contribution_form: "CASH",
    },
  ];

  const plan = reviewModule.buildImportApprovalPlan(
    session,
    session.previewState.objects[0].id,
    existingState,
  );
  assert.equal(plan.existingTargetObjectId, "existing-project-id");

  const staged = stageModule.stageImportReviewObject(
    existingState,
    plan,
    uuid,
    now,
  );

  assert.equal(staged.state.objects.length, 1);
  assert.equal(staged.state.objects[0].id, "existing-project-id");
  assert.equal(staged.state.objects[0].importKey, "existing-project-id");
  assert.equal(staged.state.objects[0].values.name, "Updated project");
  assert.equal(staged.state.objects[0].values.number, "UNCHANGED");

  assert.equal(staged.state.financingRules.length, 1);
  assert.equal(staged.state.financingRules[0].id, "legacy-finance-id");
  assert.equal(staged.state.financingRules[0].importKey, "micro-1");
  assert.equal(staged.state.financingRules[0].refund_percent_max, 90);
  assert.equal(staged.state.financingRules[0].max_amount_pln, 200000);
  assert.equal(staged.state.financingRules[0].own_contribution_form, "CASH");
});

test("fields omitted by AI are not overwritten by schema defaults during an existing-object update", () => {
  const uuid = ids();
  const now = "2026-09-21T12:10:00.000Z";
  const document = {
    version: 1,
    offset_unit: "unicode_codepoint",
    sources: [],
    objects: [
      {
        key: "project-1",
        type: "project",
        data: {
          name: "Only the name changed",
        },
      },
    ],
  };

  const session = reviewModule.createImportReviewSession(
    document,
    "partial-update.burbot-import.json",
    uuid,
    now,
  );
  const imported = session.previewState.objects[0];
  // Preview has schema defaults, but they were not present in the JSON.
  assert.equal(imported.values.status, "PLANOWANY");

  const existingState = BurbotCore.empty();
  existingState.objects.push({
    id: "existing-project-id",
    type: "project",
    importKey: "project-1",
    label: "Old name",
    values: {
      name: "Old name",
      type: "B2B",
      status: "AKTYWNY",
      number: "KEEP-ME",
    },
  });

  const plan = reviewModule.buildImportApprovalPlan(
    session,
    imported.id,
    existingState,
  );
  const staged = stageModule.stageImportReviewObject(
    existingState,
    plan,
    uuid,
    now,
  );
  const project = staged.state.objects[0];

  assert.equal(project.values.name, "Only the name changed");
  assert.equal(project.values.type, "B2B");
  assert.equal(project.values.status, "AKTYWNY");
  assert.equal(project.values.number, "KEEP-ME");
});

test("portable import cannot set system-managed last_checked_at", () => {
  const document = documentFixture();
  document.objects[0].data.last_checked_at = "2026-09-18T10:00:00Z";

  assert.throws(
    () =>
      reviewModule.createImportReviewSession(
        document,
        "invalid-system-field.burbot-import.json",
        ids(),
        "2026-09-18T10:00:00.000Z",
      ),
    /managed automatically/,
  );
});


test("import review objects can be rejected and restored without entering View", () => {
  const uuid = ids();
  const now = "2026-09-22T11:00:00.000Z";
  const session = reviewModule.createImportReviewSession(
    documentFixture(),
    "rejectable-import.burbot-import.json",
    uuid,
    now,
  );
  const project = session.previewState.objects[0];

  reviewModule.markImportObjectRejected(session, project.id, now);
  let view = reviewModule.importReviewView(session);
  assert.equal(session.statusByObjectId[project.id], "REJECTED");
  assert.equal(view.rejectedCount, 1);
  assert.equal(view.pendingCount, 1);
  assert.equal(view.approvedCount, 0);

  reviewModule.restoreRejectedImportObject(
    session,
    project.id,
    "2026-09-22T11:01:00.000Z",
  );
  view = reviewModule.importReviewView(session);
  assert.equal(session.statusByObjectId[project.id], "PENDING");
  assert.equal(view.rejectedCount, 0);
  assert.equal(view.pendingCount, 2);
});


test("approved import can be revoked after its View changes are discarded", () => {
  const uuid = ids();
  const now = "2026-09-22T12:30:00.000Z";
  const session = reviewModule.createImportReviewSession(
    documentFixture(),
    "revoke-approved-import.burbot-import.json",
    uuid,
    now,
  );
  const project = session.previewState.objects[0];

  reviewModule.markImportObjectApproved(
    session,
    project.id,
    "working-project-id",
    now,
  );
  assert.equal(session.statusByObjectId[project.id], "APPROVED");
  assert.equal(
    session.approvedObjectIdByImportKey[project.importKey],
    "working-project-id",
  );

  reviewModule.revokeApprovedImportObject(
    session,
    project.id,
    "2026-09-22T12:31:00.000Z",
  );

  const view = reviewModule.importReviewView(session);
  assert.equal(session.statusByObjectId[project.id], "REJECTED");
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      session.approvedObjectIdByImportKey,
      project.importKey,
    ),
    false,
  );
  assert.equal(view.rejectedCount, 1);
  assert.equal(view.approvedCount, 0);
});


test("import review can expose evidence from all imported objects at once", () => {
  const uuid = ids();
  const session = reviewModule.createImportReviewSession(
    documentFixture(),
    "generator.burbot-import.json",
    uuid,
    "2026-09-23T18:00:00.000Z",
  );

  const evidence = reviewModule.allImportReviewEvidenceViews(session);
  assert.equal(evidence.length, 2);
  assert.deepEqual(
    new Set(evidence.map((entry) => entry.rawValue)),
    new Set(["Generator Kompetencji 3.0", "Nabór 3/2026"]),
  );
  assert.ok(
    evidence.every(
      (entry) => entry.sourceUrl === "https://example.test/project",
    ),
  );
});


test("portable import v1 supports geography, contacts, documents and B2C financing", () => {
  const uuid = ids();
  const document = {
    version: 1,
    offset_unit: "unicode_codepoint",
    sources: [
      {
        key: "page",
        type: "HTML",
        url: "https://example.test/full",
        snapshot: { text: "Pełny przykład" },
      },
      {
        key: "pdf",
        type: "PDF",
        url: "https://example.test/regulamin.pdf",
        snapshot: { text: "Regulamin" },
      },
    ],
    objects: [
      {
        key: "operator-1",
        type: "operator",
        data: {
          name: "Operator Demo",
          role: "OPERATOR",
        },
        contacts: [
          { key: "email-biuro", kind: "EMAIL", value: "biuro@example.test" },
          { key: "telefon-biuro", kind: "PHONE", value: "+48 123 456 789" },
        ],
      },
      {
        key: "project-1",
        type: "project",
        data: {
          name: "Projekt Demo",
          operator_id: { $ref: "operator-1" },
          type: "B2C",
        },
        geography: [
          {
            key: "geo-maz",
            type: "WOJEWODZTWO",
            role: "OBEJMUJE",
            value: "mazowieckie",
          },
          {
            key: "geo-warszawa",
            type: "PODREGION",
            role: "WYKLUCZA",
            value: "miasto Warszawa",
          },
        ],
        files: [
          {
            source: "pdf",
            source_page: "page",
            name: "Regulamin.pdf",
          },
        ],
        financing: [
          {
            key: "b2c-main",
            company_size: "B2C",
            data: {
              refund_percent_standard: 80,
              max_per_person_pln: 10000,
              own_contribution_form: "CASH",
            },
          },
        ],
        documents: [
          {
            key: "doc-application",
            document_type_key: "psf_application_form",
            data: {
              requirement: "REQUIRED",
              auto_fill: true,
              notes: "Wymagany formularz.",
            },
          },
        ],
      },
    ],
  };

  const state = formatModule.importDocumentIntoState(
    BurbotCore.empty(),
    document,
    0,
    uuid,
    "2026-09-24T09:00:00.000Z",
  );

  const operator = state.objects.find((object) => object.importKey === "operator-1");
  const project = state.objects.find((object) => object.importKey === "project-1");
  assert.ok(operator);
  assert.ok(project);

  assert.deepEqual(
    state.operatorContacts.map((row) => ({
      importKey: row.importKey,
      kind: row.kind,
      value: row.value,
    })),
    [
      { importKey: "email-biuro", kind: "EMAIL", value: "biuro@example.test" },
      { importKey: "telefon-biuro", kind: "PHONE", value: "+48 123 456 789" },
    ],
  );

  assert.deepEqual(
    state.geographies.map((row) => ({
      importKey: row.importKey,
      type: row.type,
      role: row.role,
      name: row.name,
      terytCode: row.terytCode,
      ...(row.nutsCode ? { nutsCode: row.nutsCode } : {}),
    })),
    [
      {
        importKey: "geo-maz",
        type: "WOJEWODZTWO",
        role: "OBEJMUJE",
        name: "mazowieckie",
        terytCode: "14",
      },
      {
        importKey: "geo-warszawa",
        type: "PODREGION",
        role: "WYKLUCZA",
        name: "Miasto Warszawa",
        terytCode: null,
        nutsCode: "PL911",
      },
    ],
  );

  assert.equal(state.fileSources.length, 1);
  assert.equal(state.financingRules[0].company_size, "B2C");
  assert.equal(state.financingRules[0].max_per_person_pln, 10000);
  assert.deepEqual(
    {
      importKey: state.documentRequirements[0].importKey,
      document_type_key: state.documentRequirements[0].document_type_key,
      requirement: state.documentRequirements[0].requirement,
      auto_fill: state.documentRequirements[0].auto_fill,
      notes: state.documentRequirements[0].notes,
    },
    {
      importKey: "doc-application",
      document_type_key: "psf_application_form",
      requirement: "REQUIRED",
      auto_fill: true,
      notes: "Wymagany formularz.",
    },
  );
});

test("import approval plan preserves nested portable configuration", () => {
  const uuid = ids();
  const document = {
    version: 1,
    offset_unit: "unicode_codepoint",
    sources: [],
    objects: [
      {
        key: "project-full",
        type: "project",
        data: {
          name: "Projekt pełny",
          operator_id: { $ref: "operator-full" },
        },
        geography: [
          {
            key: "geo-1",
            type: "WOJEWODZTWO",
            role: "OBEJMUJE",
            value: "mazowieckie",
          },
        ],
        financing: [
          {
            key: "fin-b2c",
            company_size: "B2C",
            data: { refund_percent_standard: 80 },
          },
        ],
        documents: [
          {
            key: "doc-1",
            document_type_key: "psf_application_form",
            data: { requirement: "REQUIRED", auto_fill: false },
          },
        ],
      },
      {
        key: "operator-full",
        type: "operator",
        data: { name: "Operator pełny" },
      },
    ],
  };

  const session = reviewModule.createImportReviewSession(
    document,
    "full.json",
    uuid,
    "2026-09-24T09:00:00.000Z",
  );
  const plan = reviewModule.buildImportApprovalPlan(
    session,
    session.objectOrder[0],
  );
  const portable = plan.document.objects.at(-1);

  assert.equal(portable.geography[0].key, "geo-1");
  assert.equal(portable.financing[0].company_size, "B2C");
  assert.equal(portable.documents[0].document_type_key, "psf_application_form");
});


test("existing object approval merges imported geography contacts and documents", () => {
  const uuid = ids();
  const original = formatModule.importDocumentIntoState(
    BurbotCore.empty(),
    {
      version: 1,
      offset_unit: "unicode_codepoint",
      sources: [],
      objects: [
        {
          key: "operator-existing",
          type: "operator",
          data: { name: "Operator Existing", role: "OPERATOR" },
        },
        {
          key: "project-existing",
          type: "project",
          data: {
            name: "Projekt Existing",
            operator_id: { $ref: "operator-existing" },
          },
        },
      ],
    },
    0,
    uuid,
    "2026-09-24T08:00:00.000Z",
  );

  const operator = original.objects.find(
    (object) => object.importKey === "operator-existing",
  );
  const project = original.objects.find(
    (object) => object.importKey === "project-existing",
  );
  assert.ok(operator);
  assert.ok(project);

  const operatorSession = reviewModule.createImportReviewSession(
    {
      version: 1,
      offset_unit: "unicode_codepoint",
      sources: [],
      objects: [
        {
          key: "operator-existing",
          type: "operator",
          data: { name: "Operator Existing", role: "OPERATOR" },
          contacts: [
            {
              key: "contact-email",
              kind: "EMAIL",
              value: "kontakt@example.test",
            },
          ],
        },
      ],
    },
    "operator-update.json",
    uuid,
    "2026-09-24T09:00:00.000Z",
  );
  const operatorPlan = reviewModule.buildImportApprovalPlan(
    operatorSession,
    operatorSession.objectOrder[0],
    original,
  );
  const operatorStaged = stageModule.stageImportReviewObject(
    original,
    operatorPlan,
    uuid,
    "2026-09-24T09:01:00.000Z",
  );

  assert.equal(operatorStaged.updatedExisting, true);
  assert.equal(
    operatorStaged.state.operatorContacts.find(
      (row) => row.objectId === operator.id && row.importKey === "contact-email",
    )?.value,
    "kontakt@example.test",
  );

  const projectSession = reviewModule.createImportReviewSession(
    {
      version: 1,
      offset_unit: "unicode_codepoint",
      sources: [],
      objects: [
        {
          key: "operator-existing",
          type: "operator",
          data: { name: "Operator Existing" },
        },
        {
          key: "project-existing",
          type: "project",
          data: {
            name: "Projekt Existing",
            operator_id: { $ref: "operator-existing" },
          },
          geography: [
            {
              key: "geo-existing",
              type: "WOJEWODZTWO",
              role: "OBEJMUJE",
              value: "mazowieckie",
            },
          ],
          documents: [
            {
              key: "doc-existing",
              document_type_key: "psf_application_form",
              data: {
                requirement: "REQUIRED",
                auto_fill: true,
                notes: "Aktualizacja.",
              },
            },
          ],
        },
      ],
    },
    "project-update.json",
    uuid,
    "2026-09-24T09:02:00.000Z",
  );

  // The referenced operator already exists under the same stable import key.
  const projectPreview = projectSession.previewState.objects.find(
    (object) => object.importKey === "project-existing",
  );
  assert.ok(projectPreview);
  const projectPlan = reviewModule.buildImportApprovalPlan(
    projectSession,
    projectPreview.id,
    operatorStaged.state,
  );
  const projectStaged = stageModule.stageImportReviewObject(
    operatorStaged.state,
    projectPlan,
    uuid,
    "2026-09-24T09:03:00.000Z",
  );

  assert.equal(projectStaged.updatedExisting, true);
  assert.equal(
    projectStaged.state.geographies.find(
      (row) => row.objectId === project.id && row.importKey === "geo-existing",
    )?.name,
    "mazowieckie",
  );
  assert.deepEqual(
    {
      requirement: projectStaged.state.documentRequirements.find(
        (row) =>
          row.objectId === project.id && row.importKey === "doc-existing",
      )?.requirement,
      auto_fill: projectStaged.state.documentRequirements.find(
        (row) =>
          row.objectId === project.id && row.importKey === "doc-existing",
      )?.auto_fill,
    },
    { requirement: "REQUIRED", auto_fill: true },
  );
});


test("nested portable evidence keeps char offsets and target identity", () => {
  const uuid = ids();
  const sourceText =
    "Obszar: mazowieckie. Kontakt: kontakt@example.test. Refundacja: 80%. Dokument: Wymagany formularz.";
  const evidence = (raw, normalizedValue) => ({
    source: "page",
    ...range(sourceText, raw),
    ...(normalizedValue !== undefined
      ? { normalized_value: normalizedValue }
      : {}),
  });

  const state = formatModule.importDocumentIntoState(
    BurbotCore.empty(),
    {
      version: 1,
      offset_unit: "unicode_codepoint",
      sources: [
        {
          key: "page",
          type: "HTML",
          url: "https://example.test/full",
          snapshot: { text: sourceText },
        },
      ],
      objects: [
        {
          key: "operator-nested",
          type: "operator",
          data: { name: "Operator Nested", role: "OPERATOR" },
          contacts: [
            {
              key: "contact-email",
              kind: "EMAIL",
              value: "kontakt@example.test",
              evidence: {
                value: [evidence("kontakt@example.test")],
              },
            },
          ],
        },
        {
          key: "project-nested",
          type: "project",
          data: {
            name: "Projekt Nested",
            operator_id: { $ref: "operator-nested" },
          },
          geography: [
            {
              key: "geo-maz",
              type: "WOJEWODZTWO",
              role: "OBEJMUJE",
              value: "mazowieckie",
              evidence: {
                value: [evidence("mazowieckie")],
              },
            },
          ],
          financing: [
            {
              key: "fin-b2c",
              company_size: "B2C",
              data: { refund_percent_standard: 80 },
              evidence: {
                refund_percent_standard: [evidence("80%", 80)],
              },
            },
          ],
          documents: [
            {
              key: "doc-form",
              document_type_key: "psf_application_form",
              data: {
                requirement: "REQUIRED",
                notes: "Wymagany formularz",
              },
              evidence: {
                notes: [evidence("Wymagany formularz")],
              },
            },
          ],
        },
      ],
    },
    0,
    uuid,
    "2026-09-24T10:00:00.000Z",
  );

  assert.equal(state.importTargetEvidence.length, 4);
  assert.deepEqual(
    new Set(state.importTargetEvidence.map((entry) => entry.target.kind)),
    new Set(["operator_contact", "geography", "funding", "document"]),
  );
  assert.ok(
    state.importTargetEvidence.every(
      (entry) =>
        entry.charStart >= 0 &&
        entry.charEnd > entry.charStart &&
        entry.sourceId,
    ),
  );
});

test("Import Review plan round-trips nested evidence", () => {
  const uuid = ids();
  const sourceText = "Obszar projektu: mazowieckie.";
  const document = {
    version: 1,
    offset_unit: "unicode_codepoint",
    sources: [
      {
        key: "page",
        type: "HTML",
        url: "https://example.test/project",
        snapshot: { text: sourceText },
      },
    ],
    objects: [
      {
        key: "project-evidence",
        type: "project",
        data: { name: "Projekt Evidence" },
        geography: [
          {
            key: "geo-1",
            type: "WOJEWODZTWO",
            role: "OBEJMUJE",
            value: "mazowieckie",
            evidence: {
              value: [
                {
                  source: "page",
                  ...range(sourceText, "mazowieckie"),
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const session = reviewModule.createImportReviewSession(
    document,
    "nested-evidence.json",
    uuid,
    "2026-09-24T10:10:00.000Z",
  );
  const plan = reviewModule.buildImportApprovalPlan(
    session,
    session.objectOrder[0],
  );
  const portable = plan.document.objects.at(-1);

  assert.equal(
    portable.geography[0].evidence.value[0].raw_value,
    "mazowieckie",
  );
  assert.equal(plan.document.sources[0].key, "page");
  assert.ok(
    reviewModule
      .allImportReviewEvidenceViews(session)
      .some((entry) => entry.rawValue === "mazowieckie"),
  );
});


test("portable import accepts common archives as classifiable attachments", () => {
  const uuid = ids();
  const state = formatModule.importDocumentIntoState(
    BurbotCore.empty(),
    {
      version: 1,
      offset_unit: "unicode_codepoint",
      sources: [
        {
          key: "archive",
          type: "ZIP",
          url: "https://example.test/files/dokumenty.zip",
          snapshot: { text: "" },
        },
      ],
      objects: [
        {
          key: "project-archive",
          type: "project",
          data: { name: "Projekt z archiwum" },
          files: [
            {
              source: "archive",
              metadata: {
                display_name: "Pakiet dokumentów",
                purpose: "Inny dokument",
                has_fields: false,
                intended_use: "Komplet załączników operatora.",
                client_requirement: "Informacyjny",
                signature_requirement: "Nie jest wymagany",
              },
            },
          ],
        },
      ],
    },
    0,
    uuid,
    "2026-09-29T14:10:00.000Z",
  );

  assert.equal(state.fileSources.length, 1);
  assert.equal(state.fileSources[0].fileType, "ZIP");
  assert.equal(state.fileSources[0].name, "dokumenty.zip");
  assert.equal(state.fileSources[0].display_name, "Pakiet dokumentów");
  assert.equal(state.fileSources[0].purpose, "Inny dokument");
  assert.equal(state.fileSources[0].client_requirement, "Informacyjny");
});

test("portable files are dynamic records with filename-derived names and free-form classification", () => {
  const uuid = ids();
  const sourceText =
    "Rodzaj: Oryginał operatora. Cel: Formularz do uzupełnienia. Zawiera pola: Tak. Wymagalność: Obowiązkowy.";
  const evidence = (raw, normalizedValue) => ({
    source: "page",
    ...range(sourceText, raw),
    ...(normalizedValue !== undefined
      ? { normalized_value: normalizedValue }
      : {}),
  });

  const state = formatModule.importDocumentIntoState(
    BurbotCore.empty(),
    {
      version: 1,
      offset_unit: "unicode_codepoint",
      sources: [
        {
          key: "page",
          type: "HTML",
          url: "https://example.test/project",
          snapshot: { text: sourceText },
        },
        {
          key: "pdf",
          type: "PDF",
          url: "https://example.test/files/02_PUR_cz_2.pdf",
          snapshot: { text: "Plan Usług Rozwojowych cz. 2" },
        },
      ],
      objects: [
        {
          key: "project-files",
          type: "project",
          data: { name: "Projekt z plikiem" },
          files: [
            {
              source: "pdf",
              source_page: "page",
              name: "Ta nazwa jest legacy i ma być zignorowana.pdf",
              metadata: {
                document_kind: "Oryginał operatora",
                purpose: "Formularz do uzupełnienia",
                has_fields: true,
                intended_use: "Drugi etap aplikowania.",
                client_requirement: "Obowiązkowy po wstępnym zakwalifikowaniu",
                signature_requirement: "Wymagany podpisany plik",
                delivery_method: "Opracowany wzór / generator",
              },
              evidence: {
                document_kind: [evidence("Oryginał operatora")],
                purpose: [evidence("Formularz do uzupełnienia")],
                has_fields: [evidence("Tak", true)],
                client_requirement: [evidence("Obowiązkowy")],
              },
            },
          ],
        },
      ],
    },
    0,
    uuid,
    "2026-09-24T12:00:00.000Z",
  );

  const file = state.fileSources[0];
  assert.equal(file.name, "02_PUR_cz_2.pdf");
  assert.equal(file.document_kind, "Oryginał operatora");
  assert.equal(file.purpose, "Formularz do uzupełnienia");
  assert.equal(file.has_fields, true);
  assert.equal(
    file.client_requirement,
    "Obowiązkowy po wstępnym zakwalifikowaniu",
  );
  assert.equal(file.signature_requirement, "Wymagany podpisany plik");
  assert.equal(file.delivery_method, "Opracowany wzór / generator");

  const fileEvidence = state.importTargetEvidence.filter(
    (entry) =>
      entry.objectId === file.objectId &&
      entry.target.kind === "file_source" &&
      entry.target.id === file.id,
  );
  assert.equal(fileEvidence.length, 4);
  assert.ok(
    fileEvidence.some(
      (entry) =>
        entry.field === "has_fields" &&
        entry.normalizedValue === true,
    ),
  );
});

test("Import Review preserves dynamic file classification and file evidence", () => {
  const uuid = ids();
  const sourceText = "Cel dokumentu: Regulamin.";
  const document = {
    version: 1,
    offset_unit: "unicode_codepoint",
    sources: [
      {
        key: "page",
        type: "HTML",
        url: "https://example.test/project",
        snapshot: { text: sourceText },
      },
      {
        key: "pdf",
        type: "PDF",
        url: "https://example.test/files/regulamin_naboru.pdf",
        snapshot: { text: "Regulamin" },
      },
    ],
    objects: [
      {
        key: "project-file-review",
        type: "project",
        data: { name: "Projekt File Review" },
        files: [
          {
            source: "pdf",
            source_page: "page",
            metadata: {
              document_kind: "Oryginał operatora",
              purpose: "Regulamin",
              has_fields: false,
              intended_use: "Główne zasady naboru",
              client_requirement: "Informacyjny",
              signature_requirement: "Nie jest wymagany",
              delivery_method: "Z oryginału operatora",
            },
            evidence: {
              purpose: [
                {
                  source: "page",
                  ...range(sourceText, "Regulamin"),
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const session = reviewModule.createImportReviewSession(
    document,
    "dynamic-file.json",
    uuid,
    "2026-09-24T12:10:00.000Z",
  );
  const reviewView = reviewModule.importReviewView(session);
  assert.equal(reviewView.files.length, 0);
  assert.equal(reviewView.documents.length, 1);
  assert.equal(reviewView.documents[0].physicalFileName, "regulamin_naboru.pdf");
  assert.equal(reviewView.documents[0].isOperatorTemplate, false);
  assert.ok(
    reviewView.documents[0].fields.some(
      (field) => field.label === "Cel dokumentu" && field.value === "Regulamin",
    ),
  );
  assert.ok(
    reviewView.documents[0].fields.some(
      (field) =>
        field.label === "Czy plik zawiera pola do wypełnienia?" &&
        field.value === "Nie",
    ),
  );
  assert.equal(
    reviewView.documents[0].fields.some(
      (field) => field.field === "fulfillment_mode",
    ),
    false,
  );

  const plan = reviewModule.buildImportApprovalPlan(
    session,
    session.objectOrder[0],
  );
  const portable = plan.document.objects.at(-1);

  assert.equal(portable.files.length, 1);
  assert.equal(portable.files[0].name, undefined);
  assert.equal(portable.files[0].metadata.purpose, "Regulamin");
  assert.equal(portable.files[0].metadata.has_fields, false);
  assert.equal(
    portable.files[0].evidence.purpose[0].raw_value,
    "Regulamin",
  );
});
