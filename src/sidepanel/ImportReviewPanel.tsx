import { useEffect, useMemo, useRef, useState } from "react";
import { evidenceUrl, sourceIdentity } from "../shared/import/provenance.js";
import { resolveImportEvidence, type EvidenceLocation } from "../shared/import/resolveEvidence";
import { canExcludeReviewField, reviewFieldKey, setImportConflictResolutions, setReviewFieldExcluded } from "../shared/import/reviewSelection";
import { createBrowserSourceReader } from "./aiImportSources";
import { ImportReviewEvidence } from "./ImportReviewEvidence";
import { publishUiState } from "../shared/api/storage";
import { readImportApprovalState, persistImportApproval } from "../shared/import/approvalStore";
import { prepareBulkImport } from "../shared/import/bulkApproval";
import type { DraftCommit } from "../shared/types/commit";
import type { ImportConflict, ImportObjectDiff } from "../shared/import/approvalDiff";
import { BulkImportDialog, ImportConflictBatchControls, ImportObjectComparison } from "./ImportComparison";
import {
  allImportReviewEvidenceViews,
  importReviewView,
  markImportObjectRejected,
  restoreRejectedImportObject,
  revokeApprovedImportObject,
} from "../shared/import/review";
import {
  clearImportReview,
  readImportReview,
  saveImportReviewSelection,
  writeImportReview,
} from "../shared/import/reviewStore";
import {
  createObjectViewFromImportReview,
  createObjectViewFromJsonDocument,
} from "../shared/import/viewSelection";
import { selectorColor } from "../shared/selectorPalette";
import {
  OBJECT_VIEW_STORAGE_KEY,
  addObjectsToView,
} from "../shared/search/objectView.js";
import type {
  ImportConflictSide,
  ImportReviewSession,
  ImportReviewEvidenceView,
  ImportReviewView,
} from "../shared/types/importReview";
import {
  patchSidepanelUiState,
  readSidepanelUiState,
  type SidepanelMode,
} from "./uiSessionState";
import { readWorkspaceState } from "./workspaceData";

async function activeTab(): Promise<browser.tabs.Tab | undefined> {
  const window = await browser.windows.getCurrent();
  const [tab] = await browser.tabs.query({ active: true, windowId: window.id });
  return tab;
}

function comparableUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = "";
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
    return url.href;
  } catch {
    return value;
  }
}

function evidenceColorKey(entry: { id: string; field: string }): string {
  const objectAndField = entry.id.split(":").slice(0, -1).join(":");
  return objectAndField || entry.field;
}

let reviewHighlightVersion = 0;
let reviewHighlightTab: number | undefined;

async function sendReviewHighlights(
  session: ImportReviewSession,
  focusId?: string,
): Promise<void> {
  const version = ++reviewHighlightVersion;
  const current = () => version === reviewHighlightVersion;
  const tab = await activeTab();
  if (!current()) return;
  if (reviewHighlightTab !== undefined && reviewHighlightTab !== tab?.id) {
    const previous = reviewHighlightTab;
    reviewHighlightTab = undefined;
    await browser.tabs.sendMessage(previous, { type: "BURBOT_SHOW_IMPORT_REVIEW_HIGHLIGHTS", highlights: [] }).catch(() => undefined);
  }
  if (!current() || !tab?.id || !tab.url || !/^https?:/.test(tab.url)) return;

  const activeUrl = comparableUrl(tab.url);
  const sourceIds = new Set(
    (session.previewState.importSources ?? [])
      .filter(
        (source) =>
          Boolean(source.url) && comparableUrl(String(source.url)) === activeUrl,
      )
      .map((source) => source.id),
  );
  const highlights = allImportReviewEvidenceViews(session, sourceIds)
    .filter(
      (entry) => entry.exact && entry.sourceType === "HTML" && entry.sourceUrl &&
        (entry.provenance ? sourceIdentity(entry.sourceUrl) === sourceIdentity(tab.url) : comparableUrl(entry.sourceUrl) === activeUrl),
    )
    .map((entry) => ({
      id: entry.id,
      exact: entry.exact,
      prefix: entry.prefix,
      suffix: entry.suffix,
      colorKey: evidenceColorKey(entry),
      ...(entry.provenance ? { strict: true } : {}),
    }));

  const message = {
    type: "BURBOT_SHOW_IMPORT_REVIEW_HIGHLIGHTS",
    highlights,
    ...(focusId ? { focusId } : {}),
  };
  if (!current()) return;
  if (highlights.length) reviewHighlightTab = tab.id;
  try {
    await browser.tabs.sendMessage(tab.id, message);
  } catch {
    if (!highlights.length || !current()) return;
    try {
      await browser.scripting.executeScript({ target: { tabId: tab.id }, files: ["import-review-highlights.js"] });
      if (current()) await browser.tabs.sendMessage(tab.id, message);
    } catch {
      // Evidence stays available in the panel on restricted/navigating pages.
    }
  }
}

async function clearPageReviewHighlights(): Promise<void> {
  reviewHighlightVersion++;
  const tabId = reviewHighlightTab;
  reviewHighlightTab = undefined;
  if (tabId === undefined) return;
  await browser.tabs.sendMessage(tabId, {
    type: "BURBOT_SHOW_IMPORT_REVIEW_HIGHLIGHTS", highlights: [],
  }).catch(() => undefined);
}

async function waitForTabReady(
  tabId: number,
  expectedUrl: string,
  timeoutMs = 10000,
): Promise<void> {
  const current = await browser.tabs.get(tabId).catch(() => undefined);
  if (
    current?.status === "complete" &&
    comparableUrl(current.url ?? "") === comparableUrl(expectedUrl)
  ) {
    return;
  }

  await new Promise<void>((resolve) => {
    let done = false;
    let timer: number | undefined;

    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== undefined) window.clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(listener);
      resolve();
    };

    const listener = (
      changedTabId: number,
      change: { status?: string; url?: string },
      tab: browser.tabs.Tab,
    ) => {
      if (changedTabId !== tabId) return;
      const url = change.url ?? tab.url ?? "";
      if (
        change.status === "complete" &&
        comparableUrl(url) === comparableUrl(expectedUrl)
      ) {
        finish();
      }
    };

    browser.tabs.onUpdated.addListener(listener);
    timer = window.setTimeout(finish, timeoutMs);
  });
}

