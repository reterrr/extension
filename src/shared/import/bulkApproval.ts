import { indexReviewState, type ReviewStateIndex } from "../commits/stateIndex";
import { stable } from "../commits/review";
import { geographyConditionKey } from "../domain/geography.js";
import { ImportSourcePool } from "./approvalEvidence";
import { compareImportObject, type ImportObjectDiff } from "./approvalDiff";
import { importIdentityIndex, naturalImportIdentity } from "./approvalIdentity";
import { importConflictFingerprint, reviewFieldKey } from "./reviewSelection";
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
  LegacyStoredServiceCategory,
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
  unresolvedConflicts: number;
  resolvedConflicts: number;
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
  draftStamp?: string;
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
    unresolvedConflicts: 0,
    resolvedConflicts: 0,
    fieldsChanged: 0,
    financing: { added: 0, updated: 0 },
    files: 0,
    documents: 0,
    geography: 0,
  };
  for (const object of objects.values()) {
    for (const conflict of object.conflicts) {
      if (conflict.side) summary.resolvedConflicts++;
      else summary.unresolvedConflicts++;
    }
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
      require(object.values[field], definition.references, definition.label ??
        field);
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

function validateOperatorRoles(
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
  if (!rows.length || roles(rows) === roles(previous)) return;
  if (new Set(rows.map((row) => row.operatorId)).size !== rows.length) {
    throw new Error(
      "Po imporcie operator może być przypisany do obiektu tylko raz.",
    );
  }
  if (rows.filter((row) => row.operatorType === "GLOWNY").length !== 1) {
    throw new Error(
      "Po imporcie obiekt musi mieć dokładnie jednego operatora głównego.",
    );
  }
}

function validateResolvedLinks(
  before: LegacyStorageState,
  after: LegacyStorageState,
  owner: string,
  servicesForProject: (id: string) => LegacyStoredServiceCategory[],
) {
  const issues = (state: LegacyStorageState) => {
    const assigned = new Set(
      state.operatorAssignments?.map((row) => row.operatorId),
    );
    const files = new Set(state.fileSources?.map((row) => row.id));
    const object = state.objects.find((row) => row.id === owner);
    const project =
      object?.type === "project"
        ? owner
        : String(object?.values.project_id ?? "");
    const services = new Set(
      [...(state.serviceCategories ?? []), ...servicesForProject(project)]
        .filter((row) => row.objectId === project)
        .map((row) => row.id),
    );
    const failures = new Map<string, string>();
    for (const row of state.geographies ?? []) {
      if (row.operatorId && !assigned.has(row.operatorId))
        failures.set(
          stable(["geography", row.id, row.operatorId]),
          `Geografia „${row.name}” wymaga powiązanego przypisania operatora.`,
        );
    }
    for (const row of state.documentRequirements ?? []) {
      for (const id of [
        row.original_file_source_id,
        ...(row.source_file_source_ids ?? []),
      ]) {
        if (id && !files.has(id))
          failures.set(
            stable(["file", row.id, id]),
            `Dokument „${row.label}” wymaga powiązanego pliku.`,
          );
      }
    }
    for (const row of state.financingRules ?? []) {
      if (
        row.service_category_id &&
        !services.has(String(row.service_category_id))
      )
        failures.set(
          stable(["service", row.id, row.service_category_id, project]),
          "Usługa wariantu finansowania musi należeć do powiązanego projektu.",
        );
    }
    const duplicates = <Row extends { id?: string }>(
      rows: Row[],
      identify: (row: Row) => string,
      label: string,
    ) => {
      const seen = new Set<string>();
      for (const row of rows) {
        const key = identify(row);
        if (seen.has(key)) failures.set(stable([label, row.id, key]), label);
        seen.add(key);
      }
    };
    duplicates(
      state.fileSources ?? [],
      (row) => row.url,
      "Dwa pliki obiektu mają ten sam adres URL.",
    );
    duplicates(
      state.geographies ?? [],
      geographyConditionKey,
      "Obiekt ma powtórzone przypisanie geograficzne.",
    );
    duplicates(
      state.operatorContacts ?? [],
      (row) => stable([row.kind, row.variant_no]),
      "Obiekt ma powtórzony wariant kontaktu.",
    );
    return failures;
  };
  const original = issues(before);
  return [
    ...new Set(
      [...issues(after)]
        .filter(([key]) => !original.has(key))
        .map(([, issue]) => issue),
    ),
  ];
}

function keepUsedImportSources(
  state: LegacyStorageState,
  working: LegacyStorageState,
  sources: ImportSourcePool,
) {
  const ids = new Set(working.importSources?.map((row) => row.id));
  const keys = new Set<string>();
  for (const object of state.objects) {
    for (const entries of Object.values(object.evidence ?? {})) {
      for (const entry of entries) if (entry.sourceId) ids.add(entry.sourceId);
    }
  }
  for (const entry of state.importTargetEvidence ?? [])
    if (entry.sourceId) ids.add(entry.sourceId);
  for (const file of state.fileSources ?? []) {
    if (file.sourceImportKey) keys.add(file.sourceImportKey);
    if (file.sourcePageImportKey) keys.add(file.sourcePageImportKey);
  }
  if (sources.sources.length)
    state.importSources = sources.sources.filter(
      (source) => ids.has(source.id) || keys.has(source.importKey),
    );
}

export async function prepareBulkImport(
  session: ImportReviewSession,
  working: LegacyStorageState,
  committed: LegacyStorageState,
  options: ApprovalOptions = {},
): Promise<PreparedImportApproval> {
  const { selectedId, signal, onProgress, draftStamp } = options;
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
        result.get(dependency.id)?.structuralIssues.length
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
        const servicesForProject = (dependencyId: string) => {
          const owner = stage.get(dependencyId);
          return owner
            ? (owner.serviceCategories ?? []).filter(
                (row) => row.objectId === dependencyId,
              )
            : (current.rows(
                "serviceCategories",
                dependencyId,
              ) as unknown as LegacyStoredServiceCategory[]);
        };
        const before = scopeState(
          current,
          existing?.id,
          linked,
          servicesForProject,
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
        validateOperatorRoles(before, staged.state, destination);
        const saved = scopeState(baseline, destination, []);
        const comparison = await compareImportObject(
          object,
          destination,
          before,
          staged.state,
          saved,
          approval.selectedDataFields,
          sources,
          session.conflictResolutions,
          () =>
            importConflictFingerprint([
              draftStamp,
              committed.revision,
              working.revision,
              excluded,
              saved,
              scopeState(current, destination, []),
              {
                ...input,
                importSources: input.importSources?.map(
                  ({ snapshot, ...source }) => ({
                    ...source,
                    contentHash: snapshot.contentHash,
                    parserVersion: snapshot.parserVersion,
                    capturedAt: snapshot.capturedAt,
                  }),
                ),
              },
            ]),
        );
        signal?.throwIfAborted();
        const invalid = validateResolvedLinks(
          before,
          staged.state,
          destination,
          servicesForProject,
        );
        try {
          validateOperatorRoles(before, staged.state, destination);
        } catch (error) {
          invalid.push(error instanceof Error ? error.message : String(error));
        }
        if (invalid.length) {
          comparison.status = "CONFLICT";
          comparison.structuralIssues = invalid;
          comparison.issues.push(...invalid);
        }
        result.set(id, comparison);
        if (!comparison.structuralIssues.length) {
          revision = staged.state.revision;
          links[object.importKey!] = destination;
          stagedObjects.set(
            destination,
            staged.state.objects.find((row) => row.id === destination)!,
          );
          stage.set(destination, staged.state);
        }
        if (comparison.status !== "CONFLICT") {
          statuses[id] = "APPROVED";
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
        conflicts: [],
        structuralIssues: [...problems.get(id)!],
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
  keepUsedImportSources(workingState, working, sources);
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
