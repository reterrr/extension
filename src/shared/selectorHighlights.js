import { hasTextEvidence, sourceIdentity } from "./import/provenance.js";
export const IMPORT_EVIDENCE_LOCATOR_STORAGE_KEY =
  "burbot:import-evidence-locators:v1";

function comparablePageUrl(value) {
  try {
    const url = new URL(String(value ?? ""));
    url.hash = "";
    if (url.pathname.length > 1) {
      url.pathname = url.pathname.replace(/\/+$/, "");
    }
    return url.href;
  } catch {
    return String(value ?? "");
  }
}

export function sameSelectorPage(left, right) {
  return comparablePageUrl(left) === comparablePageUrl(right);
}

function webExtraction(extraction) {
  return (
    extraction &&
    ["text", "selection", "attribute"].includes(String(extraction.type))
  );
}

function ruleFallbacks(rule) {
  if (Array.isArray(rule.selectorFallbacks) && rule.selectorFallbacks.length) {
    return rule.selectorFallbacks.filter((entry) => typeof entry === "string");
  }
  if (webExtraction(rule.extraction)) {
    return Array.isArray(rule.extraction.selectorFallbacks)
      ? rule.extraction.selectorFallbacks.filter(
          (entry) => typeof entry === "string",
        )
      : [];
  }
  return [];
}

function quoteFrom(extraction) {
  return extraction?.type === "selection" ? extraction.quote : undefined;
}

function highlightKey(selector, quote) {
  return [
    selector,
    quote?.exact ?? "",
    quote?.prefix ?? "",
    quote?.suffix ?? "",
  ].join("\u0000");
}

function cssAttributeValue(value) {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n\f]/g, " ");
}