async function openSource(url: string, matchPage = false): Promise<browser.tabs.Tab> {
  const safe = evidenceUrl(url);
  const matches = (entry: browser.tabs.Tab) =>
    matchPage ? entry.url === safe : sourceIdentity(entry.url) === sourceIdentity(safe);
  const tab = await activeTab();
  if (tab && matches(tab)) return tab;
  const known = (await browser.tabs.query({ currentWindow: true })).find((entry) =>
    entry.id !== undefined && matches(entry),
  );
  return known?.id === undefined
    ? browser.tabs.create({ url: safe, active: true })
    : browser.tabs.update(known.id, { active: true });
}

async function focusFieldSource(
  session: ImportReviewSession,
  view: ImportReviewView,
  field: string,
): Promise<void> {
  const evidence = view.evidence.find(
    (entry) => entry.field === field && Boolean(entry.sourceUrl),
  );
  if (!evidence?.sourceUrl) {
    throw new Error("To pole nie ma źródła, do którego można przejść.");
  }

  const tab = await openSource(evidence.sourceUrl);
  if (tab.id !== undefined && evidence.exact) await waitForTabReady(tab.id, evidence.sourceUrl);
  await sendReviewHighlights(session, evidence.id);
}

function groupLabel(type: string): string {
  if (type === "project") return "Projekty";
  if (type === "operator") return "Operatorzy";
  return "Nabory";
}

const changeFilters = {
  ALL: "Wszystkie",
  NEW: "Nowe",
  MODIFIED: "Zmienione",
  UNCHANGED: "Bez zmian",
  CONFLICT: "Konflikty",
  APPROVED: "Zaakceptowane",
  REJECTED: "Odrzucone",
} as const;
type ChangeFilter = keyof typeof changeFilters;

function changeBadge(status: string, comparison?: ImportObjectDiff) {
  if (status === "APPROVED") return "Zaakceptowano";
  if (status === "REJECTED") return "Odrzucono";
  switch (comparison?.status) {
    case "NEW": return "Nowy";
    case "UNCHANGED": return "Bez zmian";
    case "CONFLICT": return "Konflikt";
    case "MODIFIED": return comparison.fieldsChanged
      ? `Zmieniono ${comparison.fieldsChanged} pól` : "Zmieniono źródła";
    default: return "Oczekuje na porównanie";
  }
}

async function prepareCurrentImport(
  sessionId: string,
  options: NonNullable<Parameters<typeof prepareBulkImport>[3]>,
) {
  const snapshot = await readImportApprovalState();
  if (!snapshot.session || snapshot.session.id !== sessionId) {
    throw new Error("Aktywny import zmienił się. Odśwież porównanie.");
  }
  options.signal?.throwIfAborted();
  const current = snapshot.draft?.workingState ?? await readWorkspaceState(true);
  const committed = snapshot.draft?.baseState ?? current;
  const approval = await prepareBulkImport(snapshot.session, current, committed, {
    ...options, draftStamp: snapshot.versions.draftStamp,
  });
  return { ...snapshot, current, committed, approval };
}

type ImportProposal = Awaited<ReturnType<typeof prepareCurrentImport>>;

function requestWorkflowMode(mode: "view" | "commit" | "import"): void {
  window.dispatchEvent(
    new CustomEvent("burbot:request-workflow-mode", { detail: { mode } }),
  );
}

