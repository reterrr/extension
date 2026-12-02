import { indexReviewState, type ReviewStateIndex } from "../commits/stateIndex";
import { ImportSourcePool } from "./approvalEvidence";
import { compareImportObject, type ImportObjectDiff } from "./approvalDiff";
import { importIdentityIndex, naturalImportIdentity } from "./approvalIdentity";
import { reviewFieldKey } from "./reviewSelection";
import type { EvidenceLocation } from "./resolveEvidence";
import { buildImportApprovalPlan } from "./review";
import {
  stageImportReviewObject,
  type ReviewedImportRule,
} from "./stageReview";
import type { ImportReviewSession } from "../types/importReview";
import type {
  ImportedSource,
  LegacyStorageState,
  LegacyStoredObject,
} from "../types/legacy-storage";

const collections = [
  "rules",
  "fieldEvidence",
  "importTargetEvidence",
  "fileSources",
  "financingRules",
  "serviceCategories",
  "geographies",
  "operatorAssignments",
  "operatorContacts",
  "documentRequirements",
] as const;
type Collection = (typeof collections)[number];

export interface BulkImportSummary {
  pending: number;
  created: number;
  updated: number;
  unchanged: number;
  blocked: number;
  fieldsChanged: number;
  financing: { added: number; updated: number };
  files: number;
  documents: number;
  geography: number;
}

export interface PreparedImportApproval {
  session: ImportReviewSession;
  workingState: LegacyStorageState;
  proposedState: LegacyStorageState;
  objects: Map<string, ImportObjectDiff>;
  summary: BulkImportSummary;
  approvedIds: string[];
}

interface ApprovalOptions {
  selectedId?: string;
  signal?: AbortSignal;
  onProgress?: (processed: number, total: number) => void;
  uuid?: () => string;
  now?: string;
}

function sourceIndex(sources: ImportedSource[]) {
  const byId = new Map<string, ImportedSource>();
  const byKey = new Map<string, ImportedSource>();
  const filesByUrl = new Map<string, ImportedSource>();
  const byUrl = new Map<string, ImportedSource>();
  for (const source of sources) {
    byId.set(source.id, source);
    if (source.url && !byUrl.has(source.url)) byUrl.set(source.url, source);
    if (!byKey.has(source.importKey)) byKey.set(source.importKey, source);
    if (source.type !== "HTML" && source.url && !filesByUrl.has(source.url))
      filesByUrl.set(source.url, source);
  }
  return (
    object: LegacyStoredObject,
    index: ReviewStateIndex,
  ): ImportedSource[] => {
    const found = new Set<ImportedSource>();
    function include(source?: ImportedSource) {
      if (source) found.add(source);
    }
    for (const evidence of Object.values(object.evidence ?? {}).flat())
      include(evidence.sourceId ? byId.get(evidence.sourceId) : undefined);
    for (const proof of index.rows("importTargetEvidence", object.id))
      include(byId.get(String(proof.sourceId)));
    for (const file of index.rows("fileSources", object.id)) {
      include(
        byKey.get(String(file.sourceImportKey)) ??
          filesByUrl.get(String(file.url)),
      );
      include(
        byKey.get(String(file.sourcePageImportKey)) ??
          byUrl.get(String(file.sourcePageUrl)),
      );
    }
    return [...found];
  };
}

function scopeState(
  index: ReviewStateIndex,
  ownerId: string | undefined,
  dependencies: LegacyStoredObject[],
  serviceRows: (id: string) => unknown[] = (id) =>
    index.rows("serviceCategories", id),
): LegacyStorageState {
  const state = BurbotCore.empty() as LegacyStorageState;
  const owner = ownerId ? index.objects.get(ownerId) : undefined;
  state.objects = owner ? [owner, ...dependencies] : dependencies;
  for (const key of collections) {
    const scoped = owner ? index.rows(key, owner.id) : [];
    const rows =
      key === "serviceCategories"
        ? [
            ...scoped,
            ...dependencies.flatMap((object) => serviceRows(object.id)),
          ]
        : scoped;
    if (rows.length) Object.assign(state, { [key]: rows });
  }
  return state;
}

function reviewedRules(
  state: LegacyStorageState,
  objectId: string,
  excluded: EvidenceLocation[],
): ReviewedImportRule[] {
  const keys = new Set(excluded.map(reviewFieldKey));
  return state.rules
    .filter(
      (rule) =>
        rule.objectId === objectId &&
        !keys.has(
          reviewFieldKey({
            objectId,
            field: rule.field,
            target: rule.target?.kind === "object" ? undefined : rule.target,
          }),
        ),
    )
    .map((rule) => {
      if (rule.target?.kind !== "funding") return rule;
      const funding = state.financingRules?.find(
        (row) => row.id === rule.target!.id,
      );
      if (!funding?.importKey)
        throw new Error("Nie można przypisać reguły do wariantu finansowania.");
      return { ...rule, targetImportKey: String(funding.importKey) };
    });
}

