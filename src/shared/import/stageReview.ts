import { staleEvidence } from "./evidenceTargets";
import { mergeProofs, sameEvidenceValue, sourceSignature } from "./provenance.js";
import { geographyConditionKey, geographyFields } from "../domain/geography.js";
import { importDocumentIntoState } from "./format";
import type { ImportApprovalPlan } from "./review";
import type {
  LegacyStorageState,
  LegacyStoredObject,
  ImportedTargetEvidence,
  LegacyStoredRule,
} from "../types/legacy-storage";

// LegacyStoredRule is a discriminated union; interfaces cannot extend it.
export type ReviewedImportRule = LegacyStoredRule & {
  /** Stable financing key used to remap preview row ids after staging. */
  targetImportKey?: string;
};

export interface ImportApprovalPlanWithRules extends ImportApprovalPlan {
  reviewRules?: ReviewedImportRule[];
}

export interface StagedImportReviewResult {
  state: LegacyStorageState;
  stagedObjectId: string;
  updatedExisting: boolean;
}

function copyObjectForUpdate(state: LegacyStorageState, objectId: string): LegacyStorageState {
  // Only this owner is edited below. Keep unrelated rows and immutable source
  // snapshots shared; copying multi-megabyte regulations dominated approval.
  const next = { ...state };
  for (const key of ["objects", "rules", "fileSources", "financingRules", "serviceCategories",
    "operatorAssignments", "geographies", "operatorContacts",
    "documentRequirements", "importTargetEvidence", "importSources"] as const) {
    const value = state[key];
    if (!Array.isArray(value)) continue;
    (next as unknown as Record<string, unknown>)[key] = value.map((row) =>
      (key === "objects" ? row.id : "objectId" in row && row.objectId) === objectId
        ? structuredClone(row) : row,
    );
  }
  return next;
}

function mergeImportedSources(state: LegacyStorageState, imported: LegacyStorageState): void {
  if (!imported.importSources?.length) return;
  const sources = (state.importSources ??= []);
  const byVersion = new Map(sources.map((source) => [sourceSignature(source), source]));
  const ids = new Map<string, string>();
  const keys = new Map<string, string>();
  const usedKeys = new Set(sources.map((source) => source.importKey));
  for (const source of imported.importSources) {
    const version = sourceSignature(source);
    const existing = byVersion.get(version);
    if (existing) {
      ids.set(source.id, existing.id);
      keys.set(source.importKey, existing.importKey);
      continue;
    }
    let importKey = source.importKey;
    for (let suffix = 2; usedKeys.has(importKey); suffix++)
      importKey = `${source.importKey}:${suffix}`;
    const stored = importKey === source.importKey ? source : { ...source, importKey };
    keys.set(source.importKey, importKey);
    usedKeys.add(importKey);
    sources.push(stored);
    byVersion.set(version, stored);
  }
  for (const file of imported.fileSources ?? []) {
    if (file.sourceImportKey)
      file.sourceImportKey = keys.get(file.sourceImportKey) ?? file.sourceImportKey;
    if (file.sourcePageImportKey)
      file.sourcePageImportKey = keys.get(file.sourcePageImportKey) ?? file.sourcePageImportKey;
  }
  for (const object of imported.objects) {
    for (const proofs of Object.values(object.evidence ?? {})) {
      for (const proof of proofs)
        if (proof.sourceId) proof.sourceId = ids.get(proof.sourceId) ?? proof.sourceId;
    }
  }
  for (const proof of imported.importTargetEvidence ?? [])
    if (proof.sourceId) proof.sourceId = ids.get(proof.sourceId) ?? proof.sourceId;
}

function ruleTargetKey(target?: { kind: string; id: string }): string {
  return target?.kind && target.kind !== "object"
    ? `${target.kind}:${target.id}`
    : "object";
}

