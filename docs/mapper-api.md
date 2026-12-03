# Burbot DB service access for the FundPilot mapper

Start the DB service on the Linux host running the mapper. Use the same
`BURBOT_MAPPER_TOKEN` in both environments. The service enables the mapper
routes only with a 32–256 character URL-safe token and a loopback bind.

```sh
export BURBOT_MAPPER_TOKEN="$(openssl rand -hex 32)"
npm run db
```

The default listen address is `127.0.0.1:8765`. The mapper's Linux Compose
configuration uses host networking to reach this address. For a different
loopback port, change `BURBOT_DB_PORT` on the service and set
`BURBOT_MAPPER_URL` to the corresponding origin on the mapper.

All mapper routes require `Authorization: Bearer <token>` from a loopback
client. They reject browser `Origin` headers and use SQLite read-only
connections. The API has no workspace listing or mutation operation. Burbot's
existing extension routes, including `/files/{fileId}/{filename}`, continue to
serve the extension.

| Request | Successful response |
| --- | --- |
| `GET /api/mapper/health` | `{"ok":true,"version":1}` |
| `GET /api/mapper/files/{fileId}` | Binary body for the exact Burbot upload UUID. Response headers include `Content-Disposition`, `Content-Type`, `Content-Length`, `X-Burbot-File-Type`, `X-Burbot-Source-Url` and `X-Burbot-Sha256` when present. |
| `HEAD /api/mapper/files/{fileId}` | The same metadata headers without the body. |
| `POST /api/mapper/dependencies` | Read-only lookup for explicit missing `operator` and `project` references. Returns `{ "objects": [...], "problems": [...] }`. |

Files come from `local_file_blobs`. The response reads SQLite in bounded
chunks against a consistent snapshot. New uploads record SHA-256 metadata.
Older uploads remain readable and the mapper calculates their digest while
downloading. No duplicate BLOB is stored.

Exports made from the workspace UI can include an optional `workspace` object
with `revision` and `fingerprint`. Existing Portable v1 imports still work
without these fields. A dependency request uses the export's workspace
values and explicit parent edges from the submitted selection.

```json
{
  "workspace": { "revision": 12, "fingerprint": "4e8d89c76668712f31a96165b42ae9d4c867969b5599c9b85fa7fd0848198462c" },
  "references": [{ "owner": "recruitment-key", "key": "project-key", "type": "project" }]
}
```

The service checks the revision, fingerprint, stable keys, types and saved
parent relationship. It returns only the named parents projected to Portable
identity fields and the related operator assignments, contacts and service
options needed for mapping. It returns HTTP 409 when the workspace differs,
and reports missing or conflicting edges individually in `problems`. Each API
error has an `error` object containing a stable `code` and a `message`.

The caller uses the exported business values for submitted objects. An older
selection containing incomplete relationships can be re-exported with its
parents. External files requiring a Firefox session remain review items with
their original URLs. [FundPilot mapper](https://github.com/reterrr/burbot-fundpilot-mapper)
