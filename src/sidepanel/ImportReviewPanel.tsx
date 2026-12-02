import { useEffect, useMemo, useRef, useState } from "react";
import { evidenceUrl, sourceIdentity } from "../shared/import/provenance.js";
import { resolveImportEvidence, type EvidenceLocation } from "../shared/import/resolveEvidence";
import { canExcludeReviewField, reviewFieldKey, setReviewFieldExcluded } from "../shared/import/reviewSelection";
import { createBrowserSourceReader } from "./aiImportSources";
import { ImportReviewEvidence } from "./ImportReviewEvidence";
import { publishUiState } from "../shared/api/storage";
import {
  readActiveDraft,
  writeActiveDraft,
} from "../shared/commits/draftStore";
import {
  allImportReviewEvidenceViews,
  buildImportApprovalPlan,
  findExistingImportObjectMatch,
  importReviewView,
  markImportObjectApproved,
  markImportObjectLinked,
  markImportObjectRejected,
  restoreRejectedImportObject,
  revokeApprovedImportObject,
} from "../shared/import/review";
import {
  clearImportReview,
  readImportReview,
  writeImportReview,
} from "../shared/import/reviewStore";
import {
  createObjectViewFromImportReview,
  createObjectViewFromJsonDocument,
} from "../shared/import/viewSelection";
import {
  stageImportReviewObject,
  type ImportApprovalPlanWithRules,
  type ReviewedImportRule,
} from "../shared/import/stageReview";
import { selectorColor } from "../shared/selectorPalette";
import {
  OBJECT_VIEW_STORAGE_KEY,
  addObjectToView,
} from "../shared/search/objectView.js";
import type {
  ImportReviewSession,
  ImportReviewEvidenceView,
  ImportReviewView,
} from "../shared/types/importReview";
import type { LegacyStoredRule } from "../shared/types/legacy-storage";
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

