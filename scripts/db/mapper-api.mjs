import Database from "better-sqlite3";
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createPortableExport } from "../../src/shared/export/portableExport.js";
import { workspaceProof } from "../../src/shared/export/workspaceProof.js";
import { readWorkspaceState } from "./workspace-state.mjs";

const prefix = "/api/mapper/";
const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const fileRoute = new RegExp(`^${prefix}files/(${uuid})$`, "iu");
const chunkBytes = 2 * 1024 * 1024;
const maxStreams = 2;
const isLoopback = (host) => ["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"].includes(host);
const hash = (value) => createHash("sha256").update(value).digest();
const key = (item) => String(item.importKey || item.id);
const type = (item) => item.type === "nabor" ? "recruitment" : item.type;
const isKey = (value) => typeof value === "string" && value.length > 0 && value.length <= 1_000;
const error = (code, message) => ({ error: { code, message } });

function send(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

async function readReferences(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 512 * 1024) return null;
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (Number.isSafeInteger(body?.workspace?.revision) && /^[a-f0-9]{64}$/u.test(body.workspace.fingerprint)
      && Array.isArray(body.references) && body.references.length > 0 && body.references.length <= 256
      && body.references.every((ref) => isKey(ref?.owner) && isKey(ref.key) && ["operator", "project"].includes(ref.type))) {
      return body;
    }
  } catch {
    // The client receives the same structured error for all malformed requests.
  }
  return null;
}

function append(index, value, row) {
  const group = index.get(value) ?? [];
  group.push(row);
  index.set(value, group);
}

function scopedDependencies(state, references) {
  const byKey = new Map(), byId = new Map(), operators = new Map(), geographies = new Map();
  for (const object of state.objects) {
    append(byKey, key(object), object);
    byId.set(object.id, object);
  }
  for (const row of state.operatorAssignments ?? []) append(operators, row.objectId, row);
  for (const row of state.geographies ?? []) append(geographies, row.objectId, row);
  const find = (value) => {
    const matches = byKey.get(value);
    // Allow a stored ID when the exporter used it to disambiguate a reused import key.
    return matches?.length === 1 ? matches[0] : matches ? null : byId.get(value);
  };
  const refersTo = (value, target) => (byId.get(value) ?? find(value)) === target;
  const targets = new Set(), problems = [];
  for (const ref of references) {
    const owner = find(ref.owner), target = find(ref.key);
    if (!owner || !target || type(target) !== ref.type) {
      problems.push({ ...ref, code: "BURBOT_DEPENDENCY_NOT_FOUND", message: "The workspace has no unique object of the requested type and key." });
      continue;
    }
    const linked = ref.type === "project"
      ? type(owner) === "recruitment" && refersTo(owner.values?.project_id, target)
      : ["recruitment", "project"].includes(type(owner)) &&
        (refersTo(owner.values?.operator_id, target) || (operators.get(owner.id) ?? []).some((row) => refersTo(row.operatorId, target)) ||
          (geographies.get(owner.id) ?? []).some((row) => refersTo(row.operatorId, target)));
    if (linked) targets.add(target.id);
    else problems.push({ ...ref, code: "BURBOT_DEPENDENCY_RELATION_CONFLICT", message: "The submitted parent relationship does not match the workspace." });
  }
  if (!targets.size) return { objects: [], problems };

  // Use the canonical exporter on identity fields only. An omitted parent can
  // provide scope and service options without adding its details or children.
  const selected = new Set(targets);
  for (const id of targets) {
    const object = byId.get(id);
    const rows = operators.get(id) ?? [];
    for (const value of [...rows.map((row) => row.operatorId), object.values?.operator_id]) {
      const operator = byId.get(value) ?? find(value);
      if (operator && type(operator) === "operator") selected.add(operator.id);
    }
  }
  const identity = {
    ...state,
    objects: [...selected].map((id) => {
      const object = byId.get(id);
      const fields = type(object) === "project" ? ["name", "number", "operator_id"] : ["name", "nip", "website", "email", "phone", "telefon"];
      return { id, importKey: byKey.get(key(object)).length === 1 ? object.importKey : undefined, type: type(object),
        values: Object.fromEntries(fields.filter((field) => Object.hasOwn(object.values ?? {}, field))
          .map((field) => [field, object.values[field]])) };
    }),
    operatorAssignments: [...targets].flatMap((id) => operators.get(id) ?? []),
    operatorContacts: (state.operatorContacts ?? []).filter((row) => targets.has(row.objectId)),
    serviceCategories: (state.serviceCategories ?? []).filter((row) => targets.has(row.objectId)),
    rules: [], geographies: [], fileSources: [], importSources: [], importTargetEvidence: [],
    financingRules: [], documentRequirements: [],
  };
  const wanted = new Set(references.filter((ref) => targets.has(find(ref.key)?.id)).map((ref) => ref.key));
  const portable = createPortableExport({ state: identity, exactSelection: true, includeWorkspaceProof: false });
  return { objects: portable.objects.filter((object) => wanted.has(object.key)), problems };
}

