import { withWorkspaceCommitLock } from "../shared/storage/workspaceCommitLock";
import { installSnapshotBridge } from "./snapshot-bridge";
import { installContinuousSync, wakeAfterCommit } from "./continuous-sync";
import { commitSummary } from "../shared/commits/summary";
import { createActiveTabHighlightSync } from "./activeTabHighlights";
import "../shared/domain/schema.js";
import "../shared/domain/geographyRuntime";
import "../shared/domain/core.js";
import {
  STORAGE_KEY,
  commitState,
  loadState,
  publishUiState,
} from "../shared/api/storage";
import {
  clearActiveDraft,
  readActiveDraft,
  writeActiveDraft,
} from "../shared/commits/draftStore";
import { commitSessionView } from "../shared/commits/session";
import { isWorkspaceStateMessage } from "../shared/storage/workspaceEvents";
import {
  decideReviewChange,
  decideAllReviewChanges,
  refreshReviewDecisions,
  validateReviewSelection,
} from "../shared/commits/review";
import {
  applyStagedObjects,
  changedObjectIds,
  discardViewObject,
  hasViewChanges,
  missingReferences,
  rebaseCommittedObjects,
  stageObject,
  unstageObject,
} from "../shared/commits/staging";
import { createCapturedExtractionInput } from "../shared/extraction/rules";
import { mutateSelectorState, SELECTOR_WRITE_OPERATIONS } from "../shared/selectors/repository";
import {
  FILE_METADATA_INFERENCE_VERSION,
  inferFileMetadataFromName,
  isFileClientRequirement,
  isFilePurpose,
  isFileSignatureRequirement,
} from "../shared/fileMetadata";
import { inheritProjectFilesAsCopies } from "../shared/fileInheritance";
import {
  documentRequirementFromFile,
  emptyDocumentRequirement,
  isDocumentFulfillmentMode,
  isDocumentRequirement,
  isDocumentResponsibility,
  isDocumentSignatureRequirement,
} from "../shared/documentRequirements";
import {
  copyProjectConditionsToRecruitment,
  copyProjectFundingMetadataToRecruitment,
  copyProjectFundingToRecruitment,
  copyProjectGeographiesToRecruitment,
} from "../shared/configurationInheritance";
import { draftEvidenceSelector } from "../shared/import/selectorDraft";
import { hasTextEvidence, sourceIdentity } from "../shared/import/provenance.js";
import type { SelectorVersion } from "../../packages/monitoring-agent/src/shared/types/selectors";
import { discardStaleImportedEvidence } from "../shared/import/evidence";
import { importDocumentIntoState } from "../shared/import/format";
import { isPickerSelectionResponse } from "../shared/messaging/picker";
import {
  IMPORT_EVIDENCE_LOCATOR_STORAGE_KEY,
  buildImportedEvidenceAnchorRequests,
  buildStoredSelectorHighlights,
  importedEvidenceLocatorKeys,
} from "../shared/selectorHighlights.js";
import {
  OBJECT_VIEW_STORAGE_KEY,
  addObjectToView,
} from "../shared/search/objectView.js";
import {
  assignPdfRuleIntoState,
  type AssignPdfRuleMessage,
} from "../shared/pdf/assignPdfRule";
import { createRemoteFileSourceCandidate } from "../shared/sources/remoteFile";
import type { DraftCommit } from "../shared/types/commit";
import type { FocusPayload } from "../shared/types/domain";
import type { CapturedExtractionInput } from "../shared/types/extraction";
import type { LegacyStorageState } from "../shared/types/legacy-storage";

const CREATE_TYPES = ["project", "recruitment", "operator"] as const;
type CreateObjectType = (typeof CREATE_TYPES)[number];

const ALLOWED_WRITES = new Set<string>([
  ...SELECTOR_WRITE_OPERATIONS,
  "IMPORT",
  "SELECTOR_DRAFT_FROM_EVIDENCE",
  "ASSIGN",
  "ASSIGN_PDF",
  "EDIT",
  "APPLY",
  "DELETE",
  "ADD_OPERATOR_ASSIGNMENT",
  "REMOVE_OPERATOR_ASSIGNMENT",
  "ADD_GEOGRAPHY",
  "INHERIT_PROJECT_GEOGRAPHY",
  "REMOVE_GEOGRAPHY",
  "ADD_FILE_SOURCE",
  "UPDATE_FILE_SOURCE",
  "REMOVE_FILE_SOURCE",
  "INHERIT_PROJECT_FILES",
  "ADD_SERVICE_CATEGORY",
  "UPDATE_SERVICE_CATEGORY",
  "REMOVE_SERVICE_CATEGORY",
  "SET_FUNDING_SERVICE",
  "ADD_DOCUMENT_REQUIREMENT",
  "UPDATE_DOCUMENT_REQUIREMENT",
  "REMOVE_DOCUMENT_REQUIREMENT",
  "ADD_OPERATOR_CONTACT",
  "REMOVE_OPERATOR_CONTACT",
  "ADD_FUNDING",
  "INHERIT_PROJECT_FUNDING",
  "INHERIT_PROJECT_FUNDING_METADATA",
  "INHERIT_PROJECT_CONDITIONS",
  "REMOVE_FUNDING",
  "ADD_FIELD_EVIDENCE",
  "REMOVE_FIELD_EVIDENCE",
]);

interface SelectionContextInfo {
  frameId?: number;
  selectionText?: string;
  frameUrl?: string;
  pageUrl?: string;
}

interface SelectionTab {
  id?: number;
  windowId?: number;
  url?: string;
}

const focusKey = (windowId: number) => `burbot:focus:${windowId}`;
let queue: Promise<unknown> = Promise.resolve();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCreateObjectType(value: string): value is CreateObjectType {
  return CREATE_TYPES.some((objectType) => objectType === value);
}

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const task = queue.then(work);
  queue = task.catch(() => undefined);
  return task;
}

function cloneState(state: LegacyStorageState): LegacyStorageState {
  return JSON.parse(JSON.stringify(state)) as LegacyStorageState;
}
function validateCommittedReferences(state: LegacyStorageState): void {
  const missing = missingReferences(
    state,
    BurbotSchema as Record<
      string,
      { fields?: Record<string, { type?: string; label?: string }> }
    >,
  );
  if (!missing.length) return;

  const first = missing[0];
  const object = state.objects.find((entry) => entry.id === first.objectId);
  const definition = BurbotSchema[object?.type ?? ""]?.fields?.[first.field];
  throw new Error(
    `Nie można zapisać: „${object ? BurbotCore.displayName(object) : first.objectId}” wskazuje przez pole „${definition?.label ?? first.field}” na niezapisany obiekt. Zaznacz także powiązany obiekt w Zapisie zmian albo odłóż tę zmianę.`,
  );
}


async function broadcast(message: Record<string, unknown>): Promise<void> {
  await browser.runtime.sendMessage(message).catch(() => undefined);
}

async function focus(windowId: number, value: FocusPayload): Promise<void> {
  await browser.storage.session.set({ [focusKey(windowId)]: value });
  await broadcast({ type: "BURBOT_FOCUS", windowId, ...value });
}

