import {
  abortTransaction,
  IMPORT_REVIEW_STORE,
  openDraftDatabase,
  requestResult,
  transactionDone,
} from "../storage/draftDatabase";
import type { ImportReviewSession } from "../types/importReview";

const LEGACY_NAME = "burbot-import-review";
const LEGACY_STORE = "sessions";
const MIGRATED_KEY = "legacy-session-migrated";
export const STORE = IMPORT_REVIEW_STORE;
export const ACTIVE_KEY = "active";
export const SUMMARY_KEY = "pending-count";
export const SELECTED_KEY = "selected-object";
export const REVIEW_STAMP_KEY = "active-version";
export { requestResult, transactionDone };

export function importReviewPendingCount(
  session: ImportReviewSession | undefined,
): number {
  return (
    session?.objectOrder.filter(
      (id) => (session.statusByObjectId[id] ?? "PENDING") === "PENDING",
    ).length ?? 0
  );
}

async function readLegacySession(): Promise<ImportReviewSession | undefined> {
  const request = indexedDB.open(LEGACY_NAME, 1);
  request.onupgradeneeded = () =>
    request.result.createObjectStore(LEGACY_STORE);
  const database = await requestResult(request);
  try {
    const transaction = database.transaction(LEGACY_STORE);
    const done = transactionDone(transaction);
    const session = await requestResult<ImportReviewSession | undefined>(
      transaction.objectStore(LEGACY_STORE).get(ACTIVE_KEY),
    );
    await done;
    return session;
  } finally {
    database.close();
  }
}

async function migrateLegacySession(database: IDBDatabase): Promise<void> {
  const check = database.transaction(STORE);
  const checked = transactionDone(check);
  const migrated = await requestResult(
    check.objectStore(STORE).getKey(MIGRATED_KEY),
  );
  await checked;
  if (migrated !== undefined) return;

  const legacy = await readLegacySession();
  const transaction = database.transaction(STORE, "readwrite");
  const done = transactionDone(transaction);
  const store = transaction.objectStore(STORE);
  try {
    // Another panel may have migrated the legacy database while it was read.
    if ((await requestResult(store.getKey(MIGRATED_KEY))) === undefined) {
      if (legacy) store.put(legacy, ACTIVE_KEY);
      store.put(importReviewPendingCount(legacy), SUMMARY_KEY);
      store.put(true, MIGRATED_KEY);
    }
    await done;
  } catch (error) {
    await abortTransaction(transaction, done);
    throw error;
  }
}

let migration: Promise<void> | undefined;
export async function openDatabase(): Promise<IDBDatabase> {
  const database = await openDraftDatabase();
  try {
    migration ??= migrateLegacySession(database).catch((error) => {
      migration = undefined;
      throw error;
    });
    await migration;
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