export function createMapperApi({ databasePath, host, origin, token, fileType }) {
  if (token && (!isLoopback(host) || !/^[a-zA-Z0-9_-]{32,256}$/u.test(token))) {
    throw new Error("BURBOT_MAPPER_TOKEN requires a loopback DB host and a 32–256 character URL-safe token.");
  }
  const authorization = token && hash(`Bearer ${token}`);
  const readOnly = () => new Database(databasePath, { readonly: true, fileMustExist: true });
  let streams = 0;

  async function file(req, res, id) {
    if (streams >= maxStreams) {
      res.setHeader("Retry-After", "1");
      return send(res, 503, error("BURBOT_BUSY", "The Burbot file service is serving other downloads. Retry shortly."));
    }
    streams++;
    let db;
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    try {
      // Separate read transaction for a consistent download, even if the workspace
      // is reset while another connection is serving the response.
      db = readOnly();
      db.exec("BEGIN");
      const row = db.prepare("SELECT name, mime_type, size_bytes, sha256 FROM local_file_blobs WHERE file_id = ?").get(id);
      if (!row) return send(res, 404, error("BURBOT_FILE_NOT_FOUND", "The referenced Burbot SQLite file does not exist."));
      const name = encodeURIComponent(row.name);
      res.writeHead(200, {
        "Content-Type": row.mime_type || "application/octet-stream",
        "Content-Length": row.size_bytes,
        "Content-Disposition": `attachment; filename*=UTF-8''${name}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "X-Burbot-File-Type": fileType(row.name) ?? "OTHER",
        "X-Burbot-Source-Url": `${origin}/files/${id}/${name}`,
        ...(row.sha256 && { "X-Burbot-Sha256": row.sha256 }),
      });
      if (req.method === "HEAD") return res.end();
      const readChunk = db.prepare("SELECT substr(content, ?, ?) AS bytes FROM local_file_blobs WHERE file_id = ?");
      for (let offset = 0; offset < row.size_bytes && !abort.signal.aborted; offset += chunkBytes) {
        const length = Math.min(chunkBytes, row.size_bytes - offset);
        const { bytes } = readChunk.get(offset + 1, length, id);
        if (bytes.length !== length) throw new Error("Inconsistent SQLite file size.");
        if (!res.write(bytes)) await once(res, "drain", { signal: abort.signal });
      }
      res.end();
    } finally {
      db?.close();
      streams--;
    }
  }

  return async (req, res, pathname) => {
    if (!pathname.startsWith(prefix)) return false;
    try {
      if (!isLoopback(req.socket.remoteAddress) || req.headers.origin) {
        send(res, 403, error("BURBOT_FORBIDDEN", "The mapper integration is available only to local clients."));
      } else if (!authorization) {
        send(res, 404, error("BURBOT_MAPPER_DISABLED", "Set BURBOT_MAPPER_TOKEN on the Burbot DB service to enable mapper access."));
      } else if (!timingSafeEqual(authorization, hash(req.headers.authorization ?? ""))) {
        send(res, 401, error("BURBOT_AUTH_REQUIRED", "The mapper integration requires the configured bearer token."));
      } else if (req.method === "GET" && pathname === `${prefix}health`) {
        send(res, 200, { ok: true, version: 1 });
      } else if (["GET", "HEAD"].includes(req.method) && fileRoute.test(pathname)) {
        await file(req, res, fileRoute.exec(pathname)[1].toLowerCase());
      } else if (req.method === "POST" && pathname === `${prefix}dependencies`) {
        const body = await readReferences(req);
        if (!body) {
          send(res, 400, error("BURBOT_INVALID_SCOPE", "Provide a Portable workspace receipt and explicit parent references."));
        } else {
          const db = readOnly();
          const state = (() => { try { return readWorkspaceState(db); } finally { db.close(); } })();
          if (!state || state.revision !== body.workspace.revision ||
              workspaceProof(state).fingerprint !== body.workspace.fingerprint) {
            send(res, 409, error("BURBOT_WORKSPACE_CONFLICT", "The export fingerprint or revision differs from this workspace. Export the selection with its dependencies again."));
          } else {
            send(res, 200, scopedDependencies(state, body.references));
          }
        }
      } else {
        send(res, 404, error("BURBOT_ROUTE_NOT_FOUND", "No such mapper read operation."));
      }
    } catch (failure) {
      if (res.destroyed) return true;
      if (res.headersSent) res.destroy();
      else send(res, 500, error("BURBOT_READ_FAILED", "The Burbot service could not read the requested data."));
      console.error("Burbot mapper read failed", failure);
    }
    return true;
  };
}