async function addObjectToActiveView(
  objectId: string,
  state: LegacyStorageState,
): Promise<void> {
  const stored = await browser.storage.session.get(OBJECT_VIEW_STORAGE_KEY);
  const next = addObjectToView(
    stored[OBJECT_VIEW_STORAGE_KEY],
    objectId,
    state.objects,
  );
  await browser.storage.session.set({
    [OBJECT_VIEW_STORAGE_KEY]: next,
  });
}

async function focusCreatedObject(
  windowId: number,
  tabId: number,
  objectId: string,
  state: LegacyStorageState,
  note: string,
): Promise<void> {
  await addObjectToActiveView(objectId, state);
  await focus(windowId, {
    objectId,
    tabId,
    stamp: crypto.randomUUID(),
    note,
  });
}

async function notifyCommitChanged(): Promise<void> {
  await broadcast({ type: "BURBOT_COMMIT_CHANGED" });
}

let selectorHighlightState: LegacyStorageState | null = null;

type EvidenceLocatorRecord = {
  pageUrl: string;
  selector: string;
  selectorFallbacks?: string[];
  quote?: { exact: string; prefix: string; suffix: string };
  resolvedAt: string;
};

type EvidenceLocatorCache = Record<string, EvidenceLocatorRecord>;
type ResolvedEvidenceLocator = EvidenceLocatorRecord & {
  key: string;
  draftVersion?: SelectorVersion;
  rawValue?: string;
};

let evidenceLocatorCache: EvidenceLocatorCache | null = null;
const evidenceLocatorSyncByTab = new Map<number, Promise<EvidenceLocatorCache>>();

async function readEvidenceLocatorCache(): Promise<EvidenceLocatorCache> {
  if (evidenceLocatorCache) return evidenceLocatorCache;
  const stored = await browser.storage.local.get(
    IMPORT_EVIDENCE_LOCATOR_STORAGE_KEY,
  );
  const value = stored[IMPORT_EVIDENCE_LOCATOR_STORAGE_KEY];
  evidenceLocatorCache =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as EvidenceLocatorCache)
      : {};
  return evidenceLocatorCache;
}

async function writeEvidenceLocatorCache(
  cache: EvidenceLocatorCache,
): Promise<void> {
  evidenceLocatorCache = cache;
  await browser.storage.local.set({
    [IMPORT_EVIDENCE_LOCATOR_STORAGE_KEY]: cache,
  });
}

async function requestEvidenceLocators(
  tabId: number,
  items: unknown[],
  current: () => boolean,
): Promise<ResolvedEvidenceLocator[]> {
  const send = async () =>
    (await browser.tabs.sendMessage(tabId, {
      type: "BURBOT_MATERIALIZE_IMPORT_EVIDENCE",
      items,
    })) as {
      ok?: boolean;
      locators?: ResolvedEvidenceLocator[];
    };

  if (!current()) return [];
  let response;
  try {
    response = await send();
  } catch {
    if (!current()) return [];
    await browser.scripting.executeScript({
      target: { tabId },
      files: ["evidence-locator.js"],
    });
    if (!current()) return [];
    response = await send();
  }

  return response?.ok && Array.isArray(response.locators)
    ? response.locators
    : [];
}

async function selectorDraftFromEvidence(
  state: LegacyStorageState, message: Record<string, unknown>, now: string,
): Promise<LegacyStorageState> {
  const object = state.objects.find((entry) => entry.id === message.objectId);
  const field = message.field;
  const tabId = message.tabId;
  if (!object || typeof field !== "string" || typeof tabId !== "number" ||
      message.expectedRevision !== state.revision)
    throw new Error("Dane zmieniły się. Otwórz ponownie dowód w Import Review.");
  const location = message.targetImportKey;
  const entries = location === undefined
    ? (object.evidence?.[field] ?? []).map((proof) => ({ proof, target: undefined }))
    : (state.importTargetEvidence ?? []).filter((proof) =>
        proof.objectId === object.id && proof.target.kind === "funding" &&
        proof.targetImportKey === location && proof.field === field,
      ).map((proof) => ({ proof, target: proof.target }));
  const sources = new Map((state.importSources ?? []).map((source) => [source.id, source]));
  const sourceUrl = sourceIdentity(message.url);
  const matches = entries.filter(({ proof }) => {
    const source = proof.sourceId && sources.get(proof.sourceId);
    return source && source.type === "HTML" && sourceIdentity(source.url) === sourceUrl &&
      hasTextEvidence(proof) && proof.provenance?.mode === "copy" && proof.provenance.value_status === "verified" &&
      proof.charStart === message.charStart && proof.charEnd === message.charEnd &&
      proof.rawValue === message.rawValue && source.snapshot.contentHash === message.sourceHash;
  });
  const selected = matches[0];
  const locations = new Set(matches.map(({ target, proof }) => JSON.stringify([target?.id, proof.sourceId])));
  if (!selected || locations.size > 1 || !hasTextEvidence(selected.proof))
    throw new Error("To pole nie ma jednoznacznego, zatwierdzonego cytatu HTML dla tej wartości.");
  const tab = await browser.tabs.get(tabId);
  if (!sourceUrl || sourceIdentity(tab.url) !== sourceUrl || tab.status !== "complete")
    throw new Error("Otwórz najpierw stronę źródłową.");
  const snapshot = sources.get(selected.proof.sourceId)!.snapshot;
  const text = Array.from(snapshot.text);
  const start = selected.proof.charStart;
  const end = selected.proof.charEnd;
  const [locator] = await requestEvidenceLocators(tabId, [{
    key: "selector-draft", objectId: object.id, field,
    sourceUrl, strict: true, draft: true,
    quote: { exact: selected.proof.rawValue,
      prefix: text.slice(Math.max(0, start - 80), start).join(""),
      suffix: text.slice(end, end + 80).join("") },
  }], () => true);
  if (!locator?.draftVersion || locator.draftVersion.status !== "draft" || typeof locator.rawValue !== "string" ||
      sourceIdentity(locator.pageUrl) !== sourceUrl || sourceIdentity((await browser.tabs.get(tabId)).url) !== sourceUrl)
    throw new Error("Cytat nie wskazuje jednoznacznego lokatora na aktualnej stronie.");
  return draftEvidenceSelector(state, object, field, selected.target, locator.pageUrl, locator.draftVersion, locator.rawValue, now);
}

