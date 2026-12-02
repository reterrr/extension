import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { build } from "esbuild";
import { createPortableExport } from "../src/shared/export/portableExport.js";
import { writeSelectorTrees } from "../scripts/db/selectors.mjs";
import { WORKSPACE_SCHEMA } from "../scripts/db/workspace-state.mjs";
import { geographyFields } from "../src/shared/domain/geography.js";
import {
  confirmGeographyName,
  convertGeographyInput,
  findGeography,
  geographyCatalog,
  resolveGeography,
  resolveLegacyGeography,
} from "../src/shared/domain/geographyCatalog.js";
import "../src/shared/domain/schema.js";
import "../src/shared/domain/geographyRuntime.ts";
import "../src/shared/domain/core.js";
import {
  fieldFor,
  localRecords,
  usesLegacyGeographyValue,
} from "../src/shared/backend-sync/records.js";
import { approvedChanges } from "../scripts/db/approved-changes.mjs";
import { migrateLegacySelectors } from "../src/shared/selectors/migration.js";

const execute = promisify(execFile);
const now = "2026-12-01T10:00:00Z";
const schema = WORKSPACE_SCHEMA.replace(
  /CREATE TABLE IF NOT EXISTS geography_objects[\s\S]*?(?=CREATE TABLE IF NOT EXISTS extraction_rules)/,
  await readFile(
    new URL("./fixtures/geography-v17.sql", import.meta.url),
    "utf8",
  ),
).replace("user_version = 18", "user_version = 17");

const identities = [
  ["POLSKA", "Polska", "Polska", null, undefined, "polska_objects"],
  [
    "WOJEWODZTWO",
    "dolnośląskie",
    "dolnośląskie",
    "02",
    undefined,
    "wojewodztwo_objects",
  ],
  [
    "POWIAT",
    "dolnośląskie|powiat|bolesławiecki",
    "bolesławiecki",
    "0201",
    undefined,
    "powiat_objects",
  ],
  ["GMINA", "0201011", "Bolesławiec", "0201011", undefined, "gmina_objects"],
  [
    "MIASTO_NA_PRAWACH_POWIATU",
    "podkarpackie|miasto|Rzeszów",
    "Rzeszów",
    "1863",
    undefined,
    "miasto_na_prawach_powiatu_objects",
  ],
  [
    "PODREGION",
    "miasto Warszawa",
    "Miasto Warszawa",
    null,
    "PL911",
    "podregion_objects",
  ],
];

test("all legacy geography types map to official names and distinct identifier systems", () => {
  for (const [type, value, name, terytCode, nutsCode] of identities) {
    const expected = {
      type,
      name,
      terytCode,
      ...(nutsCode ? { nutsCode } : {}),
    };
    assert.deepEqual(convertGeographyInput({ type, value }), expected);
    assert.deepEqual(resolveGeography(expected), expected);
    assert.deepEqual(geographyFields(findGeography(expected)), expected);
  }
  assert.equal(geographyCatalog.length, 2949);
  assert.throws(() => resolveLegacyGeography("POWIAT", "brzeski"), {
    reason: "ambiguous",
  });
  assert.equal(
    resolveLegacyGeography("POWIAT", "opolskie|powiat|brzeski").terytCode,
    "1601",
  );
  assert.equal(
    resolveLegacyGeography("POWIAT", "małopolskie|powiat|brzeski").terytCode,
    "1202",
  );
  assert.equal(
    resolveLegacyGeography("GMINA", "Bolesławiec, powiat wieruszowski")
      .terytCode,
    "1018013",
  );
  assert.throws(
    () => resolveLegacyGeography("GMINA", "Bolesławiec, powiat bolesławiecki"),
    { reason: "ambiguous" },
  );
  assert.equal(
    resolveLegacyGeography(
      "GMINA",
      "gmina wiejska Bolesławiec, powiat bolesławiecki",
    ).terytCode,
    "0201022",
  );
  assert.throws(
    () =>
      resolveGeography({
        type: "GMINA",
        name: "Bolesławiec",
        terytCode: 201011,
      }),
    { reason: "invalid-code" },
  );
  assert.throws(
    () =>
      resolveGeography({
        type: "GMINA",
        name: "Bolesławiec",
        terytCode: "0201014",
      }),
    { reason: "invalid-code" },
  );
  assert.throws(
    () =>
      resolveGeography({ type: "POWIAT", name: "Rzeszów", terytCode: "1863" }),
    { reason: "invalid-code" },
  );
  assert.throws(
    () =>
      resolveGeography({
        type: "PODREGION",
        name: "Miasto Warszawa",
        terytCode: "PL911",
      }),
    { reason: "invalid-code" },
  );
  assert.throws(
    () =>
      resolveGeography({
        type: "GMINA",
        name: "Wrocław",
        terytCode: "0201011",
      }),
    { reason: "invalid-name" },
  );
});

