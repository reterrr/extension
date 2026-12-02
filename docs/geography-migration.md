# Geography migration

Geography uses `type`, `name`, and `terytCode`. TERC codes are strings of two digits for a voivodeship, four for a powiat or a city with powiat rights, and seven for a gmina. The seventh digit distinguishes urban, rural, and urban-rural gminas. A subregion has `terytCode: null` and a NUTS 3 `nutsCode`. Poland has `name: "Polska"` and `terytCode: null`. The geography type determines which identifier applies.

## Migrate a local database

1. Save or export any open View you need to keep. Close the extension and stop the SQLite DB service and the Excel export service. A View that started before the migration keeps its original revision and will encounter a commit conflict if opened afterward. Export that View, close it, and review its changes in a fresh View after the migration.
2. Run the following commands from the repository root with its Node dependencies installed. The default path is `./data/burbot.sqlite`. `BURBOT_DB_PATH` sets the default and `--db` takes precedence. The script accepts schema 17 and checks already migrated schema 18 databases. For an older schema, first open it with the previous release to bring it to schema 17, then stop that service.

   ```sh
   node scripts/migrate-geography-teryt.mjs --db ./data/burbot.sqlite --dry-run > geography-dry-run.json
   ```

3. Check `issues` and `duplicateIdentities` in the report. Resolve ambiguous or invalid records using official codes before applying. Duplicate conditions with distinct existing row IDs are reported and retained so their evidence stays attached. Conflicting dictionary rows block the migration.
4. The apply command creates and verifies a SQLite online backup using the SQLite backup API. The backup includes committed WAL data. The report gives its path in `backupPath`. To keep an additional copy, use the SQLite CLI with a fresh destination before applying.

   ```sh
   sqlite3 ./data/burbot.sqlite ".backup './data/burbot.before-geography.sqlite'"
   node scripts/migrate-geography-teryt.mjs --db ./data/burbot.sqlite --apply > geography-migration.json
   ```

5. Check for `applied` or `already-applied`, then run `npm run db` and reload the extension. A successful migration advances the workspace revision once when a workspace exists. Running the command again verifies the migrated schema and reports the same revision. A failed migration exits nonzero and leaves the original workspace revision intact. Keep the backup until you have verified your data. To restore it, stop both services, move the database and any `-wal` and `-shm` files to a separate location, then copy the reported backup to the original database path. Open a schema 17 backup with the previous release or rerun the migration before starting schema 18.

The migration updates both the serialized workspace and the materialized geography. Existing assignment, dictionary, and group IDs remain valid. Operator links, import keys, and independent inheritance snapshots are preserved. Selector and evidence targets keep their geography IDs and the durable evidence field key `value`. Raw captures, extraction transforms, and source snapshots are retained. The selector checks new text against the selected unit and its administrative context. Source pages can identify a place by name.

The JSON report includes original and final revisions, converted and already canonical row counts, resolution problems, duplicate conditions, and preserved relationships. Country records with an intentional null TERC code have a separate count. Full-state API updates for an existing workspace require the current revision in `If-Match: "<revision>"` and the next revision in the body. Reviewed commits use `expectedRevision`.

## Catalog provenance and regeneration

The catalog uses the Statistics Poland TERC Urzędowy CSV with effective date **2026-01-01** and Eurostat NUTS 2024 labels effective **2024-01-01**. The generated JSON records source dates and SHA-256 hashes. The coverage audit matched all **2,949** entries in the previous enums, including the national entity, and found zero unresolved entries. [GUS TERC downloads](https://eteryt.stat.gov.pl/eTeryt/rejestr_teryt/udostepnianie_danych/baza_teryt/uzytkownicy_indywidualni/pobieranie/pliki_pelne.aspx) · [GUS NUTS classification](https://stat.gov.pl/en/regional-statistics/classification-of-territorial-units/classification-of-territorial-units-for-statistics-nuts/the-nuts-classification-in-poland) · [Catalog audit](geography-catalog-audit.json)

Download and extract `TERC Urzędowy` in CSV format from the GUS full files page. For this release, the pinned archive below contains the same GUS CSV. The archive is dated July 17, 2026. Every CSV record has the January 1 effective date. Get the NUTS labels for levels 2 and 3 from Eurostat GISCO. [Pinned public-sector archive](https://github.com/KGPSP/SGR-ANALIZA/tree/8a4c8a0a7fa505eef5906d448f51b00078fe7fd3/materialy_referencyjne/teryt-referencyjny-2026-07-17/archiwa) · [Eurostat GISCO NUTS downloads](https://gisco-services.ec.europa.eu/distribution/v2/nuts/)

```sh
mkdir -p /tmp/burbot-geography-sources
curl --fail --location --output /tmp/burbot-geography-sources/terc.zip \
  https://raw.githubusercontent.com/KGPSP/SGR-ANALIZA/8a4c8a0a7fa505eef5906d448f51b00078fe7fd3/materialy_referencyjne/teryt-referencyjny-2026-07-17/archiwa/TERC_Urzedowy_2026-07-17.zip
unzip -p /tmp/burbot-geography-sources/terc.zip 'TERC_Urzedowy_*.csv' > /tmp/burbot-geography-sources/terc.csv
for level in 2 3; do
  curl --fail --location --output "/tmp/burbot-geography-sources/nuts-${level}.geojson" \
    "https://gisco-services.ec.europa.eu/distribution/v2/nuts/geojson/NUTS_LB_2024_4326_LEVL_${level}.geojson"
done
git show bf51f452463f9a2406cc35e59be0b087874b1a8d:src/shared/types/geography.ts > /tmp/burbot-geography-sources/legacy.ts
python3 scripts/generate-geography-catalog.py \
  --terc /tmp/burbot-geography-sources/terc.csv \
  --nuts2 /tmp/burbot-geography-sources/nuts-2.geojson \
  --nuts3 /tmp/burbot-geography-sources/nuts-3.geojson \
  --legacy /tmp/burbot-geography-sources/legacy.ts \
  --report docs/geography-catalog-audit.json
```

The migration uses the bundled catalog and works offline. A different effective date can change names, classifications, or codes. Review the audit before changing the bundled snapshot.

## Import, export, and backend sync

Portable JSON keeps envelope version 1. The importer accepts the old geography `value` through a compatibility converter and the exporter emits `name`, `terytCode`, and `nutsCode` for subregions. Older extension versions require a legacy file for geography. `evidence.value` is the established evidence target for the selected area. [Portable import contract](../import/import.md)

Excel uses text columns `teryt_code` and `nuts_code` in `Geografia_Slownik`. Imported older workbooks resolve by name and hierarchy and reject ambiguous matches. Geography link sheets preserve the operator and role. Round ZIP manifest v1 accepts TERC fields, so its export report counts country and NUTS entries that the manifest cannot represent. The FundPilot export keeps those entries in structured form.

Generate the updated backend geography schema with `npm run export:schema` before syncing canonical geography fields to a deployed backend. Geography binding identities still use the same local assignment IDs, and a selector for `value` resolves to the registered `name` field when present.

Pending backend writes to the retired geography `value` field are marked `GEOGRAPHY_SCHEMA_CHANGED` when synchronization processes them. The original request stays available in sync history for review. Review the current names and codes against the updated backend schema before approving a replacement write.
