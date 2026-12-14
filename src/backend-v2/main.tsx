import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  BackendCommitError, connectBackendFirstV2, type BackendRepository,
  type ObjectPage, type V2CommitReceipt,
} from "../shared/backend-v2/repository";
import { V2WorkspaceStore, draftKey, type V2Draft, type V2OutboxEntry } from "../shared/backend-v2/workspace";
import { createDraft, editDraft, prepareCommitV2 } from "../shared/backend-v2/prepare";
import { previewV2Import } from "../shared/backend-v2/import";
import type {
  EntityDefinition, FieldDefinition, Registry, ResolvedBusinessObject,
} from "../shared/backend-sync/types";

const ROOT_TYPES = ["operator", "project", "recruitment"] as const;
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function displayName(object: ResolvedBusinessObject): string {
  const values = object.objectFields;
  return String(values.name?.value ?? values.external_number?.value ??
    values.label?.value ?? object.identity.target?.id ?? object.identity.localObjectId);
}
function kindOf(draft: V2Draft): string {
  return draft.identity.target?.kind ?? draft.identity.localType;
}
function titleOf(draft: V2Draft): string {
  return String(draft.values.name ?? draft.values.external_number ??
    draft.values.label ?? draft.identity.target?.id ?? draft.identity.localObjectId);
}
function valueString(value: unknown): string {
  return value == null ? "" : typeof value === "string" ? value : String(value);
}

function FieldEditor(props: {
  field: FieldDefinition;
  value: unknown;
  update: (value: unknown) => void;
  reportInvalid: (invalid: boolean) => void;
}) {
  const { field, value, update, reportInvalid } = props;
  const [jsonText, setJsonText] = useState(value === undefined ? "" : JSON.stringify(value));
  useEffect(() => {
    setJsonText(value === undefined ? "" : JSON.stringify(value));
    reportInvalid(false);
  }, [value, field.persistentKey]);
  const type = field.definition.type;
  const label = field.label || field.persistentKey;
  if (type === "enum") {
    return <label className="v2-field">{label} <small>{field.persistentKey}</small>
      <select value={valueString(value)} onChange={event => update(event.target.value || null)}>
        <option value="">—</option>
        {(field.definition.enum_values ?? []).map(option =>
          <option value={String(option)} key={String(option)}>{String(option)}</option>)}
      </select>
    </label>;
  }
  if (type === "boolean") {
    return <label className="v2-field">{label}
      <select value={value == null ? "" : String(value)}
        onChange={event => update(event.target.value === "" ? null : event.target.value === "true")}>
        <option value="">—</option><option value="true">Tak</option><option value="false">Nie</option>
      </select></label>;
  }
  if (type === "list" || type === "json") {
    return <label className="v2-field">{label} <small>{field.persistentKey} / JSON</small>
      <textarea rows={3} value={jsonText}
        onChange={event => {
          const raw = event.target.value;
          setJsonText(raw);
          try {
            const parsed = raw ? JSON.parse(raw) : null;
            reportInvalid(false);
            update(parsed);
          } catch {
            reportInvalid(true); // Block save rather than silently dropping invalid JSON.
          }
        }} />
    </label>;
  }
  return <label className="v2-field">{label} <small>{field.persistentKey}</small>
    <input
      type={type === "date" ? "date" : type === "integer" ? "number" : "text"}
      value={valueString(value)}
      placeholder={type === "reference" ? "Server object ID or local v2 identity" : ""}
      onChange={event => update(event.target.value)}
    /></label>;
}

