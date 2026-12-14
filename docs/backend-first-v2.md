# Backend-first v2 (foundation only)

The new read adapter is `src/shared/backend-v2/repository.ts`. It uses
the existing authenticated Burbot API, not SQLite business rows or the
legacy Continuous Sync queue.

**The legacy Import → View → Commit UI remains the default.** Do not use
the current sidepanel to create backend-first canonical records yet:
direct commits, durable v2 outbox and the new UI are the next milestone.

## Separate local database and Firefox profile

1. Preserve the legacy Git tag **and** independent backups of SQLite,
   PostgreSQL and MinIO; a tag only protects code.
2. Start a separate Firefox profile for v2. Stop the old SQLite service
   first (the current client expects local loopback port 8765).
3. From the extension repo, start a blank SQLite file:

   ```bash
   BURBOT_DB_PATH=./data/burbot-v2.sqlite npm run db
   curl -fsS http://127.0.0.1:8765/backend-sync | jq -r '.workspaceUuid'
   ```

4. Provision the newly generated UUID through the backend; see
   `reterrr/burbot/docs/backend-first-v2.md`. Grant `--create --commit`,
   **not** `--bind-existing`. Save the new token and backend origin in
   this profile's Backend synchronization settings.

The new SQLite file must have an empty history and outbox. Never copy old
`backend_sync_operations`, Source bindings or tokens into it.

## Opt-in adapter

The feature flag is deliberately **off** by default and is not wired into
production View/Commit yet.

In the separate Firefox profile's extension debugging console, after setting
the v2 backend credentials, explicitly opt in:

```js
await browser.storage.local.set({
  burbotBackendFirstV2: {
    enabled: true,
    workspaceUuid: "NEW_WORKSPACE_UUID",
  },
});
```

A caller can now import:

```ts
import { connectBackendFirstV2 } from "./shared/backend-v2/repository";

const repo = await connectBackendFirstV2();
if (repo) {
  const page = await repo.listObjects({ entity: "project", limit: 50 });
  const selected = page.items[0];
  if (selected?.businessObjectId) {
    const details = await repo.getObject(selected.businessObjectId);
  }
}
```

The example shows the contract only; it is **not** yet called by legacy
sidepanel. `connectBackendFirstV2` requires the flag, a saved connection
and an exact workspace UUID match from `GET /schema`. An accidental legacy
token is rejected when it points to another workspace. All IDs remain
strings (PostgreSQL BIGINT may exceed JS safe integer).

No code in this milestone retries the old queue or writes business values
to either SQLite or PostgreSQL.

## API operations and tests

The adapter exposes `getSchema`, `listObjects` and `getObject`.
Lists use bounded canonical-ID cursors, entity filters and an initial
search over workspace-bound identities/effective values.

```bash
npm ci
npm run typecheck
node --test tests/backend-first-v2-contracts.test.mjs
```

To disable v2 without affecting legacy behavior:

```js
await browser.storage.local.remove("burbotBackendFirstV2");
```

The future v2 write workflow must implement server-first commits, optimistic
revision conflicts, stable operation UUIDs and a separate durable outbox. It
must not reuse the old SQLite-authoritative state as a second write master.


## Phase 2 — use the separate server-first View / Import / Commit page

The extension now builds \`backend-v2.html\`, linked from **Options →
Backend-first v2 workspace**. The old sidepanel stays SQLite-authoritative and
is never silently redirected. The new page talks directly to authenticated
backend APIs and requires the backend+PostgreSQL to be reachable.

On a **new Firefox profile and empty v2 workspace**:

1. Back up the legacy extension SQLite, PostgreSQL and MinIO independently.
   Never assume a Git tag contains database content.
2. Review and apply the backend model revision in the backend repository, then
   provision a fresh workspace using \`--create --commit\`. Use the freshly
   issued token and origin in the new Firefox profile's Backend synchronization
   Options. Do not copy the legacy browser storage or SQLite files.
3. Enable the v2 feature flag in this new Firefox profile's extension
   debugging console:
   \`\`\`js
   await browser.storage.local.set({
     burbotBackendFirstV2: {
       enabled: true,
       workspaceUuid: "NEW_WORKSPACE_UUID"
     }
   });
   \`\`\`
4. Open **Options → Open backend-first v2 workspace** and refresh. Confirm
   the UUID and current schema revision shown in the header.

The new UI supports:
- Workspace-scoped server object lists and inspection.
- Root Operator, Project and Recruitment View drafts.
- Schema-driven editing of existing bound objects; exact field heads are
  pinned when an object is opened.
- New nested entities linked to a selected root; owners are assigned by the
  backend. Root identity IDs are stable UUIDs generated locally.
- Review/stage/un-stage drafts; explicit confirmation before PostgreSQL writes.
- Import JSON into View; no canonical changes until deliberate Commit.
- A separate IndexedDB \`burbot-backend-first-v2\` for View and frozen operation
  requests, entirely separate from the legacy SQLite Continuous Sync queue.
- Manual retry of the **exact same** UUID/payload after network interruption,
  with receipt deduplication. No automatic replay of conflicting operations.

### Business-only JSON import

\`\`\`json
{
  "format": "burbot-backend-v2",
  "version": 1,
  "objects": [
    {
      "identity": { "localObjectId": "OP_2027_EXAMPLE", "localType": "operator" },
      "values": { "name": "Nowy operator" }
    },
    {
      "identity": { "localObjectId": "PR_2027_EXAMPLE", "localType": "project" },
      "values": {
        "name": "Nowy projekt",
        "status": "PLANOWANY"
      }
    },
    {
      "identity": {
        "localObjectId": "PR_2027_EXAMPLE",
        "localType": "project",
        "target": { "kind": "geography", "id": "GEO_2027_EXAMPLE" }
      },
      "values": {
        "type": "WOJEWODZTWO",
        "role": "OBEJMUJE",
        "name": "Podkarpackie",
        "terytCode": "18"
      }
    }
  ]
}
\`\`\`

All fields must exist in the active backend registry. Existing references may
use a canonical object ID string; references to new objects in the same import
may use exact local identities. No guessed or name-based matching.

Some legacy **portable** import files containing only business values can also
be previewed using the existing parser. The parser rejects SQLite full
workspace backups and any import with Sources, file attachments, evidence,
selectors or other values that cannot be represented losslessly yet. It does
not silently drop provenance. This is intentionally not full AI-import parity.

Only 1–200 new objects per import/Commit are supported; large batches should
be divided into reviewed portions.

### Recovery

A v2 request is saved in IndexedDB *before* POST. On an uncertain network
failure or timeout, reload the page and use **Retry exact request**; do not
generate a new operation UUID.

On HTTP 409, the operation is preserved as \`CONFLICT\` and automatic retry is
disabled. Investigate canonical server heads, explicitly discard the failed
request after review, discard/reopen stale drafts if needed, and prepare a
new reviewed Commit. No implicit last-write-wins policy exists.

Test locally:

\`\`\`bash
npm ci
npm run typecheck
node --test tests/backend-first-v2-contracts.test.mjs \
  tests/backend-first-v2-commit-contracts.test.mjs
npm run build
\`\`\`

Do not use the legacy sidepanel's Commit for new v2 records. Full
SourceSnapshot/SelectorTree/capture propagation and replacement of the
legacy sidebar are follow-up milestones, not hidden side effects here.