async function materializeImportedEvidenceForTab(
  tabId: number,
  pageUrl: string,
  state: LegacyStorageState,
  current: () => boolean,
): Promise<EvidenceLocatorCache> {
  const running = evidenceLocatorSyncByTab.get(tabId);
  if (running) return running;

  const task = (async () => {
    const cache = { ...(await readEvidenceLocatorCache()) };
    const liveKeys = importedEvidenceLocatorKeys(state);
    let changed = false;
    for (const key of Object.keys(cache)) {
      if (!liveKeys.has(key)) {
        delete cache[key];
        changed = true;
      }
    }

    const requests = buildImportedEvidenceAnchorRequests(
      state,
      pageUrl,
      cache,
    );
    if (!requests.length) {
      if (changed) await writeEvidenceLocatorCache(cache);
      return cache;
    }

    let resolved: ResolvedEvidenceLocator[] = [];
    try {
      resolved = await requestEvidenceLocators(tabId, requests, current);
    } catch {
      if (!current()) return cache;
    }

    if (!current()) return cache;
    const resolvedByKey = new Map(
      resolved.map((locator) => [String(locator.key), locator]),
    );

    for (const request of requests) {
      const key = String(request.key);
      const locator = resolvedByKey.get(key);
      if (locator) {
        const { key: _key, ...stored } = locator;
        const previous = cache[key];
        if (JSON.stringify(previous) !== JSON.stringify(stored)) {
          cache[key] = stored;
          changed = true;
        }
      } else if (cache[key]) {
        // A cached locator that no longer resolves should not force a broken
        // selector. Remove it so quote evidence can act as the fallback until
        // the page can be materialized again.
        delete cache[key];
        changed = true;
      }
    }

    if (changed) await writeEvidenceLocatorCache(cache);
    return cache;
  })().finally(() => {
    evidenceLocatorSyncByTab.delete(tabId);
  });

  evidenceLocatorSyncByTab.set(tabId, task);
  return task;
}

async function sendSelectorHighlights(
  tabId: number,
  pageUrl: string,
  state: LegacyStorageState,
  current: () => boolean,
): Promise<void> {
  if (!current()) return;
  const locatorCache = await materializeImportedEvidenceForTab(
    tabId,
    pageUrl,
    state,
    current,
  );
  if (!current()) return;
  const highlights = buildStoredSelectorHighlights(
    state,
    pageUrl,
    locatorCache,
  );

  try {
    await browser.tabs.sendMessage(tabId, {
      type: "BURBOT_SHOW_SELECTOR_HIGHLIGHTS",
      highlights,
    });
    return;
  } catch {
    // The runtime is injected lazily on ordinary webpages.
  }

  if (!highlights.length || !current()) return;
  try {
    await browser.scripting.executeScript({
      target: { tabId },
      files: ["selector-highlights.js"],
    });
    if (!current()) return;
    await browser.tabs.sendMessage(tabId, {
      type: "BURBOT_SHOW_SELECTOR_HIGHLIGHTS",
      highlights,
    });
  } catch {
    // Navigation/restricted tabs can disappear between query and injection.
  }
}

const activeHighlights = createActiveTabHighlightSync<LegacyStorageState>({
  async activeTab(windowId) {
    return (await browser.tabs.query({ active: true, windowId }))[0];
  },
  async state() {
    if (selectorHighlightState) return selectorHighlightState;
    const state = await workspaceState();
    return selectorHighlightState ??= state;
  },
  sync: sendSelectorHighlights,
  async clear(tabId) {
    // Never inject a runtime just to clear a tab that has not used it.
    await Promise.allSettled([
      browser.tabs.sendMessage(tabId, { type: "BURBOT_SHOW_SELECTOR_HIGHLIGHTS", highlights: [] }),
      browser.tabs.sendMessage(tabId, { type: "BURBOT_SHOW_IMPORT_REVIEW_HIGHLIGHTS", highlights: [] }),
    ]);
  },
});

function queueSelectorHighlightSync(state?: LegacyStorageState): void {
  if (state) selectorHighlightState = state;
  activeHighlights.request();
}

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== "burbot-workspace" ||
      port.sender?.id !== browser.runtime.id ||
      !port.sender.url?.startsWith(browser.runtime.getURL("sidepanel.html"))) return;
  let unwatch: (() => void) | undefined;
  port.onMessage.addListener((message: { windowId?: number }) => {
    if (unwatch || !Number.isInteger(message?.windowId)) return;
    unwatch = activeHighlights.watch(message.windowId!);
  });
  port.onDisconnect.addListener(() => unwatch?.());
});

async function workspaceState(): Promise<LegacyStorageState> {
  const draft = await readActiveDraft();
  if (draft) return draft.workingState;
  return loadState();
}

async function ensureDraft(): Promise<DraftCommit> {
  const existing = await readActiveDraft();
  if (existing) return existing;

  const baseState = await loadState();
  const now = new Date().toISOString();
  const draft: DraftCommit = {
    id: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
    baseRevision: baseState.revision,
    baseState: cloneState(baseState),
    workingState: cloneState(baseState),
    stagedObjectIds: [],
  };
  await writeActiveDraft(draft);
  await publishUiState(draft.workingState);
  await notifyCommitChanged();
  return draft;
}

async function requireDraft(): Promise<DraftCommit> {
  const draft = await readActiveDraft();
  if (!draft) {
    throw new Error('Uruchom View przed zmianą obiektów.');
  }
  return draft;
}

async function saveDraftState(
  draft: DraftCommit,
  state: LegacyStorageState,
): Promise<LegacyStorageState> {
  draft.workingState = state;
  refreshReviewDecisions(draft);
  draft.updatedAt = new Date().toISOString();
  await writeActiveDraft(draft);
  await publishUiState(state);
  queueSelectorHighlightSync(state);
  await notifyCommitChanged();
  return state;
}

