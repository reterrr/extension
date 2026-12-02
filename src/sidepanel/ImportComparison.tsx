import { useEffect, useRef, useState } from "react";
import {
  displayImportDiffValue,
  type ImportObjectDiff,
  type ImportValueStatus,
} from "../shared/import/approvalDiff";
import type { BulkImportSummary } from "../shared/import/bulkApproval";
import type { LegacyStorageState } from "../shared/types/legacy-storage";

const valueStatus: Record<ImportValueStatus, string> = {
  ADDED: "Dodano",
  MODIFIED: "Zmieniono",
  UNCHANGED: "Bez zmian",
  REMOVED: "Usunięto",
  CONFLICT: "Konflikt",
};

function Value({ value }: { value: string }) {
  const [expanded, setExpanded] = useState(false);
  const isLong = value.length > 200;
  return (
    <div className="import-diff-value">
      <span>{isLong && !expanded ? value.slice(0, 200) + "…" : value}</span>
      {isLong && (
        <button
          type="button"
          className="text-button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Zwiń" : "Rozwiń"}
        </button>
      )}
    </div>
  );
}

export function ImportObjectComparison({
  comparison,
  current,
  proposed,
  committed,
}: {
  comparison: ImportObjectDiff;
  current: LegacyStorageState;
  proposed: LegacyStorageState;
  committed: LegacyStorageState;
}) {
  const [showUnchanged, setShowUnchanged] = useState(false);
  const showAll = showUnchanged || comparison.status === "UNCHANGED";
  const categories = new Map<string, typeof comparison.groups>();
  for (const group of comparison.groups) {
    if (!showAll && group.status === "UNCHANGED") continue;
    const items = categories.get(group.category);
    if (items) items.push(group);
    else categories.set(group.category, [group]);
  }

  return (
    <section
      className="import-review-section import-diff"
      aria-labelledby="import-diff-heading"
    >
      <div className="import-diff-heading">
        <h3 id="import-diff-heading">Porównanie zmian</h3>
        {comparison.status !== "UNCHANGED" &&
          comparison.groups.some(
            (group) =>
              group.status === "UNCHANGED" ||
              group.fields.some((field) => field.status === "UNCHANGED"),
          ) && (
            <label>
              <input
                type="checkbox"
                checked={showUnchanged}
                onChange={(event) =>
                  setShowUnchanged(event.currentTarget.checked)
                }
              />{" "}
              Pokaż bez zmian
            </label>
          )}
      </div>
      {comparison.issues.map((issue) => (
        <p role="alert" key={issue}>
          {issue}
        </p>
      ))}
      {!categories.size && !comparison.issues.length && <p>Bez zmian</p>}
      {[...categories].map(([category, groups]) => (
        <section key={category} className="import-diff-category">
          <h4>{category}</h4>
          {groups.map((group) => (
            <article
              key={group.key}
              className="import-diff-group"
              data-change={group.status}
            >
              {group.collection && (
                <header>
                  <strong>{group.label}</strong>
                  <small>{valueStatus[group.status]}</small>
                </header>
              )}
              {group.fields
                .filter(
                  (field) =>
                    showAll ||
                    field.status !== "UNCHANGED" ||
                    group.evidence.added.length ||
                    group.evidence.removed.length,
                )
                .map((field) => (
                  <div
                    key={field.field}
                    className="import-diff-field"
                    data-change={field.status}
                  >
                    <header>
                      <strong>{field.label}</strong>
                      <small>{valueStatus[field.status]}</small>
                    </header>
                    <dl>
                      {field.showCommitted && (
                        <div>
                          <dt>SQLite</dt>
                          <dd>
                            <Value
                              value={displayImportDiffValue(
                                field.committed,
                                field,
                                committed,
                              )}
                            />
                          </dd>
                        </div>
                      )}
                      <div>
                        <dt>{field.showCommitted ? "Było w View" : "Było"}</dt>
                        <dd>
                          <Value
                            value={displayImportDiffValue(
                              field.before,
                              field,
                              current,
                            )}
                          />
                        </dd>
                      </div>
                      <div>
                        <dt>Będzie</dt>
                        <dd>
                          <Value
                            value={displayImportDiffValue(
                              field.after,
                              field,
                              proposed,
                            )}
                          />
                        </dd>
                      </div>
                    </dl>
                  </div>
                ))}
              {(group.evidence.added.length > 0 ||
                group.evidence.removed.length > 0) && (
                <details className="import-diff-evidence">
                  <summary>
                    Dowody i źródła{" "}
                    {group.evidence.added.length
                      ? `+${group.evidence.added.length}`
                      : ""}{" "}
                    {group.evidence.removed.length
                      ? `−${group.evidence.removed.length}`
                      : ""}
                  </summary>
                  <ul>
                    {group.evidence.added.map((source, i) => (
                      <li key={`add-${i}`}>Dodano · {source}</li>
                    ))}
                    {group.evidence.removed.map((source, i) => (
                      <li key={`remove-${i}`}>Usunięto · {source}</li>
                    ))}
                  </ul>
                </details>
              )}
            </article>
          ))}
        </section>
      ))}
    </section>
  );
}

