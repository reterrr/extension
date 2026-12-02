import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
let outputDir;
let inheritance;

before(async () => {
  outputDir = await mkdtemp(join(tmpdir(), "burbot-config-inheritance-"));
  await build({
    absWorkingDir: root,
    entryPoints: {
      inheritance: "src/shared/configurationInheritance.ts",
    },
    outdir: outputDir,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    logLevel: "silent",
  });
  inheritance = await import(
    pathToFileURL(join(outputDir, "inheritance.js")).href
  );
});

after(async () => {
  if (outputDir) await rm(outputDir, { recursive: true, force: true });
});

function baseState() {
  return {
    version: 1,
    revision: 1,
    objects: [
      {
        id: "OP_1",
        importKey: "OP_1",
        type: "operator",
        label: "Operator 1",
        values: { name: "Operator 1" },
      },
      {
        id: "PR_1",
        importKey: "PR_1",
        type: "project",
        label: "Projekt",
        values: { name: "Projekt" },
      },
      {
        id: "NAB_1",
        importKey: "NAB_1",
        type: "recruitment",
        label: "Nabór",
        values: {
          external_number: "Nabór",
          project_id: "PR_1",
        },
      },
    ],
    rules: [],
    operatorAssignments: [
      {
        id: "A_PROJECT_1",
        objectId: "PR_1",
        operatorId: "OP_1",
        operatorType: "GLOWNY",
      },
      {
        id: "A_1",
        objectId: "NAB_1",
        operatorId: "OP_1",
        operatorType: "GLOWNY",
      },
    ],
    geographies: [
      {
        id: "G_1",
        objectId: "PR_1",
        operatorId: "OP_1",
        type: "WOJEWODZTWO",
        role: "OBEJMUJE",
        name: "śląskie",
        terytCode: "24",
      },
      {
        id: "G_2",
        objectId: "PR_1",
        operatorId: "OP_1",
        type: "POWIAT",
        role: "OBEJMUJE",
        name: "będziński",
        terytCode: "2401",
      },
    ],
    financingRules: [
      {
        id: "F_1",
        objectId: "PR_1",
        company_size: "MICRO",
        variant_no: 1,
        refund_percent_standard: 80,
        max_amount_pln: 10000,
      },
      {
        id: "F_2",
        objectId: "PR_1",
        company_size: "SMALL",
        variant_no: 1,
        refund_percent_standard: 70,
        max_amount_pln: 12000,
      },
    ],
  };
}

test("geography inheritance requires an assigned operator and creates independent copies", () => {
  const state = baseState();
  const recruitment = state.objects.find((object) => object.id === "NAB_1");

  const noOperator = inheritance.geographyInheritanceStatus(
    state,
    recruitment,
    "",
  );
  assert.equal(noOperator.operatorAssigned, false);
  assert.equal(noOperator.pendingGeographies.length, 0);

  let sequence = 0;
  const result = inheritance.copyProjectGeographiesToRecruitment(
    state,
    "NAB_1",
    "OP_1",
    () => `copy-g-${++sequence}`,
    "2026-09-29T12:30:00.000Z",
  );

  assert.equal(result.copied.length, 2);
  for (const copy of result.copied) {
    assert.equal(copy.objectId, "NAB_1");
    assert.equal(copy.operatorId, "OP_1");
    assert.equal(copy.copiedFromProjectId, "PR_1");
    assert.ok(copy.copiedFromGeographyId);
    assert.equal(copy.copiedAt, "2026-09-29T12:30:00.000Z");
  }

  const projectGeo = state.geographies.find((row) => row.id === "G_1");
  const recruitmentGeo = state.geographies.find(
    (row) => row.copiedFromGeographyId === "G_1",
  );
  Object.assign(projectGeo, { name: "mazowieckie", terytCode: "14" });
  assert.equal(recruitmentGeo.name, "śląskie");
  assert.equal(recruitmentGeo.terytCode, "24");

  state.geographies = state.geographies.filter((row) => row.id !== "G_2");
  assert.ok(
    state.geographies.some(
      (row) =>
        row.objectId === "NAB_1" &&
        row.copiedFromGeographyId === "G_2",
    ),
  );
});