test("geography selector evidence uses the target identity and rejects contradictory context", () => {
  const town = convertGeographyInput({ type: "GMINA", value: "0201011" });
  assert.equal(confirmGeographyName(town, "Bolesławiec"), town.name);
  assert.equal(
    confirmGeographyName(
      town,
      "gmina miejska Bolesławiec, powiat bolesławiecki",
    ),
    town.name,
  );
  assert.throws(() =>
    confirmGeographyName(town, "Bolesławiec, powiat wieruszowski"),
  );
  assert.throws(() =>
    confirmGeographyName(
      town,
      "gmina wiejska Bolesławiec, powiat bolesławiecki",
    ),
  );
  assert.equal(confirmGeographyName(town, "0201011"), town.name);
});

async function legacyDatabase(t, { invalid = false, rollback = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "burbot-geo-v17-"));
  const path = join(dir, "workspace.sqlite");
  const db = new Database(path);
  t.after(async () => {
    if (db.open) db.close();
    await rm(dir, { recursive: true, force: true });
  });
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec(schema);
  const geography = identities.map(([type, value], index) => ({
    id: `geo-${index}`,
    importKey: `import-${index}`,
    objectId: "project",
    operatorId: "operator",
    role: "OBEJMUJE",
    type,
    value,
  }));
  geography.push(
    {
      ...geography[3],
      id: "inherited",
      importKey: "inherited-key",
      objectId: "recruitment",
      role: "WYKLUCZA",
      copiedFromProjectId: "project",
      copiedFromGeographyId: "geo-3",
      copiedAt: now,
    },
    { ...geography[3], id: "duplicate", importKey: "duplicate-key" },
  );
  if (invalid) {
    geography[2].value = "brzeski";
    geography[4].value = "9999";
  }
  const target = { kind: "geography", id: "inherited" };
  const pageUrl = "https://example.test/area";
  const objects = [
    { id: "operator", type: "operator", values: { name: "Operator" } },
    {
      id: "project",
      type: "project",
      values: { name: "Projekt", status: "AKTYWNY" },
    },
    {
      id: "recruitment",
      type: "recruitment",
      values: { external_number: "7/2026", project_id: "project" },
    },
  ];
  const state = {
    version: 1,
    revision: 34,
    objects,
    geographies: geography,
    operatorAssignments: [
      {
        id: "ap",
        objectId: "project",
        operatorId: "operator",
        operatorType: "GLOWNY",
      },
      {
        id: "ar",
        objectId: "recruitment",
        operatorId: "operator",
        operatorType: "GLOWNY",
      },
    ],
    rules: [
      {
        id: "rule",
        objectId: "recruitment",
        target,
        field: "value",
        pageUrl,
        selector: "#area",
        extraction: { type: "text" },
        createdAt: now,
        sampleValue: "Bolesławiec",
        transform: { sample: "Bolesławiec", value: "0201011" },
      },
    ],
    fieldEvidence: [
      {
        id: "evidence",
        objectId: "recruitment",
        target,
        field: "value",
        pageUrl,
        selector: "#area",
        extraction: { type: "text" },
        rawValue: "Bolesławiec",
        valueAtCapture: "0201011",
        createdAt: now,
      },
    ],
    importSources: [
      {
        id: "source",
        importKey: "source-key",
        type: "HTML",
        url: pageUrl,
        snapshot: { text: "Bolesławiec" },
        importedAt: now,
      },
    ],
    importTargetEvidence: [
      {
        id: "imported",
        objectId: "recruitment",
        target,
        targetImportKey: "inherited-key",
        field: "value",
        sourceId: "source",
        charStart: 0,
        charEnd: 11,
        rawValue: "Bolesławiec",
        normalizedValue: "0201011",
      },
    ],
  };
  migrateLegacySelectors(state);
  db.transaction(() => {
    for (const object of objects) {
      db.prepare(
        "INSERT INTO workspace_objects(object_id, object_type, values_json) VALUES (?, ?, ?)",
      ).run(object.id, object.type, JSON.stringify(object.values));
    }
    db.exec(`
      INSERT INTO geography_groups(id, object_id) VALUES (10, 'project'), (40, 'recruitment');
      INSERT INTO operators(id, object_id, name) VALUES (1, 'operator', 'Operator');
      INSERT INTO projects(id, object_id, name, status, geography_group_id)
        VALUES (2, 'project', 'Projekt', 'AKTYWNY', 10);
      INSERT INTO recruitments(id, object_id, project_id, operator_id, status, geography_group_id)
        VALUES (3, 'recruitment', 2, 1, 'OGLOSZONY', 40);
      INSERT INTO projects_operators(id, project_id, operator_id, operator_type) VALUES (15, 2, 1, 'GLOWNY');
      INSERT INTO recruitment_operators(id, recruitment_id, operator_id, operator_type) VALUES (16, 3, 1, 'GLOWNY');
      INSERT INTO field_evidence(evidence_id, object_id, field, target_kind, target_id,
        page_url, extraction_json, raw_value, value_at_capture_json, created_at)
        VALUES ('evidence', 'recruitment', 'value', 'geography', 'inherited',
          'https://example.test/area', '{"type":"text"}', 'Bolesławiec', '"0201011"', '${now}');
    `);
    writeSelectorTrees(db, state, null);
    db.prepare("INSERT INTO workspace_state VALUES (1, ?, ?, ?)").run(
      state.revision,
      JSON.stringify(state),
      now,
    );
    for (const [index, row] of geography.entries()) {
      const table = identities.find(([type]) => type === row.type)[5];
      db.prepare(`INSERT OR IGNORE INTO ${table}(id, value) VALUES (7, ?)`).run(
        row.value,
      );
      db.prepare(
        `INSERT INTO geographies VALUES (?, ?, ?, ?, ?, ?, 7, ?, ?)`,
      ).run(
        index + 11,
        row.id,
        row.objectId,
        row.objectId === "project" ? 10 : 40,
        row.type,
        row.role,
        row.value,
        row.operatorId,
      );
    }
    if (rollback)
      db.exec(`
      CREATE TRIGGER reject_state_write BEFORE UPDATE ON workspace_state
      BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;
    `);
  })();
  return { db, path, state };
}

