/** Durable v2 View and frozen operation outbox, fully separate from legacy SQLite. */
import type { Identity, ResolvedBusinessObject, ServerId } from "../backend-sync/types";
import type { V2CommitRequest, V2CommitReceipt } from "./repository";

const DATABASE = "burbot-backend-first-v2";
const VERSION = 1;
const DRAFTS = "drafts";
const OUTBOX = "outbox";

export function draftKey(workspaceUuid: string, identity: Identity): string {
  return JSON.stringify([
    workspaceUuid, identity.localObjectId, identity.target?.kind ?? null,
    identity.target?.id ?? null,
  ]);
}

export interface V2Draft {
  workspaceUuid: string;
  identity: Identity;
  create: boolean;
  schemaRevisionId: ServerId;
  /** Original canonical heads, pinned before the first local edit. */
  base: ResolvedBusinessObject | null;
  values: Record<string, unknown>;
  staged: boolean;
  updatedAt: string;
  /** Opaque mutation token used for multi-tab compare-and-swap. */
  mutationId?: string;
}

export type OutboxStatus = "PENDING" | "RETRYABLE" | "CONFLICT" | "BLOCKED" | "SYNCED";
export interface V2OutboxEntry {
  operationId: string;
  workspaceUuid: string;
  request: V2CommitRequest;
  draftKeys: string[];
  status: OutboxStatus;
  createdAt: string;
  updatedAt: string;
  error?: string;
  receipt?: V2CommitReceipt;
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error("v2 transaction aborted"));
  });
}

async function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(DRAFTS)) db.createObjectStore(DRAFTS);
      if (!db.objectStoreNames.contains(OUTBOX)) db.createObjectStore(OUTBOX);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Close other old v2 tabs before upgrading storage."));
  });
}

export class V2WorkspaceStore {
  constructor(public readonly workspaceUuid: string) {}

  async drafts(): Promise<V2Draft[]> {
    const db = await database();
    try {
      const tx = db.transaction(DRAFTS);
      const rows = await result(tx.objectStore(DRAFTS).getAll()) as V2Draft[];
      await done(tx);
      return rows
        .filter(row => row.workspaceUuid === this.workspaceUuid)
        .sort((a,b) => a.updatedAt.localeCompare(b.updatedAt));
    } finally { db.close(); }
  }

  async pending(): Promise<V2OutboxEntry[]> {
    const db = await database();
    try {
      const tx = db.transaction(OUTBOX);
      const rows = await result(tx.objectStore(OUTBOX).getAll()) as V2OutboxEntry[];
      await done(tx);
      return rows.filter(row => row.workspaceUuid === this.workspaceUuid && row.status !== "SYNCED")
        .sort((a,b) => a.createdAt.localeCompare(b.createdAt));
    } finally { db.close(); }
  }

  async saveDraft(draft: V2Draft): Promise<V2Draft> {
    if (draft.workspaceUuid !== this.workspaceUuid) throw new Error("Wrong v2 workspace.");
    const db = await database();
    try {
      const tx = db.transaction([DRAFTS, OUTBOX], "readwrite");
      const finished = done(tx);
      try {
        const queue = await result(tx.objectStore(OUTBOX).getAll()) as V2OutboxEntry[];
        if (queue.some(row => row.workspaceUuid === this.workspaceUuid && row.status !== "SYNCED")) {
          throw new Error("A v2 commit needs confirmation or recovery before editing the View.");
        }
        const key = draftKey(this.workspaceUuid, draft.identity);
        const existing = await result(tx.objectStore(DRAFTS).get(key)) as V2Draft | undefined;
        if (existing && existing.mutationId !== draft.mutationId) {
          throw new Error("v2 View changed in another tab. Reload and review.");
        }
        const updated = {
          ...draft, mutationId: crypto.randomUUID(), updatedAt: new Date().toISOString(),
        };
        tx.objectStore(DRAFTS).put(updated, key);
        await finished;
        return updated;
      } catch (error) {
        tx.abort();
        await finished.catch(() => undefined);
        throw error;
      }
    } finally { db.close(); }
  }

  /** All-or-nothing local import: either every reviewed draft is saved or none. */
  async importDrafts(drafts: V2Draft[]): Promise<void> {
    if (!drafts.length || drafts.some(d => d.workspaceUuid !== this.workspaceUuid || !d.create)) {
      throw new Error("Import accepts only newly reviewed v2 identities.");
    }
    const keys = drafts.map(d => draftKey(this.workspaceUuid, d.identity));
    if (new Set(keys).size !== keys.length) throw new Error("Duplicate identities in v2 import.");
    const db = await database();
    try {
      const tx = db.transaction([DRAFTS, OUTBOX], "readwrite");
      const finished = done(tx);
      try {
        const queue = await result(tx.objectStore(OUTBOX).getAll()) as V2OutboxEntry[];
        if (queue.some(row => row.workspaceUuid === this.workspaceUuid && row.status !== "SYNCED")) {
          throw new Error("Finish the pending v2 request before importing more.");
        }
        const items = tx.objectStore(DRAFTS);
        for (const key of keys) {
          if (await result(items.get(key))) {
            throw new Error("v2 identity is already in local View. No rows were imported.");
          }
        }
        for (let i=0; i<drafts.length; i++) items.add({
          ...drafts[i], mutationId: crypto.randomUUID(),
        }, keys[i]);
        await finished;
      } catch(e) {
        tx.abort();
        await finished.catch(() => undefined);
        throw e;
      }
    } finally { db.close(); }
  }

