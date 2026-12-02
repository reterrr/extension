import { useEffect, useRef, useState } from "react";
import {
  displayImportDiffValue,
  type ImportConflict,
  type ImportObjectDiff,
  type ImportValueStatus,
} from "../shared/import/approvalDiff";
import type { BulkImportSummary } from "../shared/import/bulkApproval";
import type { ImportConflictSide } from "../shared/types/importReview";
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

type ResolveConflicts = (
  conflicts: ImportConflict[],
  side: ImportConflictSide,
) => void;

interface ConflictActions {
  disabled: boolean;
  selectedConflicts: ReadonlySet<string>;
  onResolve: ResolveConflicts;
}

export function ImportConflictBatchControls({
  conflicts,
  disabled,
  selectedConflicts,
  onResolve,
}: ConflictActions & { conflicts: ImportConflict[] }) {
  const [side, setSide] = useState<ImportConflictSide | "">("");
  if (!conflicts.length) return null;
  const selected = conflicts.filter(({ id }) => selectedConflicts.has(id));
  const resolved = conflicts.filter((conflict) => conflict.side).length;
  return (
    <section
      className="import-conflict-batch"
      aria-label="Rozwiązywanie konfliktów"
    >
      <p role="status">
        Rozwiązano {resolved} z {conflicts.length} konfliktów
      </p>
      <div className="import-conflict-actions">
        <button
          type="button"
          className="text-button"
          disabled={disabled || conflicts.every((item) => item.side === "ours")}
          onClick={() => onResolve(conflicts, "ours")}
        >
          Resolve all as ours
        </button>
        <button
          type="button"
          className="text-button"
          disabled={
            disabled || conflicts.every((item) => item.side === "theirs")
          }
          onClick={() => onResolve(conflicts, "theirs")}
        >
          Resolve all as theirs
        </button>
      </div>
      {!!selected.length && (
        <div className="import-conflict-actions">
          <select
            aria-label="Decyzja dla zaznaczonych konfliktów"
            value={side}
            disabled={disabled}
            onChange={(event) =>
              setSide(event.currentTarget.value as ImportConflictSide | "")
            }
          >
            <option value="">Wybierz dla {selected.length} zaznaczonych</option>
            <option value="ours">Keep ours</option>
            <option value="theirs">Take theirs</option>
          </select>
          <button
            type="button"
            className="text-button"
            disabled={disabled || !side}
            onClick={() => {
              if (side) onResolve(selected, side);
            }}
          >
            Resolve selected conflicts
          </button>
        </div>
      )}
    </section>
  );
}

function ConflictControls({
  conflict,
  disabled,
  selected,
  onSelect,
  onResolve,
}: {
  conflict: ImportConflict;
  disabled: boolean;
  selected: boolean;
  onSelect: (id: string, selected: boolean) => void;
  onResolve: ResolveConflicts;
}) {
  return (
    <div
      className="import-conflict-controls"
      role="group"
      aria-label={conflict.label}
      data-resolution={conflict.side ?? "unresolved"}
    >
      {conflict.evidence && (
        <dl aria-label="Dowody powiązane z konfliktem">
          {(
            [
              ["SQLite", "sqlite"],
              ["Ours", "ours"],
              ["Theirs", "theirs"],
            ] as const
          ).map(([label, side]) => (
            <div key={side}>
              <dt>{label} · dowody</dt>
              <dd>
                <Value
                  value={conflict.evidence?.[side].join("\n") || "Brak dowodów"}
                />
              </dd>
            </div>
          ))}
        </dl>
      )}
      <div className="import-conflict-actions">
        <label>
          <input
            type="checkbox"
            aria-label={`Zaznacz konflikt ${conflict.label}`}
            checked={selected}
            disabled={disabled}
            onChange={(event) =>
              onSelect(conflict.id, event.currentTarget.checked)
            }
          />{" "}
          Zaznacz konflikt
        </label>
        <button
          type="button"
          className="text-button"
          aria-pressed={conflict.side === "ours"}
          disabled={disabled}
          onClick={() => onResolve([conflict], "ours")}
        >
          Keep ours
        </button>
        <button
          type="button"
          className="text-button"
          aria-pressed={conflict.side === "theirs"}
          disabled={disabled}
          onClick={() => onResolve([conflict], "theirs")}
        >
          Take theirs
        </button>
      </div>
      <small role="status">
        {conflict.stale
          ? "Porównanie się zmieniło. Wybierz ponownie."
          : conflict.side === "ours"
            ? "Rozwiązano · zachowano View"
            : conflict.side === "theirs"
              ? "Rozwiązano · wybrano import"
              : "Wymaga decyzji"}
      </small>
    </div>
  );
}

