import { workspaceStorageInfo } from "../api/storage";
import { withWorkspaceCommitLock } from "../storage/workspaceCommitLock";
import { DRAFT_STORE, abortTransaction } from "../storage/draftDatabase";
import {
  DRAFT_STAMP_KEY,
  normalizeReadDraft,
  readDraftRecord,
  writeDraftRecord,
} from "../commits/draftStore";
import { normalizeDraftWorkingRevision } from "../commits/normalize";
import type { DraftCommit } from "../types/commit";
import type { ImportReviewSession } from "../types/importReview";
import {
  ACTIVE_KEY,
  openDatabase,
  requestResult,
  REVIEW_STAMP_KEY,
  SELECTED_KEY,
  STORE,
  transactionDone,
} from "./reviewDatabase";
import { normalizeImportReview, writeImportReviewRecord } from "./reviewStore";

interface ApprovalVersions {
  draftStamp?: string;
  reviewStamp?: string;
}

export async function readImportApprovalState() {
  const database = await openDatabase();
  try {
    const transaction = database.transaction([DRAFT_STORE, STORE]);
    const done = transactionDone(transaction);
    const drafts = transaction.objectStore(DRAFT_STORE);
    const reviews = transaction.objectStore(STORE);
    try {
      const [draft, session, draftStamp, reviewStamp, selected] =
        await Promise.all([
          readDraftRecord(drafts),
          requestResult<ImportReviewSession | undefined>(
            reviews.get(ACTIVE_KEY),
          ),
          requestResult<string | undefined>(drafts.get(DRAFT_STAMP_KEY)),
          requestResult<string | undefined>(reviews.get(REVIEW_STAMP_KEY)),
          requestResult<{ id: string; sessionId: string } | undefined>(
            reviews.get(SELECTED_KEY),
          ),
        ]);
      await done;
      return {
        draft: draft ? await normalizeReadDraft(draft, draftStamp) : null,
        session: session ? normalizeImportReview(session, selected) : null,
        versions: { draftStamp, reviewStamp },
      };
    } catch (error) {
      await done.catch(() => undefined);
      throw error;
    }
  } finally {
    database.close();
  }
}

export function persistImportApproval(
  expected: ApprovalVersions,
  draft: DraftCommit,
  session: ImportReviewSession,
): Promise<void> {
  return withWorkspaceCommitLock(async () => {
    const saved = await workspaceStorageInfo();
    if (saved.revision !== draft.baseRevision) {
      throw new Error(
        "Dane w SQLite zmieniły się od rozpoczęcia pracy w View. Odśwież View i sprawdź porównanie ponownie.",
      );
    }
    await saveApproval(expected, draft, session);
  });
}

async function saveApproval(
  expected: ApprovalVersions,
  draft: DraftCommit,
  session: ImportReviewSession,
) {
  normalizeDraftWorkingRevision(draft);
  const database = await openDatabase();
  try {
    const transaction = database.transaction(
      [DRAFT_STORE, STORE],
      "readwrite",
      { durability: "strict" },
    );
    const done = transactionDone(transaction);
    const drafts = transaction.objectStore(DRAFT_STORE);
    const reviews = transaction.objectStore(STORE);
    try {
      const [draftStamp, reviewStamp] = await Promise.all([
        requestResult<string | undefined>(drafts.get(DRAFT_STAMP_KEY)),
        requestResult<string | undefined>(reviews.get(REVIEW_STAMP_KEY)),
      ]);
      if (
        draftStamp !== expected.draftStamp ||
        reviewStamp !== expected.reviewStamp
      ) {
        throw new Error(
          "View lub import zmieniły się podczas przeglądu. Odśwież porównanie i spróbuj ponownie.",
        );
      }
      await writeDraftRecord(drafts, draft);
      writeImportReviewRecord(reviews, session);
      await done;
    } catch (error) {
      await abortTransaction(transaction, done);
      throw error;
    }
  } finally {
    database.close();
  }
}
