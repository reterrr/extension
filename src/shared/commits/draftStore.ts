import { normalizeDraftWorkingRevision } from "./normalize";
import type { DraftCommit } from "../types/commit";
import {
  abortTransaction,
  DRAFT_STORE,
  openDraftDatabase,
  requestResult,
  transactionDone,
} from "../storage/draftDatabase";

const ACTIVE_KEY = "active";
const BASE_POINTER_KEY = "active-base";
export const DRAFT_STAMP_KEY = "active-version";
type StoredDraft = Omit<DraftCommit, "baseState"> & { baseKey: string };
const readVersions = new WeakMap<DraftCommit, string | undefined>();

export async function readDraftRecord(
  store: IDBObjectStore,
): Promise<DraftCommit | null> {
  const value = await requestResult<DraftCommit | StoredDraft | undefined>(
    store.get(ACTIVE_KEY),
  );
  if (!value) return null;
  if ("baseState" in value) return value;
  const { baseKey, ...rest } = value;
  const baseState = await requestResult<
    StoredDraft["workingState"] | undefined
  >(store.get(baseKey));
  if (!baseState) throw new Error("Draft base snapshot is missing.");
  return { ...rest, baseState };
}

export async function normalizeReadDraft(
  draft: DraftCommit,
  stamp: string | undefined,
) {
  // A pre-migration draft still uses its actual committed revision.
  if (
    [draft.baseState, draft.workingState].some((state) =>
      state.geographies?.some((row) => Object.hasOwn(row, "value")),
    )
  ) {
    const { convertStoredGeographies } =
      await import("../domain/geographyCatalog.js");
    draft.baseState = convertStoredGeographies(draft.baseState);
    draft.workingState = convertStoredGeographies(draft.workingState);
  }
  readVersions.set(draft, stamp);
  return normalizeDraftWorkingRevision(draft);
}

export async function readActiveDraft(): Promise<DraftCommit | null> {
  const database = await openDraftDatabase();
  try {
    const transaction = database.transaction(DRAFT_STORE);
    const done = transactionDone(transaction);
    try {
      const store = transaction.objectStore(DRAFT_STORE);
      const [draft, stamp] = await Promise.all([
        readDraftRecord(store),
        requestResult<string | undefined>(store.get(DRAFT_STAMP_KEY)),
      ]);
      await done;
      return draft ? normalizeReadDraft(draft, stamp) : null;
    } catch (error) {
      await done.catch(() => undefined);
      throw error;
    }
  } finally {
    database.close();
  }
}

export async function writeDraftRecord(
  store: IDBObjectStore,
  draft: DraftCommit,
): Promise<string> {
  const baseKey = `base:${JSON.stringify([draft.id, draft.baseRevision])}`;
  const [previous, existingBase] = await Promise.all([
    requestResult<string | undefined>(store.get(BASE_POINTER_KEY)),
    requestResult(store.getKey(baseKey)),
  ]);
  if (existingBase === undefined) store.put(draft.baseState, baseKey);
  const { baseState: _baseState, ...working } = draft;
  store.put({ ...working, baseKey } satisfies StoredDraft, ACTIVE_KEY);
  if (previous !== baseKey) {
    store.put(baseKey, BASE_POINTER_KEY);
    if (previous) store.delete(previous);
  }
  const stamp = crypto.randomUUID();
  store.put(stamp, DRAFT_STAMP_KEY);
  return stamp;
}

export async function writeActiveDraft(draft: DraftCommit): Promise<void> {
  normalizeDraftWorkingRevision(draft);
  const database = await openDraftDatabase();
  try {
    const transaction = database.transaction(DRAFT_STORE, "readwrite");
    const done = transactionDone(transaction);
    try {
      const store = transaction.objectStore(DRAFT_STORE);
      if (readVersions.has(draft)) {
        const current = await requestResult<string | undefined>(
          store.get(DRAFT_STAMP_KEY),
        );
        if (current !== readVersions.get(draft))
          throw new Error("View zmienił się w innym panelu. Spróbuj ponownie.");
      }
      const stamp = await writeDraftRecord(store, draft);
      await done;
      readVersions.set(draft, stamp);
    } catch (error) {
      await abortTransaction(transaction, done);
      throw error;
    }
  } finally {
    database.close();
  }
}

export async function clearActiveDraft(): Promise<void> {
  const database = await openDraftDatabase();
  try {
    const transaction = database.transaction(DRAFT_STORE, "readwrite");
    const done = transactionDone(transaction);
    const store = transaction.objectStore(DRAFT_STORE);
    const previous = await requestResult<string | undefined>(
      store.get(BASE_POINTER_KEY),
    );
    if (previous) store.delete(previous);
    store.delete(BASE_POINTER_KEY);
    store.delete(ACTIVE_KEY);
    store.put(crypto.randomUUID(), DRAFT_STAMP_KEY);
    await done;
  } finally {
    database.close();
  }
}