function mutateFileSource(
  original: LegacyStorageState,
  message: Record<string, unknown>,
  now: string,
): LegacyStorageState {
  if (message.expectedRevision !== original.revision) {
    throw new Error(
      "Data changed in another panel. Review the refreshed values and retry.",
    );
  }
  if (typeof message.objectId !== "string") throw new Error("Choose an object.");

  const state = cloneState(original);
  const object = state.objects.find((entry) => entry.id === message.objectId);
  if (!object) throw new Error("Choose an object.");

  if (message.op === "ADD_FILE_SOURCE") {
    if (!isRecord(message.file)) throw new Error("Invalid file source.");
    const file = createRemoteFileSourceCandidate(
      String(message.file.url ?? ""),
      String(message.file.sourcePageUrl ?? ""),
      typeof message.file.name === "string" ? message.file.name : undefined,
      message.file.fileType,
    );
    const sources = (state.fileSources ||= []);
    if (
      sources.some(
        (source) => source.objectId === object.id && source.url === file.url,
      )
    ) {
      throw new Error("This file source is already attached to the object.");
    }
    sources.push({
      id: crypto.randomUUID(),
      objectId: object.id,
      fileType: file.fileType,
      url: file.url,
      name: file.name,
      sourcePageUrl: file.sourcePageUrl,
      addedAt: now,
      ...inferFileMetadataFromName(file.name),
      metadataInferenceVersion: FILE_METADATA_INFERENCE_VERSION,
    });
  } else if (message.op === "UPDATE_FILE_SOURCE") {
    if (typeof message.sourceId !== "string") {
      throw new Error("Source id is required.");
    }
    const source = (state.fileSources ?? []).find(
      (entry) =>
        entry.id === message.sourceId &&
        entry.objectId === object.id,
    );
    if (!source) throw new Error("File source not found.");
    if (!isRecord(message.metadata)) {
      throw new Error("Invalid file metadata.");
    }
    // Narrow once: closures do not preserve the metadata refinement.
    const metadata = message.metadata;

    const mutableSource = source as unknown as Record<string, unknown>;
    const changedFields = new Set<string>();

    const setOptionalText = (
      field: "display_name" | "intended_use" | "condition",
      maxLength = 5000,
    ) => {
      if (!Object.prototype.hasOwnProperty.call(metadata, field)) return;
      const raw = metadata[field];
      const next =
        raw === undefined || raw === null || String(raw).trim() === ""
          ? undefined
          : String(raw).replace(/\s+/g, " ").trim();
      if (next !== undefined && next.length > maxLength) {
        throw new Error(`File metadata field ${field} is too long.`);
      }
      const previous =
        typeof mutableSource[field] === "string"
          ? String(mutableSource[field])
          : undefined;
      if (previous !== next) changedFields.add(field);
      if (next === undefined) delete mutableSource[field];
      else mutableSource[field] = next;
    };

    const setOptionalEnum = (
      field: "purpose" | "client_requirement" | "signature_requirement",
      validator: (value: unknown) => boolean,
    ) => {
      if (!Object.prototype.hasOwnProperty.call(metadata, field)) return;
      const raw = metadata[field];
      const next =
        raw === undefined || raw === null || String(raw).trim() === ""
          ? undefined
          : String(raw).trim();
      const previous =
        typeof mutableSource[field] === "string"
          ? String(mutableSource[field])
          : undefined;
      if (
        next !== undefined &&
        !validator(next) &&
        next !== previous
      ) {
        throw new Error(`Unsupported value for file metadata field ${field}: ${next}`);
      }
      if (previous !== next) changedFields.add(field);
      if (next === undefined) delete mutableSource[field];
      else mutableSource[field] = next;
    };

    setOptionalText("display_name", 500);
    setOptionalText("intended_use", 5000);
    setOptionalEnum("purpose", isFilePurpose);
    setOptionalEnum("client_requirement", isFileClientRequirement);
    setOptionalEnum("signature_requirement", isFileSignatureRequirement);
    setOptionalText("condition", 1000);
    if (source.client_requirement === "Warunkowy" && !source.condition?.trim()) {
      throw new Error("Dla dokumentu warunkowego opisz, kiedy dokument jest wymagany.");
    }
    if (source.client_requirement !== "Warunkowy" && source.condition !== undefined) {
      delete source.condition;
      changedFields.add("condition");
    }

    const hasFields = metadata.has_fields;
    let nextHasFields: boolean | undefined;
    if (hasFields === undefined || hasFields === null || hasFields === "") {
      nextHasFields = undefined;
    } else if (typeof hasFields === "boolean") {
      nextHasFields = hasFields;
    } else {
      throw new Error("has_fields must be true, false or unset.");
    }
    if (source.has_fields !== nextHasFields) changedFields.add("has_fields");
    if (nextHasFields === undefined) delete source.has_fields;
    else source.has_fields = nextHasFields;

    if (changedFields.size) {
      state.importTargetEvidence = (state.importTargetEvidence ?? []).filter(
        (entry) =>
          !(
            entry.objectId === object.id &&
            entry.target?.kind === "file_source" &&
            String(entry.target.id) === source.id &&
            changedFields.has(entry.field)
          ),
      );
    }
  } else if (message.op === "REMOVE_FILE_SOURCE") {
    if (typeof message.sourceId !== "string") throw new Error("Source id is required.");
    const sourceId = message.sourceId;
    const before = state.fileSources?.length ?? 0;
    state.fileSources = (state.fileSources ?? []).filter(
      (source) => !(source.id === sourceId && source.objectId === object.id),
    );
    if (state.fileSources.length === before) throw new Error("File source not found.");

    state.rules = state.rules.filter(
      (rule) =>
        !(
          rule.objectId === object.id &&
          rule.extraction.type === "pdfText" &&
          rule.extraction.sourceId === sourceId
        ),
    );
    state.importTargetEvidence = (state.importTargetEvidence ?? []).filter(
      (entry) =>
        !(
          entry.objectId === object.id &&
          entry.target?.kind === "file_source" &&
          String(entry.target.id) === sourceId
        ),
    );
    for (const requirement of state.documentRequirements ?? []) {
      if (
        requirement.objectId !== object.id ||
        requirement.original_file_source_id !== sourceId
      ) {
        requirement.source_file_source_ids = (
          requirement.source_file_source_ids ?? []
        ).filter((id) => id !== sourceId);
        continue;
      }
      delete requirement.original_file_source_id;
      requirement.fulfillment_mode = "WITHOUT_OPERATOR_TEMPLATE";
      requirement.source_file_source_ids = (
        requirement.source_file_source_ids ?? []
      ).filter((id) => id !== sourceId);
    }
  } else if (message.op === "INHERIT_PROJECT_FILES") {
    const inherited = inheritProjectFilesAsCopies(
      state,
      object.id,
      () => crypto.randomUUID(),
      now,
    );
    if (!inherited.copied.length && !inherited.copiedRequirements.length) {
      throw new Error(
        "Brak nowych dokumentów projektu do skopiowania. Istniejące kopie naboru pozostają bez zmian.",
      );
    }
  } else {
    throw new Error("Unknown file source operation.");
  }

  object.updatedAt = now;
  state.revision++;
  return state;
}