function App() {
  const [repo, setRepo] = useState<BackendRepository | null>(null);
  const [registry, setRegistry] = useState<Registry | null>(null);
  const [store, setStore] = useState<V2WorkspaceStore | null>(null);
  const [drafts, setDrafts] = useState<V2Draft[]>([]);
  const [queue, setQueue] = useState<V2OutboxEntry[]>([]);
  const [page, setPage] = useState<ObjectPage | null>(null);
  const [entity, setEntity] = useState<string>("project");
  const [selected, setSelected] = useState<V2Draft | null>(null);
  const [childKind, setChildKind] = useState<string>("geography");
  const [status, setStatus] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [invalidJson, setInvalidJson] = useState<Record<string, boolean>>({});

  async function loadLocal(storage: V2WorkspaceStore) {
    const [nextDrafts, nextQueue] = await Promise.all([storage.drafts(), storage.pending()]);
    setDrafts(nextDrafts);
    setQueue(nextQueue);
  }

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const connection = await connectBackendFirstV2();
        if (!connection) {
          if (alive) setError("Backend-first v2 is disabled or not configured. Set a new workspace in Options first.");
          return;
        }
        const schema = await connection.getSchema();
        const storage = new V2WorkspaceStore(schema.workspaceUuid);
        const [view, pending, listing] = await Promise.all([
          storage.drafts(), storage.pending(),
          connection.listObjects({ entity: "project", limit: 50 }),
        ]);
        if (!alive) return;
        setRepo(connection); setRegistry(schema); setStore(storage);
        setDrafts(view); setQueue(pending); setPage(listing);
      } catch (cause) {
        if (alive) setError(message(cause));
      }
    })();
    return () => { alive = false; };
  }, []);

  async function list(nextEntity = entity, cursor?: string) {
    if (!repo) return;
    try {
      setError("");
      setPage(await repo.listObjects({ entity: nextEntity, limit: 50, cursor }));
      setEntity(nextEntity);
    } catch (cause) { setError(message(cause)); }
  }

  async function save(draft: V2Draft) {
    if (!store) return;
    if (Object.values(invalidJson).some(Boolean)) { setError("Correct invalid JSON fields before saving."); return; }
    try {
      setError("");
      const saved = await store.saveDraft(draft);
      setSelected(saved);
      setInvalidJson({});
      await loadLocal(store);
      setStatus("Saved in local v2 View. No server write yet.");
    } catch (cause) { setError(message(cause)); }
  }

  async function stage(draft: V2Draft, enabled: boolean) {
    await save({ ...draft, staged: enabled });
  }

  async function remove(draft: V2Draft) {
    if (!store || !confirm("Remove this local View draft? No server object will be deleted.")) return;
    try {
      await store.discardDraft(draft.identity);
      if (selected && draftKey(store.workspaceUuid, selected.identity) ===
        draftKey(store.workspaceUuid, draft.identity)) setSelected(null);
      await loadLocal(store);
      setError("");
    } catch (cause) { setError(message(cause)); }
  }

  async function openServerObject(object: ResolvedBusinessObject) {
    setInvalidJson({});
    if (!repo || !registry || !store) return;
    try {
      const current = await repo.getObject(object.businessObjectId!);
      const key = draftKey(registry.workspaceUuid, current.identity);
      const inView = drafts.find(item => draftKey(registry.workspaceUuid, item.identity) === key);
      setSelected(inView ?? editDraft(registry.workspaceUuid, current));
      setError("");
    } catch (cause) { setError(message(cause)); }
  }

  function newRoot(type: string) {
    setInvalidJson({});
    if (!registry) return;
    setSelected(createDraft(registry.workspaceUuid, registry.revisionId, {
      localObjectId: crypto.randomUUID(), localType: type,
    }));
  }

  function newChild() {
    setInvalidJson({});
    if (!registry || !selected) return;
    const root = selected.identity;
    if (root.target) { setError("Select the parent root object first."); return; }
    setSelected(createDraft(registry.workspaceUuid, registry.revisionId, {
      localObjectId: root.localObjectId, localType: root.localType,
      target: { kind: childKind, id: crypto.randomUUID() },
    }));
  }

  async function importJson(file: File | undefined) {
    if (!file || !registry || !store) return;
    setBusy(true); setError("");
    try {
      if (file.size > 8 * 1024 * 1024) {
        throw new Error("v2 imports are limited to 8 MiB per reviewed batch.");
      }
      const preview = previewV2Import(JSON.parse(await file.text()), registry.workspaceUuid, registry);
      if (drafts.some(old => preview.drafts.some(d =>
        draftKey(registry.workspaceUuid, old.identity) ===
        draftKey(registry.workspaceUuid, d.identity)))) {
        throw new Error("Import overlaps with existing v2 View entries. Resolve them first.");
      }
      if (!confirm("Stage " + preview.drafts.length + " " + preview.format +
          " objects in v2 View? No backend write will occur until Commit.")) return;
      await store.importDrafts(preview.drafts);
      await loadLocal(store);
      setStatus("Imported into local v2 View: " + preview.drafts.length + ". Review and Commit.");
    } catch(cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  async function dispatch(operation: V2OutboxEntry) {
    if (!repo || !store) return;
    setBusy(true); setError("");
    try {
      const receipt: V2CommitReceipt = await repo.commitV2(operation.request);
      await store.finish(operation.operationId, "SYNCED", receipt);
      await loadLocal(store);
      await list();
      setSelected(null);
      setStatus("Canonical PostgreSQL commit confirmed: " + receipt.objects.length + " objects.");
    } catch(cause) {
      let disposition: "CONFLICT" | "BLOCKED" | "RETRYABLE" = "RETRYABLE";
      if (cause instanceof BackendCommitError)
        disposition = cause.status === 409 ? "CONFLICT" :
          cause.status >= 400 && cause.status < 500 ? "BLOCKED" : "RETRYABLE";
      await store.finish(operation.operationId, disposition, undefined, message(cause));
      await loadLocal(store);
      setError("v2 commit " + disposition + ": " + message(cause) +
        ". Exact operation is preserved in durable outbox.");
    } finally { setBusy(false); }
  }

  async function commit() {
    if (!registry || !store || !repo) return;
    setBusy(true); setError("");
    try {
      if (queue.length) throw new Error("Recover or review the pending v2 request first.");
      if (Object.values(invalidJson).some(Boolean)) {
        throw new Error("Correct invalid JSON before Commit.");
      }
      if (selected) {
        const saved = drafts.find(d => draftKey(registry.workspaceUuid, d.identity) ===
          draftKey(registry.workspaceUuid, selected.identity));
        if (JSON.stringify(saved?.values ?? null) !== JSON.stringify(selected.values) ||
            saved?.staged !== selected.staged) {
          throw new Error("Save or discard the current editor changes before Commit.");
        }
      }
      const staged = drafts.filter(d => d.staged);
      const operationId = crypto.randomUUID();
      const request = prepareCommitV2(registry.workspaceUuid, registry, staged, operationId);
      if (!confirm("Commit " + request.changes.length +
        " reviewed objects directly to PostgreSQL? This is a canonical write.")) return;
      const item = await store.enqueue(request, staged);
      await loadLocal(store);
      // A retry sends this immutable exact request with the same operationId.
      await dispatch(item);
    } catch(cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  async function forget(item: V2OutboxEntry) {
    if (!store || !confirm("Discard the failed operation after manual review? View drafts remain; canonical server objects are NOT changed.")) return;
    try {
      await store.forgetFailedOperation(item.operationId);
      await loadLocal(store);
      setStatus("Failed operation discarded. Refresh server heads before editing again.");
    } catch(cause) { setError(message(cause)); }
  }

  const activeEntity: EntityDefinition | undefined = useMemo(() =>
    registry?.entities.find(x => x.localType === (selected ? kindOf(selected) : entity)),
  [registry, selected, entity]);
  const nestedTypes = registry?.entities.filter(row =>
    selected && !selected.identity.target && row.parents?.includes(selected.identity.localType)) ?? [];
  const visibleFields = activeEntity?.fields.filter(field =>
    !field.readonly && !field.definition.system && !field.persistentKey.endsWith("_owner")) ?? [];

  return <main className="ui-page v2-page">
    <section className="ui-card">
      <p className="ui-eyebrow">BURBOT · BACKEND-FIRST V2</p>
      <h1>PostgreSQL Workspace</h1>
      <p className="ui-muted">Separate View and Commit. PostgreSQL is canonical; local IndexedDB stores only reviewed drafts and exact retry requests. Legacy SQLite is untouched.</p>
      <p><strong>Workspace:</strong> {registry?.workspaceUuid ?? "Not connected"} · <strong>Schema revision:</strong> {registry?.revisionId ?? "—"}</p>
      {status && <p className="v2-success">{status}</p>}
      {error && <p className="ui-error">{error}</p>}
    </section>
    {repo && registry && store && <>
      <section className="ui-card">
        <h2>Server objects</h2>
        <div className="ui-actions">
          <select value={entity} onChange={e => void list(e.target.value)}>
            {registry.entities.map(item => <option value={item.localType} key={item.localType}>{item.label}</option>)}
          </select>
          <button onClick={() => void list()}>Refresh</button>
          {ROOT_TYPES.map(type => <button key={type} onClick={() => newRoot(type)}>+ {type}</button>)}
        </div>
        <div className="v2-list">
          {(page?.items ?? []).map(item =>
            <button type="button" className="v2-list-row" key={item.businessObjectId}
              onClick={() => void openServerObject(item)}>
              <strong>{displayName(item)}</strong><small>#{item.businessObjectId} · {item.identity.target?.kind ?? item.identity.localType}</small>
            </button>)}
          {page?.items.length === 0 && <p className="ui-muted">No bound objects in this v2 workspace.</p>}
        </div>
        {page?.nextCursor && <button onClick={() => void list(entity, page.nextCursor!)}>Next page</button>}
      </section>
      <section className="ui-card">
        <h2>View / Drafts</h2>
        <p className="ui-muted">All changes remain local until you explicitly click Commit. Select a server object above to edit its pinned field versions.</p>
        <div className="v2-list">
          {drafts.map(draft => <div className="v2-list-row" key={draftKey(registry.workspaceUuid, draft.identity)}>
            <label><input type="checkbox" checked={draft.staged}
              onChange={e => void stage(draft, e.target.checked)} /> Staged</label>
            <button onClick={() => setSelected(draft)}>{titleOf(draft)} · {kindOf(draft)} · {draft.create ? "NEW" : "EDIT"}</button>
            <button onClick={() => void remove(draft)}>Discard</button>
          </div>)}
        </div>
        <label className="v2-field">Import business JSON to View (reviewed, never automatic Commit)
          <input type="file" accept=".json,application/json" disabled={busy}
            onChange={e => { void importJson(e.target.files?.[0]); e.target.value = ""; }} />
        </label>
        <div className="ui-actions">
          <button disabled={busy || !drafts.some(d => d.staged) || queue.length > 0}
            onClick={() => void commit()}>Commit staged → PostgreSQL</button>
        </div>
      </section>
      {selected && activeEntity && <section className="ui-card">
        <h2>{selected.create ? "New" : "Edit"} · {activeEntity.label}</h2>
        <p className="ui-muted">{titleOf(selected)} · {selected.identity.target?.kind ?? selected.identity.localType}</p>
        {!selected.identity.target && nestedTypes.length > 0 && <div className="ui-actions">
          <select value={childKind} onChange={e => setChildKind(e.target.value)}>
            {nestedTypes.map(item =>
              <option key={item.localType} value={item.localType}>{item.label}</option>)}
          </select>
          <button onClick={() => newChild()}>+ Nested object</button>
        </div>}
        <div className="v2-fields">
          {visibleFields.map(field => <FieldEditor key={field.persistentKey}
            field={field} value={selected.values[field.persistentKey]}
            update={value => setSelected(prev => prev ? {
              ...prev, values: { ...prev.values, [field.persistentKey]: value },
            } : null)}
            reportInvalid={invalid => setInvalidJson(previous => ({
              ...previous, [field.persistentKey]: invalid,
            }))} />)}
        </div>
        <div className="ui-actions">
          <button disabled={busy || Object.values(invalidJson).some(Boolean)} onClick={() => void save({ ...selected, staged: true })}>Save to View + Stage</button>
          <button disabled={busy || Object.values(invalidJson).some(Boolean)} onClick={() => void save({ ...selected, staged: false })}>Save for later</button>
        </div>
      </section>}
      {queue.length > 0 && <section className="ui-card">
        <h2>Durable v2 outbox — recovery</h2>
        <p className="ui-muted">Operations are frozen before network I/O; retry reuses their original operation ID. Conflicts never auto-rebase.</p>
        {queue.map(item => <div className="v2-list-row" key={item.operationId}>
          <div><strong>{item.status}</strong><small>{item.operationId}</small>
            {item.error && <p>{item.error}</p>}</div>
          {["PENDING", "RETRYABLE"].includes(item.status) &&
            <button disabled={busy} onClick={() => void dispatch(item)}>Retry exact request</button>}
          {["CONFLICT", "BLOCKED"].includes(item.status) &&
            <button disabled={busy} onClick={() => void forget(item)}>Review: discard failed request</button>}
        </div>)}
      </section>}
    </>}
  </main>;
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing backend-v2 root");
createRoot(root).render(<StrictMode><App /></StrictMode>);