function reviewedRules(
  current: ImportReviewSession,
  objectId: string,
): ReviewedImportRule[] {
  const excluded = new Set(current.excludedFields?.map(reviewFieldKey));
  return current.previewState.rules
    .filter((rule) => rule.objectId === objectId &&
      !excluded.has(reviewFieldKey({ objectId, field: rule.field,
        target: rule.target?.kind === "object" ? undefined : rule.target })))
    .map((rule: LegacyStoredRule) => {
      if (rule.target?.kind !== "funding") return { ...rule };
      const row = (current.previewState.financingRules ?? []).find(
        (entry) =>
          entry.objectId === objectId && String(entry.id) === rule.target!.id,
      );
      if (!row?.importKey) {
        throw new Error("Nie udało się zmapować reguły wariantu finansowania.");
      }
      return { ...rule, targetImportKey: String(row.importKey) };
    });
}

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
  const [existingTarget, setExistingTarget] = useState<{
    id: string;
    label: string;
  } | null>(null);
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
      const detail = (event as CustomEvent<{ open?: boolean }>).detail;
      void refresh(detail?.open === true);
    };
    window.addEventListener("burbot:import-review-changed", changed);

    const workflowChanged = (event: Event) => {
      const next = (event as CustomEvent<{ mode?: string }>).detail?.mode;
      const reviewMode = next === "import" ? "review" : "workspace";
      modeRef.current = reviewMode;
      setMode(reviewMode);
    };
    window.addEventListener("burbot:workflow-mode", workflowChanged);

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

  useEffect(() => {
    let cancelled = false;
    const selected =
      session?.selectedObjectId
        ? session.previewState.objects.find(
            (object) => object.id === session.selectedObjectId,
          )
        : undefined;

    if (!selected) {
      setExistingTarget(null);
      return;
    }

    void readActiveDraft().then((draft) => {
      if (cancelled) return;
      const match = findExistingImportObjectMatch(
        selected,
        draft?.workingState,
      );
      setExistingTarget(
        match
          ? {
              id: match.id,
              label: BurbotCore.displayName(match),
            }
          : null,
      );
    });

    return () => {
      cancelled = true;
    };
  }, [session?.selectedObjectId, session?.updatedAt]);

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
    if (!session) return;
    session.selectedObjectId = objectId;
    session.updatedAt = new Date().toISOString();
    await writeImportReview(session);
    setSession({ ...session });
    setError("");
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
    if (!session?.selectedObjectId) return;
    setBusy(true);
    setError("");
    try {
      let draft = await readActiveDraft();
      if (!draft) {
        const created = (await browser.runtime.sendMessage({
          type: "BURBOT_COMMIT",
          op: "NEW",
        })) as { ok?: boolean; error?: string };
        if (!created?.ok) {
          throw new Error(created?.error ?? "Nie udało się uruchomić View.");
        }
        draft = await readActiveDraft();
      }
      if (!draft) throw new Error("Nie udało się uruchomić View.");

      const previewId = session.selectedObjectId;
      const plan: ImportApprovalPlanWithRules = {
        ...buildImportApprovalPlan(session, previewId, draft.workingState),
        reviewRules: reviewedRules(session, previewId),
      };
      const now = new Date().toISOString();
      const staged = stageImportReviewObject(
        draft.workingState,
        plan,
        () => crypto.randomUUID(),
        now,
      );

      draft.workingState = staged.state;
      draft.updatedAt = now;
      await writeActiveDraft(draft);
      await publishUiState(draft.workingState);

      const storedView = (await browser.storage.session.get(OBJECT_VIEW_STORAGE_KEY))[
        OBJECT_VIEW_STORAGE_KEY
      ];
      const nextView = addObjectToView(
        storedView,
        staged.stagedObjectId,
        draft.workingState.objects,
      );
      await browser.storage.session.set({
        [OBJECT_VIEW_STORAGE_KEY]: nextView,
      });

      for (const link of plan.existingReferenceLinks) {
        markImportObjectLinked(
          session,
          link.importKey,
          link.targetObjectId,
          now,
        );
      }

      markImportObjectApproved(
        session,
        previewId,
        staged.stagedObjectId,
        now,
      );
      await writeImportReview(session);
      setSession({ ...session, previewState: { ...session.previewState } });

      const windowId = windowIdRef.current;
      if (windowId !== null) {
        await patchSidepanelUiState(windowId, {
          workspace: {
            objectId: staged.stagedObjectId,
            active: null,
          },
        });
        const focusResponse = (await browser.runtime.sendMessage({
          type: "BURBOT_COMMIT",
          op: "FOCUS",
          windowId,
          objectId: staged.stagedObjectId,
        })) as { ok?: boolean };
        // Approval itself is authoritative. Focusing the workspace is QoL only.
        if (!focusResponse?.ok) {
          // The remembered objectId above still restores the correct object
          // when the sidepanel is reopened.
        }
      }

      window.dispatchEvent(new Event("burbot:commit-changed"));
      window.dispatchEvent(new CustomEvent("burbot:import-review-changed"));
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
    if (!session?.selectedObjectId) return;
    markImportObjectRejected(
      session,
      session.selectedObjectId,
      new Date().toISOString(),
    );
    await writeImportReview(session);
    setSession({ ...session });
    window.dispatchEvent(new CustomEvent("burbot:import-review-changed"));
  }

  async function restoreSelected() {
    if (!session?.selectedObjectId) return;
    restoreRejectedImportObject(
      session,
      session.selectedObjectId,
      new Date().toISOString(),
    );
    await writeImportReview(session);
    setSession({ ...session });
    window.dispatchEvent(new CustomEvent("burbot:import-review-changed"));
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

  const groups = ["operator", "project", "recruitment"].map((type) => ({
    type,
    label: groupLabel(type),
    objects: view.objects.filter(
      (object) =>
        object.type === type ||
        (type === "recruitment" && object.type === "nabor"),
    ),
  }));
  const selected = view.objects.find(
    (object) => object.id === view.selectedObjectId,
  );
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

          <div className="import-review-layout">
            <aside className="import-review-list">
              {groups.map(
                (group) =>
                  group.objects.length > 0 && (
                    <details key={group.type} open>
                      <summary>
                        {group.label}
                        <span>{group.objects.length}</span>
                      </summary>
                      {group.objects.map((object) => (
                        <button
                          key={object.id}
                          type="button"
                          className={`${
                            object.id === view.selectedObjectId ? "selected " : ""
                          }${object.status === "APPROVED" ? "approved" : object.status === "REJECTED" ? "rejected" : ""}`}
                          onClick={() => void select(object.id)}
                        >
                          <span>{object.label}</span>
                          <small>
                            {object.status === "APPROVED"
                              ? "zaakceptowano"
                              : object.status === "REJECTED"
                                ? "odrzucono"
                                : [
                                  object.evidenceCount
                                    ? `${object.evidenceCount} ev`
                                    : "",
                                  object.fileCount ? `${object.fileCount} plik` : "",
                                  object.financingCount
                                    ? `${object.financingCount} fin.`
                                    : "",
                                  object.documentCount
                                    ? `${object.documentCount} dok.`
                                    : "",
                                ]
                                  .filter(Boolean)
                                  .join(" · ") || "do sprawdzenia"}
                          </small>
                        </button>
                      ))}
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

                  <ImportReviewEvidence
                    session={session}
                    entries={view.evidence}
                    busy={busy}
                    onOpen={(entry) => void openCitation(entry)}
                    onHighlight={(entry) => void openCitation(entry, true)}
                    onRetry={(entry) => void retryCitation(entry)}
                    onDraft={(entry) => void createCitationDraft(entry)}
                  />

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

                  <p className="import-review-hint">
                    Zaakceptowane dane możesz dopracować w Obiektach i porównać w Zapisie zmian.
                  </p>
                  {existingTarget && selected.status !== "APPROVED" && (
                    <div className="import-review-update-existing">
                      <strong>Aktualizacja istniejącego obiektu</strong>
                      <span>{existingTarget.label}</span>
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
                          disabled={busy}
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
              {error && <p className="commit-error">{error}</p>}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