function mutateDocumentRequirement(
  original: LegacyStorageState,
  message: Record<string, unknown>,
  now: string,
): LegacyStorageState {
  if (message.expectedRevision !== original.revision) {
    throw new Error(
      "Data changed in another panel. Review the refreshed values and retry.",
    );
  }
  if (typeof message.objectId !== "string") throw new Error("Choose an object.");

  const state = cloneState(original);
  const object = state.objects.find((entry) => entry.id === message.objectId);
  if (!object || (object.type !== "project" && object.type !== "recruitment")) {
    throw new Error("Wymagania dokumentowe są dostępne dla projektu i naboru.");
  }

  const rows = (state.documentRequirements ||= []);

  if (message.op === "ADD_DOCUMENT_REQUIREMENT") {
    const id = crypto.randomUUID();
    const importKey = `DOC_${id.replace(/-/g, "").slice(0, 16)}`;
    let row;
    if (typeof message.fileSourceId === "string" && message.fileSourceId) {
      const source = (state.fileSources ?? []).find(
        (entry) =>
          entry.id === message.fileSourceId && entry.objectId === object.id,
      );
      if (!source) throw new Error("Plik operatora nie istnieje.");
      const sourceLabel =
        (source.display_name?.trim() || source.name).trim().toLocaleLowerCase(
          "pl-PL",
        );
      if (
        rows.some((entry) => {
          if (entry.objectId !== object.id) return false;
          if (entry.original_file_source_id === source.id) return true;
          return (
            (entry.source_file_source_ids ?? []).includes(source.id) &&
            Boolean(entry.label?.trim()) &&
            entry.label.trim().toLocaleLowerCase("pl-PL") === sourceLabel
          );
        })
      ) {
        throw new Error("Ten plik ma już wymaganie dokumentowe.");
      }
      row = documentRequirementFromFile(source, id, object.id, importKey);
    } else {
      row = emptyDocumentRequirement(id, object.id, importKey);
    }
    rows.push(row);
  } else if (message.op === "UPDATE_DOCUMENT_REQUIREMENT") {
    if (typeof message.documentId !== "string") {
      throw new Error("Document id is required.");
    }
    const row = rows.find(
      (entry) =>
        entry.id === message.documentId && entry.objectId === object.id,
    );
    if (!row) throw new Error("Wymaganie dokumentowe nie istnieje.");
    if (!isRecord(message.values)) {
      throw new Error("Invalid document requirement values.");
    }

    const definitions = (globalThis.BurbotDocuments as {
      fields?: Record<string, Record<string, unknown>>;
    })?.fields ?? {};
    const changedFields = new Set<string>();

    for (const [field, raw] of Object.entries(message.values)) {
      if (
        field === "original_file_source_id" ||
        field === "source_file_source_ids"
      ) {
        continue;
      }
      const definition = definitions[field];
      if (!definition) throw new Error(`Unknown document field ${field}.`);

      let value: unknown = raw;
      if (
        raw === undefined ||
        raw === null ||
        (typeof raw === "string" && !raw.trim())
      ) {
        value = undefined;
      } else if (field === "requirement") {
        if (!isDocumentRequirement(raw)) {
          throw new Error("Nieprawidłowa wymagalność dokumentu.");
        }
      } else if (field === "fulfillment_mode") {
        if (!isDocumentFulfillmentMode(raw)) {
          throw new Error("Nieprawidłowy sposób przygotowania dokumentu.");
        }
      } else if (field === "responsibility") {
        if (!isDocumentResponsibility(raw)) {
          throw new Error("Nieprawidłowa odpowiedzialność za dokument.");
        }
      } else if (field === "signature_requirement") {
        if (!isDocumentSignatureRequirement(raw)) {
          throw new Error("Nieprawidłowe wymaganie podpisu.");
        }
      }

      const previous = (row as unknown as Record<string, unknown>)[field];
      const next =
        value === undefined
          ? undefined
          : BurbotCore.coerceField(value, definition, state);
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        changedFields.add(field);
      }
      if (next === undefined) {
        delete (row as unknown as Record<string, unknown>)[field];
      } else {
        (row as unknown as Record<string, unknown>)[field] = next;
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(
        message.values,
        "original_file_source_id",
      )
    ) {
      const raw = message.values.original_file_source_id;
      const fileId =
        raw === undefined || raw === null || String(raw).trim() === ""
          ? undefined
          : String(raw);
      if (
        fileId &&
        !(state.fileSources ?? []).some(
          (source) => source.id === fileId && source.objectId === object.id,
        )
      ) {
        throw new Error("Wybrany wzór operatora nie należy do tego obiektu.");
      }
      if (row.original_file_source_id !== fileId) {
        changedFields.add("original_file_source_id");
      }
      if (fileId) row.original_file_source_id = fileId;
      else delete row.original_file_source_id;
    }

    if (
      Object.prototype.hasOwnProperty.call(
        message.values,
        "source_file_source_ids",
      )
    ) {
      const raw = message.values.source_file_source_ids;
      if (!Array.isArray(raw)) {
        throw new Error("source_file_source_ids must be an array.");
      }
      const ids = [...new Set(raw.map(String).filter(Boolean))];
      for (const fileId of ids) {
        if (
          !(state.fileSources ?? []).some(
            (source) => source.id === fileId && source.objectId === object.id,
          )
        ) {
          throw new Error("Źródło dowodowe nie należy do tego obiektu.");
        }
      }
      if (JSON.stringify(row.source_file_source_ids ?? []) !== JSON.stringify(ids)) {
        changedFields.add("source_file_source_ids");
      }
      row.source_file_source_ids = ids;
    }

    if (
      row.requirement === "CONDITIONAL" &&
      (!row.condition || !row.condition.trim())
    ) {
      throw new Error(
        "Dla dokumentu warunkowego opisz, kiedy dokument jest wymagany.",
      );
    }

    const clearNoTemplateOnlyFields = () => {
      for (const field of [
        "delivery_stage",
        "responsibility",
        "required_evidence",
      ] as const) {
        if (
          Object.prototype.hasOwnProperty.call(
            row as unknown as Record<string, unknown>,
            field,
          )
        ) {
          delete (row as unknown as Record<string, unknown>)[field];
          changedFields.add(field);
        }
      }
    };

    if (row.fulfillment_mode === "WITHOUT_OPERATOR_TEMPLATE") {
      // Whether a document is informational is independent of whether the
      // operator supplies a template. No-template rows have only workflow data.
      if (row.original_file_source_id) changedFields.add("original_file_source_id");
      delete row.original_file_source_id;
    } else if (row.fulfillment_mode === "OPERATOR_TEMPLATE") {
      // The physical template's metadata is edited on the file source.
      // Never retain workflow fields from a no-template row.
      clearNoTemplateOnlyFields();
      for (const field of ["source_url", "source_description"] as const) {
        if ((row as unknown as Record<string, unknown>)[field] !== undefined) {
          delete (row as unknown as Record<string, unknown>)[field];
          changedFields.add(field);
        }
      }
    }

    if (
      row.fulfillment_mode === "OPERATOR_TEMPLATE" &&
      !row.original_file_source_id
    ) {
      throw new Error(
        "Dla wzoru operatora wybierz fizyczny plik będący oryginalnym wzorem.",
      );
    }

    if (
      Object.prototype.hasOwnProperty.call(message, "physicalFileSourceId") &&
      typeof message.physicalFileSourceId === "string" &&
      message.physicalFileSourceId
    ) {
      const source = (state.fileSources ?? []).find(
        (entry) =>
          entry.id === message.physicalFileSourceId &&
          entry.objectId === object.id,
      );
      if (!source) {
        throw new Error("Powiązany plik operatora nie istnieje.");
      }
      const linkedToRequirement =
        row.original_file_source_id === source.id ||
        (row.source_file_source_ids ?? []).includes(source.id);
      if (!linkedToRequirement) {
        throw new Error("Plik nie jest powiązany z tym dokumentem.");
      }

      if (row.fulfillment_mode !== "OPERATOR_TEMPLATE") {
        throw new Error("Metadane pliku można zmieniać tylko dla wzoru operatora.");
      }
      const metadataUpdates = {
        fileDisplayName: "display_name",
        filePurpose: "purpose",
        fileIntendedUse: "intended_use",
        fileHasFields: "has_fields",
        fileCondition: "condition",
      } as const;
      const changedMetadata = new Set<string>();
      for (const [inputField, field] of Object.entries(metadataUpdates)) {
        if (!Object.prototype.hasOwnProperty.call(message, inputField)) continue;
        const raw = message[inputField];
        let next: string | boolean | undefined;
        if (raw === undefined || raw === null || raw === "") {
          next = undefined;
        } else if (field === "has_fields") {
          if (typeof raw !== "boolean") {
            throw new Error("fileHasFields must be true, false or unset.");
          }
          next = raw;
        } else if (typeof raw === "string") {
          next = raw.trim();
          if (field === "display_name" && (!next || next.length > 500)) {
            throw new Error("Nazwa pliku ma nieprawidłową długość.");
          }
          if (field === "condition" && next.length > 1000) {
            throw new Error("Warunek wymagalności przekracza 1000 znaków.");
          }
          if (field === "intended_use" && next.length > 1000) {
            throw new Error("Cel dokumentu przekracza 1000 znaków.");
          }
          if (field === "purpose" && next && ![
            "Formularz do uzupełnienia", "Regulamin", "Instrukcja", "Inny dokument",
          ].includes(next)) {
            throw new Error("Nieprawidłowe przeznaczenie pliku.");
          }
        } else {
          throw new Error("Nieprawidłowa wartość metadanych pliku.");
        }
        const previous = (source as unknown as Record<string, unknown>)[field];
        if (previous !== next) {
          if (next === undefined) delete (source as unknown as Record<string, unknown>)[field];
          else (source as unknown as Record<string, unknown>)[field] = next;
          changedMetadata.add(field);
        }
      }
      if (changedMetadata.size) {
        state.importTargetEvidence = (state.importTargetEvidence ?? []).filter(
          (entry) =>
            !(
              entry.objectId === object.id &&
              entry.target?.kind === "file_source" &&
              String(entry.target.id) === source.id &&
              changedMetadata.has(entry.field)
            ),
        );
      }
    }

    if (changedFields.size) {
      state.importTargetEvidence = (state.importTargetEvidence ?? []).filter(
        (entry) =>
          !(
            entry.objectId === object.id &&
            entry.target?.kind === "document" &&
            String(entry.target.id) === row.id &&
            changedFields.has(entry.field)
          ),
      );
    }
  } else if (message.op === "REMOVE_DOCUMENT_REQUIREMENT") {
    if (typeof message.documentId !== "string") {
      throw new Error("Document id is required.");
    }
    const before = rows.length;
    state.documentRequirements = rows.filter(
      (entry) =>
        !(entry.id === message.documentId && entry.objectId === object.id),
    );
    if (state.documentRequirements.length === before) {
      throw new Error("Wymaganie dokumentowe nie istnieje.");
    }
    state.importTargetEvidence = (state.importTargetEvidence ?? []).filter(
      (entry) =>
        !(
          entry.objectId === object.id &&
          entry.target?.kind === "document" &&
          String(entry.target.id) === message.documentId
        ),
    );
  } else {
    throw new Error("Unknown document requirement operation.");
  }

  object.updatedAt = now;
  state.revision++;
  return state;
}

