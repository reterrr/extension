import {
  maxSnapshotBytes,
  maxVisualArchiveBytes,
  sha256,
  visualArchiveVersion,
} from "../../packages/monitoring-agent/src/shared/monitoring/contracts";
import {
  archiveTabKey,
  snapshotDeliveries,
  uuid,
  type SnapshotDelivery,
  type SnapshotOutcome,
  type SnapshotTabContext,
} from "../shared/monitoring/snapshot-delivery";
import {
  snapshotViewerSettingsKey,
  snapshotViewerStatusKey,
  validateViewerSettings,
  viewerFetch,
  type SnapshotViewerSettings,
  type SnapshotViewerStatus,
  type ViewerIdentity,
} from "../shared/monitoring/snapshot-viewer";
import { archiveDocument } from "../../packages/monitoring-agent/src/shared/monitoring/archive-document";
import {
  discardArchiveStage,
  replayArchiveScope,
} from "../../packages/monitoring-agent/src/shared/monitoring/archive-stage";
import { fullArchiveVersion } from "../../packages/monitoring-agent/src/shared/monitoring/full-archive";
import { closeArchiveLauncher, loadArchiveTab } from "./archive-tab";
import { prepareFullReplay } from "./full-archive-replay";

const wakeAlarm = "burbot-snapshot-bridge";
const pollInterval = 2_000;
const timeout = 12_000;

interface ClaimedCommand {
  commandId: string;
  sourceId: number;
  snapshotId: number;
  targetAgentId: string;
  expiresAt: string;
  sourceUrl: string | null;
  capturedAt: string;
  selectorContext?: SnapshotTabContext["selectorContext"];
  archiveVersion?: string | null;
}

const artifactErrors = new Set([
  "SNAPSHOT_ARTIFACT_NOT_FOUND",
  "SNAPSHOT_INTEGRITY_MISMATCH",
  "SNAPSHOT_TOO_LARGE",
  "SNAPSHOT_NOT_HTML",
  "SNAPSHOT_DIGEST_UNAVAILABLE",
  "SNAPSHOT_SOURCE_FORBIDDEN",
]);

class SnapshotError extends Error {}

class ViewerAuthorizationError extends Error {
  constructor(readonly state: "unauthorized" | "forbidden") {
    super(state);
  }
}

async function checkAuthorization(response: Response, viewerEndpoint: boolean) {
  if (response.status === 401)
    throw new ViewerAuthorizationError("unauthorized");
  if (response.status === 403) {
    const body = viewerEndpoint
      ? null
      : await response.json().catch(() => null);
    if (viewerEndpoint || body?.detail?.code === "AGENT_CAPABILITY_REQUIRED")
      throw new ViewerAuthorizationError("forbidden");
  }
}

async function identify(
  settings: SnapshotViewerSettings,
  signal: AbortSignal,
): Promise<ViewerIdentity> {
  const response = await viewerFetch(settings, "viewer", {
    method: "GET",
    signal,
    timeout,
  });
  await checkAuthorization(response, true);
  if (!response.ok) throw new Error("Snapshot Viewer unavailable");
  const viewer = (await response.json()) as ViewerIdentity | null;
  if (
    typeof viewer?.agentId !== "string" ||
    !uuid.test(viewer.agentId) ||
    typeof viewer.name !== "string" ||
    !viewer.name.trim() ||
    viewer.name.length > 300
  )
    throw new Error("Invalid Snapshot Viewer");
  return viewer;
}

function claimed(value: unknown): ClaimedCommand | null {
  if (!value || typeof value !== "object") return null;
  const data = value as ClaimedCommand & { action: string; state: string };
  return data.action === "open_snapshot" &&
    data.state === "claimed" &&
    typeof data.commandId === "string" &&
    uuid.test(data.commandId) &&
    typeof data.targetAgentId === "string" &&
    uuid.test(data.targetAgentId) &&
    Number.isSafeInteger(data.sourceId) &&
    data.sourceId > 0 &&
    Number.isSafeInteger(data.snapshotId) &&
    data.snapshotId > 0 &&
    typeof data.expiresAt === "string" &&
    Date.parse(data.expiresAt) > Date.now() &&
    typeof data.capturedAt === "string" &&
    Number.isFinite(Date.parse(data.capturedAt)) &&
    (data.sourceUrl === null || typeof data.sourceUrl === "string")
    ? data
    : null;
}

