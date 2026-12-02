import { persistReviewedCommit } from "../backend-sync/client";
import { clearActiveDraft } from "../commits/draftStore";
import { stampLastCheckedAt } from "../commits/lastChecked";
import {
  migrateFileClassificationsToDocumentRequirements,
  migrateFileMetadataInference,
  migrateFundingRefundRanges,
  migrateMultiOperatorAssignments,
  migratePlannedRecruitmentRanges,
  migrateRecruitmentStatusesAndOperatorContacts,
} from "../domain/stateMigrations";
import { LEGACY_STORAGE_KEY } from "../storage/constants";
import { publishWorkspaceState } from "../storage/workspaceEvents";
import type { LegacyStorageState } from "../types/legacy-storage";

/**
 * Compatibility snapshot for startup/migration. Hot draft updates use runtime
 * messages; SQLite and IndexedDB remain the authoritative stores.
 */
export const STORAGE_KEY = LEGACY_STORAGE_KEY;

const DB_SERVICE_URL = "http://127.0.0.1:8765";

export interface WorkspaceStorageInfo {
  engine: "sqlite-file";
  schemaVersion: number;
  bytes: number;
  path: string;
  revision: number;
  objects: number;
  rules: number;
}

function assertLegacyState(value: unknown): asserts value is LegacyStorageState {
  const state = value as LegacyStorageState | undefined;
  if (
    !state ||
    state.version !== 1 ||
    !Number.isInteger(state.revision) ||
    !Array.isArray(state.objects) ||
    !Array.isArray(state.rules)
  ) {
    throw new Error("Unsupported stored data format.");
  }
  migrateFundingRefundRanges(state);
  migratePlannedRecruitmentRanges(state);
  migrateFileMetadataInference(state);
  migrateFileClassificationsToDocumentRequirements(state);
  migrateRecruitmentStatusesAndOperatorContacts(state);
  migrateMultiOperatorAssignments(state);
}

function emptyState(): LegacyStorageState {
  return {
    version: 1,
    revision: 0,
    objects: [],
    rules: [],
    geographies: [],
    operatorAssignments: [],
    operatorContacts: [],
    fileSources: [],
    importSources: [],
    financingRules: [],
    serviceCategories: [],
    documentRequirements: [],
    fieldEvidence: [],
  };
}

function serviceUnavailable(cause?: unknown): Error {
  const suffix = cause instanceof Error ? ` (${cause.message})` : "";
  return new Error(
    `Burbot local DB service is not running. Start it with \"npm run db\".${suffix}`,
  );
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(`${DB_SERVICE_URL}${path}`, init);
  } catch (cause) {
    throw serviceUnavailable(cause);
  }
}

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch {
    // Fall through to status text.
  }
  return response.statusText || `HTTP ${response.status}`;
}

/**
 * Best-effort compatibility mirror for the legacy sidepanel listeners.
 *
 * A failure here must never invalidate a draft already persisted in IndexedDB
 * or a state already committed to SQLite. The authoritative stores are the
 * active IndexedDB draft and the local SQLite file respectively.
 */
async function writeLegacyMirror(state: LegacyStorageState): Promise<void> {
  try {
    await browser.storage.local.set({ [LEGACY_STORAGE_KEY]: state });
  } catch (cause) {
    console.warn("Could not update the legacy Burbot UI mirror.", cause);
  }
}

export const publishUiState = publishWorkspaceState;

async function loadRemoteState(): Promise<LegacyStorageState | null> {
  const response = await request("/state");
  if (response.status === 204) return null;
  if (!response.ok) throw new Error(await readError(response));

  const value: unknown = await response.json();
  assertLegacyState(value);
  return value;
}

async function saveRemoteState(state: LegacyStorageState, expectedRevision?: number): Promise<void> {
  assertLegacyState(state);
  const response = await request("/state", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      ...(expectedRevision !== undefined ? { "If-Match": `"${expectedRevision}"` } : {}),
    },
    body: JSON.stringify(state),
  });
  if (!response.ok) throw new Error(await readError(response));
}

/** Read only the state currently committed to the SQLite file. */
export async function loadCommittedState(): Promise<LegacyStorageState | null> {
  return loadRemoteState();
}

export async function loadState(): Promise<LegacyStorageState> {
  const remote = await loadRemoteState();
  if (remote) {
    await writeLegacyMirror(remote);
    return remote;
  }

  // One-time migration from the pre-file-SQLite extension state.
  const legacy = (await browser.storage.local.get(LEGACY_STORAGE_KEY))[
    LEGACY_STORAGE_KEY
  ] as LegacyStorageState | undefined;

  if (legacy) {
    assertLegacyState(legacy);
    const { convertStoredGeographies } = await import("../domain/geographyCatalog.js");
    const canonical = convertStoredGeographies(legacy);
    await saveRemoteState(canonical);
    await writeLegacyMirror(canonical);
    return canonical;
  }

  const empty = emptyState();
  await saveRemoteState(empty);
  await writeLegacyMirror(empty);
  return empty;
}

/**
 * Immediate write kept for initialization/migration utilities.
 * Interactive workspace edits should go through a draft commit instead.
 */
export async function saveState(state: LegacyStorageState): Promise<void> {
  await saveRemoteState(state, state.revision - 1);
  await writeLegacyMirror(state);
  await publishUiState(state);
}

/**
 * Finalizes one staged commit and its outbox entries in the SQLite service.
 * Verify the draft revision before materializing the reviewed state.
 */
export async function commitState(
  baseRevision: number,
  workingState: LegacyStorageState,
  reviewedObjectIds?: string[],
): Promise<LegacyStorageState> {
  assertLegacyState(workingState);
  const current = await loadRemoteState();
  const currentRevision = current?.revision ?? 0;
  if (currentRevision !== baseRevision) {
    throw new Error(
      `Commit conflict: SQLite is at revision ${currentRevision}, while this commit started from revision ${baseRevision}. Export the View before closing it to keep its changes.`,
    );
  }

  const checkedAt = new Date().toISOString();
  const committed = stampLastCheckedAt(
    current ?? emptyState(),
    workingState,
    checkedAt,
  );
  committed.revision = baseRevision + 1;
  await persistReviewedCommit(current, committed, baseRevision, reviewedObjectIds);
  await writeLegacyMirror(committed);
  return committed;
}

export async function resetWorkspaceStorage(): Promise<void> {
  const response = await request("/state", { method: "DELETE" });
  if (!response.ok && response.status !== 204) {
    throw new Error(await readError(response));
  }
  await clearActiveDraft();
  await browser.storage.local.remove(LEGACY_STORAGE_KEY);
}

export async function workspaceStorageInfo(): Promise<WorkspaceStorageInfo> {
  const response = await request("/info");
  if (!response.ok) throw new Error(await readError(response));

  const value = (await response.json()) as Partial<WorkspaceStorageInfo>;
  if (
    value.engine !== "sqlite-file" ||
    typeof value.schemaVersion !== "number" ||
    typeof value.bytes !== "number" ||
    typeof value.path !== "string" ||
    typeof value.revision !== "number" ||
    typeof value.objects !== "number" ||
    typeof value.rules !== "number"
  ) {
    throw new Error("Invalid response from Burbot local DB service.");
  }

  return value as WorkspaceStorageInfo;
}