  async discardDraft(identity: Identity): Promise<void> {
    const db = await database();
    try {
      const tx = db.transaction([DRAFTS, OUTBOX], "readwrite");
      const finished = done(tx);
      try {
        const queue = await result(tx.objectStore(OUTBOX).getAll()) as V2OutboxEntry[];
        if (queue.some(row => row.workspaceUuid === this.workspaceUuid && row.status !== "SYNCED")) {
          throw new Error("Cannot discard a View while a frozen v2 operation is pending.");
        }
        tx.objectStore(DRAFTS).delete(draftKey(this.workspaceUuid, identity));
        await finished;
      } catch (error) {
        tx.abort();
        await finished.catch(() => undefined);
        throw error;
      }
    } finally { db.close(); }
  }

  /** One atomic browser transaction freezes the complete request before network I/O. */
  async enqueue(request: V2CommitRequest, drafts: V2Draft[]): Promise<V2OutboxEntry> {
    if (request.workspaceUuid !== this.workspaceUuid || drafts.length !== request.changes.length) {
      throw new Error("v2 staged objects and operation must match.");
    }
    const createdAt = new Date().toISOString();
    const entry: V2OutboxEntry = {
      operationId: request.operationId,
      workspaceUuid: this.workspaceUuid,
      request,
      draftKeys: drafts.map(d => draftKey(this.workspaceUuid, d.identity)),
      createdAt, updatedAt: createdAt, status: "PENDING",
    };
    const db = await database();
    try {
      const tx = db.transaction([DRAFTS, OUTBOX], "readwrite");
      const finished = done(tx);
      try {
        const queue = await result(tx.objectStore(OUTBOX).getAll()) as V2OutboxEntry[];
        if (queue.some(row => row.workspaceUuid === this.workspaceUuid && row.status !== "SYNCED")) {
          throw new Error("Recover the previous v2 operation before sending another one.");
        }
        const items = tx.objectStore(DRAFTS);
        for (const draft of drafts) {
          const stored = await result(items.get(draftKey(this.workspaceUuid, draft.identity))) as V2Draft | undefined;
          if (!stored?.staged || stored.mutationId !== draft.mutationId ||
              stored.workspaceUuid !== this.workspaceUuid) {
            throw new Error("The View was changed in another tab. Refresh before committing.");
          }
        }
        tx.objectStore(OUTBOX).add(entry, entry.operationId);
        await finished;
      } catch (error) {
        tx.abort();
        await finished.catch(() => undefined);
        throw error;
      }
      return entry;
    } finally { db.close(); }
  }

  async finish(
    operationId: string, status: OutboxStatus, receipt?: V2CommitReceipt, error?: string,
  ): Promise<void> {
    const db = await database();
    try {
      const tx = db.transaction([DRAFTS, OUTBOX], "readwrite");
      const finished = done(tx);
      try {
        const store = tx.objectStore(OUTBOX);
        const current = await result(store.get(operationId)) as V2OutboxEntry | undefined;
        if (!current || current.workspaceUuid !== this.workspaceUuid) {
          throw new Error("v2 outbox operation does not belong to this workspace.");
        }
        if (status === "SYNCED" && (
          !receipt || receipt.operationId !== operationId || receipt.status !== "SYNCED"
        )) throw new Error("Invalid idempotency receipt.");
        const updated: V2OutboxEntry = {
          ...current, status, updatedAt: new Date().toISOString(),
          ...(receipt ? { receipt } : {}),
          ...(error ? { error } : {}),
        };
        store.put(updated, operationId);
        if (status === "SYNCED") {
          for (const key of current.draftKeys) tx.objectStore(DRAFTS).delete(key);
        }
        await finished;
      } catch (e) {
        tx.abort();
        await finished.catch(() => undefined);
        throw e;
      }
    } finally { db.close(); }
  }

  /** Only deliberate review can discard a conflicting request. Never automatic. */
  async forgetFailedOperation(operationId: string): Promise<void> {
    const db = await database();
    try {
      const tx = db.transaction(OUTBOX, "readwrite");
      const finished = done(tx);
      try {
        const store = tx.objectStore(OUTBOX);
        const current = await result(store.get(operationId)) as V2OutboxEntry | undefined;
        if (!current || current.workspaceUuid !== this.workspaceUuid ||
            !["CONFLICT", "BLOCKED"].includes(current.status)) {
          throw new Error("Only reviewed failed operations can be discarded.");
        }
        store.delete(operationId);
        await finished;
      } catch(e) {
        tx.abort();
        await finished.catch(() => undefined);
        throw e;
      }
    } finally { db.close(); }
  }
}