function reviewedRuleForTarget(
  reviewedRule: ReviewedImportRule,
  objectId: string,
  fundingIdByImportKey: Map<string, string>,
  referencePatches: ImportApprovalPlan["referencePatches"],
  uuid: () => string,
  now: string,
): LegacyStoredRule {
  let target = reviewedRule.target;

  if (target?.kind === "funding") {
    if (!reviewedRule.targetImportKey) {
      throw new Error("Could not remap reviewed funding extraction rule.");
    }
    const fundingId = fundingIdByImportKey.get(reviewedRule.targetImportKey);
    if (!fundingId) {
      throw new Error(
        `Could not resolve reviewed financing variant ${reviewedRule.targetImportKey}.`,
      );
    }
    target = { kind: "funding", id: fundingId };
  } else if (target?.kind && target.kind !== "object") {
    throw new Error(`Unsupported reviewed extraction target: ${target.kind}.`);
  }

  const referencePatch =
    !target || target.kind === "object"
      ? referencePatches.find(
          (patch) => patch.field === reviewedRule.field,
        )
      : undefined;
  const transform =
    reviewedRule.transform && referencePatch
      ? { ...reviewedRule.transform, value: referencePatch.targetObjectId }
      : reviewedRule.transform;

  const { targetImportKey: _targetImportKey, ...rule } = reviewedRule;
  return {
    ...rule,
    ...(transform ? { transform } : { transform: undefined }),
    id: uuid(),
    objectId,
    ...(target?.kind && target.kind !== "object"
      ? { target }
      : { target: undefined }),
    createdAt: now,
  };
}

function replaceReviewedRules(
  state: LegacyStorageState,
  objectId: string,
  plan: ImportApprovalPlanWithRules,
  fundingIdByImportKey: Map<string, string>,
  uuid: () => string,
  now: string,
): void {
  for (const reviewedRule of plan.reviewRules ?? []) {
    const copied = reviewedRuleForTarget(
      reviewedRule,
      objectId,
      fundingIdByImportKey,
      plan.referencePatches,
      uuid,
      now,
    );
    const targetKey = ruleTargetKey(copied.target);
    state.rules = state.rules.filter(
      (rule) =>
        !(
          rule.objectId === objectId &&
          rule.field === copied.field &&
          ruleTargetKey(rule.target) === targetKey
        ),
    );
    state.rules.push(copied);
  }
}

function nextVariantNo(
  state: LegacyStorageState,
  objectId: string,
  companySize: string,
): number {
  return (
    Math.max(
      0,
      ...(state.financingRules ?? [])
        .filter(
          (row) =>
            row.objectId === objectId &&
            String(row.company_size) === companySize,
        )
        .map((row) => Number(row.variant_no) || 0),
    ) + 1
  );
}