function mutateProjectConfigurationInheritance(
  original: LegacyStorageState,
  message: Record<string, unknown>,
  now: string,
): LegacyStorageState {
  if (message.expectedRevision !== original.revision) {
    throw new Error(
      "Data changed in another panel. Review the refreshed values and retry.",
    );
  }
  if (typeof message.objectId !== "string") {
    throw new Error("Wybierz nabór.");
  }

  const state = cloneState(original);
  const recruitment = state.objects.find(
    (object) => object.id === message.objectId,
  );
  if (!recruitment || recruitment.type !== "recruitment") {
    throw new Error("Dziedziczenie konfiguracji projektu jest dostępne dla naboru.");
  }

  if (message.op === "INHERIT_PROJECT_GEOGRAPHY") {
    if (typeof message.operatorId !== "string" || !message.operatorId) {
      throw new Error("Najpierw wybierz operatora.");
    }
    copyProjectGeographiesToRecruitment(
      state,
      recruitment.id,
      message.operatorId,
      () => crypto.randomUUID(),
      now,
    );
  } else if (message.op === "INHERIT_PROJECT_FUNDING") {
    copyProjectFundingToRecruitment(
      state,
      recruitment.id,
      () => crypto.randomUUID(),
      now,
    );
  } else if (message.op === "INHERIT_PROJECT_FUNDING_METADATA") {
    copyProjectFundingMetadataToRecruitment(state, recruitment.id);
  } else if (message.op === "INHERIT_PROJECT_CONDITIONS") {
    copyProjectConditionsToRecruitment(state, recruitment.id);
  } else {
    throw new Error("Unknown project configuration inheritance operation.");
  }

  recruitment.updatedAt = now;
  state.revision++;
  return state;
}

async function registerMenus(): Promise<void> {
  await browser.contextMenus.removeAll();
  browser.contextMenus.create({
    id: "burbot-create",
    title: "Create Burbot object",
    contexts: ["selection"],
    documentUrlPatterns: ["http://*/*", "https://*/*"],
  });

  for (const objectType of CREATE_TYPES) {
    browser.contextMenus.create({
      id: `burbot-create-${objectType}`,
      parentId: "burbot-create",
      title: BurbotSchema[objectType].label,
      contexts: ["selection"],
    });
  }
}

browser.runtime.onInstalled.addListener(() => void registerMenus().catch(console.error));
browser.runtime.onStartup.addListener(() => void registerMenus().catch(console.error));

browser.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (!tab.active || tab.windowId === undefined || !activeHighlights.hasWindow(tab.windowId)) return;
  if (change.status === "complete" || change.url) activeHighlights.request();
});

browser.tabs.onActivated.addListener(({ windowId }) => {
  if (activeHighlights.hasWindow(windowId)) activeHighlights.request();
});

