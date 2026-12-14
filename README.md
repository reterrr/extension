
## View → Commit → SQLite workflow

The sidepanel has three separate workflow surfaces:

- **View** — the working set. Build it from the existing search syntax (including regex, wildcards and geography filters) or add/remove individual objects with `+` / `−`. Edits and approved imports live here first.
- **Commit** — an explicit object-level staging area. Only objects added from View are written by `Commit to SQLite`. Objects can be removed from Commit without losing their View changes, or discarded individually back to the SQLite/base version.
- **Import** — a review queue for portable JSON. Imported objects can be rejected, restored, or applied to View. Approval never sends an object directly to Commit.

The data flow is:

```text
Import -> View -> Commit -> SQLite
```

Partial commits are supported. After committing selected objects, their View copies are rebased to the new SQLite revision while unrelated View edits stay pending. A partial commit is rejected if it would create a dangling object reference (for example, committing a new recruitment while its new project remains only in View).

# Burbot Firefox Extension

Firefox 140+ WebExtension using React for extension pages and TypeScript for browser runtime code.

## Architecture

Web selector definitions, migration, versioning and the tree editor are described in [Unified selectors](docs/unified-selectors.md).

```text
extension/
├── src/
│   ├── background/
│   │   └── index.ts
│   ├── content/
│   │   ├── index.ts
│   │   ├── picker.ts
│   │   └── extraction-runner.ts
│   ├── sidepanel/
│   │   ├── App.tsx
│   │   ├── importUi.ts
│   │   ├── main.tsx
│   │   ├── pickerRpc.ts
│   │   ├── styles.css
│   │   └── workspace.js
│   ├── popup/
│   │   ├── App.tsx
│   │   └── main.tsx
│   ├── options/
│   │   ├── App.tsx
│   │   └── main.tsx
│   └── shared/
│       ├── api/
│       │   └── contracts/
│       ├── extraction/
│       ├── import/
│       │   ├── evidence.ts
│       │   └── format.ts
│       ├── types/
│       ├── messaging/
│       └── domain/
├── public/
├── scripts/
│   └── build.mjs
├── manifest.json
├── package.json
└── tsconfig.json
```

### React + TypeScript

- `src/sidepanel` — main Burbot extraction workspace.
- `src/popup` — toolbar popup.
- `src/options` — extension options/status page.

### Plain TypeScript

- `src/background/index.ts` — context menus, persistence coordination, focus and extension events.
- `src/content/index.ts` — page-side extraction bundle injected on demand.
- `src/content/picker.ts` — selector generation, capture candidates and typed picker transport.
- `src/content/extraction-runner.ts` — execution of durable extraction rules.

### Extraction contracts

Picker candidates and durable extraction rules are deliberately separate:

```text
page element
  -> ExtractionCandidate
  -> user selects one option
  -> ExtractionRule
  -> RUN
  -> ExtractionRuleRunResult
```

- `src/shared/types/picker.ts` contains UI-only candidate types, including the captured `raw` sample.
- `src/shared/types/extraction.ts` contains discriminated extraction strategies and durable/executable rule types. Durable rules do not contain `raw`.
- `src/shared/extraction/rules.ts` converts a candidate and selected option into a durable rule or the current local captured-input format.
- `src/shared/messaging/picker.ts` defines the page/side-panel request, response and event protocol.
- `src/shared/api/contracts/extraction.ts` contains transport shapes for a future backend extraction-run endpoint. They are not wired to HTTP yet.

The extraction discriminator remains `type` (`text`, `attribute`, `selection`, `pageUrl`), selectors remain separate from extraction instructions, and selection rules retain `exact`/`prefix`/`suffix` quote semantics.

### Shared

- `src/shared/api` — storage/browser API helpers and future transport contracts.
- `src/shared/types` — application and extraction contracts.
- `src/shared/messaging` — typed extension messaging helpers.
- `src/shared/import` — portable import validation and imported-evidence lifecycle.
- `src/shared/domain` — existing domain engine kept as a compatibility module during the migration.

