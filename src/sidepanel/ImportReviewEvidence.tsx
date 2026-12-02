import type {
  ImportReviewEvidenceView,
  ImportReviewSession,
} from "../shared/types/importReview";
import { reviewFieldKey } from "../shared/import/reviewSelection";

const status = {
  resolved: "Cytat potwierdzony",
  ambiguous: "Kilka możliwych dopasowań",
  not_found: "Nie znaleziono cytatu",
  unavailable: "Treść źródła niedostępna",
  reference_only: "Odsyłacz do źródła",
};
const modes = {
  copy: "Kopia",
  reference: "Odsyłacz",
  interpret: "Interpretacja",
};
const verification = {
  verified: "Wartość zgodna",
  supporting: "Źródło pomocnicze",
  needs_review: "Wartość do sprawdzenia",
  conflict: "Rozbieżność z wartością",
};

export function canDraftFromEvidence(entry: ImportReviewEvidenceView) {
  return (
    entry.sourceType === "HTML" &&
    entry.provenance?.status === "resolved" &&
    entry.provenance.mode === "copy" &&
    entry.provenance.value_status === "verified" &&
    (!entry.location?.target || entry.location.target.kind === "funding")
  );
}

export function ImportReviewEvidence({
  session,
  entries,
  busy,
  onOpen,
  onHighlight,
  onRetry,
  onDraft,
}: {
  session: ImportReviewSession;
  entries: ImportReviewEvidenceView[];
  busy: boolean;
  onOpen: (entry: ImportReviewEvidenceView) => void;
  onHighlight: (entry: ImportReviewEvidenceView) => void;
  onRetry: (entry: ImportReviewEvidenceView) => void;
  onDraft: (entry: ImportReviewEvidenceView) => void;
}) {
  if (!entries.length) return null;
  const excluded = new Set((session.excludedFields ?? []).map(reviewFieldKey));
  const objectStatus = session.statusByObjectId[session.selectedObjectId ?? ""];
  return (
    <section className="import-review-section" aria-label="Dowody i źródła">
      <div className="import-review-section-heading">
        <h3>Dowody i źródła</h3>
      </div>
      <div className="import-review-citations">
        {entries.map((entry) => {
          const proof = entry.provenance;
          const dropped =
            entry.location && excluded.has(reviewFieldKey(entry.location));
          return (
            <article
              key={entry.id}
              className="import-review-citation"
              data-evidence-status={proof?.status ?? "resolved"}
              data-value-status={proof?.value_status}
            >
              <strong>{entry.fieldLabel}</strong>
              {entry.value && <div>{entry.value}</div>}
              <small>
                {[
                  entry.sourceType,
                  proof && modes[proof.mode],
                  status[proof?.status ?? "resolved"],
                  proof?.value_status && verification[proof.value_status],
                  proof?.matched_page
                    ? `str. ${proof.matched_page}`
                    : proof?.page
                      ? `wskazana str. ${proof.page}`
                      : null,
                  proof?.section,
                  dropped && "Pominięte przy zatwierdzeniu",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
              {entry.rawValue && <blockquote>{entry.rawValue}</blockquote>}
              {proof?.explanation && <p>{proof.explanation}</p>}
              {proof?.claimed_value !== undefined && (
                <small>
                  Wartość wskazana w opisie · {String(proof.claimed_value)}
                </small>
              )}
              {entry.sourceUrl && (
                <small className="import-review-citation-url">
                  {entry.sourceUrl}
                </small>
              )}
              <div className="import-review-citation-actions">
                {entry.sourceUrl && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => onOpen(entry)}
                  >
                    Otwórz źródło ↗
                  </button>
                )}
                {entry.sourceUrl &&
                  entry.sourceType === "HTML" &&
                  entry.exact && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => onHighlight(entry)}
                    >
                      Pokaż cytat
                    </button>
                  )}
                {proof?.quote &&
                  proof.status !== "resolved" &&
                  objectStatus === "PENDING" && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => onRetry(entry)}
                    >
                      Sprawdź ponownie
                    </button>
                  )}
                {!dropped &&
                  objectStatus === "APPROVED" &&
                  canDraftFromEvidence(entry) && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => onDraft(entry)}
                    >
                      Utwórz szkic selektora
                    </button>
                  )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
