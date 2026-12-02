import {
  migrateFileClassificationsToDocumentRequirements,
  migrateFundingRefundRanges,
} from "../domain/stateMigrations";
import type { ImportReviewSession } from "../types/importReview";
import { abortTransaction } from "../storage/draftDatabase";
import {
  ACTIVE_KEY,
  importReviewPendingCount,
  openDatabase,
  requestResult,
  REVIEW_STAMP_KEY,
  SELECTED_KEY,
  STORE,
  SUMMARY_KEY,
  transactionDone,
} from "./reviewDatabase";

export function normalizeImportReview(
  session: ImportReviewSession,
  selected?: { id: string; sessionId: string },
) {
  if (
    selected &&
    selected.sessionId === session.id &&
    session.objectOrder.includes(selected.id)
  ) {
    session.selectedObjectId = selected.id;
  }
  migrateFundingRefundRanges(session.previewState);
  migrateFileClassificationsToDocumentRequirements(session.previewState);
  session.importedFieldsByObjectId ||= {};
  session.importedFinancingFieldsByObjectId ||= {};
  return session;
}

export async function readImportReview(): Promise<ImportReviewSession | null> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE);
    const done = transactionDone(transaction);
    const store = transaction.objectStore(STORE);
    const [value, selected] = await Promise.all([
      requestResult<ImportReviewSession | undefined>(store.get(ACTIVE_KEY)),
      requestResult<{ id: string; sessionId: string } | undefined>(
        store.get(SELECTED_KEY),
      ),
    ]);
    await done;
    return value ? normalizeImportReview(value, selected) : null;
  } finally {
    database.close();
  }
}

export function writeImportReviewRecord(
  store: IDBObjectStore,
  session?: ImportReviewSession,
) {
  if (session) store.put(session, ACTIVE_KEY);
  else store.delete(ACTIVE_KEY);
  store.delete(SELECTED_KEY);
  store.put(importReviewPendingCount(session), SUMMARY_KEY);
  store.put(crypto.randomUUID(), REVIEW_STAMP_KEY);
}

type ReviewIdentity = Pick<ImportReviewSession, "id" | "updatedAt">;

export async function writeImportReview(
  session: ImportReviewSession,
  expected?: ReviewIdentity,
): Promise<void> {
  normalizeImportReview(session);
  await saveReview(session, expected);
}

async function saveReview(
  session?: ImportReviewSession,
  expected?: ReviewIdentity,
): Promise<void> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE, "readwrite");
    const done = transactionDone(transaction);
    try {
      const store = transaction.objectStore(STORE);
      if (expected) {
        const current = await requestResult<ImportReviewSession | undefined>(
          store.get(ACTIVE_KEY),
        );
        if (
          current?.id !== expected.id ||
          current?.updatedAt !== expected.updatedAt
        ) {
          throw new Error(
            "Import Review zmienił się w innym panelu. Spróbuj ponownie.",
          );
        }
      }
      writeImportReviewRecord(store, session);
      await done;
    } catch (error) {
      await abortTransaction(transaction, done);
      throw error;
    }
  } finally {
    database.close();
  }
}

export function clearImportReview(): Promise<void> {
  return saveReview();
}

export async function saveImportReviewSelection(
  sessionId: string,
  id: string,
): Promise<void> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE, "readwrite");
    const done = transactionDone(transaction);
    transaction.objectStore(STORE).put({ sessionId, id }, SELECTED_KEY);
    await done;
  } finally {
    database.close();
  }
}