export async function readSnapshotArtifact(
  response: Response,
): Promise<{ html: string; format: SnapshotTabContext["format"] }> {
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const code = data?.detail?.code;
    throw new SnapshotError(
      artifactErrors.has(code) ? code : "SNAPSHOT_UNAVAILABLE",
    );
  }
  const sizeHeader = response.headers.get("X-Burbot-Snapshot-Size") ?? "";
  const size = Number(sizeHeader);
  const digest = response.headers.get("X-Burbot-Snapshot-SHA256") ?? "";
  const format = response.headers.get("X-Burbot-Snapshot-Format") ?? "evidence";
  if (
    response.headers.get("Content-Type")?.split(";")[0] !==
      "application/octet-stream" ||
    response.headers.get("X-Burbot-Snapshot-Mime") !== "text/html" ||
    (format !== "evidence" && format !== visualArchiveVersion) ||
    !/^\d+$/.test(sizeHeader) ||
    size <= 0 ||
    size >
      (format === visualArchiveVersion
        ? maxVisualArchiveBytes
        : maxSnapshotBytes) ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    !response.body
  ) {
    throw new SnapshotError("INVALID_ARTIFACT");
  }
  const bytes = new Uint8Array(size);
  const reader = response.body.getReader();
  let seen = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (seen + value.length > size)
        throw new SnapshotError("INVALID_ARTIFACT");
      bytes.set(value, seen);
      seen += value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (seen !== size || (await sha256(bytes)) !== digest)
    throw new SnapshotError("SNAPSHOT_INTEGRITY_MISMATCH");
  try {
    return {
      html: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      format,
    };
  } catch {
    throw new SnapshotError("INVALID_ARTIFACT");
  }
}

function failure(error: unknown): SnapshotOutcome {
  return {
    state: "failed",
    errorCode:
      error instanceof SnapshotError
        ? error.message
        : error instanceof DOMException && error.name === "TimeoutError"
          ? "BACKEND_TIMEOUT"
          : "SNAPSHOT_UNAVAILABLE",
  };
}

async function openCommand(
  settings: SnapshotViewerSettings,
  command: ClaimedCommand,
  scope: string,
  signal: AbortSignal,
) {
  const {
    commandId: id,
    sourceId,
    snapshotId,
    sourceUrl,
    selectorContext,
  } = command;
  const existing = await snapshotDeliveries.get(id);
  if (existing) {
    if (existing.scope !== scope)
      return { state: "failed", errorCode: "VIEWER_INTERRUPTED" } as const;
    if (existing.outcome) return existing.outcome;
    // A previous background may have stopped between creating the tab and recording its ID.
    // Never create another tab once the durable opening record exists.
    const tabContext =
      existing.tabId === undefined
        ? null
        : ((await browser.sessions
            .getTabValue(existing.tabId, archiveTabKey)
            .catch(() => null)) as SnapshotTabContext | null);
    const outcome: SnapshotOutcome =
      tabContext?.commandId === id
        ? { state: "opened" }
        : { state: "failed", errorCode: "VIEWER_INTERRUPTED" };
    if (outcome.state === "failed" && existing.tabId !== undefined)
      await closeArchiveLauncher(existing.tabId, id);
    await snapshotDeliveries.put({ ...existing, outcome });
    return outcome;
  }

  const record: SnapshotDelivery = {
    id,
    scope,
    expiresAt: Date.parse(command.expiresAt),
  };
  const full = command.archiveVersion === fullArchiveVersion;
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(Math.max(0, record.expiresAt - Date.now())),
  ]);
  const discard = () =>
    full
      ? discardArchiveStage(replayArchiveScope(id)).catch(() => undefined)
      : Promise.resolve();
  let html: string | null;
  let format: SnapshotTabContext["format"];
  try {
    if (full) {
      await prepareFullReplay(settings, id, deadline);
      html = null;
      format = fullArchiveVersion;
    } else {
      const response = await viewerFetch(settings, id + "/artifact", {
        method: "GET",
        signal: deadline,
        timeout,
        headers: { "X-Burbot-Snapshot-Accept": visualArchiveVersion },
      });
      const artifact = await readSnapshotArtifact(response);
      format = artifact.format;
      html = archiveDocument(artifact.html, sourceUrl ?? undefined);
    }
    deadline.throwIfAborted();
  } catch (error) {
    await discard();
    if (signal.aborted) return null;
    const outcome = failure(
      full && !deadline.aborted
        ? new SnapshotError("SNAPSHOT_ARCHIVE_UNAVAILABLE")
        : error,
    );
    await snapshotDeliveries.put({ ...record, outcome });
    return outcome;
  }
  await snapshotDeliveries.put(record);
  if (deadline.aborted) {
    await discard();
    return null;
  }
  try {
    const tab = await browser.tabs.create({
      url: "about:blank",
      active: false,
    });
    if (tab.id === undefined) throw new Error("Archive tab unavailable");
    record.tabId = tab.id;
    await snapshotDeliveries.put(record);
    await loadArchiveTab(
      tab.id,
      html,
      { commandId: id, sourceId, snapshotId, format, selectorContext },
      deadline,
    );
  } catch {
    const outcome = {
      state: "failed",
      errorCode: "VIEWER_OPEN_FAILED",
    } as const;
    if (record.tabId !== undefined)
      await closeArchiveLauncher(record.tabId, id, true);
    await snapshotDeliveries.put({ ...record, outcome });
    return outcome;
  } finally {
    await discard();
  }
  const outcome = { state: "opened" } as const;
  await snapshotDeliveries.put({ ...record, outcome });
  return outcome;
}