async function captureInitialSelection(
  info: SelectionContextInfo,
  tab: SelectionTab,
): Promise<CapturedExtractionInput | null> {
  if (info.frameId && info.frameId !== 0) return null;
  if (tab.id === undefined) return null;

  const tabId = tab.id;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const capture = (async (): Promise<CapturedExtractionInput | null> => {
    await browser.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });

    const result: unknown = await browser.tabs.sendMessage(
      tabId,
      { type: "BURBOT_SELECTION" },
      { frameId: 0 },
    );

    if (!isPickerSelectionResponse(result) || !result.ok) return null;

    const option = result.value.options.find(
      (entry) => entry.extraction.type === "selection",
    );

    if (
      !option ||
      BurbotCore.clean(option.raw) !== BurbotCore.clean(info.selectionText)
    ) {
      return null;
    }

    const candidate = createCapturedExtractionInput(result.value, option);
    const expectedUrl = info.frameUrl ?? info.pageUrl ?? tab.url;
    return candidate.pageUrl === expectedUrl ? candidate : null;
  })().catch(() => null);

  try {
    return await Promise.race([
      capture,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 2500);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function captureCurrentSelection(tabId: number): Promise<{
  text: string;
  candidate: CapturedExtractionInput;
  pageUrl: string;
} | null> {
  await browser.scripting.executeScript({
    target: { tabId },
    files: ["content.js"],
  });
  const result: unknown = await browser.tabs.sendMessage(
    tabId,
    { type: "BURBOT_SELECTION" },
    { frameId: 0 },
  );
  if (!isPickerSelectionResponse(result) || !result.ok) return null;
  const option = result.value.options.find(
    (entry) => entry.extraction.type === "selection" && BurbotCore.clean(entry.raw),
  );
  if (!option) return null;
  const candidate = createCapturedExtractionInput(result.value, option);
  return {
    text: option.raw,
    candidate,
    pageUrl: candidate.pageUrl,
  };
}

async function createObjectInDraft(
  draft: DraftCommit,
  objectType: CreateObjectType,
  initialValue: string,
  sourceUrl: string,
  candidate: CapturedExtractionInput | null,
): Promise<LegacyStorageState> {
  const next = BurbotCore.mutate(
    draft.workingState,
    {
      op: "CREATE_FROM_SELECTION",
      expectedRevision: draft.workingState.revision,
      objectType,
      initialValue,
      sourceUrl,
      candidate,
    },
    () => crypto.randomUUID(),
    new Date().toISOString(),
  );
  return saveDraftState(draft, next);
}

browser.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab) return;

  const objectType = String(info.menuItemId).replace(/^burbot-create-/, "");
  const selectionText = info.selectionText ?? "";
  const sourceUrl = info.frameUrl ?? info.pageUrl ?? tab.url;

  if (
    !isCreateObjectType(objectType) ||
    tab.id === undefined ||
    tab.windowId === undefined ||
    !sourceUrl ||
    !BurbotCore.clean(selectionText)
  ) {
    return;
  }

  const tabId = tab.id;
  const windowId = tab.windowId;
  const opening = browser.sidebarAction.open().catch(console.error);
  const captured = captureInitialSelection(info, tab);

  void enqueue(async () => {
    const draft = await ensureDraft();
    const candidate = await captured;
    const next = await createObjectInDraft(
      draft,
      objectType,
      selectionText,
      sourceUrl,
      candidate,
    );
    const object = next.objects[next.objects.length - 1];
    await focusCreatedObject(
      windowId,
      tabId,
      object.id,
      next,
      object.creationNote ??
        "Obiekt został otwarty. Edycje pojawią się automatycznie w Zapisie zmian.",
    );
    await opening;
  }).catch((error: unknown) => {
    void focus(windowId, {
      error: errorMessage(error),
      stamp: crypto.randomUUID(),
    }).catch(console.error);
  });
});

browser.action.onClicked.addListener((tab) => {
  if (tab.windowId === undefined) return;

  void browser.sidebarAction
    .open()
    .then(() => broadcast({ type: "BURBOT_CONNECT", windowId: tab.windowId }))
    .catch(console.error);
});

browser.commands.onCommand.addListener((command) => {
  if (command !== "toggle-file-add-mode") return;

  // Call open() synchronously inside the command user gesture. Awaiting a tab
  // lookup first can cause Firefox to reject sidebarAction.open().
  const opening = browser.sidebarAction.open();

  void (async () => {
    await opening;
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab || tab.windowId === undefined) return;

    // A newly-opened sidepanel initializes asynchronously. Repeat the same
    // stamped toggle briefly; the panel de-duplicates the stamp, while a panel
    // that was not listening to the first broadcast can still receive a retry.
    const stamp = crypto.randomUUID();
    await browser.storage.session.set({
      [`burbot:file-mode-toggle:${tab.windowId}`]: {
        stamp,
        createdAt: Date.now(),
      },
    });
    for (const delay of [0, 120, 400]) {
      if (delay) {
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
      await broadcast({
        type: "BURBOT_TOGGLE_FILE_MODE",
        windowId: tab.windowId,
        stamp,
      });
    }
  })().catch(console.error);
});