`src/sidepanel/workspace.js` remains the legacy DOM-oriented workspace during the migration, but its extraction boundary now goes through typed rule helpers and the typed picker RPC client. This avoids rewriting the workspace UI just to introduce transport types.

## AI Import and Portable JSON

The side panel accepts **AI Import v1** and **Portable Import v1** through **Import JSON**. For AI output, use `"format": "burbot-ai-import"`, `"version": 1` and the business objects. Attach a URL and any exact quote to the relevant field. Burbot checks the quote against a saved snapshot or a matching open Firefox tab and computes Unicode offsets. URL-only citations and quotes that could not be verified stay visible in Import Review and survive Commit and export. A verified HTML copy can be used to create an inactive selector draft after approval into View.

Import Review compares each import with the current View. If a local edit would be overwritten, the comparison shows the saved SQLite value, the current View value, and the proposed value. It includes nested rows and shows source changes separately from business values.

**Akceptuj wszystkie** opens a summary for the pending objects. A confirmed batch stages them in dependency order in View. Resolve any listed conflicts and refresh the comparison to retry. Use **Zapis zmian** when you are ready to commit to SQLite.

- [AI Import v1 example](examples/ai-import-v1.example.json)
- [AI analysis prompt](import/import.md)
- [Portable Import v1 example](examples/portable-import-v1.example.json)
- [Import contracts and source support](docs/portable-import-v1.md)

### Portable Import v1 ranges

Character ranges are zero-based, end-exclusive and measured in Unicode code points:

```text
[char_start, char_end)
```

Every range is validated against the exact canonical `snapshot.text`. For example:

```json
{
  "version": 1,
  "offset_unit": "unicode_codepoint",
  "sources": [
    {
      "key": "project-page",
      "type": "HTML",
      "url": "https://example.test/project",
      "snapshot": {
        "captured_at": "2026-09-16T08:00:00Z",
        "content_hash": "sha256:optional",
        "parser_version": "burbot-text-v1",
        "text": "Program Generator Kompetencji 3.0 jest realizowany."
      }
    }
  ],
  "objects": [
    {
      "key": "project-1",
      "type": "project",
      "data": {
        "name": "Generator Kompetencji 3.0",
        "type": "B2B",
        "status": "AKTYWNY"
      },
      "evidence": {
        "name": [
          {
            "source": "project-page",
            "char_start": 8,
            "char_end": 33,
            "raw_value": "Generator Kompetencji 3.0"
          }
        ]
      }
    }
  ]
}
```

References between objects use portable import keys instead of database/storage IDs:

```json
{
  "project_id": { "$ref": "project-1" }
}
```

Projects and recruitments can have multiple operators through `objects[].operators[]`. Geography for both Projects and Recruitments is scoped to an assigned operator through `geography[].operator`:

```json
{
  "operators": [
    {
      "key": "main-operator",
      "operator": { "$ref": "operator-1" },
      "operator_type": "GLOWNY"
    },
    {
      "key": "additional-operator",
      "operator": { "$ref": "operator-2" },
      "operator_type": "DODATKOWY"
    }
  ],
  "geography": [
    {
      "key": "operator-1-lubuskie",
      "type": "WOJEWODZTWO",
      "role": "OBEJMUJE",
      "name": "lubuskie",
      "terytCode": "08",
      "operator": { "$ref": "operator-1" }
    }
  ]
}
```

Import validates the business structure before opening Import Review. Review approval stages values in View for Commit to SQLite. If a field's value changes, its prior evidence is cleared. Reimport of an unchanged value retains existing verified evidence and merges independent citations.

**Eksportuj zestaw** and **Eksportuj wszystkie dane JSON** produce Portable v1 (`burbot-portable-*.json`). Export includes stable keys, local `$ref` dependencies, files and metadata, operators, geography, financing, contacts, source snapshots, verified text evidence and unresolved source references. Each object appears once. `objects[].source_url` preserves its source page independently of evidence. Reimporting an unchanged export uses the existing review and approval workflow and matches existing objects and rows by stable key.