async function pollSnapshotCommands(
  settings: SnapshotViewerSettings,
  scope: string,
  viewer: ViewerIdentity,
  signal: AbortSignal,
) {
  const response = await viewerFetch(settings, "claim", { signal, timeout });
  await checkAuthorization(response, true);
  if (response.status === 204) return;
  if (!response.ok) throw new Error("Snapshot Viewer unavailable");
  const command = claimed(await response.json());
  if (!command || command.targetAgentId !== viewer.agentId)
    throw new Error("Invalid Snapshot Viewer command");
  await snapshotDeliveries.prune(Date.now());
  const result = await openCommand(settings, command, scope, signal);
  if (result && Date.parse(command.expiresAt) > Date.now()) {
    const ack = await viewerFetch(settings, command.commandId + "/ack", {
      body: result,
      signal,
      timeout,
    });
    await checkAuthorization(ack, false);
    if (ack.status >= 500)
      throw new Error("Snapshot acknowledgement unavailable");
  }
}

export function installSnapshotBridge() {
  if (!browser.alarms) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: AbortController | undefined;
  let session: { scope: string; viewer: ViewerIdentity } | undefined;
  let failures = 0;
  let alarmArmed = false;

  async function tick() {
    if (current) return;
    const run = new AbortController();
    current = run;
    let active = false;
    let previous: SnapshotViewerStatus | undefined;
    let scope: string | undefined;
    const status = (
      state: SnapshotViewerStatus["state"],
      viewer?: ViewerIdentity,
    ) => {
      if (
        run.signal.aborted ||
        (previous?.state === state &&
          previous?.scope === scope &&
          previous?.viewer?.agentId === viewer?.agentId &&
          previous?.viewer?.name === viewer?.name)
      )
        return Promise.resolve();
      return browser.storage.local.set({
        [snapshotViewerStatusKey]: {
          state,
          scope,
          viewer,
        } satisfies SnapshotViewerStatus,
      });
    };
    try {
      const saved = await browser.storage.local.get([
        snapshotViewerSettingsKey,
        snapshotViewerStatusKey,
      ]);
      previous = saved[snapshotViewerStatusKey];
      const stored = saved[snapshotViewerSettingsKey] as
        SnapshotViewerSettings | undefined;
      if (stored?.enabled !== true) {
        await status("disabled");
        return;
      }
      let settings: SnapshotViewerSettings;
      try {
        settings = validateViewerSettings(stored);
      } catch {
        await status("invalid_settings");
        return;
      }
      scope = await sha256(
        new TextEncoder().encode(
          settings.apiOrigin + "\n" + settings.viewerToken,
        ),
      );
      if (
        previous?.scope === scope &&
        (previous.state === "unauthorized" || previous.state === "forbidden")
      )
        return;
      active = true;
      if (!alarmArmed) {
        browser.alarms.create(wakeAlarm, { periodInMinutes: 0.5 });
        alarmArmed = true;
      }
      run.signal.throwIfAborted();
      if (session?.scope !== scope)
        session = { scope, viewer: await identify(settings, run.signal) };
      await pollSnapshotCommands(settings, scope, session.viewer, run.signal);
      failures = 0;
      await status("connected", session.viewer);
    } catch (error) {
      if (error instanceof ViewerAuthorizationError) {
        active = false;
        session = undefined;
        await status(error.state);
      } else if (active && !run.signal.aborted) {
        failures++;
        await status("unavailable");
      }
    } finally {
      current = undefined;
      if (run.signal.aborted) schedule();
      else if (active)
        schedule(Math.min(30_000, pollInterval * 2 ** Math.min(failures, 4)));
      else {
        session = undefined;
        alarmArmed = false;
        await browser.alarms.clear(wakeAlarm);
      }
    }
  }

  function schedule(delay = 0) {
    clearTimeout(timer);
    timer = setTimeout(() => void tick().catch(() => undefined), delay);
  }

  function start() {
    failures = 0;
    if (current) current.abort();
    else schedule();
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (
      area === "local" &&
      (changes[snapshotViewerSettingsKey] ||
        changes[snapshotViewerStatusKey]?.newValue?.state === "connecting")
    )
      start();
  });
  browser.alarms.onAlarm.addListener(({ name }) => {
    if (name === wakeAlarm) schedule();
  });
  browser.runtime.onStartup.addListener(start);
  start();
}