function collectSummary(
  objects: Map<string, ImportObjectDiff>,
): BulkImportSummary {
  const summary: BulkImportSummary = {
    pending: objects.size,
    created: 0,
    updated: 0,
    unchanged: 0,
    blocked: 0,
    fieldsChanged: 0,
    financing: { added: 0, updated: 0 },
    files: 0,
    documents: 0,
    geography: 0,
  };
  for (const object of objects.values()) {
    switch (object.status) {
      case "NEW":
        summary.created++;
        break;
      case "MODIFIED":
        summary.updated++;
        break;
      case "UNCHANGED":
        summary.unchanged++;
        break;
      case "CONFLICT":
        summary.blocked++;
        continue;
    }
    summary.fieldsChanged += object.fieldsChanged;
    for (const group of object.groups) {
      if (group.status === "UNCHANGED") continue;
      if (group.collection === "financingRules") {
        summary.financing[group.status === "ADDED" ? "added" : "updated"]++;
      }
      if (group.collection === "fileSources") summary.files++;
      if (group.collection === "documentRequirements") summary.documents++;
      if (group.collection === "geographies") summary.geography++;
    }
  }
  return summary;
}

function addIdentity(
  index: Map<string, string[]>,
  key: string,
  objectId: string,
) {
  const ids = index.get(key);
  if (ids) ids.push(objectId);
  else index.set(key, [objectId]);
}

function dependenciesFor(
  object: LegacyStoredObject,
  index: ReviewStateIndex,
  excluded: EvidenceLocation[],
) {
  const fields = new Set(
    excluded.filter((entry) => !entry.target).map((entry) => entry.field),
  );
  const geographies = new Set(
    excluded.flatMap((entry) =>
      entry.target?.kind === "geography" ? [entry.target.id] : [],
    ),
  );
  const dependencies = new Map<string, LegacyStoredObject>();
  const errors = new Set<string>();
  const require = (id: unknown, type: unknown, label: string) => {
    const dependency = index.objects.get(String(id));
    if (dependency?.importKey && dependency.type === type)
      dependencies.set(dependency.id, dependency);
    else
      errors.add(
        `Brak poprawnego powiązania „${label}” (${String(id ?? "")}).`,
      );
  };
  for (const [field, definition] of Object.entries(
    BurbotSchema[object.type]?.fields ?? {},
  )) {
    if (
      definition.type === "reference" &&
      !fields.has(field) &&
      object.values[field] !== undefined
    ) {
      require(object.values[field], definition.references, definition.label ?? field);
    }
  }
  for (const assignment of index.rows("operatorAssignments", object.id)) {
    require(assignment.operatorId, "operator", "Operator");
  }
  for (const geography of index.rows("geographies", object.id)) {
    if (geography.operatorId && !geographies.has(String(geography.id))) {
      require(geography.operatorId, "operator", "Operator przypisania geograficznego");
    }
  }
  return { dependencies: [...dependencies.values()], errors: [...errors] };
}

function normalizeOperatorRoles(
  before: LegacyStorageState,
  after: LegacyStorageState,
  id: string,
) {
  const rows =
    after.operatorAssignments?.filter((row) => row.objectId === id) ?? [];
  const previous =
    before.operatorAssignments?.filter((row) => row.objectId === id) ?? [];
  const roles = (items: typeof rows) =>
    items
      .map((row) => JSON.stringify([row.operatorId, row.operatorType]))
      .sort()
      .join();
  if (
    rows.length &&
    roles(rows) !== roles(previous) &&
    rows.filter((row) => row.operatorType === "GLOWNY").length !== 1
  ) {
    throw new Error(
      "Po imporcie obiekt musi mieć dokładnie jednego operatora głównego.",
    );
  }
}