Older `burbot-ai-view` and workspace-state JSON files remain readable through a compatibility conversion. This transfers business data, not executable extraction rules or UI/draft state. System timestamps are assigned on commit. Files are represented by URL and any captured text; their binary bytes are not embedded.

## Operator XLSX import

A one-off/idempotent importer is available for the operator workbook with columns:

```text
operator_id | nazwa_operatora | NIP | strona_www | adres | email | telefon | uwagi
```

Start the local SQLite service first:

```bash
npm run db
```

Then import the workbook from another terminal:

```bash
npm run import:operators -- /path/to/operatorzy.xlsx
```

Validation without writing:

```bash
npm run import:operators -- /path/to/operatorzy.xlsx --dry-run
```

The importer merges operators into the current workspace state instead of replacing it. `operator_id` is used as the stable import key (and as the object ID for new operators), existing matching operators keep their internal IDs, all URLs from `strona_www` are preserved in `values.website`, and the first URL is used as `sourceUrl`. When present, `adres`, `email`, `telefon` and `uwagi` are also persisted as normal operator fields. The import updates `last_checked_at` and increments the workspace revision once.

## Geography data and SQLite migration

Geography uses official Polish names, TERC codes and NUTS 3 codes. To upgrade an existing SQLite workspace, follow the [backup and migration instructions](docs/geography-migration.md).

## Project + geography XLSX import

The BUR workbook can seed/update projects together with their complete project geography.

Prerequisite: import operators first so every `Projekty.operator_id` can be resolved:

```bash
npm run db
npm run import:operators -- /path/to/operatorzy.xlsx
```

Validate the project workbook without modifying SQLite:

```bash
npm run import:projects -- /path/to/bur_.xlsx --dry-run
```

Then import:

```bash
npm run import:projects -- /path/to/bur_.xlsx
```

The importer reads `Projekty`, `Geografia_Slownik` and `Geografia_Projekty`. It is idempotent by `projekt_id`: existing project objects keep their internal IDs, known project fields are refreshed from XLSX, and geography for every imported project is replaced by the exact current XLSX assignment.

Project mapping:

```text
projekt_id                  -> project importKey / object ID for new projects
nazwa_projektu              -> project.name
operator_id                 -> project.operator_id (resolved existing operator)
typ_odbiorcy                -> project.type
status_projektu             -> project.status
data_start                  -> project.start_date
data_koniec                 -> project.end_date
link_do_harmonogramu         -> project.announcements_site_url (Strona ogłoszeń)
strona_projektu               -> project.project_url
link_do_dokumentow            -> project.documents_url
link_prowadzi_do_dokumentow  -> project.documents_link_direct
uwagi                         -> project.notes
Uwaga                         -> project.schedule_note
uwagi_techniczne              -> project.technical_notes
import time                   -> project.last_checked_at
```

Workbooks use the same [TERC and NUTS catalog](src/shared/data/geography-catalog.json) as the Workspace picker. The link sheet sets the operator and the `include` or `exclude` role. Older sheets without those columns default to the project operator and `OBEJMUJE`.

## Recruitment + geography + financing XLSX import

After operators and projects are present in the local SQLite workspace, the same BUR workbook can import **all recruitments** together with their geography and financing data.

Recommended order:

```bash
npm run db
npm run import:operators -- /path/to/bur_.xlsx
npm run import:projects -- /path/to/bur_.xlsx
npm run import:recruitments -- /path/to/bur_.xlsx --dry-run
npm run import:recruitments -- /path/to/bur_.xlsx
```

The recruitment importer reads `Nabory`, `Geografia_Nabory`, `Geografia_Slownik`, `Projekty` and `Operatorzy`.

It is idempotent by `nabor_id`. For every imported recruitment it refreshes the source-owned fields and replaces only that recruitment's imported geography and financing variants. Existing extraction rules, file sources and document requirements are left intact.

Core mapping:

