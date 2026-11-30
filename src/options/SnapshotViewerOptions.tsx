import { useEffect, useState, type FormEvent } from "react";
import {
  snapshotViewerSettingsKey,
  snapshotViewerStatusKey,
  validateViewerSettings,
  type SnapshotViewerSettings,
  type SnapshotViewerStatus,
} from "../shared/monitoring/snapshot-viewer";

const defaults: SnapshotViewerSettings = {
  enabled: false,
  apiOrigin: "",
  viewerToken: "",
};

const messages: Record<SnapshotViewerStatus["state"], string> = {
  disabled: "Disabled",
  connecting: "Connecting",
  connected: "Connected",
  unavailable: "Disconnected. Waiting for the backend.",
  unauthorized:
    "Disconnected. The viewer token is invalid or has been revoked.",
  forbidden: "Disconnected. The token needs the snapshot.open capability.",
  invalid_settings: "Disconnected. Check the backend URL and viewer token.",
};

export function SnapshotViewerOptions() {
  const [input, setInput] = useState(defaults);
  const [enabled, setEnabled] = useState(false);
  const [status, setStatus] = useState<SnapshotViewerStatus>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(true);

  useEffect(() => {
    void browser.storage.local
      .get([snapshotViewerSettingsKey, snapshotViewerStatusKey])
      .then((state) => {
        const saved = state[snapshotViewerSettingsKey] ?? defaults;
        setInput(saved);
        setEnabled(saved.enabled);
        setStatus(state[snapshotViewerStatusKey]);
      })
      .catch(() => setError("Could not read Snapshot Viewer settings."))
      .finally(() => setPending(false));
    const onChanged: Parameters<
      typeof browser.storage.onChanged.addListener
    >[0] = (changes, area) => {
      if (area === "local" && changes[snapshotViewerStatusKey])
        setStatus(changes[snapshotViewerStatusKey].newValue);
    };
    browser.storage.onChanged.addListener(onChanged);
    return () => browser.storage.onChanged.removeListener(onChanged);
  }, []);

  async function change(next: boolean) {
    setPending(true);
    setError("");
    try {
      if (next) {
        const saved = validateViewerSettings({ ...input, enabled: true });
        await browser.storage.local.set({
          [snapshotViewerSettingsKey]: saved,
          [snapshotViewerStatusKey]: { state: "connecting" },
        });
        setInput(saved);
      } else {
        const stored = await browser.storage.local.get(
          snapshotViewerSettingsKey,
        );
        await browser.storage.local.set({
          [snapshotViewerSettingsKey]: {
            ...(stored[snapshotViewerSettingsKey] ?? defaults),
            enabled: false,
          },
          [snapshotViewerStatusKey]: { state: "disabled" },
        });
      }
      setEnabled(next);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not save Snapshot Viewer settings.",
      );
    } finally {
      setPending(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    void change(true);
  }

  const state = enabled ? (status?.state ?? "connecting") : "disabled";
  return (
    <>
      <section className="ui-card">
        <h2>Snapshot Viewer</h2>
        <p role="status">{messages[state]}</p>
        <dl>
          <dt>Agent</dt>
          <dd>
            {state === "connected"
              ? (status?.viewer?.name ?? "Desktop Firefox")
              : "Desktop Firefox"}
          </dd>
          <dt>Required capability</dt>
          <dd>
            <code>snapshot.open</code>
          </dd>
        </dl>
        <form onSubmit={save}>
          <label>
            Backend URL
            <input
              required
              placeholder="https://burbot.example.org"
              value={input.apiOrigin}
              onChange={(event) =>
                setInput({ ...input, apiOrigin: event.target.value })
              }
            />
          </label>
          <label>
            Viewer token
            <input
              required
              type="password"
              autoComplete="off"
              value={input.viewerToken}
              onChange={(event) =>
                setInput({ ...input, viewerToken: event.target.value })
              }
            />
          </label>
          <p>Use a Snapshot Viewer token issued by a Burbot operator.</p>
          <div className="ui-actions">
            <button type="submit" disabled={pending}>
              {enabled ? "Save viewer settings" : "Enable Snapshot Viewer"}
            </button>
            {enabled && (
              <button
                type="button"
                disabled={pending}
                onClick={() => void change(false)}
              >
                Disable Snapshot Viewer
              </button>
            )}
          </div>
        </form>
        {error && (
          <p className="ui-error" role="alert">
            {error}
          </p>
        )}
      </section>
      <section className="ui-card">
        <h2>Automatic Monitoring</h2>
        <dl>
          <dt>Execution</dt>
          <dd>Docker Headless Firefox</dd>
          <dt>Desktop job execution</dt>
          <dd>Disabled</dd>
        </dl>
      </section>
    </>
  );
}