browser.runtime.onMessage.addListener((message: unknown, sender) => {
  const extensionRoot = browser.runtime.getURL("");
  if (
    sender.id !== browser.runtime.id ||
    !sender.url?.startsWith(extensionRoot) ||
    !isRecord(message)
  ) {
    return undefined;
  }

  if (isWorkspaceStateMessage(message)) {
    queueSelectorHighlightSync(message.state);
    return Promise.resolve({ ok: true });
  }

  if (message.type === "BURBOT_COMMIT") {
    const task = enqueue(async () => {
      if (message.op === "SUMMARY") return commitSummary(await readActiveDraft());
      if (message.op === "GET") {
        return commitSessionView(await readActiveDraft());
      }

      if (message.op === "NEW") {
        if (await readActiveDraft()) {
          throw new Error("A working View is already active.");
        }
        return commitSessionView(await ensureDraft());
      }

      if (message.op === "STAGE_OBJECT") {
        const draft = await requireDraft();
        if (typeof message.objectId !== "string") {
          throw new Error("Object id is required.");
        }
        if (!changedObjectIds(draft).includes(message.objectId)) {
          throw new Error("Ten obiekt nie ma zmian do dodania do Commit.");
        }
        stageObject(draft, message.objectId);
        draft.updatedAt = new Date().toISOString();
        await writeActiveDraft(draft);
        await notifyCommitChanged();
        return commitSessionView(draft);
      }

      if (message.op === "UNSTAGE_OBJECT") {
        const draft = await requireDraft();
        if (typeof message.objectId !== "string") {
          throw new Error("Object id is required.");
        }
        unstageObject(draft, message.objectId);
        draft.updatedAt = new Date().toISOString();
        await writeActiveDraft(draft);
        await notifyCommitChanged();
        return commitSessionView(draft);
      }

      if (message.op === "DISCARD_OBJECT") {
        const draft = await requireDraft();
        if (typeof message.objectId !== "string") {
          throw new Error("Object id is required.");
        }
        discardViewObject(draft, message.objectId);
        draft.updatedAt = new Date().toISOString();
        await writeActiveDraft(draft);
        await publishUiState(draft.workingState);
        queueSelectorHighlightSync(draft.workingState);
        await notifyCommitChanged();
        return commitSessionView(draft);
      }

      if (message.op === "REVIEW_CHANGE") {
        const draft = await requireDraft();
        if (
          typeof message.changeId !== "string" ||
          typeof message.decision !== "string" ||
          typeof message.fingerprint !== "string"
        ) throw new Error("Wybierz aktualną zmianę.");
        decideReviewChange(
          draft, message.changeId, message.decision, message.fingerprint,
        );
        draft.updatedAt = new Date().toISOString();
        await writeActiveDraft(draft);
        if (message.decision === "discard" || message.decision === "restore") {
          await publishUiState(draft.workingState);
          queueSelectorHighlightSync(draft.workingState);
        }
        await notifyCommitChanged();
        return commitSessionView(draft);
      }

      if (message.op === "REVIEW_ALL") {
        const draft = await requireDraft();
        if (message.decision !== "save" && message.decision !== "later") {
          throw new Error("Wybierz zapis lub odłożenie zmian.");
        }
        decideAllReviewChanges(draft, message.decision,
          typeof message.objectId === "string" ? message.objectId : undefined);
        draft.updatedAt = new Date().toISOString();
        await writeActiveDraft(draft);
        await notifyCommitChanged();
        return commitSessionView(draft);
      }

      if (message.op === "COMMIT") return withWorkspaceCommitLock(async () => {
        const draft = await requireDraft();
        if (draft.reviewVersion === 1) {
          validateReviewSelection(draft, message.expectedReview);
        }
        const review = commitSessionView(draft);
        if (!review.dirty) {
          throw new Error("Zaznacz co najmniej jedną zmianę do zapisu.");
        }

        const stagedObjectIds = [...draft.stagedObjectIds];
        const candidate = applyStagedObjects(draft);
        validateCommittedReferences(candidate);
        const committed = await commitState(
          draft.baseRevision,
          candidate,
          review.objects.filter((object) => object.staged).map((object) => object.id),
        );
        wakeAfterCommit();

        rebaseCommittedObjects(draft, committed, stagedObjectIds);
        draft.baseRevision = committed.revision;
        draft.baseState = cloneState(committed);
        draft.stagedObjectIds = [];
        draft.updatedAt = new Date().toISOString();

        if (hasViewChanges(draft) || Object.keys(draft.discardedChanges ?? {}).length) {
          await writeActiveDraft(draft);
          await publishUiState(draft.workingState);
          queueSelectorHighlightSync(draft.workingState);
          await notifyCommitChanged();
          return { session: commitSessionView(draft), state: committed };
        }

        await clearActiveDraft();
        await publishUiState(committed);
        queueSelectorHighlightSync(committed);
        await notifyCommitChanged();
        return { session: commitSessionView(null), state: committed };
      });

      if (message.op === "DISCARD") {
        await clearActiveDraft();
        const committed = await loadState();
        await publishUiState(committed);
        queueSelectorHighlightSync(committed);
        await notifyCommitChanged();
        return { session: commitSessionView(null), state: committed };
      }

      if (message.op === "FOCUS") {
        if (typeof message.windowId !== "number" || typeof message.objectId !== "string") {
          throw new Error("Window and object are required.");
        }
        const state = await workspaceState();
        if (!state.objects.some((object) => object.id === message.objectId)) {
          throw new Error("Object not found in the active workspace.");
        }
        await focus(message.windowId, {
          objectId: message.objectId,
          stamp: crypto.randomUUID(),
        });
        return commitSessionView(await readActiveDraft());
      }

      if (message.op === "CREATE_OBJECT") {
        const objectType = String(message.objectType ?? "");
        if (!isCreateObjectType(objectType) || typeof message.windowId !== "number") {
          throw new Error("Choose a valid object type.");
        }
        const draft = await ensureDraft();
        const tabs = await browser.tabs.query({
          active: true,
          windowId: message.windowId,
        });
        const tab = tabs[0];
        if (
          !tab ||
          tab.id === undefined ||
          !tab.url ||
          (!tab.url.startsWith("http://") && !tab.url.startsWith("https://"))
        ) {
          throw new Error("Open a webpage and select the object name first.");
        }
        const tabId = tab.id;
        const selection = await captureCurrentSelection(tabId);
        if (!selection || !BurbotCore.clean(selection.text)) {
          throw new Error("Select the new object name on the webpage first.");
        }
        const next = await createObjectInDraft(
          draft,
          objectType,
          selection.text,
          selection.pageUrl,
          selection.candidate,
        );
        const object = next.objects[next.objects.length - 1];
        await focusCreatedObject(
          message.windowId,
          tabId,
          object.id,
          next,
          "Nowy obiekt został otwarty. Gdy będzie gotowy, przejrzyj Zapis zmian.",
        );
        return commitSessionView(await readActiveDraft());
      }

      throw new Error("Unknown commit operation.");
    });

    return task.then(
      (value) => ({ ok: true, value }),
      (error: unknown) => ({ ok: false, error: errorMessage(error) }),
    );
  }

  if (message.type !== "BURBOT_DATA") return undefined;

  const task = enqueue(async () => {
    if (message.op === "GET_FOCUS") {
      if (typeof message.windowId !== "number") {
        throw new Error("Window id is required.");
      }

      const key = focusKey(message.windowId);
      return (await browser.storage.session.get(key))[key] ?? null;
    }

    if (message.op === "GET") return workspaceState();

    if (typeof message.op !== "string" || !ALLOWED_WRITES.has(message.op)) {
      throw new Error(
        "Create objects by selecting a name on the webpage and using its context menu.",
      );
    }

    const draft = await ensureDraft();
    const state = draft.workingState;
    const now = new Date().toISOString();
    let next: LegacyStorageState;
    if (SELECTOR_WRITE_OPERATIONS.some((op) => op === message.op)) {
      next = mutateSelectorState(state, message, now);
    } else if (message.op === "SELECTOR_DRAFT_FROM_EVIDENCE") {
      next = await selectorDraftFromEvidence(state, message, now);
      const current = await readActiveDraft();
      if (current?.id !== draft.id || current.updatedAt !== draft.updatedAt)
        throw new Error("Dane zmieniły się podczas odczytu strony. Spróbuj ponownie.");
    } else if (message.op === "IMPORT") {
      next = importDocumentIntoState(
        state,
        message.document,
        message.expectedRevision,
        () => crypto.randomUUID(),
        now,
      );
    } else if (
      message.op === "ADD_FILE_SOURCE" ||
      message.op === "UPDATE_FILE_SOURCE" ||
      message.op === "REMOVE_FILE_SOURCE" ||
      message.op === "INHERIT_PROJECT_FILES"
    ) {
      next = mutateFileSource(state, message, now);
    } else if (
      message.op === "ADD_DOCUMENT_REQUIREMENT" ||
      message.op === "UPDATE_DOCUMENT_REQUIREMENT" ||
      message.op === "REMOVE_DOCUMENT_REQUIREMENT"
    ) {
      next = mutateDocumentRequirement(state, message, now);
    } else if (
      message.op === "INHERIT_PROJECT_GEOGRAPHY" ||
      message.op === "INHERIT_PROJECT_FUNDING" ||
      message.op === "INHERIT_PROJECT_FUNDING_METADATA" ||
      message.op === "INHERIT_PROJECT_CONDITIONS"
    ) {
      next = mutateProjectConfigurationInheritance(state, message, now);
    } else if (message.op === "ASSIGN_PDF") {
      next = assignPdfRuleIntoState(
        state,
        message as unknown as AssignPdfRuleMessage,
        () => crypto.randomUUID(),
        now,
      );
    } else {
      next = BurbotCore.mutate(
        state,
        message,
        () => crypto.randomUUID(),
        now,
      );
      if (message.op === "DELETE" && typeof message.objectId === "string") {
        next.fileSources = (next.fileSources ?? []).filter(
          (source) => source.objectId !== message.objectId,
        );
      }
    }
    discardStaleImportedEvidence(next, state, message);
    return saveDraftState(draft, next);
  });

  return task.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error: errorMessage(error) }),
  );
});

// Retire the periodic alarm left by desktop builds that executed jobs.
void browser.alarms.clear("burbot-monitoring").catch(() => undefined);
installSnapshotBridge();
installContinuousSync();