```text
nabor_id                         -> recruitment importKey / object ID for new records
nabor_nazwa                      -> external_number
nabor_nr                         -> source_number (+ sequence_number when numeric)
projekt_id                       -> project_id
operator_id                      -> operator_id
status                           -> OGLOSZONY / PLANOWANY / AKTYWNY / ZAWIESZONY / ZAMKNIETY / ANULOWANY
nabor_od / nabor_do              -> actual dates, or exact planned dates for PLANOWANY
link_nabor                       -> urlOgloszenia
link_dokumenty                   -> documents_url
kod_dzialania                    -> action_code
zrodlo_danych                    -> data_source_url (supports multiple URLs separated by ;)
uwaga                            -> notes
kwalifikujace_sie_podmioty       -> eligible_entities
warunki_pomocy_i_dofinansowania  -> funding_conditions
instrukcja_skladania_wniosku     -> application_instructions
link_prowadzi_do_konkretnego...  -> direct_recruitment_link
zasady_dofinansowania            -> funding_rules
data_weryfikacji_finansow        -> funding_verified_at
zrodlo_weryfikacji_finansow      -> funding_verification_url
```

`continuous` is set only when the source explicitly describes the recruitment as continuous (including `CIAGLY`/ `ciągły` in the source ID/name/notes/rules).

Funding variants support MICRO / SMALL / MEDIUM / LARGE / B2C / NGO / NON_PUBLIC_FINANCE_EMPLOYER / OTHER_EMPLOYER for both Projects and Recruitments. The two employer-specific groups represent respectively employers outside the public-finance sector and all remaining employers when a programme defines separate limits for them. The XLSX importer still derives its legacy B2B/B2C variants from the dedicated workbook columns; the additional groups can be added in Workspace or portable JSON.

Projects and Recruitments both support `eligible_entities`, `funding_conditions` and `application_instructions`. Project stores the common programme-level rules under **Warunki projektu**. A Recruitment can use **Dziedzicz warunki z projektu** to copy only missing values into **Warunki naboru**. The copy is an independent snapshot: recruitment-specific values are never overwritten and later Project edits do not silently change existing Recruitments.

Geography is normalized through the same canonical Burbot geography catalog as Projects. `include` becomes `OBEJMUJE`; `exclude` becomes `WYKLUCZA`.

## Excel export

The **Export Excel** action exports the committed SQLite state as a business workbook. The main sheets remain `Operatorzy`, `Projekty` and `Nabory`, but the export also includes normalized sheets for data that cannot be represented safely in one wide row:

- `Finansowanie` — every funding variant and every current funding field,
- `Dokumenty` — every dynamic document requirement, including no-template requirements and their fulfillment/source/signature fields,
- `Pliki` — all remote file sources attached to objects,
- `Pola_Obiektow` — normalized object field/value dump so no current object value is lost,
- the existing project/operator and geography relation sheets.

`Operatorzy` exports address, email, phone, website and notes. `Projekty` and `Nabory` include their qualifying-entity, funding-condition and application-instruction fields. `Nabory` also includes all current recruitment date/planning/status/source fields. The final `Nabory` column is `ostatnia_zmiana`, sourced from the recruitment object's `updatedAt` timestamp. `ostatnio_sprawdzono` remains a separate system timestamp.

## Documents and local file uploads

The **Dokumenty** section is one unified list. The user does not manage separate
"requirements" and "operator files" categories.

A document card can be:

- backed by a real operator file/template;
- **without an operator template** (`WITHOUT_OPERATOR_TEMPLATE`) — for example
  a BUR Service Card, invoice, payment confirmation, bank-account proof,
  KRS/CEIDG extract or a client-provided power of attorney;
- informational, where the attached operator file is only material to read.

Use **+ Dodaj bez wzoru** to create a document that has no operator file. A
physical file can be promoted to a document requirement with **+ Dodaj jako
wymaganie**; once it has a requirement it is rendered as the same single card,
not a second duplicate row.

Project → Recruitment inheritance also treats these as one document set:
**Dziedzicz dokumenty z projektu** copies both the physical attachments and the
no-template document cards as independent snapshots. Links from a copied
requirement to its operator template are remapped to the copied recruitment
file. Later Project changes do not mutate Recruitment copies.