function stageExistingObjectUpdate(
  original: LegacyStorageState,
  plan: ImportApprovalPlanWithRules,
  uuid: () => string,
  now: string,
): StagedImportReviewResult {
  const targetId = plan.existingTargetObjectId;
  if (!targetId) throw new Error("Existing update target is missing.");

  const currentTarget = original.objects.find((object) => object.id === targetId);
  if (!currentTarget) {
    throw new Error("The existing object is no longer present in the active commit.");
  }

  const importedState = importDocumentIntoState(
    BurbotCore.empty(),
    plan.document,
    0,
    uuid,
    now,
  );
  const importedObject = importedState.objects.find(
    (object) => object.importKey === plan.selectedImportKey,
  );
  if (!importedObject) {
    throw new Error("Could not resolve the reviewed object after import.");
  }
  if (importedObject.type !== currentTarget.type) {
    throw new Error("Imported object type does not match the existing object.");
  }

  const state = copyObjectForUpdate(original, targetId);
  const target = state.objects.find((object) => object.id === targetId)!;
  const schema = BurbotSchema[target.type];

  for (const patch of plan.referencePatches) {
    if (!state.objects.some((object) => object.id === patch.targetObjectId)) {
      throw new Error(
        "A referenced approved object is no longer in the active commit.",
      );
    }
  }

  mergeImportedSources(state, importedState);

  const referenceByField = new Map(
    plan.referencePatches.map((patch) => [patch.field, patch.targetObjectId]),
  );
  const fields = plan.selectedDataFields.length
    ? plan.selectedDataFields
    : Object.keys(importedObject.values);

  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(importedObject.values, field)) {
      continue;
    }
    const definition = schema?.fields?.[field];
    if (!definition) continue;

    const referenceValue =
      definition.type === "reference" ? referenceByField.get(field) : undefined;
    const nextValue = referenceValue ?? importedObject.values[field];
    const unchanged = sameEvidenceValue(target.values[field], nextValue);
    target.values[field] = nextValue;

    if (target.manualFields) delete target.manualFields[field];

    const incoming = importedObject.evidence?.[field] ?? [];
    const previous = unchanged ? target.evidence?.[field] ?? [] : [];
    const proofs = mergeProofs(previous, incoming);
    if (proofs.length) (target.evidence ||= {})[field] = proofs;
    else if (target.evidence) delete target.evidence[field];
  }

  if (target.evidence && !Object.keys(target.evidence).length) {
    delete target.evidence;
  }
  if (target.manualFields && !Object.keys(target.manualFields).length) {
    delete target.manualFields;
  }

  if (!target.importKey) target.importKey = plan.selectedImportKey;
  if (importedObject.sourceUrl) target.sourceUrl = importedObject.sourceUrl;
  if (schema?.primary && BurbotCore.hasValue(target.values[schema.primary])) {
    target.label = String(target.values[schema.primary]);
  }
  target.updatedAt = now;

  const serviceIdMap = new Map<string, string>();
  for (const importedService of importedState.serviceCategories ?? []) {
    const importedOwner = importedState.objects.find(
      (entry) => entry.id === importedService.objectId,
    );
    if (!importedOwner || importedOwner.type !== "project") continue;

    let targetProjectId =
      importedOwner.id === importedObject.id && target.type === "project"
        ? target.id
        : undefined;
    if (!targetProjectId && importedOwner.importKey) {
      targetProjectId = state.objects.find(
        (entry) =>
          entry.type === "project" &&
          entry.importKey === importedOwner.importKey,
      )?.id;
    }
    if (!targetProjectId && target.type === "recruitment") {
      const projectId = String(target.values?.project_id ?? "");
      const targetProject = state.objects.find(
        (entry) =>
          entry.type === "project" &&
          (entry.id === projectId || entry.importKey === projectId),
      );
      if (
        targetProject &&
        (!importedOwner.importKey ||
          !targetProject.importKey ||
          targetProject.importKey === importedOwner.importKey)
      ) {
        targetProjectId = targetProject.id;
      }
    }
    if (!targetProjectId) continue;

    let service = (state.serviceCategories ?? []).find(
      (entry) =>
        entry.objectId === targetProjectId &&
        importedService.importKey &&
        (entry.importKey === importedService.importKey ||
          String(entry.id) === importedService.importKey),
    );
    service ??= (state.serviceCategories ?? []).find(
      (entry) =>
        entry.objectId === targetProjectId &&
        entry.label.trim().toLocaleLowerCase("pl-PL") ===
          importedService.label.trim().toLocaleLowerCase("pl-PL"),
    );

    if (target.type === "recruitment") {
      if (!service) {
        throw new Error(
          `Project service ${importedService.label} must be approved on the project before the recruitment.`,
        );
      }
      serviceIdMap.set(importedService.id, service.id);
      continue;
    }

    if (!service) {
      service = {
        ...importedService,
        id: uuid(),
        objectId: targetProjectId,
      };
      (state.serviceCategories ||= []).push(service);
    } else {
      service.importKey = importedService.importKey;
      service.label = importedService.label;
    }
    serviceIdMap.set(importedService.id, service.id);
  }

  const fundingIdByImportKey = new Map<string, string>();
  const importedTargetIdMap = new Map<string, string>();
  const importedFunding = (importedState.financingRules ?? []).filter(
    (row) => row.objectId === importedObject.id,
  );

  for (const importedRow of importedFunding) {
    const importKey = String(importedRow.importKey ?? "");
    if (!importKey) continue;
    const selectedFields =
      plan.financingFieldsByImportKey[importKey] ??
      Object.keys(BurbotFunding.fields).filter((field) =>
        Object.prototype.hasOwnProperty.call(importedRow, field),
      );

    let row = (state.financingRules ?? []).find(
      (candidate) =>
        candidate.objectId === target.id &&
        (String(candidate.importKey ?? "") === importKey || String(candidate.id) === importKey),
    );

    if (!row) {
      const legacyCandidates = (state.financingRules ?? []).filter(
        (candidate) =>
          candidate.objectId === target.id &&
          !candidate.importKey &&
          String(candidate.company_size) ===
            String(importedRow.company_size) &&
          Number(candidate.variant_no) === Number(importedRow.variant_no),
      );
      if (legacyCandidates.length === 1) {
        row = legacyCandidates[0];
        row.importKey = importKey;
      }
    }

    if (!row) {
      row = {
        id: uuid(),
        objectId: target.id,
        importKey,
        company_size: importedRow.company_size,
        variant_no: nextVariantNo(
          state,
          target.id,
          String(importedRow.company_size),
        ),
        own_contribution_form: "UNSPECIFIED",
      };
      (state.financingRules ||= []).push(row);
    } else {
      row.company_size = importedRow.company_size;
    }

    for (const field of selectedFields) {
      if (Object.prototype.hasOwnProperty.call(importedRow, field)) {
        row[field] = importedRow[field];
      }
    }
    if (importedRow.service_category_id) {
      const mappedServiceId = serviceIdMap.get(
        String(importedRow.service_category_id),
      );
      if (!mappedServiceId) {
        throw new Error(
          `Could not resolve service for financing variant ${importKey}.`,
        );
      }
      row.service_category_id = mappedServiceId;
    }
    fundingIdByImportKey.set(importKey, String(row.id));
    importedTargetIdMap.set(
      `funding:${String(importedRow.id)}`,
      String(row.id),
    );
  }

  const importedFiles = (importedState.fileSources ?? []).filter(
    (file) => file.objectId === importedObject.id,
  );
  for (const importedFile of importedFiles) {
    const files = (state.fileSources ?? []).filter((file) => file.objectId === target.id);
    const byKey = files.find((file) =>
      importedFile.importKey &&
      (file.importKey === importedFile.importKey || String(file.id) === importedFile.importKey));
    const byUrl = files.find((file) => file.url === importedFile.url);
    if (byKey && byUrl && byKey !== byUrl)
      throw new Error(`Klucz pliku ${importedFile.importKey} i jego URL wskazują różne załączniki.`);
    let targetFile = byKey ?? byUrl;
    if (targetFile) {
      targetFile.name = importedFile.name;
      targetFile.url = importedFile.url;
      targetFile.fileType = importedFile.fileType;
      if (importedFile.importKey) targetFile.importKey = importedFile.importKey;
      targetFile.sourcePageUrl = importedFile.sourcePageUrl;
      targetFile.sourceImportKey = importedFile.sourceImportKey;
      targetFile.sourcePageImportKey = importedFile.sourcePageImportKey;
      targetFile.addedAt = now;

      for (const field of [
        "display_name",
        "document_kind",
        "purpose",
        "has_fields",
        "intended_use",
        "client_requirement",
        "signature_requirement",
        "condition",
        "delivery_method",
      ] as const) {
        if (Object.prototype.hasOwnProperty.call(importedFile, field)) {
          (targetFile as unknown as Record<string, unknown>)[field] =
            importedFile[field];
        }
      }
      if (targetFile.client_requirement !== "Warunkowy") {
        delete targetFile.condition;
      }
    } else {
      targetFile = {
        ...importedFile,
        id: uuid(),
        objectId: target.id,
        addedAt: now,
      };
      (state.fileSources ||= []).push(targetFile);
    }

    importedTargetIdMap.set(
      `file_source:${String(importedFile.id)}`,
      String(targetFile.id),
    );
  }

  const importedOperatorIdMap = new Map<string, string>();
  const importedAssignments = (importedState.operatorAssignments ?? []).filter(
    (row) => row.objectId === importedObject.id,
  );
  for (const importedRow of importedAssignments) {
    const mapped = (plan.operatorReferencePatches ?? []).find(
      (patch) =>
        patch.assignmentImportKey === String(importedRow.importKey ?? importedRow.id),
    )?.targetObjectId;
    if (!mapped) {
      throw new Error(
        `Could not resolve imported operator assignment ${String(importedRow.importKey ?? importedRow.id)}.`,
      );
    }
    importedOperatorIdMap.set(importedRow.operatorId, mapped);

    let row = (state.operatorAssignments ?? []).find(
      (candidate) =>
        candidate.objectId === target.id &&
        importedRow.importKey &&
        (candidate.importKey === importedRow.importKey || String(candidate.id) === importedRow.importKey),
    );
    row ??= (state.operatorAssignments ?? []).find(
      (candidate) =>
        candidate.objectId === target.id &&
        candidate.operatorId === mapped,
    );

    if (row) {
      row.importKey = importedRow.importKey;
      row.operatorId = mapped;
      row.operatorType = importedRow.operatorType;
    } else {
      (state.operatorAssignments ||= []).push({
        ...importedRow,
        id: uuid(),
        objectId: target.id,
        operatorId: mapped,
      });
    }
  }

  const importedGeography = (importedState.geographies ?? []).filter(
    (row) => row.objectId === importedObject.id,
  );
  for (const importedRow of importedGeography) {
    let row = (state.geographies ?? []).find(
      (candidate) =>
        candidate.objectId === target.id &&
        importedRow.importKey &&
        (candidate.importKey === importedRow.importKey || String(candidate.id) === importedRow.importKey),
    );
    const operatorId = importedRow.operatorId
      ? importedOperatorIdMap.get(importedRow.operatorId) ?? importedRow.operatorId
      : undefined;
    const scoped = { ...importedRow, objectId: target.id, operatorId };
    const condition = geographyConditionKey(scoped);
    const matches = (state.geographies ?? []).filter(
      (candidate) => geographyConditionKey(candidate) === condition,
    );
    const duplicate = row ? geographyConditionKey(row) !== condition && matches.length > 0 : matches.length > 1;
    if (duplicate) {
      throw new Error(`Konflikt warunku geograficznego ${importedRow.name} (${importedRow.importKey}).`);
    }
    row ??= matches[0];
    if (row) {
      if (importedRow.type !== "PODREGION") delete row.nutsCode;
      Object.assign(row, geographyFields(importedRow), {
        importKey: importedRow.importKey,
        role: importedRow.role,
        operatorId,
      });
    } else {
      row = { ...scoped, id: uuid() };
      (state.geographies ||= []).push(row);
    }
    importedTargetIdMap.set(
      `geography:${String(importedRow.id)}`,
      String(row.id),
    );
  }

  const importedContacts = (importedState.operatorContacts ?? []).filter(
    (row) => row.objectId === importedObject.id,
  );
  for (const importedRow of importedContacts) {
    let row = (state.operatorContacts ?? []).find(
      (candidate) =>
        candidate.objectId === target.id &&
        importedRow.importKey &&
        (candidate.importKey === importedRow.importKey || String(candidate.id) === importedRow.importKey),
    );
    row ??= (state.operatorContacts ?? []).find(
      (candidate) =>
        candidate.objectId === target.id &&
        candidate.kind === importedRow.kind &&
        Number(candidate.variant_no) === Number(importedRow.variant_no),
    );
    if (row) {
      row.importKey = importedRow.importKey;
      row.kind = importedRow.kind;
      row.variant_no = importedRow.variant_no;
      row.value = importedRow.value;
    } else {
      row = {
        ...importedRow,
        id: uuid(),
        objectId: target.id,
      };
      (state.operatorContacts ||= []).push(row);
    }
    importedTargetIdMap.set(
      `operator_contact:${String(importedRow.id)}`,
      String(row.id),
    );
  }

  const importedDocuments = (importedState.documentRequirements ?? []).filter(
    (row) => row.objectId === importedObject.id,
  );
  const replacedTemplates = new Set<string>();
  for (const importedRow of importedDocuments) {
    const mappedFileId = importedRow.original_file_source_id
      ? importedTargetIdMap.get(`file_source:${importedRow.original_file_source_id}`)
      : undefined;
    if (importedRow.original_file_source_id && !mappedFileId)
      throw new Error(
        `Could not map operator template for document ${importedRow.importKey ?? importedRow.id}.`,
      );
    let row = (state.documentRequirements ?? []).find(
      (candidate) =>
        candidate.objectId === target.id &&
        importedRow.importKey &&
        (candidate.importKey === importedRow.importKey ||
          String(candidate.id) === importedRow.importKey),
    );
    if (!row && mappedFileId) {
      const byFile = (state.documentRequirements ?? []).filter((candidate) =>
        candidate.objectId === target.id && candidate.original_file_source_id === mappedFileId);
      if (byFile.length === 1) row = byFile[0];
    }
    if (!row && importedRow.document_type_key) {
      const legacyMatches = (state.documentRequirements ?? []).filter(
        (candidate) =>
          candidate.objectId === target.id &&
          candidate.document_type_key === importedRow.document_type_key,
      );
      if (legacyMatches.length === 1) row = legacyMatches[0];
    }

    if (!row) {
      row = {
        id: uuid(),
        objectId: target.id,
        importKey: importedRow.importKey,
        ...(importedRow.document_type_key
          ? { document_type_key: importedRow.document_type_key }
          : {}),
        label: importedRow.label,
        purpose: importedRow.purpose,
        requirement: importedRow.requirement,
        fulfillment_mode: importedRow.fulfillment_mode,
        signature_requirement: importedRow.signature_requirement,
        source_file_source_ids: [],
      };
      (state.documentRequirements ||= []).push(row);
    } else {
      row.importKey = importedRow.importKey;
      if (importedRow.document_type_key) {
        row.document_type_key = importedRow.document_type_key;
      }
    }

    for (const field of Object.keys(BurbotDocuments.fields ?? {})) {
      if (Object.prototype.hasOwnProperty.call(importedRow, field)) {
        (row as unknown as Record<string, unknown>)[field] =
          (importedRow as unknown as Record<string, unknown>)[field];
      }
    }

    if (mappedFileId) {
      row.original_file_source_id = mappedFileId;
    } else {
      const oldFile = state.fileSources?.find((file) => file.id === row.original_file_source_id);
      if (oldFile && oldFile.importKey === importedRow.importKey)
        replacedTemplates.add(oldFile.id);
      delete row.original_file_source_id;
    }

    row.source_file_source_ids = (
      importedRow.source_file_source_ids ?? []
    ).map((sourceId) => {
      const mapped = importedTargetIdMap.get(`file_source:${sourceId}`);
      if (!mapped) {
        throw new Error(
          `Could not map source file for document ${importedRow.importKey ?? importedRow.id}.`,
        );
      }
      return mapped;
    });

    // Do not retain stale fields from the previous mode when an AI import
    // updates an existing document. File presence is independent of
    // informational/required/conditional classification.
    if (row.original_file_source_id) {
      row.fulfillment_mode = "OPERATOR_TEMPLATE";
      delete row.delivery_stage;
      delete row.responsibility;
      delete row.required_evidence;
      if (row.requirement !== "CONDITIONAL") delete row.condition;
      delete row.source_url;
      delete row.source_description;
    } else {
      row.fulfillment_mode = "WITHOUT_OPERATOR_TEMPLATE";
      for (const field of ["delivery_stage", "responsibility", "required_evidence", "condition", "source_url"] as const) {
        if (!(field in importedRow)) {
          delete (row as unknown as Record<string, unknown>)[field];
        }
      }
    }

    importedTargetIdMap.set(
      `document:${String(importedRow.id)}`,
      String(row.id),
    );
  }
  if (replacedTemplates.size) {
    const linked = new Set((state.documentRequirements ?? []).flatMap((row) =>
      [row.original_file_source_id, ...(row.source_file_source_ids ?? [])]));
    state.fileSources = state.fileSources?.filter((file) =>
      !replacedTemplates.has(file.id) || linked.has(file.id));
  }

  staleEvidence(original, state, target.id, true);
  const proofKey = (entry: ImportedTargetEvidence) => JSON.stringify([entry.target, entry.field]);
  const byField = new Map<string, ImportedTargetEvidence[]>();
  const unrelated = (state.importTargetEvidence ?? []).filter((entry) => entry.objectId !== target.id);
  for (const entry of state.importTargetEvidence ?? []) {
    if (entry.objectId === target.id) {
      const key = proofKey(entry);
      const entries = byField.get(key) ?? [];
      entries.push(entry);
      byField.set(key, entries);
    }
  }
  for (const evidence of importedState.importTargetEvidence ?? []) {
    if (evidence.objectId !== importedObject.id) continue;
    const mappedTargetId = importedTargetIdMap.get(ruleTargetKey(evidence.target));
    if (!mappedTargetId) continue;
    const mapped: ImportedTargetEvidence = {
      ...evidence, objectId: target.id,
      target: { kind: evidence.target.kind, id: mappedTargetId },
    };
    const key = proofKey(mapped);
    byField.set(key, mergeProofs(byField.get(key) ?? [], [mapped]));
  }
  if (byField.size || state.importTargetEvidence)
    state.importTargetEvidence = [...unrelated, ...[...byField.values()].flat()];

  replaceReviewedRules(
    state,
    target.id,
    plan,
    fundingIdByImportKey,
    uuid,
    now,
  );

  state.revision++;
  return {
    state,
    stagedObjectId: target.id,
    updatedExisting: true,
  };
}