export function ImportReviewPanel() {
  const [session, setSession] = useState<ImportReviewSession | null>(null);
  const [mode, setMode] = useState<"workspace" | "review">("workspace");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [proposal, setProposal] = useState<ImportProposal | null>(null);
  const [comparisonError, setComparisonError] = useState("");
  const [notice, setNotice] = useState("");
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [filter, setFilter] = useState<ChangeFilter>("ALL");
  const [inspectedImportId, setInspectedImportId] = useState<string | null>(null);
  const [selectedConflicts, setSelectedConflicts] = useState<Set<string>>(() => new Set());
  const [groupLimits, setGroupLimits] = useState<Record<string, number>>({});
  const comparisonController = useRef<AbortController | null>(null);
  const windowIdRef = useRef<number | null>(null);
  const modeRef = useRef<SidepanelMode>("workspace");
  const scrollTimerRef = useRef<number | undefined>(undefined);
  const setViewFileRef = useRef<HTMLInputElement>(null);
  const view = useMemo(() => importReviewView(session), [session]);

  function restoreScroll(top: number): void {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        window.scrollTo({ top: Math.max(0, top), behavior: "auto" });
      });
    });
  }

  async function switchMode(nextMode: SidepanelMode): Promise<void> {
    if (nextMode === modeRef.current) return;
    const windowId = windowIdRef.current;
    const previousMode = modeRef.current;
    let targetScroll = 0;

    if (windowId !== null) {
      const saved = await readSidepanelUiState(windowId);
      targetScroll = saved.scroll[nextMode];
      await patchSidepanelUiState(windowId, {
        mode: nextMode,
        scroll: { [previousMode]: window.scrollY },
      });
    }

    modeRef.current = nextMode;
    setMode(nextMode);
    restoreScroll(targetScroll);
  }

  async function refresh(open = false) {
    const next = await readImportReview();
    setSession(next);
    if (open && next) {
      setNotice("");
      setFilter("ALL");
      setGroupLimits({});
      setSummaryOpen(false);
      requestWorkflowMode("import");
      const windowId = windowIdRef.current;
      if (windowId !== null) {
        await patchSidepanelUiState(windowId, {
          mode: "review",
          scroll: {
            [modeRef.current]: window.scrollY,
            review: 0,
          },
        });
      }
      modeRef.current = "review";
      setMode("review");
      restoreScroll(0);
    }
  }

  useEffect(() => {
    let disposed = false;

    void (async () => {
      const currentWindow = await browser.windows.getCurrent();
      if (disposed || currentWindow.id === undefined) return;
      windowIdRef.current = currentWindow.id;

      const [uiState, nextSession, workflowStorage] = await Promise.all([
        readSidepanelUiState(currentWindow.id),
        readImportReview(),
        browser.storage.session.get("burbot:workflow-mode"),
      ]);
      if (disposed) return;

      const workflowMode = workflowStorage["burbot:workflow-mode"];
      const globalImport = workflowMode === "import";
      const initialMode: SidepanelMode =
        globalImport ? "review" : "workspace";
      modeRef.current = initialMode;
      setMode(initialMode);
      setSession(nextSession);
      restoreScroll(uiState.scroll[initialMode]);
    })();

    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ open?: boolean; applied?: boolean }>).detail;
      if (!detail?.applied) void refresh(detail?.open === true);
    };
    window.addEventListener("burbot:import-review-changed", changed);

    const workflowChanged = (event: Event) => {
      const next = (event as CustomEvent<{ mode?: string }>).detail?.mode;
      const reviewMode = next === "import" ? "review" : "workspace";
      modeRef.current = reviewMode;
      setMode(reviewMode);
    };
    window.addEventListener("burbot:workflow-mode", workflowChanged);
    const workspaceChanged = () => setRefreshVersion((version) => version + 1);
    window.addEventListener("burbot:workspace-state-changed", workspaceChanged);

    const workspaceReady = () => {
      const windowId = windowIdRef.current;
      if (windowId === null || modeRef.current !== "workspace") return;
      void readSidepanelUiState(windowId).then((state) => {
        if (modeRef.current === "workspace") {
          restoreScroll(state.scroll.workspace);
        }
      });
    };
    window.addEventListener("burbot:workspace-ready", workspaceReady);

    const onScroll = () => {
      if (scrollTimerRef.current !== undefined) {
        window.clearTimeout(scrollTimerRef.current);
      }
      scrollTimerRef.current = window.setTimeout(() => {
        const windowId = windowIdRef.current;
        if (windowId === null) return;
        void patchSidepanelUiState(windowId, {
          scroll: { [modeRef.current]: window.scrollY },
        });
      }, 120);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    const closing = () => { void clearPageReviewHighlights(); };
    window.addEventListener("pagehide", closing);

    return () => {
      disposed = true;
      window.removeEventListener("burbot:import-review-changed", changed);
      window.removeEventListener("burbot:workflow-mode", workflowChanged);
      window.removeEventListener("burbot:workspace-state-changed", workspaceChanged);
      window.removeEventListener("burbot:workspace-ready", workspaceReady);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", closing);
      if (scrollTimerRef.current !== undefined) {
        window.clearTimeout(scrollTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => setSelectedConflicts(new Set()), [session?.id]);

  useEffect(() => {
    if (!session || mode !== "review" || !view.pendingCount) {
      setProgress(null);
      return;
    }
    const controller = new AbortController();
    comparisonController.current = controller;
    setProposal((previous) => previous?.session?.id === session.id ? previous : null);
    setComparisonError("");
    setProgress({ done: 0, total: view.pendingCount });
    void prepareCurrentImport(session.id, {
      signal: controller.signal,
      onProgress: (done, total) => setProgress({ done, total }),
    }).then((prepared) => {
      if (controller.signal.aborted) return;
      setProposal(prepared);
      if (prepared.session?.updatedAt !== session.updatedAt) {
        setSession((current) => current?.id === prepared.session?.id && prepared.session
          ? { ...prepared.session, selectedObjectId: current?.selectedObjectId ?? prepared.session.selectedObjectId }
          : current);
      }
    }).catch((cause) => {
      if (!controller.signal.aborted) {
        setComparisonError(cause instanceof Error ? cause.message : String(cause));
      }
    }).finally(() => {
      if (!controller.signal.aborted) setProgress(null);
    });
    return () => controller.abort();
  }, [session?.id, session?.updatedAt, mode, view.pendingCount, refreshVersion]);

  function refreshComparison() {
    setProposal(null);
    setComparisonError("");
    setError("");
    setRefreshVersion((version) => version + 1);
  }

  function cancelComparison() {
    if (!progress) return;
    comparisonController.current?.abort();
    setProgress(null);
    setComparisonError("Porównanie przerwane.");
  }

  const comparisonReady = !!proposal && proposal.session?.id === session?.id &&
    proposal.session?.updatedAt === session?.updatedAt && !progress && !comparisonError;

  function selectConflict(id: string, selected: boolean) {
    setSelectedConflicts((previous) => {
      const next = new Set(previous);
      if (selected) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function resolveConflicts(conflicts: ImportConflict[], side: ImportConflictSide) {
    if (!session || !comparisonReady || busy || !conflicts.length) return;
    void evidenceAction(async () => {
      const updatedAt = new Date(Math.max(Date.now(), (Date.parse(session.updatedAt) || 0) + 1)).toISOString();
      const next = setImportConflictResolutions(session, conflicts, side, updatedAt);
      await writeImportReview(next, session);
      setSession(next);
      setSelectedConflicts((previous) => {
        const remaining = new Set(previous);
        for (const conflict of conflicts) remaining.delete(conflict.id);
        return remaining;
      });
    });
  }

  useEffect(() => {
    const reviewing = Boolean(session && mode === "review");
    document.documentElement.classList.toggle("import-review-mode", reviewing);

    if (!session || mode !== "review") {
      void clearPageReviewHighlights().finally(() => {
        window.dispatchEvent(new Event("burbot:selector-highlights-refresh"));
      });
      return () => document.documentElement.classList.remove("import-review-mode");
    }

    void sendReviewHighlights(session);
    const sync = (info: { windowId: number }) => {
      if (info.windowId === windowIdRef.current) void sendReviewHighlights(session);
    };
    const updated = (
      _tabId: number,
      change: { url?: string; status?: string },
      tab: browser.tabs.Tab,
    ) => {
      if (tab.active && tab.windowId === windowIdRef.current && (change.url || change.status === "complete")) void sendReviewHighlights(session);
    };
    browser.tabs.onActivated.addListener(sync);
    browser.tabs.onUpdated.addListener(updated);

    return () => {
      browser.tabs.onActivated.removeListener(sync);
      browser.tabs.onUpdated.removeListener(updated);
      document.documentElement.classList.remove("import-review-mode");
      void clearPageReviewHighlights();
    };
  }, [session, mode, view.selectedObjectId, view.evidence]);

  async function select(objectId: string) {
    if (!session || busy) return;
    setSession({ ...session, selectedObjectId: objectId });
    setError("");
    try {
      await saveImportReviewSelection(session.id, objectId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function showFieldSource(field: string) {
    setError("");
    try {
      if (!session) throw new Error("Brak aktywnego importu.");
      await focusFieldSource(session, view, field);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  function announceViewResult(
    matchedCount: number,
    unresolvedCount: number,
  ): void {
    const notice = document.getElementById("notice");
    if (!notice) return;
    notice.className = "";
    notice.textContent = unresolvedCount
      ? `Ustawiono View: ${matchedCount} istniejących obiektów. Pominięto ${unresolvedCount} nowych lub nierozpoznanych — żadne dane nie zostały zaimportowane.`
      : `Ustawiono View: ${matchedCount} obiektów. Żadne dane nie zostały zaimportowane ani zmienione.`;
  }

  async function setImportSessionAsView(
    sourceSession: ImportReviewSession,
  ): Promise<void> {
    setBusy(true);
    setError("");
    try {
      const currentState = await readWorkspaceState(true);
      const resolved = createObjectViewFromImportReview(
        sourceSession,
        currentState,
        new Date().toISOString(),
      );
      await browser.storage.session.set({
        [OBJECT_VIEW_STORAGE_KEY]: resolved.view,
      });
      announceViewResult(
        resolved.matchedObjects.length,
        resolved.unresolvedObjects.length,
      );
      requestWorkflowMode("view");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function setViewFromJsonFile(file: File): Promise<void> {
    setBusy(true);
    setError("");
    try {
      const document = JSON.parse(await file.text()) as unknown;
      const currentState = await readWorkspaceState(true);
      const resolved = createObjectViewFromJsonDocument(
        document,
        currentState,
        new Date().toISOString(),
      );
      await browser.storage.session.set({
        [OBJECT_VIEW_STORAGE_KEY]: resolved.view,
      });
      announceViewResult(
        resolved.matchedObjects.length,
        resolved.unresolvedSelectors.length,
      );
      requestWorkflowMode("view");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function applyProposal(prepared: ImportProposal, individual: boolean) {
    const { approval, committed, versions } = prepared;
    if (approval.summary.blocked || !approval.approvedIds.length) {
      const issues = [...approval.objects.values()].flatMap((object) => object.issues);
      throw new Error(issues[0] ?? "Brak obiektów do zatwierdzenia.");
    }
    const now = new Date().toISOString();
    const draft: DraftCommit = {
      ...(prepared.draft ?? {
        id: crypto.randomUUID(), createdAt: now, baseRevision: committed.revision,
        baseState: committed, stagedObjectIds: [],
      }),
      updatedAt: now,
      workingState: approval.workingState,
    };
    await persistImportApproval(versions, draft, approval.session);
    setSession(approval.session);
    setSummaryOpen(false);
    setNotice(`Zatwierdzono w View · ${approval.approvedIds.length}`);

    try {
      const stored = await browser.storage.session.get(OBJECT_VIEW_STORAGE_KEY);
      await browser.storage.session.set({
        [OBJECT_VIEW_STORAGE_KEY]: addObjectsToView(
          stored[OBJECT_VIEW_STORAGE_KEY], approval.approvedIds, draft.workingState.objects,
        ),
      });
      if (individual && windowIdRef.current !== null) {
        const windowId = windowIdRef.current;
        const objectId = approval.approvedIds[0];
        await patchSidepanelUiState(windowId, { workspace: { objectId, active: null } });
        await browser.runtime.sendMessage({ type: "BURBOT_COMMIT", op: "FOCUS", windowId, objectId });
      }
    } catch {
      setNotice("Dane zapisano w View. Odśwież listę obiektów, aby je zobaczyć.");
    }
    await publishUiState(draft.workingState).catch(() => undefined);
    window.dispatchEvent(new Event("burbot:commit-changed"));
    window.dispatchEvent(new CustomEvent("burbot:import-review-changed", { detail: { applied: true } }));
  }

  async function evidenceAction(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }

  function openCitation(entry: ImportReviewEvidenceView, highlight = false) {
    return evidenceAction(async () => {
      if (!entry.sourceUrl) return;
      const url = new URL(evidenceUrl(entry.sourceUrl));
      const page = entry.sourceType === "PDF" && entry.provenance?.matched_page;
      if (page) url.hash = `page=${page}`;
      const tab = await openSource(url.href, !!page);
      if (highlight && session && tab.id !== undefined) {
        await waitForTabReady(tab.id, url.href);
        await sendReviewHighlights(session, entry.id);
      }
    });
  }

  function retryCitation(entry: ImportReviewEvidenceView) {
    return evidenceAction(async () => {
      if (!session || !entry.location || session.statusByObjectId[entry.location.objectId] !== "PENDING") return;
      const next = structuredClone(session);
      const workspace = await readWorkspaceState(true).catch(() => undefined);
      await resolveImportEvidence(next.previewState, {
        available: workspace?.importSources, capture: createBrowserSourceReader(),
        only: entry.location, preferLive: true,
      });
      next.updatedAt = new Date().toISOString();
      await writeImportReview(next, session);
      setSession(next);
    });
  }

  function toggleValue(location: EvidenceLocation, excluded: boolean) {
    return evidenceAction(async () => {
      if (!session) return;
      const next = structuredClone(session);
      setReviewFieldExcluded(next, location, excluded, new Date().toISOString());
      await writeImportReview(next, session);
      setSession(next);
    });
  }

  function createCitationDraft(entry: ImportReviewEvidenceView) {
    return evidenceAction(async () => {
      const location = entry.location;
      if (!session || !location || !entry.sourceUrl || session.statusByObjectId[location.objectId] !== "APPROVED") return;
      const object = session.previewState.objects.find((row) => row.id === location.objectId);
      const objectId = object?.importKey && session.approvedObjectIdByImportKey[object.importKey];
      if (!objectId) throw new Error("Otwórz zatwierdzony obiekt w View.");
      const tab = await openSource(entry.sourceUrl);
      if (tab.id === undefined) throw new Error("Nie udało się otworzyć źródła.");
      await waitForTabReady(tab.id, entry.sourceUrl);
      const state = await readWorkspaceState(true);
      const result = await browser.runtime.sendMessage({
        type: "BURBOT_DATA", op: "SELECTOR_DRAFT_FROM_EVIDENCE",
        objectId, field: location.field, expectedRevision: state.revision, tabId: tab.id,
        url: entry.sourceUrl, rawValue: entry.rawValue, charStart: entry.charStart,
        charEnd: entry.charEnd, sourceHash: entry.sourceHash,
        ...(location.target ? { targetImportKey: entry.targetImportKey } : {}),
      }) as { ok?: boolean; error?: string };
      if (!result?.ok) throw new Error(result?.error ?? "Nie udało się utworzyć szkicu.");
      const notice = document.getElementById("notice");
      if (notice) notice.textContent = "Szkic jest dostępny w edytorze selektorów obiektu w View.";
      requestWorkflowMode("view");
    });
  }

  async function approve() {
    if (!session?.selectedObjectId || busy || !proposal || !comparisonReady) return;
    setBusy(true);
    setError("");
    try {
      const prepared = await prepareCurrentImport(session.id, { selectedId: session.selectedObjectId });
      if (prepared.versions.draftStamp !== proposal.versions.draftStamp ||
          prepared.versions.reviewStamp !== proposal.versions.reviewStamp ||
          prepared.committed.revision !== proposal.committed.revision) {
        refreshComparison();
        throw new Error("View lub import zmieniły się podczas przeglądu. Sprawdź odświeżone porównanie.");
      }
      await applyProposal(prepared, true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function approveAll() {
    if (!proposal || busy || !summaryOpen || !comparisonReady) return;
    setBusy(true);
    setError("");
    try {
      await applyProposal(proposal, false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function discardApprovedSelected() {
    if (!session?.selectedObjectId) return;
    const previewId = session.selectedObjectId;
    const preview = session.previewState.objects.find(
      (object) => object.id === previewId,
    );
    if (!preview?.importKey) {
      setError("Nie udało się znaleźć zaimportowanego obiektu.");
      return;
    }
    const targetObjectId =
      session.approvedObjectIdByImportKey[preview.importKey];
    if (!targetObjectId) {
      setError("Nie udało się znaleźć obiektu dodanego do View.");
      return;
    }

    setBusy(true);
    setError("");
    try {
      const response = (await browser.runtime.sendMessage({
        type: "BURBOT_COMMIT",
        op: "DISCARD_OBJECT",
        objectId: targetObjectId,
      })) as { ok?: boolean; error?: string };
      if (!response?.ok) {
        throw new Error(
          response?.error ?? "Nie udało się odrzucić zmian z View.",
        );
      }

      revokeApprovedImportObject(
        session,
        previewId,
        new Date().toISOString(),
      );
      await writeImportReview(session);
      setSession({ ...session });

      window.dispatchEvent(new Event("burbot:commit-changed"));
      window.dispatchEvent(
        new CustomEvent("burbot:import-review-changed"),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function rejectSelected() {
    if (!session?.selectedObjectId || busy) return;
    const updated = { ...session, statusByObjectId: { ...session.statusByObjectId } };
    markImportObjectRejected(updated, session.selectedObjectId, new Date().toISOString());
    try {
      await writeImportReview(updated, session);
      setSession(updated);
      window.dispatchEvent(new CustomEvent("burbot:import-review-changed", { detail: { applied: true } }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      await refresh();
    }
  }

  async function restoreSelected() {
    if (!session?.selectedObjectId || busy) return;
    const updated = { ...session, statusByObjectId: { ...session.statusByObjectId } };
    restoreRejectedImportObject(updated, session.selectedObjectId, new Date().toISOString());
    try {
      await writeImportReview(updated, session);
      setSession(updated);
      window.dispatchEvent(new CustomEvent("burbot:import-review-changed", { detail: { applied: true } }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      await refresh();
    }
  }

  async function closeReview() {
    if (!session) return;
    if (
      (view.pendingCount ?? 0) > 0 &&
      !confirm(
        "Zamknąć import review? Niezatwierdzone obiekty zostaną odrzucone.",
      )
    ) {
      return;
    }
    const windowId = windowIdRef.current;
    let workspaceScroll = 0;
    if (windowId !== null) {
      const uiState = await readSidepanelUiState(windowId);
      workspaceScroll = uiState.scroll.workspace;
      await patchSidepanelUiState(windowId, {
        mode: "workspace",
        scroll: { review: window.scrollY },
      });
    }
    await clearImportReview();
    setSession(null);
    modeRef.current = "workspace";
    setMode("workspace");
    restoreScroll(workspaceScroll);
    await clearPageReviewHighlights();
    requestWorkflowMode("view");
    window.dispatchEvent(new Event("burbot:selector-highlights-refresh"));
  }

  if (!session) {
    if (mode !== "review") return null;
    return (
      <section className="import-review-shell">
        <div className="import-empty-state">

          <h2>Brak aktywnego importu</h2>
          <p>
            Możesz załadować JSON do Import Review albo tylko ustawić z niego
            View. Ustawienie View czyta wyłącznie ID / key obiektów, odnajduje je
            w bieżącej bazie i pokazuje ich pełne aktualne dane. Nie waliduje ani
            nie importuje pozostałej zawartości JSON.
          </p>
          <div className="import-empty-actions">
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => document.getElementById("import")?.click()}
            >
              Wybierz plik JSON
            </button>
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => setViewFileRef.current?.click()}
            >
              Ustaw View z JSON
            </button>
          </div>
          <input
            ref={setViewFileRef}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void setViewFromJsonFile(file);
            }}
          />
          {error && <p className="commit-error">{error}</p>}
        </div>
      </section>
    );
  }

  const comparisons = proposal?.session?.id === session.id ? proposal?.approval.objects : undefined;
  const conflicts = comparisons ? [...comparisons.values()].flatMap((object) => object.conflicts) : [];
  const conflictActions = { disabled: busy || !comparisonReady, selectedConflicts, onResolve: resolveConflicts };
  const selected = view.objects.find((object) => object.id === view.selectedObjectId);
  const selectedComparison = selected && comparisons?.get(selected.id);
  const existingTarget = selectedComparison?.targetLabel;
  const showOriginalData = !selectedComparison?.groups.length || inspectedImportId === selected?.id;
  const visibleObjects = view.objects.filter((object) => {
    if (filter === "ALL") return true;
    if (filter === "APPROVED" || filter === "REJECTED") return object.status === filter;
    return object.status === "PENDING" && comparisons?.get(object.id)?.status === filter;
  });
  const groups = ["operator", "project", "recruitment"].map((type) => ({
    type,
    label: groupLabel(type),
    limit: groupLimits[type] ?? 50,
    objects: visibleObjects.filter((object) =>
      object.type === type || (type === "recruitment" && object.type === "nabor")),
  }));
  const blocked = view.objects.flatMap((object) => {
    const comparison = comparisons?.get(object.id);
    return comparison?.status === "CONFLICT" && object.status === "PENDING"
      ? [{ id: object.id, label: object.label, issues: comparison.issues }] : [];
  });
  const importedFieldNames = new Set(
    selected
      ? session.importedFieldsByObjectId[selected.id] ?? []
      : [],
  );
  const visibleFields = selected
    ? view.fields.filter(
        (field) =>
          importedFieldNames.size === 0 ||
          importedFieldNames.has(field.field) ||
          field.evidenceCount > 0,
      )
    : view.fields;
  const visibleFinancingFields = (
    variant: ImportReviewView["financing"][number],
  ) => {
    if (!selected) return variant.fields;
    const tracked =
      session.importedFinancingFieldsByObjectId[selected.id]?.[variant.key];
    if (!tracked?.length) {
      return variant.fields.filter((field) => Boolean(field.value));
    }
    const selectedFields = new Set(tracked);
    return variant.fields.filter((field) => selectedFields.has(field.field));
  };

  const sourceUrls = [
    ...new Set([
      ...view.evidence.flatMap((entry) =>
        entry.sourceUrl ? [entry.sourceUrl] : [],
      ),
      ...view.files.flatMap((file) => [file.sourcePageUrl, file.url]),
    ]),
  ];

  const excludedValues = new Set(session.excludedFields?.map(reviewFieldKey));
  function valueAction(field: string, label: string, target?: EvidenceLocation["target"]) {
    if (!selected || selected.status !== "PENDING" || !session) return null;
    const location = { objectId: selected.id, field, target };
    if (!canExcludeReviewField(session, location)) return null;
    const excluded = excludedValues.has(reviewFieldKey(location));
    const action = excluded ? "Przywróć" : target && target.kind !== "funding" ? "Pomiń wiersz" : "Pomiń wartość";
    return <button type="button" className="text-button import-review-value-action" disabled={busy}
      aria-label={`${action} — ${label}`} onClick={() => void toggleValue(location, !excluded)}>
      {action}
    </button>;
  }

  return (
    <section className="import-review-shell">
      {mode === "review" && (
        <div className="import-review-panel">
          <header className="import-review-header">
            <div>

              <strong>{view.fileName}</strong>
              <small>
                {view.approvedCount ?? 0} zaakceptowano · {view.rejectedCount ?? 0} odrzucono · {view.pendingCount ?? 0} oczekuje
              </small>
            </div>
            <div className="import-review-header-actions">
              <button type="button" className="primary" disabled={busy || !view.pendingCount}
                onClick={() => { setError(""); setSummaryOpen(true); if (!proposal && !progress) refreshComparison(); }}>
                Akceptuj wszystkie ({view.pendingCount ?? 0})
              </button>
              <button
                type="button"
                className="text-button"
                disabled={busy}
                title="Ustaw Active View z obiektów, które już istnieją. Nie stosuje danych z importu."
                onClick={() => void setImportSessionAsView(session)}
              >
                Ustaw View
              </button>
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => void closeReview()}
              >
                Zamknij
              </button>
            </div>
          </header>
          <div className="import-review-progress">
            <span
              style={{
                width: `${
                  view.objects.length
                    ? ((view.approvedCount ?? 0) / view.objects.length) * 100
                    : 0
                }%`,
              }}
            />
          </div>

          {notice && <p className="import-bulk-feedback" role="status">{notice}</p>}
          {!summaryOpen && progress && <div className="import-bulk-feedback" role="status">
            Porównywanie {progress.done} z {progress.total}
            <button type="button" className="text-button" onClick={cancelComparison}>Przerwij</button>
          </div>}
          {!summaryOpen && comparisonError && <div className="import-bulk-feedback">
            <span role="alert">{comparisonError}</span>
            <button type="button" className="text-button" onClick={refreshComparison}>Odśwież porównanie</button>
          </div>}
          {!summaryOpen && <ImportConflictBatchControls conflicts={conflicts} {...conflictActions} />}
          <div className="import-review-layout">
            <aside className="import-review-list">
              <label className="import-diff-filter">
                Pokaż obiekty
                <select value={filter} onChange={(event) => {
                  setFilter(event.currentTarget.value as ChangeFilter);
                  setGroupLimits({});
                }}>
                  {Object.entries(changeFilters).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
                </select>
              </label>
              {!visibleObjects.length && <p>Brak obiektów dla tego filtra.</p>}
              {groups.map(
                (group) =>
                  group.objects.length > 0 && (
                    <details key={group.type} open>
                      <summary>
                        {group.label}
                        <span>{group.objects.length}</span>
                      </summary>
                      {group.objects.slice(0, group.limit).map((object) => (
                        <button
                          key={object.id}
                          type="button"
                          className={`${
                            object.id === view.selectedObjectId ? "selected " : ""
                          }${object.status === "APPROVED" ? "approved" : object.status === "REJECTED" ? "rejected" : ""}`}
                          onClick={() => void select(object.id)}
                        >
                          <span title={object.label}>{object.label.length > 120 ? object.label.slice(0, 120) + "…" : object.label}</span>
                          <small className="import-change-badge" data-status={
                            object.status === "PENDING" ? comparisons?.get(object.id)?.status : object.status
                          }>{changeBadge(object.status, comparisons?.get(object.id))}</small>
                        </button>
                      ))}
                      {group.limit < group.objects.length && (
                        <button type="button" className="text-button" onClick={() =>
                          setGroupLimits({ ...groupLimits, [group.type]: group.limit + 50 })
                        }>Pokaż kolejne ({group.objects.length - group.limit})</button>
                      )}
                    </details>
                  ),
              )}
            </aside>

            <div className="import-review-detail">
              {selected ? (
                <>
                  <div className="import-review-object-title">
                    <div>
                      <span className="eyebrow">{selected.type.toUpperCase()}</span>
                      <h2>{selected.label}</h2>
                    </div>
                  </div>

                  {selectedComparison && proposal && <ImportObjectComparison
                    key={`comparison-${selected.id}`} comparison={selectedComparison} current={proposal.current}
                    proposed={proposal.approval.proposedState} committed={proposal.committed}
                    {...conflictActions} onSelect={selectConflict}
                  />}
                  <ImportReviewEvidence
                    session={session}
                    entries={view.evidence}
                    busy={busy}
                    onOpen={(entry) => void openCitation(entry)}
                    onHighlight={(entry) => void openCitation(entry, true)}
                    onRetry={(entry) => void retryCitation(entry)}
                    onDraft={(entry) => void createCitationDraft(entry)}
                  />
                  <details key={`original-${selected.id}`} className="import-review-original" open={showOriginalData}
                    onToggle={(event) => {
                      if (selectedComparison?.groups.length) {
                        setInspectedImportId(event.currentTarget.open ? selected.id : null);
                      }
                    }}>
                    <summary>Zaimportowane dane i źródła</summary>
                  {showOriginalData && <>
                  {sourceUrls.length > 0 && (
                    <div className="import-review-sources">
                      {sourceUrls.map((url) => (
                        <button
                          key={url}
                          type="button"
                          className="text-button"
                          onClick={() => void openSource(url)}
                        >
                          Otwórz źródło ↗
                        </button>
                      ))}
                    </div>
                  )}

                  <section className="import-review-section">
                    <div className="import-review-section-heading">
                      <div>
                        <span className="eyebrow">DANE OBIEKTU</span>
                        <strong>{visibleFields.length} pól</strong>
                      </div>
                    </div>
                    <div className="import-review-fields">
                      {visibleFields.map((field) => {
                        const evidence = view.evidence.filter(
                          (entry) => entry.field === field.field,
                        );
                        const hasSource = evidence.some((entry) => entry.sourceUrl);
                        const color = evidence[0]
                          ? selectorColor(evidenceColorKey(evidence[0]))
                          : null;
                        return (
                          <div
                            key={field.field}
                            className={`import-review-workspace-field ${field.evidenceCount ? "has-evidence" : ""}`}
                            data-review-field={field.field}
                            data-review-target-kind="object"
                            style={
                              color
                                ? {
                                    borderLeftColor: color.border,
                                    background: color.soft,
                                    boxShadow: `inset 3px 0 0 ${color.border}`,
                                  }
                                : undefined
                            }
                          >
                            <div className="import-review-field-head">
                              <small>{field.label}</small>
                              {field.evidenceCount > 0 && (
                                <span style={{ color: color?.border }}>
                                  {field.evidenceCount} evidence
                                </span>
                              )}
                            </div>
                            <strong className="import-review-workspace-value">
                              {field.value || "Nie ustawiono"}
                            </strong>
                            {field.editorValue !== "" && valueAction(field.field, field.label)}
                            {field.evidenceCount > 0 && hasSource && (
                              <div className="import-review-field-meta">
                                <button
                                  type="button"
                                  className="import-review-source-button"
                                  style={{ color: color?.border }}
                                  onClick={() => void showFieldSource(field.field)}
                                >
                                  Pokaż w źródle ↗
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>


                  {view.files.length > 0 && (
                    <section className="import-review-section">
                      <div className="import-review-section-heading">
                        <div>
                          <span className="eyebrow">INNE PLIKI</span>
                          <strong>{view.files.length} nieprzypisanych</strong>
                        </div>
                        <small>
                          Pliki źródłowe, które nie są reprezentowane przez pozycję w Dokumentach.
                        </small>
                      </div>
                      <div className="import-review-files">
                        {view.files.map((file) => (
                          <div key={file.id} className="import-review-file-card">
                            <strong>{file.name}</strong>
                            <a href={file.url} target="_blank" rel="noreferrer">
                              {file.url}
                            </a>
                            <div className="import-review-file-metadata">
                              {file.displayName && (
                                <span><small>Nazwa</small><strong>{file.displayName}</strong></span>
                              )}
                              {file.purpose && (
                                <span><small>Cel dokumentu</small><strong>{file.purpose}</strong></span>
                              )}
                              {file.hasFields !== undefined && (
                                <span><small>Czy plik zawiera pola do wypełnienia?</small><strong>{file.hasFields ? "Tak, pola lub deklaracje" : "Nie"}</strong></span>
                              )}
                              {file.intendedUse && (
                                <span><small>Przeznaczenie</small><strong>{file.intendedUse}</strong></span>
                              )}
                              {file.clientRequirement && (
                                <span><small>Wymagalność</small><strong>{file.clientRequirement}</strong></span>
                              )}
                              {file.signatureRequirement && (
                                <span><small>Podpis</small><strong>{file.signatureRequirement}</strong></span>
                              )}
                            </div>
                            <div className="import-review-card-actions">
                              {valueAction("url", file.name, { kind: "file_source", id: file.id })}
                              <button
                                type="button"
                                className="text-button"
                                onClick={() => void openSource(file.sourcePageUrl)}
                              >
                                Strona źródłowa ↗
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {view.documents.length > 0 && (
                    <section className="import-review-section">
                      <div className="import-review-section-heading">
                        <div>
                          <span className="eyebrow">DOKUMENTY</span>
                          <strong>{view.documents.length} dokumentów</strong>
                        </div>
                        <small>
                          Dokument może mieć plik operatora albo być bez wzoru.
                        </small>
                      </div>
                      <div className="import-review-financing">
                        {view.documents.map((documentRow) => (
                          <details
                            key={documentRow.id}
                            className="import-review-document-card"
                          >
                            <summary>
                              <span>{documentRow.label}</span>
                              <small>{documentRow.key}</small>
                            </summary>
                            <div className="import-review-document-fields">
                              {documentRow.fields.map((field) => (
                                <label
                                  key={field.field}
                                  className="import-review-workspace-field"
                                >
                                  <small>{field.label}</small>
                                  <strong className="import-review-workspace-value">
                                    {field.value || "Nie ustawiono"}
                                  </strong>
                                </label>
                              ))}
                              {documentRow.physicalFileName && (
                                <label className="import-review-workspace-field">
                                  <small>
                                    {documentRow.isOperatorTemplate
                                      ? "Plik / wzór operatora"
                                      : "Plik operatora"}
                                  </small>
                                  <strong className="import-review-workspace-value">
                                    {documentRow.physicalFileUrl ? (
                                      <a
                                        href={documentRow.physicalFileUrl}
                                        target="_blank"
                                        rel="noreferrer"
                                      >
                                        {documentRow.physicalFileName}
                                      </a>
                                    ) : (
                                      documentRow.physicalFileName
                                    )}
                                  </strong>
                                </label>
                              )}
                            </div>
                            {valueAction("label", documentRow.label, documentRow.physicalFileId
                              ? { kind: "file_source", id: documentRow.physicalFileId }
                              : { kind: "document", id: documentRow.id })}
                          </details>
                        ))}
                      </div>
                    </section>
                  )}

                  {view.financing.length > 0 && (
                    <section className="import-review-section">
                      <div className="import-review-section-heading">
                        <div>
                          <span className="eyebrow">FINANSOWANIE</span>
                          <strong>{view.financing.length} wariantów</strong>
                        </div>
                        <small>Wartości zostaną zapisane jako konfiguracja finansowania.</small>
                      </div>
                      <div className="import-review-financing">
                        {view.financing.map((variant) => (
                          <details key={variant.id} className="import-review-finance-card">
                            <summary>
                              <span>
                                {variant.companySizeLabel} · wariant {variant.variantNo}
                                {variant.serviceLabel ? ` · ${variant.serviceLabel}` : ""}
                              </span>
                              <small>{variant.key}</small>
                            </summary>
                            <div className="import-review-finance-fields">
                              {visibleFinancingFields(variant).map((field) => (
                                <div
                                  key={field.field}
                                  className="import-review-workspace-field"
                                >
                                  <small>{field.label}</small>
                                  <strong className="import-review-workspace-value">
                                    {field.value || "Nie ustawiono"}
                                  </strong>
                                  {field.editorValue !== "" && valueAction(field.field, field.label, { kind: "funding", id: variant.id })}
                                </div>
                              ))}
                            </div>
                          </details>
                        ))}
                      </div>
                    </section>
                  )}

                  {([
                    { label: "Geografia", kind: "geography", rows: view.geography },
                    { label: "Kontakty", kind: "operator_contact", rows: view.contacts },
                  ] as const).map(({ label, kind, rows }) => rows.length > 0 && (
                    <section key={kind} className="import-review-section" aria-label={label}>
                      <div className="import-review-section-heading"><h3>{label}</h3></div>
                      <div className="import-review-fields">
                        {rows.map((row) => (
                          <div key={row.id} className="import-review-workspace-field">
                            <strong>{row.label}</strong>
                            <small>{row.details}</small>
                            {valueAction("value", `${row.label} · ${row.details}`, { kind, id: row.id })}
                          </div>
                        ))}
                      </div>
                    </section>
                  ))}

                  </>}
                  </details>

                  <p className="import-review-hint">
                    Zaakceptowane dane możesz dopracować w Obiektach i porównać w Zapisie zmian.
                  </p>
                  {existingTarget && selected.status !== "APPROVED" && (
                    <div className="import-review-update-existing">
                      <strong>Aktualizacja istniejącego obiektu</strong>
                      <span>{existingTarget}</span>
                      <small>
                        Akceptacja zaktualizuje istniejący obiekt.
                        ID pozostanie bez zmian i duplikat nie zostanie utworzony.
                      </small>
                    </div>
                  )}
                  <div className="import-review-actions">
                    {selected.status === "REJECTED" ? (
                      <button
                        type="button"
                        className="text-button"
                        disabled={busy}
                        onClick={() => void restoreSelected()}
                      >
                        Przywróć do sprawdzenia
                      </button>
                    ) : selected.status === "APPROVED" ? (
                      <>
                        <button
                          type="button"
                          className="text-button danger"
                          disabled={busy}
                          onClick={() => void discardApprovedSelected()}
                        >
                          Cofnij akceptację
                        </button>
                        <button
                          type="button"
                          className="primary import-review-approve"
                          disabled={busy}
                          onClick={() => requestWorkflowMode("view")}
                        >
                          Otwórz obiekt
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="text-button danger"
                          disabled={busy}
                          onClick={() => void rejectSelected()}
                        >
                          Odrzuć import
                        </button>
                        <button
                          type="button"
                          className="primary import-review-approve"
                          disabled={busy || !comparisonReady || selectedComparison?.status === "CONFLICT"}
                          onClick={() => void approve()}
                        >
                          {existingTarget
                            ? "Zastosuj zmiany"
                            : "Dodaj obiekt"}
                        </button>
                      </>
                    )}
                  </div>
                </>
              ) : (
                <p>Wybierz obiekt do sprawdzenia.</p>
              )}
              {error && !summaryOpen && <p className="commit-error" role="alert">{error}</p>}
            </div>
          </div>
          {summaryOpen && <BulkImportDialog
            summary={comparisonReady ? proposal?.approval.summary : undefined} progress={progress} busy={busy} conflicts={blocked}
            error={error || comparisonError}
            resolutionControls={<ImportConflictBatchControls conflicts={conflicts} {...conflictActions} />}
            onCancel={() => { setSummaryOpen(false); setError(""); cancelComparison(); }}
            onConfirm={() => void approveAll()}
            onInspect={(id) => { setSummaryOpen(false); setFilter("CONFLICT"); void select(id); }}
            onRetry={refreshComparison}
          />}
        </div>
      )}
    </section>
  );
}