Document cards support: name, purpose, requirement
(required/conditional/informational/unknown), condition, fulfillment mode,
delivery stage, responsibility, required evidence, official source URL/source
description and signature requirement.

The section accepts local files by drag and drop or by clicking the drop zone.
Supported types are `.doc`, `.docx`, `.pdf`, `.xlsx`, `.png`,
`.jpg`, `.jpeg`, `.zip`, `.rar`, `.7z`, `.tar`, `.gz` and
`.tgz`, up to 100 MB per file. Value extraction remains PDF-only.

Uploaded files are copied into the local SQLite database as BLOBs and exposed to
the extension through the local DB service. Burbot never stores the original
filesystem path, so moving or deleting the original file does not break the
attachment.

The **Eksport FundPilot** action is available only for a Recruitment and always
exports exactly one Recruitment at a time.

FundPilot does **not** accept the Burbot portable format or a custom FundPilot
JSON envelope. The downloaded ZIP follows the target system's strict
`RoundImportManifestV1` contract:

```text
Nabór - Projekt.zip
├── import.json
└── files/
    ├── regulamin.pdf
    ├── formularz.docx
    └── ...
```

`import.json` contains exactly the allowed top-level fields:
`format`, `name`, `files` and `workspace`. No extra `data`,
`complete_state`, `manifest`, database IDs, project/operator objects or
Burbot-only metadata are serialized.

Services are exported through `workspace.serviceCategories`. Their UUIDs are
manifest-local identifiers generated solely for this package; Burbot's database
service IDs are not exposed. Every funding variant that uses a service points to
the corresponding local UUID through `serviceCategoryId`, while both the
service definition and the funding-variant label contain the human-readable
service name.

Physical files use package-local IDs such as `FILE_001`. Document requirements
use package-local keys such as `DOC_001`; file/document relations are translated
to those local IDs. This keeps the ZIP internally referential while avoiding
database record identifiers.

The exporter enforces the target limits before download: up to 30 physical
files, up to 30 document requirements, up to 30 services and up to 30 funding
variants. Supported attachments are PDF, DOC, DOCX, XLSX, JPG, JPEG and PNG,
with 10 MiB per file, 1 MiB for `import.json`, and 100 MiB total unpacked
budget. If a Recruitment exceeds one of these FundPilot limits, export fails
with an explicit message instead of silently dropping data.

## Przegląd i zapis zmian

Edycje oraz zaakceptowane dane z importu pojawiają się automatycznie w **Zapisie zmian**.
Zaznaczone pola, pliki, warianty dofinansowania i pozycje geografii trafiają do bazy
po wybraniu **Zapisz wybrane**. Odznaczone propozycje zostają w szkicu do dalszej
pracy, również po zapisaniu pozostałych zmian i ponownym otwarciu panelu.
**Cofnij zmianę** przywraca zapisaną wartość, ale zachowuje porównanie i przycisk
**Przywróć propozycję**. Źródła potwierdzające są zapisywane razem z danym polem
lub pozycją. Powiązania z nowymi obiektami i operatorami muszą zostać zapisane
razem z danymi, które z nich korzystają.

W **Obiektach** przycisk **Znajdź / wybierz** otwiera duże okno wyszukiwania.
Checkboxy tworzą zestaw roboczy, a kliknięcie nazwy otwiera obiekt.
Operatora projektu lub naboru dodaje się bezpośrednio z listy wyników wyszukiwania.

| Skrót | Działanie |
| --- | --- |
| Ctrl / ⌘ K | Otwórz wyszukiwarkę obiektów |
| ↑ / ↓, Enter | Przejdź po wynikach i otwórz obiekt / dodaj operatora |
| Esc | Zamknij wyszukiwarkę |
| Alt 1 / 2 / 3 | Obiekty / Zapis zmian / Import |
| Ctrl / ⌘ Enter | Zapisz wartość w edytorze i przejdź do następnego pustego pola |
| Tab, Spacja | Przejdź do checkboxa i wybierz zmianę do zapisu |