test("geography inheritance uses only the selected operator's project geography", () => {
  const state = baseState();
  state.objects.push({
    id: "OP_2",
    importKey: "OP_2",
    type: "operator",
    label: "Operator 2",
    values: { name: "Operator 2" },
  });
  state.operatorAssignments.push(
    {
      id: "A_PROJECT_2",
      objectId: "PR_1",
      operatorId: "OP_2",
      operatorType: "DODATKOWY",
    },
    {
      id: "A_RECRUITMENT_2",
      objectId: "NAB_1",
      operatorId: "OP_2",
      operatorType: "DODATKOWY",
    },
  );
  state.geographies.push({
    id: "G_OP_2",
    objectId: "PR_1",
    operatorId: "OP_2",
    type: "WOJEWODZTWO",
    role: "OBEJMUJE",
    name: "mazowieckie",
    terytCode: "14",
  });

  const recruitment = state.objects.find((object) => object.id === "NAB_1");
  const status = inheritance.geographyInheritanceStatus(
    state,
    recruitment,
    "OP_1",
  );
  assert.deepEqual(
    status.projectGeographies.map((row) => row.id),
    ["G_1", "G_2"],
  );

  let sequence = 0;
  const result = inheritance.copyProjectGeographiesToRecruitment(
    state,
    "NAB_1",
    "OP_1",
    () => `copy-g-${++sequence}`,
    "2026-09-29T12:45:00.000Z",
  );
  assert.equal(result.copied.length, 2);
  assert.equal(
    result.copied.some((row) => row.copiedFromGeographyId === "G_OP_2"),
    false,
  );
});

test("geography inheritance rejects an operator that is not assigned to the project", () => {
  const state = baseState();
  state.objects.push({
    id: "OP_2",
    importKey: "OP_2",
    type: "operator",
    label: "Operator 2",
    values: { name: "Operator 2" },
  });
  state.operatorAssignments.push({
    id: "A_RECRUITMENT_2",
    objectId: "NAB_1",
    operatorId: "OP_2",
    operatorType: "DODATKOWY",
  });

  const recruitment = state.objects.find((object) => object.id === "NAB_1");
  const status = inheritance.geographyInheritanceStatus(
    state,
    recruitment,
    "OP_2",
  );
  assert.equal(status.operatorAssigned, true);
  assert.equal(status.projectOperatorAssigned, false);
  assert.equal(status.projectGeographies.length, 0);

  assert.throws(
    () =>
      inheritance.copyProjectGeographiesToRecruitment(
        state,
        "NAB_1",
        "OP_2",
        () => "copy-g",
        "2026-09-29T12:50:00.000Z",
      ),
    /nie jest przypisany do projektu/,
  );
});

test("re-inheriting geography copies only newly added project geography", () => {
  const state = baseState();
  let sequence = 0;

  inheritance.copyProjectGeographiesToRecruitment(
    state,
    "NAB_1",
    "OP_1",
    () => `copy-g-${++sequence}`,
    "2026-09-29T12:30:00.000Z",
  );

  state.geographies.push({
    id: "G_3",
    objectId: "PR_1",
    operatorId: "OP_1",
    type: "GMINA",
    role: "WYKLUCZA",
    name: "Katowice",
    terytCode: "2469011",
  });

  const recruitment = state.objects.find((object) => object.id === "NAB_1");
  const status = inheritance.geographyInheritanceStatus(
    state,
    recruitment,
    "OP_1",
  );
  assert.deepEqual(
    status.pendingGeographies.map((row) => row.id),
    ["G_3"],
  );

  const second = inheritance.copyProjectGeographiesToRecruitment(
    state,
    "NAB_1",
    "OP_1",
    () => `copy-g-${++sequence}`,
    "2026-09-29T13:00:00.000Z",
  );
  assert.equal(second.copied.length, 1);
  assert.equal(second.copied[0].copiedFromGeographyId, "G_3");
});

test("funding variants are inherited as independent copies", () => {
  const state = baseState();
  let sequence = 0;

  const result = inheritance.copyProjectFundingToRecruitment(
    state,
    "NAB_1",
    () => `copy-f-${++sequence}`,
    "2026-09-29T12:40:00.000Z",
  );

  assert.equal(result.copied.length, 2);
  assert.equal(result.copied[0].objectId, "NAB_1");
  assert.equal(result.copied[0].company_size, "MICRO");
  assert.equal(result.copied[0].variant_no, 1);
  assert.equal(result.copied[0].refund_percent_standard, 80);
  assert.equal(result.copied[0].copiedFromProjectId, "PR_1");
  assert.equal(result.copied[0].copiedFromFundingRuleId, "F_1");
  assert.equal(result.copied[0].importKey, undefined);

  const projectVariant = state.financingRules.find((row) => row.id === "F_1");
  const recruitmentVariant = state.financingRules.find(
    (row) => row.copiedFromFundingRuleId === "F_1",
  );
  projectVariant.refund_percent_standard = 55;
  projectVariant.max_amount_pln = 999;
  assert.equal(recruitmentVariant.refund_percent_standard, 80);
  assert.equal(recruitmentVariant.max_amount_pln, 10000);

  state.financingRules = state.financingRules.filter((row) => row.id !== "F_1");
  assert.ok(
    state.financingRules.some(
      (row) =>
        row.objectId === "NAB_1" &&
        row.copiedFromFundingRuleId === "F_1",
    ),
  );
});