function stageNewObject(
  original: LegacyStorageState,
  plan: ImportApprovalPlanWithRules,
  uuid: () => string,
  now: string,
): StagedImportReviewResult {
  const beforeIds = new Set(original.objects.map((object) => object.id));
  // Apply reference edits and temporary-dependency cleanup in a small state.
  // Core mutations clone their input, so doing this against the full workspace
  // used to copy every regulation once per reference and dependency.
  const dependencyIds = new Set([
    ...plan.referencePatches.map((patch) => patch.targetObjectId),
    ...(plan.operatorReferencePatches ?? []).map((patch) => patch.targetObjectId),
  ]);
  const seed = BurbotCore.empty() as LegacyStorageState;
  seed.revision = original.revision;
  seed.objects = original.objects.filter((object) => dependencyIds.has(object.id));
  let state = importDocumentIntoState(
    seed,
    plan.document,
    original.revision,
    uuid,
    now,
  );

  const imported = state.objects.filter((object) => !beforeIds.has(object.id));
  const selected = imported.find(
    (object) => object.importKey === plan.selectedImportKey,
  );
  if (!selected) {
    throw new Error("Could not resolve the reviewed object after import.");
  }

  for (const patch of plan.referencePatches) {
    if (!state.objects.some((object) => object.id === patch.targetObjectId)) {
      throw new Error(
        "A referenced approved object is no longer in the active commit.",
      );
    }
    state = BurbotCore.mutate(
      state,
      {
        op: "EDIT",
        expectedRevision: state.revision,
        objectId: selected.id,
        field: patch.field,
        value: patch.targetObjectId,
      },
      uuid,
      now,
    );
  }

  for (const patch of plan.operatorReferencePatches ?? []) {
    if (!state.objects.some((object) => object.id === patch.targetObjectId)) {
      throw new Error(
        "A referenced approved operator is no longer in the active commit.",
      );
    }
    const assignment = (state.operatorAssignments ?? []).find(
      (row) =>
        row.objectId === selected.id &&
        String(row.importKey ?? row.id) === patch.assignmentImportKey,
    );
    if (!assignment) {
      throw new Error(
        `Could not remap operator assignment ${patch.assignmentImportKey}.`,
      );
    }
    const temporaryOperatorId = assignment.operatorId;
    assignment.operatorId = patch.targetObjectId;
    for (const geography of state.geographies ?? []) {
      if (
        geography.objectId === selected.id &&
        geography.operatorId === temporaryOperatorId
      ) {
        geography.operatorId = patch.targetObjectId;
      }
    }
  }

  if (selected.type === "recruitment") {
    const projectPatch = plan.referencePatches.find(
      (patch) => patch.field === "project_id",
    );
    if (projectPatch) {
      for (const funding of state.financingRules ?? []) {
        if (
          funding.objectId !== selected.id ||
          !funding.service_category_id
        )
          continue;
        const temporaryService = (state.serviceCategories ?? []).find(
          (service) => service.id === funding.service_category_id,
        );
        if (!temporaryService) continue;
        const actualService = (original.serviceCategories ?? []).find(
          (service) =>
            service.objectId === projectPatch.targetObjectId &&
            ((temporaryService.importKey &&
              service.importKey === temporaryService.importKey) ||
              service.label.trim().toLocaleLowerCase("pl-PL") ===
                temporaryService.label.trim().toLocaleLowerCase("pl-PL")),
        );
        if (!actualService) {
          throw new Error(
            `Could not map project service ${temporaryService.label} to the approved project.`,
          );
        }
        funding.service_category_id = actualService.id;
      }
    }
  }

  const fundingIdByImportKey = new Map(
    (state.financingRules ?? [])
      .filter((row) => row.objectId === selected.id && row.importKey)
      .map((row) => [String(row.importKey), String(row.id)]),
  );

  if (plan.reviewRules?.length) {
    replaceReviewedRules(
      state,
      selected.id,
      plan,
      fundingIdByImportKey,
      uuid,
      now,
    );
    state.revision++;
  }

  for (const importKey of plan.temporaryDependencyImportKeys) {
    const temporary = imported.find(
      (object) =>
        object.id !== selected.id && object.importKey === importKey,
    );
    if (!temporary) continue;
    state = BurbotCore.mutate(
      state,
      {
        op: "DELETE",
        expectedRevision: state.revision,
        objectId: temporary.id,
      },
      uuid,
      now,
    );
  }

  const merged = { ...original, revision: state.revision };
  if (original.importSources) merged.importSources = [...original.importSources];
  mergeImportedSources(merged, state);
  for (const key of ["objects", "rules", "fileSources", "financingRules", "serviceCategories",
    "operatorAssignments", "geographies", "operatorContacts",
    "documentRequirements", "fieldEvidence", "importTargetEvidence"] as const) {
    const additions = key === "objects"
      ? state.objects.filter((object) => !beforeIds.has(object.id))
      : state[key];
    if (additions?.length)
      (merged as unknown as Record<string, unknown>)[key] = [...(original[key] ?? []), ...additions];
  }
  return {
    state: merged,
    stagedObjectId: selected.id,
    updatedExisting: false,
  };
}

export function stageImportReviewObject(
  original: LegacyStorageState,
  plan: ImportApprovalPlanWithRules,
  uuid: () => string,
  now: string,
): StagedImportReviewResult {
  if (plan.existingTargetObjectId) {
    return stageExistingObjectUpdate(original, plan, uuid, now);
  }

  // Backward compatibility for older review sessions/plans: if the same
  // stable key is already present, treat it as an update instead of creating
  // a duplicate.
  const sameKey = original.objects.filter(
    (object) => object.importKey === plan.selectedImportKey,
  );
  if (sameKey.length > 1) {
    throw new Error(
      `More than one object uses import key ${plan.selectedImportKey}; choose the target explicitly before importing.`,
    );
  }
  if (sameKey.length === 1) {
    return stageExistingObjectUpdate(
      original,
      {
        ...plan,
        existingTargetObjectId: sameKey[0].id,
      },
      uuid,
      now,
    );
  }

  return stageNewObject(original, plan, uuid, now);
}