## Development

Clone with the pinned Monitoring Agent submodule.

```bash
git clone --recurse-submodules https://github.com/reterrr/extension.git
cd extension
npm install
npm run typecheck
npm test
npm run build
npm run start
```

`npm run build` creates a loadable extension in `dist/`.
Run `git submodule update --init --recursive` after switching revisions in an
existing checkout. Change monitoring capture, archiving and SelectorTree
execution in the shared repository, then update the submodule commit in this
repository and Burbot. [Burbot Monitoring Agent](https://github.com/reterrr/burbot-monitoring-agent)

To check workspace interactions and responsive layout in a browser:

```bash
npx playwright install chromium
npm run test:ui
```

This test uses the built sidepanel with a deterministic WebExtension API fixture.
It checks editing and validation, object search, operator assignment, keyboard
navigation, partial saves with the real review engine, undo, and layouts from
320 to 1440 px. `tests/change-review-contracts.test.mjs` additionally verifies
rebase, persisted decisions, provenance, stale decisions and reference dependencies. It does not write to SQLite or replace
testing the installed extension in Firefox. Set `BURBOT_CHROMIUM` to use an
existing Chromium executable, and `BURBOT_UI_SCREENSHOTS` to save screenshots.

Run the AI Import resolver, review and SQLite round-trip tests with `npm run test:ai-import`. For HTML highlighting and PDF capture in Firefox, run `npx playwright install firefox` and `npm run test:ai-import:ui`.

For manual loading:

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on**.
3. Select `dist/manifest.json`.

For a rebuild-on-change loop:

```bash
npm run dev
```

Then reload the temporary extension in Firefox after a rebuild.

## Build output

The build uses esbuild so background/content scripts are emitted as self-contained classic scripts suitable for Firefox `browser.scripting.executeScript`, while React/ReactDOM are bundled into the UI pages.

Generated files include:

```text
dist/
├── background.js
├── content.js
├── core.js
├── picker.js
├── sidepanel.js
├── sidepanel.html
├── sidepanel.css
├── popup.js
├── popup.html
├── options.js
├── options.html
├── ui.css
├── icon.svg
└── manifest.json
```

`core.js` and `picker.js` remain compatibility build artifacts because the existing workspace still injects them together when connecting to a page. New runtime code can use the single `content.js` bundle.

## Automatic Monitoring and Snapshot Viewer

Docker Headless Firefox executes scheduled checks with a backend-issued
`monitoring.jobs` token. The desktop extension shows this deployment in
**Automatic Monitoring**. Its interactive workspace, Backend Sync and
Continuous Sync have independent settings.
[Automatic Source Monitoring](https://github.com/reterrr/burbot/blob/main/docs/monitoring.md)

Register a desktop viewer through the operator's `POST /monitoring/agents/register`
endpoint. Give it `capabilities: ["snapshot.open"]` and the approved Source IDs.
Copy the returned token to **Snapshot Viewer** in Firefox Options, enter the
backend origin and enable it. The viewer connects with its own token. Credentials
saved by older monitoring builds are left in their original settings and the
viewer starts disabled until configured.

Use **Open snapshot** in Studio. Firefox verifies the stored evidence, legacy
visual archive or full archive and opens it as an ordinary HTML document at an
isolated `blob:null` URL. The page blocks site scripts, form submission and
external requests. You can inspect the archived DOM with Firefox DevTools.
Studio retains the pinned SelectorTree and recorded diagnostics. Firefox stores
the relevant selector IDs in extension-owned tab metadata.

Full archives replay the captured CSS, images and fonts and retain diagnostics
for missing or truncated resources. Video streams, canvas pixels, closed shadow
roots and interactive state can differ from the live page. Use **Open snapshot**
again after closing Firefox or reloading an expired blob URL.

Disabling **Snapshot Viewer** stops its polling and preserves delivery receipts.
The backend expires viewer presence after 45 seconds. Firefox reports invalid
or revoked tokens and credentials missing the `snapshot.open` capability.
[Snapshot Viewer setup](https://github.com/reterrr/burbot/blob/main/docs/snapshot-bridge.md)

Build the extension with `npm run build`. For the native browser regression,
install Playwright Firefox with `npx playwright install firefox` and run
`npm run test:snapshot-bridge`. The backend guide has the command and
authentication contracts. [Snapshot bridge](https://github.com/reterrr/burbot/blob/main/docs/snapshot-bridge.md)

```sh
npm install --no-package-lock
npm start
```

```sh
npm run test:monitoring
npm run lint
```

## Backend synchronization

Start the SQLite service and open **Backend synchronization** in Options. Use
the displayed workspace UUID to provision a workspace token on the Burbot
backend, then enter the backend origin and token and refresh the schema.
SQLite keeps the namespace, registry, bindings and queued operations. The
workspace token stays in Firefox local extension storage.

Restart the updated SQLite service and enable **Continuous Backend Sync** after
refreshing the schema. Each approved
Commit writes changed records to the existing SQLite outbox in the same
transaction as the business data. Firefox wakes the coordinator after Commit,
at startup and when retry work is due. The worker checks the workspace identity,
parent and reference bindings before it prepares a canonical write. Stored
requests retain their operation UUID and expected field heads across restarts.

The worker can create identities for new local records using the workspace
grant. Existing unbound records, imported identities and ambiguous legacy
records can be reconciled through **Preview bindings** and the explicit bind
or create actions. **Compare selected values** reviews a write against current
server heads. Conflicts require review and leave other records eligible.

Pausing keeps capturing approved changes in SQLite and stops automatic sends.
**Sync now** runs eligible work on demand. **Retry failed** rechecks blocked
dependencies and authorization. Sources still require their own authorized
bindings. The selector and capture controls use a selected Source and its
registered Snapshot.

Use **Bulk Source & Selector Synchronization** to scan the committed workspace,
preview Source registrations and selector bindings, and choose ambiguous URLs.
Select the Sources and selectors to synchronize and confirm publication of any
reviewed versions. **Retry failed** resumes the approved operation after a
restart. **Export report** downloads each item's outcome and the pending evidence
count. The backend administrator sets Source registration permissions separately
from business object permissions.

SQLite upgrades to schema version 18 on service startup and keeps existing
operations, bindings and evidence. An interrupted lease can take up to 90 seconds
to expire. Each automatic server write covers one business record so conflicts
stay local to that record. The schema manifest is generated with
`npm run --silent export:schema`.

[Backend bootstrap and enrollment](https://github.com/reterrr/burbot/blob/main/docs/extension-sync.md)

### Read-only migration audit

Run the backend's [reconciliation CLI](https://github.com/reterrr/burbot/blob/main/docs/reconciliation.md)
on a consistent standalone backup of the committed SQLite workspace. Keep
Firefox closed if you need to isolate the audit from automatic sends. Avoid
starting the SQLite service just to inspect a file, as startup can upgrade it.
With the backend environment configured, run this from its checkout.

```sh
python -m extension_sync.reconcile --sqlite /path/to/backup.sqlite --output ./migration-audit
```

The audit uses PostgreSQL workspace bindings even when the SQLite cache is
empty. Firefox still checks local dependency bindings before preparing a new
request. A paused queue can keep growing after Commit. A zero attempt count
cannot establish whether an operation was ever claimed. Check claim gates,
predecessors, leases, Source grants and receipt results before any action.
Keep the profile token private. Sync now, Retry failed and schema refresh all
change state and are outside the audit.

### Synchronization tests

```sh
node --test tests/backend-sync-contracts.test.mjs
```

Set `BURBOT_TEST_SYNC_ORIGIN` and `BURBOT_TEST_SYNC_TOKEN` for a disposable
backend workspace to run the PostgreSQL-dependent contract case. With the same
environment and Playwright Firefox installed, build the extension and run
`node --test tests/continuous-backend-sync.browser.test.mjs`. The browser test
starts a temporary SQLite service on port 8765.