export function BulkImportDialog({
  summary,
  conflicts,
  progress,
  busy,
  error,
  onCancel,
  onConfirm,
  onInspect,
  onRetry,
}: {
  summary?: BulkImportSummary;
  conflicts: { id: string; label: string; issues: string[] }[];
  progress: { done: number; total: number } | null;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
  onInspect: (id: string) => void;
  onRetry: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [visibleConflicts, setVisibleConflicts] = useState(20);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const rows = summary
    ? ([
        ["Nowe obiekty", summary.created],
        ["Aktualizowane", summary.updated],
        ["Bez zmian", summary.unchanged],
        ["Zmienione wartości", summary.fieldsChanged],
        ["Nowe warianty finansowania", summary.financing.added],
        ["Aktualizowane warianty finansowania", summary.financing.updated],
        ["Pliki", summary.files],
        ["Wymagania dokumentowe", summary.documents],
        ["Przypisania geograficzne", summary.geography],
        ["Zablokowane obiekty", summary.blocked],
      ] as const)
    : [];
  return (
    <dialog
      ref={dialog}
      className="import-bulk-dialog"
      aria-labelledby="import-bulk-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <h2 id="import-bulk-title">Podsumowanie importu</h2>
      {summary && <p>{summary.pending} oczekujących obiektów</p>}
      {progress && !summary && (
        <label className="import-bulk-progress">
          Porównywanie {progress.done} z {progress.total}
          <progress value={progress.done} max={Math.max(1, progress.total)} />
        </label>
      )}
      {rows.length > 0 && (
        <dl className="import-bulk-summary">
          {rows.map(([label, amount]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{amount}</dd>
            </div>
          ))}
        </dl>
      )}
      {conflicts.length > 0 && (
        <section
          className="import-bulk-conflicts"
          aria-label="Zablokowane obiekty"
        >
          <p>
            Rozwiąż konflikty i ponów porównanie. Ta partia wymaga zatwierdzenia
            wszystkich oczekujących obiektów.
          </p>
          <ul>
            {conflicts
              .slice(0, visibleConflicts)
              .map(({ id, label, issues }) => (
                <li key={id}>
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => onInspect(id)}
                  >
                    {label}
                  </button>
                  {issues.map((issue) => (
                    <p key={issue}>{issue}</p>
                  ))}
                </li>
              ))}
          </ul>
          {visibleConflicts < conflicts.length && (
            <button
              type="button"
              className="text-button"
              onClick={() => setVisibleConflicts(visibleConflicts + 20)}
            >
              Pokaż kolejne konflikty
            </button>
          )}
        </section>
      )}
      {error && (
        <p role="alert" className="commit-error">
          {error}
        </p>
      )}
      <footer>
        <button
          type="button"
          className="text-button"
          disabled={busy}
          onClick={onCancel}
        >
          Anuluj
        </button>
        {(error || summary?.blocked) && (
          <button
            type="button"
            className="text-button"
            disabled={busy || Boolean(progress)}
            onClick={onRetry}
          >
            Odśwież porównanie
          </button>
        )}
        <button
          type="button"
          className="primary"
          disabled={busy || !!error || !summary?.pending || !!summary.blocked}
          onClick={onConfirm}
        >
          {busy ? "Zatwierdzanie…" : "Akceptuj wszystkie"}
        </button>
      </footer>
    </dialog>
  );
}
