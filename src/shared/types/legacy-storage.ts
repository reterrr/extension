import type { GeographyIdentity, GeographyRole } from "./geography";
import type { ExecutableExtractionRule, ExtractionSpec } from "./extraction";
import type {
  FileClientRequirement,
  FilePurpose,
  FileSignatureRequirement,
} from "../fileMetadata";
import type { SourceFileType } from "./source";
import type { StoredSelectorEvaluation } from "../../../packages/monitoring-agent/src/shared/types/selectors";

/**
 * Compatibility projection consumed by the existing workspace UI/domain engine.
 *
 * SQLite is the durable source of truth. The repository layer reconstructs this
 * shape while the sidepanel is being migrated to typed Projekt / Operator /
 * Nabor repositories. browser.storage.local may temporarily mirror this shape
 * only to wake existing storage.onChanged listeners.
 */
export type LegacyObjectType = "project" | "recruitment" | "operator" | "nabor";
export type ImportSourceType = "HTML" | SourceFileType;

export interface ImportedSourceSnapshot {
  text: string;
  capturedAt?: string;
  contentHash?: string;
  parserVersion?: string;
  /** Verified page boundaries in Unicode code points within the snapshot. */
  pages?: { page: number; start: number; end: number }[];
}

export interface ImportedSource {
  id: string;
  importKey: string;
  type: ImportSourceType;
  url?: string;
  snapshot: ImportedSourceSnapshot;
  importedAt: string;
}

export interface ImportProvenance {
  url: string;
  mode: "copy" | "reference" | "interpret";
  status: "resolved" | "ambiguous" | "not_found" | "unavailable" | "reference_only";
  quote?: string;
  page?: number;
  section?: string;
  prefix?: string;
  suffix?: string;
  explanation?: string;
  char_start?: number;
  char_end?: number;
  content_hash?: string;
  claimed_value?: string | number | boolean;
  source_type?: ImportSourceType;
  matched_page?: number;
  checked_snapshot?: {
    captured_at?: string;
    content_hash?: string;
    parser_version?: string;
  };
  value_status?: "verified" | "supporting" | "needs_review" | "conflict";
}

export interface ImportedTextEvidence {
  kind?: "text";
  sourceId: string;
  charStart: number;
  charEnd: number;
  rawValue: string;
  normalizedValue?: unknown;
  provenance?: ImportProvenance;
}

export interface ImportedSourceReference {
  kind: "source_reference";
  provenance: ImportProvenance;
  /** An explicit source can pin retries to a supplied snapshot. */
  sourceId?: string;
}

export type ImportedEvidence = ImportedTextEvidence | ImportedSourceReference;

export type ImportedTargetEvidence = ImportedEvidence & {
  id: string;
  objectId: string;
  field: string;
  target: { kind: string; id: string };
  targetImportKey?: string;
};

export interface LegacyStoredFieldEvidence {
  id: string;
  objectId: string;
  field: string;
  target?: { kind: string; id: string };
  pageUrl: string;
  selector: string | null;
  selectorFallbacks?: string[];
  extraction: ExtractionSpec;
  rawValue: string;
  valueAtCapture?: unknown;
  createdAt: string;
}

export interface LegacyStoredObject {
  id: string;
  type: LegacyObjectType;
  label?: string;
  values: Record<string, unknown>;
  sourceUrl?: string;
  creationNote?: string;
  createdAt?: string;
  updatedAt?: string;
  importKey?: string;
  evidence?: Record<string, ImportedEvidence[]>;
  manualFields?: Record<string, boolean>;
}

export interface LegacyStoredOperatorContact {
  id: string;
  objectId: string;
  importKey?: string;
  kind: "EMAIL" | "PHONE";
  variant_no: number;
  value: string;
}

export type OperatorAssignmentType = "GLOWNY" | "DODATKOWY";

/** Many-to-many Project/Recruitment -> Operator relation. */
export interface LegacyStoredOperatorAssignment {
  id: string;
  objectId: string;
  operatorId: string;
  importKey?: string;
  operatorType: OperatorAssignmentType;
}

/** Compatibility shape for geography rows exposed to the current UI. */
export type LegacyStoredGeography = GeographyIdentity & {
  id: string;
  objectId: string;
  importKey?: string;
  role: GeographyRole;
  /**
   * Required for Project and Recruitment geography. Geography is always scoped
   * to one operator assigned to the owning object.
   */
  operatorId?: string;

  /**
   * Snapshot provenance only. Inherited recruitment geography is an independent
   * copy and does not update when the project geography changes later.
   */
  copiedFromProjectId?: string;
  copiedFromGeographyId?: string;
  copiedAt?: string;
};