export async function prepareBulkImport(
  session: ImportReviewSession,
  working: LegacyStorageState,
  committed: LegacyStorageState,
  options: ApprovalOptions = {},
): Promise<PreparedImportApproval> {
  const { selectedId, signal, onProgress } = options;
  const uuid = options.uuid ?? (() => crypto.randomUUID());
  const now = options.now ?? new Date().toISOString();
  const preview = indexReviewState(session.previewState);
  const current = indexReviewState(working);
  const baseline = indexReviewState(committed);
  const pending = [...new Set(session.objectOrder)].filter(
    (id) =>
      (!selectedId || selectedId === id) &&
      (session.statusByObjectId[id] ?? "PENDING") === "PENDING",
  );
  const pendingIds = new Set(pending);
  const result = new Map<string, ImportObjectDiff>();
  const stage = new Map<string, LegacyStorageState>();
  const stagedObjects = new Map(current.objects);
  const match = importIdentityIndex(working.objects);
  const matchCommitted =
    working === committed ? match : importIdentityIndex(committed.objects);
  const originMatches = new Map<string, ReturnType<typeof match>>();
  const exactKeys = new Map<string, string[]>();
  const naturalKeys = new Map<string, string[]>();
  const destinationIds = new Map<string, string[]>();
  const problems = new Map<string, Set<string>>();
  const links: Record<string, string> = Object.assign(
    Object.create(null),
    session.approvedObjectIdByImportKey,
  );
  const statuses = { ...session.statusByObjectId };
  const importedSources = sourceIndex(session.previewState.importSources ?? []);
  const sources = new ImportSourcePool(working.importSources);
  let revision = working.revision;

  const problem = (id: string, reason: string) => {
    let issues = problems.get(id);
    if (!issues) problems.set(id, (issues = new Set()));
    issues.add(reason);
  };

  onProgress?.(0, pending.length);
  for (const object of preview.objects.values()) {
    if (session.statusByObjectId[object.id] !== "REJECTED") {
      if (object.importKey) addIdentity(exactKeys, object.importKey, object.id);
      const identity = naturalImportIdentity(object);
      if (identity) addIdentity(naturalKeys, identity, object.id);
    }
    const existing = match(object);
    originMatches.set(object.id, existing);
    if (!pendingIds.has(object.id)) continue;
    if (existing.target)
      addIdentity(destinationIds, existing.target.id, object.id);
    if (existing.issue) problem(object.id, existing.issue);
    if (!existing.target && !existing.issue && working !== committed) {
      const saved = matchCommitted(object).target;
      if (saved) {
        problem(
          object.id,
          current.objects.has(saved.id)
            ? "Tożsamość obiektu w View różni się od danych zapisanych w SQLite."
            : "Obiekt jest zapisany w SQLite i oczekuje na usunięcie w View.",
        );
      }
    }
  }
  for (const [index, reason] of [
    [exactKeys, "Powtórzony klucz importu"],
    [naturalKeys, "Powtórzona tożsamość w imporcie"],
    [destinationIds, "Kilka wpisów aktualizuje ten sam obiekt w View"],
  ] as const) {
    for (const [key, ids] of index) {
      if (ids.length > 1)
        for (const id of ids)
          if (pendingIds.has(id)) problem(id, `${reason} · ${key}`);
    }
  }

  const exclusions = new Map<string, EvidenceLocation[]>();
  for (const entry of session.excludedFields ?? []) {
    const selected = exclusions.get(entry.objectId);
    if (selected) selected.push(entry);
    else exclusions.set(entry.objectId, [entry]);
  }
  const dependencies = new Map<string, LegacyStoredObject[]>();
  const dependents = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  for (const id of pending) {
    const object = preview.objects.get(id);
    if (!object?.importKey) {
      problem(id, "Brak obiektu lub jego klucza importu.");
      continue;
    }
    const graph = dependenciesFor(object, preview, exclusions.get(id) ?? []);
    dependencies.set(id, graph.dependencies);
    for (const issue of graph.errors) problem(id, issue);
    const edges = graph.dependencies.filter((entry) =>
      pendingIds.has(entry.id),
    );
    remaining.set(id, edges.length);
    for (const dependency of edges) addIdentity(dependents, dependency.id, id);
  }

  const order = pending.filter((id) => !remaining.get(id));
  for (let cursor = 0; cursor < order.length; cursor++) {
    for (const id of dependents.get(order[cursor]) ?? []) {
      const count = (remaining.get(id) ?? 0) - 1;
      remaining.set(id, count);
      if (!count) order.push(id);
    }
  }
  for (const id of pending) {
    if ((remaining.get(id) ?? 0) > 0) {
      problem(
        id,
        "Cykl zależności w imporcie lub odwołanie do obiektu należącego do cyklu.",
      );
      order.push(id);
    }
  }

  const approvedIds: string[] = [];
  let yielded = performance.now();
  for (const [position, id] of order.entries()) {
    signal?.throwIfAborted();
    const object = preview.objects.get(id);
    const existing = originMatches.get(id)?.target;
    const linked: LegacyStoredObject[] = [];
    const importedDependencies = dependencies.get(id) ?? [];
    const localLinks: Record<string, string> = Object.create(null);
    for (const dependency of importedDependencies) {
      const target = originMatches.get(dependency.id);
      const dependencyLabel = BurbotCore.displayName(dependency);
      const rememberedId = links[dependency.importKey!];
      const matchedId = target?.target?.id;
      const actual =
        stagedObjects.get(rememberedId) ??
        (matchedId ? stagedObjects.get(matchedId) : undefined);
      if (
        pendingIds.has(dependency.id) &&
        result.get(dependency.id)?.status === "CONFLICT"
      ) {
        problem(id, `Najpierw rozwiąż konflikt obiektu „${dependencyLabel}”.`);
      } else if (target?.issue || !actual || actual.type !== dependency.type) {
        problem(
          id,
          target?.issue ??
            `Brak zatwierdzonego odwołania do „${dependencyLabel}”.`,
        );
      } else {
        linked.push(actual);
        localLinks[dependency.importKey!] = actual.id;
      }
    }

    if (object && !problems.has(id)) {
      try {
        const excluded = exclusions.get(id) ?? [];
        const input = scopeState(preview, id, importedDependencies);
        input.importSources = importedSources(object, preview);
        const before = scopeState(
          current,
          existing?.id,
          linked,
          (dependencyId) => {
            const owner = stage.get(dependencyId);
            return owner
              ? (owner.serviceCategories ?? []).filter(
                  (row) => row.objectId === dependencyId,
                )
              : current.rows("serviceCategories", dependencyId);
          },
        );
        before.revision = revision;
        const approval = buildImportApprovalPlan(
          {
            ...session,
            previewState: input,
            approvedObjectIdByImportKey: localLinks,
            excludedFields: excluded,
          },
          id,
          before,
        );
        const staged = stageImportReviewObject(
          before,
          {
            ...approval,
            reviewRules: reviewedRules(input, id, excluded),
          },
          uuid,
          now,
          sources,
        );
        const destination = staged.stagedObjectId;
        normalizeOperatorRoles(before, staged.state, destination);
        const comparison = compareImportObject(
          object,
          destination,
          before,
          staged.state,
          scopeState(baseline, destination, []),
          approval.selectedDataFields,
          sources,
        );
        result.set(id, comparison);
        if (comparison.status !== "CONFLICT") {
          revision = staged.state.revision;
          links[object.importKey!] = destination;
          statuses[id] = "APPROVED";
          if (selectedId) {
            for (const dependency of importedDependencies) {
              if (statuses[dependency.id] === "REJECTED") continue;
              links[dependency.importKey!] = localLinks[dependency.importKey!];
              statuses[dependency.id] = "APPROVED";
            }
          }
          stagedObjects.set(
            destination,
            staged.state.objects.find((row) => row.id === destination)!,
          );
          stage.set(destination, staged.state);
          approvedIds.push(destination);
        }
      } catch (error) {
        problem(id, error instanceof Error ? error.message : String(error));
      }
    }

    if (problems.has(id)) {
      result.set(id, {
        id,
        ...(existing
          ? {
              targetId: existing.id,
              targetLabel: BurbotCore.displayName(existing),
            }
          : {}),
        status: "CONFLICT",
        fieldsChanged: 0,
        groups: [],
        issues: [...problems.get(id)!],
      });
    }
    if ((position + 1) % 12 === 0 || performance.now() - yielded > 16) {
      onProgress?.(position + 1, pending.length);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      yielded = performance.now();
    }
  }
  signal?.throwIfAborted();
  onProgress?.(pending.length, pending.length);
  const summary = collectSummary(result);
  const workingState = {
    ...working,
    objects: [...stagedObjects.values()],
    revision,
    ...(sources.sources.length ? { importSources: sources.sources } : {}),
  };
  for (const key of collections) {
    const additions: unknown[] = [];
    for (const [id, state] of stage) {
      additions.push(
        ...((state[key] ?? []) as Array<{ objectId: string }>).filter(
          (row) => row.objectId === id,
        ),
      );
    }
    const previous = working[key] as Array<{ objectId: string }> | undefined;
    if (previous || additions.length) {
      Object.assign(workingState, {
        [key]: [
          ...(previous ?? []).filter((row) => !stage.has(row.objectId)),
          ...additions,
        ],
      });
    }
  }
  if (summary.blocked) {
    return {
      session,
      workingState: working,
      proposedState: workingState,
      objects: result,
      summary,
      approvedIds: [],
    };
  }
  const nextSession = {
    ...session,
    updatedAt: now,
    statusByObjectId: statuses,
    approvedObjectIdByImportKey: links,
    selectedObjectId:
      session.objectOrder.find(
        (id) => (statuses[id] ?? "PENDING") === "PENDING",
      ) ??
      selectedId ??
      session.selectedObjectId,
  };
  return {
    session: nextSession,
    workingState,
    proposedState: workingState,
    objects: result,
    summary,
    approvedIds,
  };
}