function fileLinkSelectors(value) {
  try {
    const url = new URL(String(value ?? ""));
    const basename = url.pathname.split("/").filter(Boolean).at(-1) ?? "";
    const candidates = [
      url.href,
      `${url.pathname}${url.search}${url.hash}`,
      `${url.pathname}${url.search}`,
      url.pathname,
      url.pathname.replace(/^\//, ""),
    ].filter(Boolean);

    const selectors = Array.from(
      new Set(
        candidates.map(
          (candidate) => `a[href="${cssAttributeValue(candidate)}"]`,
        ),
      ),
    );

    if (basename) {
      selectors.push(
        `a[href$="/${cssAttributeValue(basename)}"]`,
        `a[href$="${cssAttributeValue(basename)}"]`,
      );
    }
    return Array.from(new Set(selectors));
  } catch {
    return [];
  }
}

function cleanText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function sameImportedPage(sourceUrl, pageUrl, proof) {
  return proof.provenance ? sourceIdentity(sourceUrl) === sourceIdentity(pageUrl)
    : sameSelectorPage(sourceUrl, pageUrl);
}

function importedEvidenceQuote(source, evidence, indexes) {
  if (!hasTextEvidence(evidence)) return null;
  const text = source?.snapshot?.text;
  if (typeof text !== "string") return null;
  let codepoints = indexes.get(source);
  if (!codepoints) {
    codepoints = Array.from(text);
    indexes.set(source, codepoints);
  }

  const exact = cleanText(
    evidence?.rawValue ||
      codepoints.slice(evidence?.charStart ?? 0, evidence?.charEnd ?? 0).join(""),
  );
  if (!exact) return null;

  const start = Math.max(0, Number(evidence?.charStart) || 0);
  const end = Math.max(start, Number(evidence?.charEnd) || start);
  return {
    exact,
    prefix: cleanText(codepoints.slice(Math.max(0, start - 80), start).join("")),
    suffix: cleanText(codepoints.slice(end, Math.min(codepoints.length, end + 80)).join("")),
  };
}

export function importedEvidenceLocatorKey(
  objectId,
  field,
  index,
  evidence,
) {
  return [
    String(objectId),
    String(field),
    String(index),
    String(evidence?.sourceId ?? ""),
    String(evidence?.charStart ?? ""),
    String(evidence?.charEnd ?? ""),
  ].join(":");
}

export function importedTargetEvidenceLocatorKey(entry) {
  return [
    String(entry?.objectId ?? ""),
    String(entry?.target?.kind ?? ""),
    String(entry?.targetImportKey ?? entry?.target?.id ?? ""),
    String(entry?.field ?? ""),
    String(entry?.sourceId ?? ""),
    String(entry?.charStart ?? ""),
    String(entry?.charEnd ?? ""),
  ].join(":");
}

export function importedEvidenceLocatorKeys(state) {
  const keys = new Set();
  for (const object of state?.objects ?? []) {
    for (const [field, entries] of Object.entries(object.evidence ?? {})) {
      entries.forEach((evidence, index) => {
        if (!hasTextEvidence(evidence)) return;
        keys.add(
          importedEvidenceLocatorKey(
            object.id,
            field,
            index,
            evidence,
          ),
        );
      });
    }
  }
  for (const entry of state?.importTargetEvidence ?? []) {
    if (hasTextEvidence(entry)) keys.add(importedTargetEvidenceLocatorKey(entry));
  }
  return keys;
}

export function buildImportedEvidenceAnchorRequests(
  state,
  pageUrl,
  locatorCache = {},
) {
  if (!state || !pageUrl) return [];
  const quoteIndexes = new Map();

  const sourcesById = new Map(
    (state.importSources ?? []).map((source) => [String(source.id), source]),
  );
  const requests = [];

  for (const object of state.objects ?? []) {
    for (const [field, entries] of Object.entries(object.evidence ?? {})) {
      entries.forEach((evidence, index) => {
        const source = sourcesById.get(String(evidence.sourceId));
        if (
          !source?.url ||
          source.type !== "HTML" ||
          !sameImportedPage(source.url, pageUrl, evidence)
        ) {
          return;
        }

        const quote = importedEvidenceQuote(source, evidence, quoteIndexes);
        if (!quote) return;

        const key = importedEvidenceLocatorKey(
          object.id,
          field,
          index,
          evidence,
        );
        const cached = locatorCache?.[key];
        requests.push({
          key,
          objectId: String(object.id),
          field: String(field),
          sourceUrl: source.url,
          quote,
          ...(evidence.provenance ? { strict: true } : {}),
          ...(cached &&
          sameSelectorPage(cached.pageUrl ?? source.url, source.url)
            ? { cached }
            : {}),
        });
      });
    }
  }

  for (const entry of state.importTargetEvidence ?? []) {
    const source = sourcesById.get(String(entry.sourceId));
    if (
      !source?.url ||
      source.type !== "HTML" ||
      !sameImportedPage(source.url, pageUrl, entry)
    ) {
      continue;
    }

    const quote = importedEvidenceQuote(source, entry, quoteIndexes);
    if (!quote) continue;

    const key = importedTargetEvidenceLocatorKey(entry);
    const cached = locatorCache?.[key];
    requests.push({
      key,
      objectId: String(entry.objectId),
      field: String(entry.field),
      sourceUrl: source.url,
      quote,
      ...(entry.provenance ? { strict: true } : {}),
      ...(cached &&
      sameSelectorPage(cached.pageUrl ?? source.url, source.url)
        ? { cached }
        : {}),
    });
  }

  return requests;
}


/**
 * Return every saved selector/evidence item that belongs to the current page,
 * regardless of which business object is currently selected in the sidebar.
 *
 * Duplicate visual targets are collapsed because stacking identical overlays
 * carries no extra information and is needlessly expensive.
 */
export function buildStoredSelectorHighlights(
  state,
  pageUrl,
  locatorCache = {},
) {
  if (!state || !pageUrl) return [];
  const quoteIndexes = new Map();

  const highlights = [];
  const seen = new Set();

  for (const rule of state.rules ?? []) {
    if (rule.selectorTree) {
      const { selector, versions } = rule.selectorTree;
      if (!sameSelectorPage(selector.pageUrl ?? rule.pageUrl, pageUrl)) continue;
      const version = versions.find(
        (item) => item.uuid === selector.activeVersionUuid && item.status === "active",
      );
      for (const recipe of [...(version?.recipes ?? [])].sort((a, b) => a.order - b.order)) {
        for (const part of [...recipe.parts].sort((a, b) => a.order - b.order)) {
          const css = [...part.locators]
            .sort((a, b) => a.order - b.order)
            .filter((locator) => locator.kind === "css_path");
          const key = JSON.stringify([part.extraction, part.locators]);
          if (seen.has(key)) continue;
          seen.add(key);
          highlights.push({
            id: `rule:${rule.id}:part:${part.uuid}`,
            selector: css[0]?.selector ?? "body",
            part,
          });
        }
      }
      continue;
    }
    if (
      !sameSelectorPage(rule.pageUrl, pageUrl) ||
      typeof rule.selector !== "string" ||
      !rule.selector ||
      !webExtraction(rule.extraction)
    ) {
      continue;
    }

    const quote = quoteFrom(rule.extraction);
    const key = highlightKey(rule.selector, quote);
    if (seen.has(key)) continue;
    seen.add(key);

    const fallbacks = ruleFallbacks(rule);
    highlights.push({
      id: "rule:" + String(rule.id),
      selector: rule.selector,
      ...(fallbacks.length ? { selectorFallbacks: fallbacks } : {}),
      ...(quote ? { quote } : {}),
    });
  }

  for (const entry of state.fieldEvidence ?? []) {
    if (
      !sameSelectorPage(entry.pageUrl, pageUrl) ||
      typeof entry.selector !== "string" ||
      !entry.selector ||
      !webExtraction(entry.extraction)
    ) {
      continue;
    }

    const quote = quoteFrom(entry.extraction);
    const key = highlightKey(entry.selector, quote);
    if (seen.has(key)) continue;
    seen.add(key);

    const fallbacks = Array.isArray(entry.selectorFallbacks)
      ? entry.selectorFallbacks.filter((fallback) => typeof fallback === "string")
      : [];

    highlights.push({
      id: "evidence:" + String(entry.id),
      selector: entry.selector,
      ...(fallbacks.length ? { selectorFallbacks: fallbacks } : {}),
      ...(quote ? { quote } : {}),
    });
  }

  // Attached files are visual evidence too: on their source page, keep the
  // corresponding download link highlighted so the user can immediately see
  // which documents were already added.
  for (const file of state.fileSources ?? []) {
    if (
      !file?.url ||
      !file?.sourcePageUrl ||
      !sameSelectorPage(file.sourcePageUrl, pageUrl)
    ) {
      continue;
    }

    const selectors = fileLinkSelectors(file.url);
    if (!selectors.length) continue;
    const [selector, ...fallbacks] = selectors;
    const key = highlightKey(selector);
    if (seen.has(key)) continue;
    seen.add(key);

    highlights.push({
      id: "file-source:" + String(file.id ?? file.url),
      selector,
      ...(fallbacks.length ? { selectorFallbacks: fallbacks } : {}),
    });
  }

  const sourcesById = new Map(
    (state.importSources ?? []).map((source) => [String(source.id), source]),
  );

  for (const object of state.objects ?? []) {
    for (const [field, entries] of Object.entries(object.evidence ?? {})) {
      entries.forEach((evidence, index) => {
        const source = sourcesById.get(String(evidence.sourceId));
        if (
          !source?.url ||
          source.type !== "HTML" ||
          !sameImportedPage(source.url, pageUrl, evidence)
        ) {
          return;
        }

        const quote = importedEvidenceQuote(source, evidence, quoteIndexes);
        if (!quote) return;

        const locatorKey = importedEvidenceLocatorKey(
          object.id,
          field,
          index,
          evidence,
        );
        const cached = locatorCache?.[locatorKey];
        const cachedUsable =
          cached &&
          typeof cached.selector === "string" &&
          cached.selector &&
          sameSelectorPage(cached.pageUrl ?? source.url, source.url);
        if (evidence.provenance && !cachedUsable) return;

        const selector = cachedUsable ? cached.selector : "body";
        const resolvedQuote =
          cachedUsable && cached.quote ? cached.quote : quote;
        const fallbacks =
          cachedUsable && Array.isArray(cached.selectorFallbacks)
            ? cached.selectorFallbacks.filter(
                (entry) => typeof entry === "string" && entry,
              )
            : [];

        const key = highlightKey(selector, resolvedQuote);
        if (seen.has(key)) return;
        seen.add(key);

        highlights.push({
          id: "import-evidence:" + locatorKey,
          selector,
          ...(fallbacks.length ? { selectorFallbacks: fallbacks } : {}),
          quote: resolvedQuote,
        });
      });
    }
  }

  for (const entry of state.importTargetEvidence ?? []) {
    const source = sourcesById.get(String(entry.sourceId));
    if (
      !source?.url ||
      source.type !== "HTML" ||
      !sameImportedPage(source.url, pageUrl, entry)
    ) {
      continue;
    }

    const quote = importedEvidenceQuote(source, entry, quoteIndexes);
    if (!quote) continue;

    const locatorKey = importedTargetEvidenceLocatorKey(entry);
    const cached = locatorCache?.[locatorKey];
    const cachedUsable =
      cached &&
      typeof cached.selector === "string" &&
      cached.selector &&
      sameSelectorPage(cached.pageUrl ?? source.url, source.url);
    if (entry.provenance && !cachedUsable) continue;

    const selector = cachedUsable ? cached.selector : "body";
    const resolvedQuote =
      cachedUsable && cached.quote ? cached.quote : quote;
    const fallbacks =
      cachedUsable && Array.isArray(cached.selectorFallbacks)
        ? cached.selectorFallbacks.filter(
            (fallback) => typeof fallback === "string" && fallback,
          )
        : [];

    const key = highlightKey(selector, resolvedQuote);
    if (seen.has(key)) continue;
    seen.add(key);

    highlights.push({
      id: "import-target-evidence:" + locatorKey,
      selector,
      ...(fallbacks.length ? { selectorFallbacks: fallbacks } : {}),
      quote: resolvedQuote,
    });
  }

  return highlights;
}

export { comparablePageUrl };