async function migrate(path, mode, { explicit = false } = {}) {
  const options = {
    env: { ...process.env, BURBOT_DB_PATH: explicit ? path + ".wrong" : path },
  };
  const args = [
    "scripts/migrate-geography-teryt.mjs",
    mode,
    ...(explicit ? ["--db", path] : []),
  ];
  try {
    const { stdout } = await execute(process.execPath, args, options);
    return { exit: 0, report: JSON.parse(stdout) };
  } catch (error) {
    if (!error.stdout) throw error;
    return { exit: error.code, report: JSON.parse(error.stdout) };
  }
}

function workspace(db) {
  return JSON.parse(
    db.prepare("SELECT state_json FROM workspace_state").get().state_json,
  );
}

function snapshot(db, tables) {
  return Object.fromEntries(
    tables.map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]),
  );
}

async function startService(t, path) {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["scripts/db-server.mjs"], {
    env: {
      ...process.env,
      BURBOT_DB_PORT: String(port),
      BURBOT_DB_HOST: "127.0.0.1",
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
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`SQLite startup timeout. ${stderr}`)),
      15000,
    );
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(stderr));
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

test("dry run, WAL backup, atomic migration, and commit and restart preserve geography references", async (t) => {
  const { db, path, state } = await legacyDatabase(t);
  const tables = [
    "workspace_objects",
    "geography_groups",
    "projects",
    "recruitments",
    "projects_operators",
    "recruitment_operators",
    "selectors",
    "selector_versions",
    "field_evidence",
  ];
  const before = snapshot(db, tables);
  const oldRows = db.prepare("SELECT * FROM geographies ORDER BY id").all();
  const originalFile = await readFile(path);
  const originalWal = await readFile(`${path}-wal`);
  const dry = await migrate(path, "--dry-run", { explicit: true });
  assert.equal(dry.exit, 0);
  assert.equal(dry.report.status, "dry-run");
  assert.equal(dry.report.recordsToMigrate, 8);
  assert.equal(dry.report.backupPath, null);
  assert.equal(dry.report.revisionAfter, 34);
  assert.deepEqual(await readFile(path), originalFile);
  assert.deepEqual(await readFile(`${path}-wal`), originalWal);

  const applied = await migrate(path, "--apply");
  assert.equal(applied.exit, 0, JSON.stringify(applied.report));
  assert.equal(applied.report.status, "applied");
  assert.equal(applied.report.recordsMigrated, 8);
  assert.equal(applied.report.revisionAfter, 35);
  assert.equal(applied.report.duplicateIdentities.length, 1);
  assert.equal(applied.report.preservedRelationships.selectorRules, 1);
  assert.equal(applied.report.preservedRelationships.importedEvidence, 1);
  assert.deepEqual(snapshot(db, tables), before);
  const backup = new Database(applied.report.backupPath, { readonly: true });
  assert.deepEqual(
    workspace(backup),
    state,
    "the backup must include uncheckpointed WAL commits",
  );
  assert.equal(backup.pragma("user_version", { simple: true }), 17);
  backup.close();

  const migrated = workspace(db);
  assert.deepEqual(
    { ...migrated, revision: 34, geographies: state.geographies },
    state,
  );
  assert.equal(
    BurbotCore.ruleValue(
      migrated,
      state.objects[2],
      state.rules[0],
      "Bolesławiec",
    ),
    "Bolesławiec",
  );
  for (const [index, row] of migrated.geographies.entries()) {
    const { value, ...old } = state.geographies[index];
    assert.deepEqual(row, {
      ...old,
      ...convertGeographyInput({ type: old.type, value }),
    });
    assert.ok(!Object.hasOwn(row, "value"));
  }
  const stored = db.prepare("SELECT * FROM geographies ORDER BY id").all();
  assert.deepEqual(
    stored.map(({ id, geography_group_id, geography_object_id }) => [
      id,
      geography_group_id,
      geography_object_id,
    ]),
    oldRows.map(({ id, geography_group_id, geography_object_id }) => [
      id,
      geography_group_id,
      geography_object_id,
    ]),
  );
  assert.equal(
    stored.find((row) => row.legacy_id === "geo-3").teryt_code,
    "0201011",
  );
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  db.close();

  const repeated = await migrate(path, "--apply");
  assert.equal(repeated.report.status, "already-applied");
  assert.equal(repeated.report.alreadyCanonical, 8);
  assert.equal(repeated.report.revisionAfter, 35);
  assert.equal(repeated.report.backupPath, null);

  let service = await startService(t, path);
  const fetchState = () =>
    fetch(`${service.url}/state`).then((response) => response.json());
  const write = (method, endpoint, body, headers = {}) =>
    fetch(`${service.url}${endpoint}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  assert.deepEqual(await fetchState(), migrated);
  // A stale IndexedDB draft still presents its original committed revision.
  assert.equal(
    (
      await write("POST", "/state/commit", {
        state: { ...state, revision: 35 },
        expectedRevision: 34,
      })
    ).status,
    409,
  );
  assert.equal(
    (await write("PUT", "/state", { ...state, revision: 36 })).status,
    409,
  );
  assert.equal(
    (
      await write(
        "PUT",
        "/state",
        { ...state, revision: 36 },
        { "If-Match": '"34"' },
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await write(
        "PUT",
        "/state",
        { ...state, revision: 36 },
        { "If-Match": '"35"' },
      )
    ).status,
    422,
  );
  assert.deepEqual(await fetchState(), migrated);

  const committed = structuredClone(migrated);
  committed.revision++;
  committed.geographies.push({
    ...convertGeographyInput({ type: "GMINA", value: "0201022" }),
    id: "separate-rural-municipality",
    objectId: "project",
    operatorId: "operator",
    role: "OBEJMUJE",
  });
  const commit = await write("POST", "/state/commit", {
    state: committed,
    expectedRevision: 35,
  });
  assert.equal(commit.status, 200, await commit.text());
  await service.stop();
  service = await startService(t, path);
  assert.deepEqual(await fetchState(), committed);
});

test("unresolved and invalid legacy geography blocks migration without changing SQLite", async (t) => {
  const { db, path, state } = await legacyDatabase(t, { invalid: true });
  const { exit, report } = await migrate(path, "--apply");
  assert.equal(exit, 1);
  assert.equal(report.status, "blocked");
  assert.ok(report.ambiguousMappings.some((issue) => issue.id === "geo-2"));
  assert.ok(report.invalidCodes.some((issue) => issue.id === "geo-4"));
  assert.equal(report.recordsMigrated, 0);
  assert.equal(report.revisionAfter, 34);
  assert.deepEqual(workspace(db), state);
  assert.equal(db.pragma("user_version", { simple: true }), 17);
});

test("an error after rebuilding geography rolls back both the schema and the Workspace", async (t) => {
  const { db, path, state } = await legacyDatabase(t, { rollback: true });
  const before = snapshot(db, [
    "geography_groups",
    "geographies",
    "gmina_objects",
  ]);
  const { exit, report } = await migrate(path, "--apply");
  assert.equal(exit, 1);
  assert.equal(report.status, "failed");
  assert.match(report.issues[0].message, /fixture write failure/);
  assert.ok(report.backupPath);
  assert.deepEqual(workspace(db), state);
  assert.deepEqual(snapshot(db, Object.keys(before)), before);
  assert.equal(db.pragma("user_version", { simple: true }), 17);
});

test("backend approval emits canonical geography and remaps durable evidence fields", () => {
  const object = {
    id: "project",
    type: "project",
    values: { name: "Projekt" },
  };
  const geo = {
    ...convertGeographyInput({ type: "GMINA", value: "0201011" }),
    id: "geo",
    objectId: object.id,
    role: "OBEJMUJE",
  };
  const fields = ["name", "terytCode", "nutsCode"].map((key) => ({
    localKey: key,
    persistentKey: key,
    definition: { type: "text" },
  }));
  const registry = {
    aliases: {},
    entities: [{ localType: "geography", fields }],
    permissions: {},
  };
  const base = { objects: [object], geographies: [] };
  const next = { ...base, geographies: [geo] };
  const record = localRecords(next).find(
    ({ identity }) => identity.target?.kind === "geography",
  );
  assert.equal(fieldFor(registry, record.identity, "value"), fields[0]);
  assert.ok(!Object.hasOwn(record.values, "value"));
  assert.equal(record.label, "Bolesławiec");
  const [change] = approvedChanges(base, next, registry);
  assert.equal(change.identity.target.id, "geo");
  assert.equal(usesLegacyGeographyValue([change]), false);
  assert.equal(
    usesLegacyGeographyValue([
      {
        identity: change.identity,
        fields: [{ persistentKey: "value" }],
      },
    ]),
    true,
  );
  assert.equal(
    usesLegacyGeographyValue([
      {
        identity: {
          ...change.identity,
          target: { kind: "operator_contact", id: "phone" },
        },
        fields: [{ persistentKey: "value" }],
      },
    ]),
    false,
  );
  assert.deepEqual(
    change.fields.map(({ localKey, value }) => [localKey, value]),
    [
      ["name", "Bolesławiec"],
      ["terytCode", "0201011"],
    ],
  );
});

test("portable geography round-trips under official identity and operator scope", async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { importDocumentIntoState } from "./src/shared/import/format.ts";
        export { buildRoundImportPackagePlan } from "./src/shared/export/roundImportZip.ts";
      `,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  const { importDocumentIntoState, buildRoundImportPackagePlan } = await import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );
  const target = { $ref: "operator-key" };
  const legacyRows = identities.map(([type, value], index) => ({
    key: `area-${index}`,
    type,
    value,
    operator: target,
    role: type === "PODREGION" ? "WYKLUCZA" : "OBEJMUJE",
  }));
  legacyRows[3].evidence = {
    value: [
      {
        source: "area-page",
        char_start: 0,
        char_end: 11,
        raw_value: "Bolesławiec",
        normalized_value: "0201011",
      },
    ],
  };
  const ruralRow = {
    key: "area-rural",
    operator: target,
    role: "WYKLUCZA",
    type: "GMINA",
    name: "Bolesławiec",
    terytCode: "0201022",
  };
  const input = {
    version: 1,
    offset_unit: "unicode_codepoint",
    sources: [
      {
        key: "area-page",
        type: "HTML",
        url: "https://example.test/area",
        snapshot: { text: "Bolesławiec" },
      },
    ],
    objects: [
      { key: "operator-key", type: "operator", data: { name: "Operator" } },
      { key: "project-key", type: "project", data: { name: "Projekt" } },
      {
        key: "recruitment-key",
        type: "recruitment",
        data: {
          external_number: "7/2026",
          project_id: { $ref: "project-key" },
        },
        operators: [{ key: "main", operator: target, operator_type: "GLOWNY" }],
        geography: [...legacyRows, ruralRow],
      },
    ],
  };
  const load = (document) => {
    let count = 0;
    return importDocumentIntoState(
      BurbotCore.empty(),
      document,
      0,
      () => `row-${++count}`,
      now,
    );
  };
  const state = load(input);
  const portable = createPortableExport({ state });
  const recruitment = portable.objects.find(
    (object) => object.type === "recruitment",
  );
  const expected = [
    ...legacyRows.map(({ value, ...row }) => ({
      ...row,
      ...convertGeographyInput({ type: row.type, value }),
    })),
    ruralRow,
  ];
  assert.deepEqual(recruitment.geography, expected);
  assert.ok(recruitment.geography.every((row) => !Object.hasOwn(row, "value")));
  const reloaded = load(portable);
  assert.deepEqual(createPortableExport({ state: reloaded }), portable);
  assert.equal(reloaded.importTargetEvidence[0].rawValue, "Bolesławiec");

  const round = buildRoundImportPackagePlan(
    state,
    state.objects.find((row) => row.type === "recruitment"),
  );
  assert.deepEqual(round.manifest.workspace.conditions.includedTerytCodes, [
    "02",
    "0201",
    "0201011",
    "1863",
  ]);
  assert.deepEqual(round.manifest.workspace.conditions.excludedTerytCodes, [
    "0201022",
  ]);
  assert.ok(
    round.warnings.some((warning) => warning.includes("2 wpisów geografii")),
  );

  const duplicate = structuredClone(input);
  duplicate.objects[2].geography.push({ ...legacyRows[3], key: "duplicate" });
  assert.throws(
    () => load(duplicate),
    /duplicates another geography condition/,
  );
  const invalid = structuredClone(input);
  invalid.objects[2].geography.at(-1).terytCode = "201022";
  assert.throws(() => load(invalid), /Invalid TERC code/);
});
