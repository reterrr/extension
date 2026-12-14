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