export function ImportObjectComparison({
  comparison,
  current,
  proposed,
  committed,
  disabled,
  selectedConflicts,
  onSelect,
  onResolve,
}: ConflictActions & {
  comparison: ImportObjectDiff;
  current: LegacyStorageState;
  proposed: LegacyStorageState;
  committed: LegacyStorageState;
  onSelect: (id: string, selected: boolean) => void;
}) {
  const [showUnchanged, setShowUnchanged] = useState(false);
  const showAll = showUnchanged || comparison.status === "UNCHANGED";
  const categories = new Map<string, typeof comparison.groups>();
  const conflicts = new Map(
    comparison.conflicts.map((conflict) => [conflict.id, conflict]),
  );
  const conflictFieldCounts = new Map<string, number>();
  for (const group of comparison.groups) {
    for (const field of group.fields) {
      if (field.conflictId)
        conflictFieldCounts.set(
          field.conflictId,
          (conflictFieldCounts.get(field.conflictId) ?? 0) + 1,
        );
    }
    if (!showAll && group.status === "UNCHANGED" && !group.conflictIds.length)
      continue;
    const items = categories.get(group.category);
    if (items) items.push(group);
    else categories.set(group.category, [group]);
  }
  const rendered = new Set<string>();
  function resolution(id: string) {
    const conflict = conflicts.get(id);
    if (!conflict || rendered.has(id)) return null;
    rendered.add(id);
    return (
      <ConflictControls
        key={id}
        conflict={conflict}
        disabled={disabled}
        selected={selectedConflicts.has(id)}
        onSelect={onSelect}
        onResolve={onResolve}
      />
    );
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
                    field.conflictId ||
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
                        <dt>{field.showCommitted ? "Ours" : "Było"}</dt>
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
                        <dt>{field.showCommitted ? "Theirs" : "Będzie"}</dt>
                        <dd>
                          <Value
                            value={
                              field.proposedLabel ??
                              displayImportDiffValue(
                                field.after,
                                field,
                                proposed,
                              )
                            }
                          />
                        </dd>
                      </div>
                    </dl>
                    {field.conflictId &&
                      conflictFieldCounts.get(field.conflictId) === 1 &&
                      resolution(field.conflictId)}
                  </div>
                ))}
              {(group.evidence.added.length > 0 ||
                group.evidence.removed.length > 0) && (
                <details className="import-diff-evidence">
                  <summary>
                    {group.conflictIds.length
                      ? "Proponowane dowody i źródła"
                      : "Dowody i źródła"}{" "}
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
              {group.conflictIds.map((id) =>
                conflictFieldCounts.get(id) !== 1 ? resolution(id) : null,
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
  resolutionControls,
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
  resolutionControls?: React.ReactNode;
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
        ["Konflikty wymagające decyzji", summary.unresolvedConflicts],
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
      {resolutionControls}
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
          disabled={
            busy ||
            !!progress ||
            !!error ||
            !summary?.pending ||
            !!summary.blocked
          }
          onClick={onConfirm}
        >
          {busy ? "Zatwierdzanie…" : "Akceptuj wszystkie"}
        </button>
      </footer>
    </dialog>
  );
}
