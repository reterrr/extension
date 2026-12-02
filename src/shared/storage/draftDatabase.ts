const DB_NAME = "burbot-commits";
const DB_VERSION = 2;
export const DRAFT_STORE = "drafts";
export const IMPORT_REVIEW_STORE = "import-review";

export function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

export function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed."));
  });
}

export async function openDraftDatabase(): Promise<IDBDatabase> {
  const request = indexedDB.open(DB_NAME, DB_VERSION);
  request.onupgradeneeded = () => {
    const database = request.result;
    for (const store of [DRAFT_STORE, IMPORT_REVIEW_STORE]) {
      if (!database.objectStoreNames.contains(store))
        database.createObjectStore(store);
    }
  };
  return requestResult(request);
}

export async function abortTransaction(
  transaction: IDBTransaction,
  done: Promise<void>,
) {
  try {
    transaction.abort();
  } catch {
    /* The transaction may have already finished. */
  }
  await done.catch(() => undefined);
}
