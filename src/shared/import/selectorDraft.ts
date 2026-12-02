import { migrateRuleSelector } from "../selectors/migration.js";
import { mutateSelectorState } from "../selectors/repository";
import { sourceIdentity, sameEvidenceValue } from "./provenance.js";
import type {
  LegacyStorageState,
  LegacyStoredObject,
} from "../types/legacy-storage";
import type {
  SelectorTree,
  SelectorVersion,
} from "../../../packages/monitoring-agent/src/shared/types/selectors";

export function draftEvidenceSelector(
  state: LegacyStorageState,
  object: LegacyStoredObject,
  field: string,
  target: { kind: string; id: string } | undefined,
  pageUrl: string,
  version: SelectorVersion,
  raw: string,
  now: string,
): LegacyStorageState {
  const { values, definition } = BurbotCore.fieldContext(
    state,
    object,
    field,
    target,
  );
  if (
    definition.system ||
    definition.readonly ||
    definition.type === "reference" ||
    !sameEvidenceValue(
      BurbotCore.coerceField(raw, definition, state),
      values[field],
    )
  )
    throw new Error("Ten cytat nie odczytuje aktualnej wartości pola.");
  const conflicts = state.rules.filter((rule) =>
    BurbotCore.matches(rule, object.id, field, target),
  );
  if (
    conflicts.length > 1 ||
    conflicts.some(
      (rule) => sourceIdentity(rule.pageUrl) !== sourceIdentity(pageUrl),
    )
  )
    throw new Error(
      "Pole ma regułę dla innego źródła lub kilka reguł. Sprawdź je w edytorze selektorów.",
    );
  const existing = conflicts[0];
  let base = state;
  let tree: SelectorTree;
  if (existing) {
    if (
      !sameEvidenceValue(
        BurbotCore.ruleValue(state, object, existing, raw),
        values[field],
      )
    )
      throw new Error(
        "Istniejąca reguła inaczej normalizuje odczytaną wartość.",
      );
    const rule = structuredClone(existing);
    migrateRuleSelector(rule);
    if (!rule.selectorTree)
      throw new Error("Istniejąca reguła nie jest selektorem HTML.");
    tree = structuredClone(rule.selectorTree);
    base = {
      ...state,
      rules: state.rules.map((entry) => (entry === existing ? rule : entry)),
    };
    const number =
      Math.max(...tree.versions.map((entry) => entry.versionNo)) + 1;
    tree.versions.push({
      ...version,
      selectorUuid: tree.selector.uuid,
      versionNo: number,
      status: "draft",
    });
  } else {
    tree = {
      selector: {
        uuid: version.selectorUuid,
        target: { objectId: object.id, field, ...(target ? { target } : {}) },
        pageUrl,
        activeVersionUuid: null,
        createdAt: now,
      },
      versions: [{ ...version, versionNo: 1, status: "draft" }],
    };
  }
  return mutateSelectorState(
    base,
    {
      op: "SELECTOR_IMPORT_TREE",
      objectId: object.id,
      expectedRevision: base.revision,
      tree,
    },
    now,
  );
}