test("re-inheriting funding adds only new source variants and preserves local edits", () => {
  const state = baseState();
  let sequence = 0;

  inheritance.copyProjectFundingToRecruitment(
    state,
    "NAB_1",
    () => `copy-f-${++sequence}`,
    "2026-09-29T12:40:00.000Z",
  );

  const firstCopy = state.financingRules.find(
    (row) => row.copiedFromFundingRuleId === "F_1",
  );
  firstCopy.refund_percent_standard = 95;

  state.financingRules.push({
    id: "F_3",
    objectId: "PR_1",
    company_size: "MICRO",
    variant_no: 2,
    refund_percent_standard: 60,
  });

  const recruitment = state.objects.find((object) => object.id === "NAB_1");
  const status = inheritance.fundingInheritanceStatus(state, recruitment);
  assert.deepEqual(
    status.pendingVariants.map((row) => row.id),
    ["F_3"],
  );

  const second = inheritance.copyProjectFundingToRecruitment(
    state,
    "NAB_1",
    () => `copy-f-${++sequence}`,
    "2026-09-29T13:10:00.000Z",
  );
  assert.equal(second.copied.length, 1);
  assert.equal(second.copied[0].copiedFromFundingRuleId, "F_3");
  assert.equal(second.copied[0].variant_no, 2);
  assert.equal(firstCopy.refund_percent_standard, 95);
});

test("funding copy avoids variant-number collisions with recruitment-local variants", () => {
  const state = baseState();
  state.financingRules.push({
    id: "LOCAL_1",
    objectId: "NAB_1",
    company_size: "MICRO",
    variant_no: 1,
    refund_percent_standard: 50,
  });

  let sequence = 0;
  const result = inheritance.copyProjectFundingToRecruitment(
    state,
    "NAB_1",
    () => `copy-f-${++sequence}`,
    "2026-09-29T13:20:00.000Z",
  );

  const copiedMicro = result.copied.find(
    (row) => row.copiedFromFundingRuleId === "F_1",
  );
  assert.equal(copiedMicro.variant_no, 2);
});


test("project conditions inheritance fills only missing recruitment fields", () => {
  const state = baseState();
  const project = state.objects.find((object) => object.id === "PR_1");
  const recruitment = state.objects.find((object) => object.id === "NAB_1");

  project.values.eligible_entities = "MŚP z obszaru projektu";
  project.values.funding_conditions = "Pomoc de minimis; refundacja do 80%.";
  project.values.application_instructions =
    "Złóż formularz elektronicznie w systemie operatora.";
  recruitment.values.funding_conditions =
    "Wyjątek dla tego naboru: pomoc publiczna.";

  const before = inheritance.recruitmentConditionsInheritanceStatus(
    state,
    recruitment,
  );
  assert.deepEqual(before.pendingFields, [
    "eligible_entities",
    "application_instructions",
  ]);
  assert.deepEqual(before.protectedFields, ["funding_conditions"]);

  state.rules.push({
    id: "R_CONDITION",
    objectId: "NAB_1",
    field: "eligible_entities",
    pageUrl: "https://example.test/old",
    selector: "#eligibility",
    extraction: { type: "text" },
  });
  state.fieldEvidence = [
    {
      id: "E_CONDITION",
      objectId: "NAB_1",
      field: "eligible_entities",
      pageUrl: "https://example.test/old",
      selector: "#eligibility",
      extraction: { type: "text" },
      rawValue: "Stara wartość",
      createdAt: "2026-01-01T00:00:00Z",
    },
  ];

  const result = inheritance.copyProjectConditionsToRecruitment(
    state,
    "NAB_1",
  );

  assert.deepEqual(result.copiedFields, [
    "eligible_entities",
    "application_instructions",
  ]);
  assert.equal(recruitment.values.eligible_entities, "MŚP z obszaru projektu");
  assert.equal(
    recruitment.values.funding_conditions,
    "Wyjątek dla tego naboru: pomoc publiczna.",
  );
  assert.equal(
    recruitment.values.application_instructions,
    "Złóż formularz elektronicznie w systemie operatora.",
  );
  assert.equal(
    state.rules.some((rule) => rule.id === "R_CONDITION"),
    false,
  );
  assert.equal(
    state.fieldEvidence.some((entry) => entry.id === "E_CONDITION"),
    false,
  );

  project.values.eligible_entities = "Zmienione zasady projektu";
  assert.equal(recruitment.values.eligible_entities, "MŚP z obszaru projektu");
});

