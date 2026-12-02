import type { EvidenceLocation } from "../import/resolveEvidence";
import type { ImportProvenance, LegacyStorageState } from "./legacy-storage";

export type ImportReviewObjectStatus = "PENDING" | "APPROVED" | "REJECTED";
export type ImportReviewEditorType =
  "text" | "number" | "date" | "time" | "select";
export type ImportConflictSide = "ours" | "theirs";

export interface ImportConflictReference {
  id: string;
  objectId: string;
  fingerprint: string;
}

export interface ImportReviewSession {
  id: string;
  fileName: string;
  createdAt: string;
  updatedAt: string;
  previewState: LegacyStorageState;
  objectOrder: string[];
  statusByObjectId: Record<string, ImportReviewObjectStatus>;
  approvedObjectIdByImportKey: Record<string, string>;
  importedFieldsByObjectId: Record<string, string[]>;
  importedFinancingFieldsByObjectId: Record<string, Record<string, string[]>>;
  selectedObjectId: string | null;
  excludedFields?: EvidenceLocation[];
  conflictResolutions?: Record<
    string,
    { side: ImportConflictSide; fingerprint: string }
  >;
}

export interface ImportReviewEditorOption {
  value: string;
  label: string;
}

export interface ImportReviewFieldView {
  field: string;
  label: string;
  value: string;
  editorType: ImportReviewEditorType;
  editorValue: string;
  options?: ImportReviewEditorOption[];
  evidenceCount: number;
}

export interface ImportReviewEvidenceView {
  id: string;
  field: string;
  fieldLabel: string;
  rawValue: string;
  sourceUrl?: string;
  sourceType: string;
  exact: string;
  prefix: string;
  suffix: string;
  provenance?: ImportProvenance;
  value?: string;
  location?: {
    objectId: string;
    field: string;
    index?: number;
    id?: string;
    target?: { kind: string; id: string };
  };
  targetImportKey?: string;
  sourceHash?: string;
  charStart?: number;
  charEnd?: number;
}

export interface ImportReviewFileView {
  id: string;
  name: string;
  displayName?: string;
  url: string;
  sourcePageUrl: string;
  documentKind?: string;
  purpose?: string;
  hasFields?: boolean;
  intendedUse?: string;
  clientRequirement?: string;
  signatureRequirement?: string;
  deliveryMethod?: string;
}

export interface ImportReviewFinancingFieldView {
  field: string;
  label: string;
  value: string;
  editorType: ImportReviewEditorType;
  editorValue: string;
  options?: ImportReviewEditorOption[];
}

export interface ImportReviewDocumentFieldView {
  field: string;
  label: string;
  value: string;
}

export interface ImportReviewDocumentView {
  id: string;
  key: string;
  label: string;
  fields: ImportReviewDocumentFieldView[];
  isOperatorTemplate: boolean;
  physicalFileId?: string;
  physicalFileName?: string;
  physicalFileUrl?: string;
}

export interface ImportReviewFinancingView {
  id: string;
  key: string;
  companySize: string;
  companySizeLabel: string;
  serviceLabel?: string;
  variantNo: number;
  fields: ImportReviewFinancingFieldView[];
}

export interface ImportReviewObjectView {
  id: string;
  type: string;
  label: string;
  status: ImportReviewObjectStatus;
  fieldCount: number;
  evidenceCount: number;
  fileCount: number;
  financingCount: number;
  documentCount: number;
}

export interface ImportReviewView {
  active: boolean;
  id?: string;
  fileName?: string;
  createdAt?: string;
  selectedObjectId?: string | null;
  pendingCount?: number;
  approvedCount?: number;
  rejectedCount?: number;
  objects: ImportReviewObjectView[];
  fields: ImportReviewFieldView[];
  evidence: ImportReviewEvidenceView[];
  files: ImportReviewFileView[];
  documents: ImportReviewDocumentView[];
  financing: ImportReviewFinancingView[];
  geography: { id: string; label: string; details: string }[];
  contacts: { id: string; label: string; details: string }[];
}