/**
 * Compatibility shape for an object-level file source.
 * Files picked from the web keep their original HTTP(S) URL. Files uploaded from
 * disk are copied into the local Burbot DB and exposed through a stable loopback
 * HTTP URL. Raw `file:`, `blob:` URLs and filesystem paths are never stored.
 */
export interface LegacyStoredFileSource {
  id: string;
  objectId: string;
  fileType: SourceFileType;
  url: string;
  /** Canonical URL filename when available; otherwise a page-provided document label. */
  name: string;
  sourcePageUrl: string;
  addedAt: string;

  /** Stable portable key for this attachment when it came from / is exported to JSON. */
  importKey?: string;

  /** Business-facing document name; the physical filename remains in `name`. */
  display_name?: string;
  purpose?: FilePurpose | string;
  has_fields?: boolean;
  intended_use?: string;
  client_requirement?: FileClientRequirement | string;
  signature_requirement?: FileSignatureRequirement | string;

  /**
   * Unified document workflow metadata. These fields live on the same
   * portable files[] row so AI does not need to duplicate a physical file in
   * documents[] just to describe its business requirement.
   */
  condition?: string;
  delivery_stage?: string;
  responsibility?: "FUNDPILOT" | "CLIENT" | "SHARED" | string;
  required_evidence?: string;
  source_url?: string;
  source_description?: string;

  /** Legacy metadata kept for backward-compatible imports/exports. */
  document_kind?: string;
  delivery_method?: string;

  /** Present during portable-import review so approval can rebuild `files[].source`. */
  sourceImportKey?: string;
  /** Optional portable-import source key for the page where the file link was found. */
  sourcePageImportKey?: string;

  /**
   * Snapshot provenance only. These fields never create a live dependency:
   * after copying project files into a recruitment, both sides can change or
   * be deleted independently.
   */
  copiedFromProjectId?: string;
  copiedFromFileSourceId?: string;
  copiedAt?: string;

  /** Internal marker so filename defaults are applied once and never fight manual edits. */
  metadataInferenceVersion?: number;
}

export interface LegacyStoredServiceCategory {
  id: string;
  objectId: string;
  importKey?: string;
  label: string;
}

export interface LegacyStoredDocumentRequirement {
  id: string;
  objectId: string;
  importKey?: string;

  /** Legacy closed-catalog key, retained only for old states/imports. */
  document_type_key?: string;

  label: string;
  purpose: string;
  requirement:
    | "UNKNOWN"
    | "REQUIRED"
    | "CONDITIONAL"
    | "INFORMATIONAL"
    | "OPTIONAL";
  condition?: string;
  fulfillment_mode: "OPERATOR_TEMPLATE" | "WITHOUT_OPERATOR_TEMPLATE";
  delivery_stage?: string;
  responsibility?: "FUNDPILOT" | "CLIENT" | "SHARED";
  required_evidence?: string;

  /** Existing Burbot fileSource IDs, never external DB asset IDs. */
  original_file_source_id?: string;
  source_file_source_ids?: string[];

  source_url?: string;
  source_description?: string;
  version_label?: string;
  signature_requirement:
    | "UNKNOWN"
    | "NOT_REQUIRED"
    | "REQUIRED_FILE"
    | "EXTERNAL_OPERATOR";

  /** Snapshot provenance for Project → Recruitment document inheritance. */
  copiedFromProjectId?: string;
  copiedFromDocumentRequirementId?: string;
  copiedAt?: string;

  /** Legacy fields retained for round-trip compatibility. */
  auto_fill?: boolean;
  notes?: string;
}

export type LegacyStoredRule = ExecutableExtractionRule & {
  objectId: string;
  field: string;
  /** Present for durable DOM rules; absent for page URL / PDF rules. */
  selectorFallbacks?: string[];
  sampleValue?: string;
  lastSampleValue?: string;
  lastExtractedAt?: string;
  target?: { kind: string; id: string };
  transform?: { sample: string; value: unknown };
  createdAt?: string;
  selectorEvaluations?: StoredSelectorEvaluation[];
};

export interface LegacyStorageState {
  version: 1;
  revision: number;
  objects: LegacyStoredObject[];
  rules: LegacyStoredRule[];
  geographies?: LegacyStoredGeography[];
  operatorAssignments?: LegacyStoredOperatorAssignment[];
  operatorContacts?: LegacyStoredOperatorContact[];
  fileSources?: LegacyStoredFileSource[];
  importSources?: ImportedSource[];
  importTargetEvidence?: ImportedTargetEvidence[];
  financingRules?: Array<Record<string, unknown>>;
  serviceCategories?: LegacyStoredServiceCategory[];
  documentRequirements?: LegacyStoredDocumentRequirement[];
  fieldEvidence?: LegacyStoredFieldEvidence[];
}