test("project conditions inheritance requires project values and never overwrites recruitment values", () => {
  const state = baseState();
  const project = state.objects.find((object) => object.id === "PR_1");
  const recruitment = state.objects.find((object) => object.id === "NAB_1");

  assert.throws(
    () => inheritance.copyProjectConditionsToRecruitment(state, "NAB_1"),
    /nie ma uzupełnionych warunków projektu/,
  );

  project.values.eligible_entities = "MŚP";
  recruitment.values.eligible_entities = "Tylko mikroprzedsiębiorstwa";

  const status = inheritance.recruitmentConditionsInheritanceStatus(
    state,
    recruitment,
  );
  assert.deepEqual(status.pendingFields, []);
  assert.deepEqual(status.protectedFields, ["eligible_entities"]);

  assert.throws(
    () => inheritance.copyProjectConditionsToRecruitment(state, "NAB_1"),
    /Brak pustych warunków naboru/,
  );
  assert.equal(
    recruitment.values.eligible_entities,
    "Tylko mikroprzedsiębiorstwa",
  );
});

test("funding metadata inheritance fills only missing recruitment fields", () => {
  const state = baseState();
  const project = state.objects.find((object) => object.id === "PR_1");
  const recruitment = state.objects.find((object) => object.id === "NAB_1");

  project.values.funding_rules = "Zasady projektu";
  project.values.funding_verified_at = "2026-10-14";
  project.values.funding_verification_url =
    "https://example.test/project/funding";
  recruitment.values.funding_rules = "Wyjątek właściwy dla naboru";

  const before = inheritance.fundingMetadataInheritanceStatus(
    state,
    recruitment,
  );
  assert.deepEqual(before.pendingFields, [
    "funding_verified_at",
    "funding_verification_url",
  ]);
  assert.deepEqual(before.protectedFields, ["funding_rules"]);

  state.rules.push({
    id: "R_1",
    objectId: "NAB_1",
    field: "funding_verified_at",
    pageUrl: "https://example.test/old",
    selector: "#date",
    extraction: { type: "text" },
  });
  state.fieldEvidence = [
    {
      id: "E_1",
      objectId: "NAB_1",
      field: "funding_verified_at",
      pageUrl: "https://example.test/old",
      selector: "#date",
      extraction: { type: "text" },
      rawValue: "2026-01-01",
      createdAt: "2026-01-01T00:00:00Z",
    },
  ];

  const result = inheritance.copyProjectFundingMetadataToRecruitment(
    state,
    "NAB_1",
  );

  assert.deepEqual(result.copiedFields, [
    "funding_verified_at",
    "funding_verification_url",
  ]);
  assert.equal(recruitment.values.funding_rules, "Wyjątek właściwy dla naboru");
  assert.equal(recruitment.values.funding_verified_at, "2026-10-14");
  assert.equal(
    recruitment.values.funding_verification_url,
    "https://example.test/project/funding",
  );
  assert.equal(
    state.rules.some((rule) => rule.id === "R_1"),
    false,
  );
  assert.equal(
    state.fieldEvidence.some((entry) => entry.id === "E_1"),
    false,
  );

  project.values.funding_verified_at = "2026-10-15";
  assert.equal(recruitment.values.funding_verified_at, "2026-10-14");
});

test("funding metadata inheritance requires project values and never overwrites recruitment values", () => {
  const state = baseState();
  const project = state.objects.find((object) => object.id === "PR_1");
  const recruitment = state.objects.find((object) => object.id === "NAB_1");

  assert.throws(
    () =>
      inheritance.copyProjectFundingMetadataToRecruitment(state, "NAB_1"),
    /nie ma uzupełnionych pól/,
  );

  project.values.funding_rules = "Zasady projektu";
  recruitment.values.funding_rules = "Zasady naboru";
  const status = inheritance.fundingMetadataInheritanceStatus(
    state,
    recruitment,
  );
  assert.deepEqual(status.pendingFields, []);
  assert.deepEqual(status.protectedFields, ["funding_rules"]);
  assert.throws(
    () =>
      inheritance.copyProjectFundingMetadataToRecruitment(state, "NAB_1"),
    /Brak pustych pól/,
  );
  assert.equal(recruitment.values.funding_rules, "Zasady naboru");
});
