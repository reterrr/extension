import { agentFetch } from "../../../packages/monitoring-agent/src/background/monitoring-request";
import { configuredOrigin } from "../../../packages/monitoring-agent/src/shared/monitoring/contracts";

export const snapshotViewerSettingsKey = "burbotSnapshotViewerSettings";
export const snapshotViewerStatusKey = "burbotSnapshotViewerStatus";

export interface SnapshotViewerSettings {
  enabled: boolean;
  apiOrigin: string;
  viewerToken: string;
}

export interface ViewerIdentity {
  agentId: string;
  name: string;
}

export interface SnapshotViewerStatus {
  state:
    | "disabled"
    | "connecting"
    | "connected"
    | "unavailable"
    | "unauthorized"
    | "forbidden"
    | "invalid_settings";
  scope?: string;
  viewer?: ViewerIdentity;
}

export function validateViewerSettings(
  settings: SnapshotViewerSettings,
): SnapshotViewerSettings {
  const viewerToken = settings.viewerToken?.trim();
  if (!viewerToken || !/^[a-zA-Z0-9_-]{43}$/.test(viewerToken))
    throw new Error("Enter the issued Snapshot Viewer token.");
  return {
    enabled: settings.enabled === true,
    apiOrigin: configuredOrigin(settings.apiOrigin.trim()),
    viewerToken,
  };
}

export function viewerFetch(
  settings: SnapshotViewerSettings,
  path: string,
  options?: Parameters<typeof agentFetch>[2],
) {
  return agentFetch(
    { apiOrigin: settings.apiOrigin, agentToken: settings.viewerToken },
    "agents/snapshot-commands/" + path,
    options,
  );
}
