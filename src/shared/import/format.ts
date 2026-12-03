import { geographyConditionKey, geographyEvidenceField, geographyFields, geographyRoles } from "../domain/geography.js";
import { convertGeographyInput } from "../domain/geographyCatalog.js";
import type { GeographyIdentity, GeographyRole } from "../types/geography";
import {
  FILE_METADATA_INFERENCE_VERSION,
  inferFileMetadataFromName,
} from "../fileMetadata";
import { isSourceFileType, type SourceFileType } from "../types/source";
import { normalizePortableInput } from "./normalizePortableInput.js";
import { prepareAiImport, sourceType } from "./aiInput";
import { hasTextEvidence, isAiImport, mergeProofs, parseProvenance, sourceIdentity } from "./provenance.js";
import { evidenceTargetValue, evidenceValueStatus } from "./evidenceTargets";
import { documentRequirementFromFile } from "../documentRequirements";
import type {
  ImportProvenance,
  ImportSourceType,
  ImportedEvidence,
  ImportedSource,
  ImportedSourceSnapshot,
  LegacyObjectType,
  LegacyStorageState,
  LegacyStoredDocumentRequirement,
  LegacyStoredFileSource,
  LegacyStoredObject,
} from "../types/legacy-storage";

const IMPORTABLE_OBJECT_TYPES = new Set<LegacyObjectType>([
  "project",
  "recruitment",
  "operator",
]);
const IMPORT_SOURCE_TYPES = new Set<ImportSourceType>([
  "HTML",
  "DOC",
  "DOCX",
  "PDF",
  "XLSX",
  "PNG",
  "JPG",
  "JPEG",
  "ZIP",
  "RAR",
  "7Z",
  "TAR",
  "GZ",
  "TGZ",
]);
const FUNDING_SIZES = new Set([
  "MICRO",
  "SMALL",
  "MEDIUM",
  "LARGE",
  "B2C",
  "NGO",
  "NON_PUBLIC_FINANCE_EMPLOYER",
  "OTHER_EMPLOYER",
]);
type OperatorContactKind = "EMAIL" | "PHONE";
const OPERATOR_CONTACT_KINDS = new Set<OperatorContactKind>(["EMAIL", "PHONE"]);

function isOperatorContactKind(value: string): value is OperatorContactKind {
  return OPERATOR_CONTACT_KINDS.has(value as OperatorContactKind);
}

interface ImportReference {
  $ref: string;
}

interface ImportSnapshot {
  text: string;
  captured_at?: string;
  content_hash?: string;
  parser_version?: string;
  pages?: ImportedSourceSnapshot["pages"];
}

interface ImportSource {
  key: string;
  type: ImportSourceType;
  url?: string;
  snapshot: ImportSnapshot;
}

interface ImportTextEvidence {
  kind?: "text";
  source: string;
  char_start: number;
  char_end: number;
  raw_value: string;
  normalized_value?: unknown;
}

type ImportEvidence = ImportTextEvidence & { provenance?: ImportProvenance } |
  { kind: "source_reference"; provenance: ImportProvenance; source?: string };

interface ImportFileMetadata extends Record<string, unknown> {
  display_name?: string;
  purpose?: string;
  has_fields?: boolean;
  intended_use?: string;
  client_requirement?: string;
  signature_requirement?: string;

  /** Canonical document-workflow fields. Kept on the same files[] row. */
  condition?: string;
  delivery_stage?: string;
  responsibility?: string;
  required_evidence?: string;
  source_url?: string;
  source_description?: string;

  // Backward-compatible metadata accepted from older portable imports.
  document_kind?: string;
  delivery_method?: string;
}

interface ImportFileAttachment {
  /** Stable object-local document key. Required for canonical new imports. */
  key?: string;
  /**
   * Physical operator file. Omit only when without_template=true.
   * Legacy physical attachments still require this field.
   */
  source?: string;
  /** True means this is a document requirement with no operator-provided file. */
  without_template?: boolean;
  /** A physical attachment with no implicit document requirement of its own. */
  attachment_only?: boolean;
  source_page?: string;
  /** Object-local physical file keys used as source evidence for this requirement. */
  source_files?: string[];
  /** Legacy-only. Canonical name is derived from the source URL filename. */
  name?: string;
  metadata?: ImportFileMetadata;
  evidence?: Record<string, ImportEvidence[]>;
}

interface ImportServiceCategory {
  key: string;
  label: string;
}

interface ImportFinancingVariant {
  key: string;
  company_size: string;
  service?: string;
  data: Record<string, unknown>;
  evidence?: Record<string, ImportEvidence[]>;
}

interface ImportOperatorAssignment {
  key: string;
  operator: ImportReference;
  operator_type: "GLOWNY" | "DODATKOWY";
}

type ImportGeography = GeographyIdentity & {
  key: string;
  role: GeographyRole;
  /** Required for Recruitment when more than one operator is assigned. */
  operator?: ImportReference;
  evidence?: Record<string, ImportEvidence[]>;
};

interface ImportOperatorContact {
  key: string;
  kind: OperatorContactKind;
  value: string;
  evidence?: Record<string, ImportEvidence[]>;
}

interface ImportDocumentRequirement {
  key: string;
  /** Legacy closed-catalog key. New imports should omit this. */
  document_type_key?: string;
  data: Record<string, unknown>;
  /** files[].key of the operator template, or null/omitted when no template exists. */
  original_file?: string | null;
  /** files[].key entries used as source/evidence for the requirement. */
  source_files?: string[];
  evidence?: Record<string, ImportEvidence[]>;
}

interface ImportObject {
  key: string;
  type: LegacyObjectType;
  source_url?: string;
  data: Record<string, unknown>;
  operators?: ImportOperatorAssignment[];
  evidence?: Record<string, ImportEvidence[]>;
  files?: ImportFileAttachment[];
  geography?: ImportGeography[];
  contacts?: ImportOperatorContact[];
  services?: ImportServiceCategory[];
  financing?: ImportFinancingVariant[];
  documents?: ImportDocumentRequirement[];
}

interface BurbotImportV1 {
  version: 1;
  offset_unit: "unicode_codepoint";
  sources: ImportSource[];
  objects: ImportObject[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${path} must be a non-empty string.`);
  }
  return value;
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, path);
}

function uniqueByKey<T extends { key: string }>(items: T[], label: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.key)) throw new Error(`Duplicate ${label} key: ${item.key}`);
    seen.add(item.key);
  }
}

function parseFileMetadata(
  value: unknown,
  path: string,
): ImportFileMetadata | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error(`${path} must be an object.`);

  const result: ImportFileMetadata = {};
  const textFields = [
    "display_name",
    "document_kind",
    "purpose",
    "intended_use",
    "client_requirement",
    "signature_requirement",
    "delivery_method",
    "condition",
    "delivery_stage",
    "responsibility",
    "required_evidence",
    "source_url",
    "source_description",
  ] as const;

  for (const field of textFields) {
    if (value[field] === undefined) continue;
    result[field] = requiredString(value[field], `${path}.${field}`);
  }

  if (result.source_url !== undefined) {
    BurbotCore.coerce(result.source_url, "url");
  }

  if (value.has_fields !== undefined) {
    if (typeof value.has_fields !== "boolean") {
      throw new Error(`${path}.has_fields must be true or false.`);
    }
    result.has_fields = value.has_fields;
  }

  return result;
}

const FILE_METADATA_EVIDENCE_FIELDS = Object.freeze({
  display_name: true,
  document_kind: true,
  purpose: true,
  has_fields: true,
  intended_use: true,
  client_requirement: true,
  signature_requirement: true,
  delivery_method: true,
  condition: true,
  delivery_stage: true,
  responsibility: true,
  required_evidence: true,
  source_url: true,
  source_description: true,
});


function parseEvidenceMap(
  owner: Record<string, unknown>,
  path: string,
): Record<string, ImportEvidence[]> | undefined {
  const value = owner.evidence;
  const references = owner.source_references;
  if (value === undefined && references === undefined) return undefined;
  if (value !== undefined && !isRecord(value)) throw new Error(`${path}.evidence must be an object.`);
  if (references !== undefined && !isRecord(references))
    throw new Error(`${path}.source_references must be an object.`);

  const evidence: Record<string, ImportEvidence[]> = Object.create(null);
  for (const [field, entries] of Object.entries(value ?? {})) {
    if (!Array.isArray(entries)) {
      throw new Error(`${path}.${field} must be an array.`);
    }
    evidence[field] = entries.map((entry, evidenceIndex) => {
      const evidencePath = `${path}.${field}[${evidenceIndex}]`;
      if (!isRecord(entry)) throw new Error(`${evidencePath} must be an object.`);
      const charStart = entry.char_start;
      const charEnd = entry.char_end;
      if (!Number.isInteger(charStart) || Number(charStart) < 0) {
        throw new Error(`${evidencePath}.char_start must be a non-negative integer.`);
      }
      if (!Number.isInteger(charEnd) || Number(charEnd) <= Number(charStart)) {
        throw new Error(`${evidencePath}.char_end must be greater than char_start.`);
      }
      return {
        source: requiredString(entry.source, `${evidencePath}.source`),
        char_start: Number(charStart),
        char_end: Number(charEnd),
        raw_value:
          typeof entry.raw_value === "string"
            ? entry.raw_value
            : (() => {
                throw new Error(`${evidencePath}.raw_value must be a string.`);
              })(),
        ...(Object.prototype.hasOwnProperty.call(entry, "normalized_value")
          ? { normalized_value: entry.normalized_value }
          : {}),
        ...(entry.provenance === undefined ? {} : { provenance: parseProvenance(entry.provenance, "resolved") }),
      };
    });
  }
  for (const [field, entries] of Object.entries(references ?? {})) {
    if (!Array.isArray(entries)) throw new Error(`${path}.source_references.${field} must be an array.`);
    for (const entry of entries) {
      if (!isRecord(entry)) throw new Error(`Invalid source reference for ${path}.${field}.`);
      const provenance = parseProvenance(entry);
      if (provenance.status === "resolved") throw new Error("Resolved evidence requires a verified source range.");
      if (IMPORT_SOURCE_TYPES.has(entry.source_type as ImportSourceType))
        provenance.source_type = entry.source_type as ImportSourceType;
      if (isRecord(entry.checked_snapshot)) {
        const checked = entry.checked_snapshot;
        const metadata = Object.fromEntries(
          ["captured_at", "content_hash", "parser_version"].flatMap((key) =>
            typeof checked[key] === "string" && checked[key] ? [[key, checked[key]]] : []),
        );
        if (Object.keys(metadata).length) provenance.checked_snapshot = metadata;
      }
      (evidence[field] ??= []).push({
        kind: "source_reference", provenance,
        ...(entry.source === undefined ? {} : { source: requiredString(entry.source, `${path}.source`) }),
      });
    }
  }
  return evidence;
}

function parsePages(raw: unknown, length: number, path: string): ImportedSourceSnapshot["pages"] {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${path} must be an array of page ranges.`);
  let previousPage = 0;
  let previousEnd = 0;
  return raw.map((range) => {
    if (!isRecord(range) || !Number.isSafeInteger(range.page) || Number(range.page) <= previousPage ||
        !Number.isSafeInteger(range.start) || Number(range.start) < previousEnd ||
        !Number.isSafeInteger(range.end) || Number(range.end) < Number(range.start) || Number(range.end) > length)
      throw new Error(`Invalid page range in ${path}.`);
    previousPage = Number(range.page);
    previousEnd = Number(range.end);
    return { page: previousPage, start: Number(range.start), end: previousEnd };
  });
}

function parseDocument(input: unknown): BurbotImportV1 {
  if (!isRecord(input)) throw new Error("Import must be a JSON object.");
  if (input.version !== 1) throw new Error("Only Burbot import version 1 is supported.");
  if (input.offset_unit !== "unicode_codepoint") {
    throw new Error('offset_unit must be "unicode_codepoint".');
  }
  if (!Array.isArray(input.sources)) throw new Error("sources must be an array.");
  if (!Array.isArray(input.objects)) throw new Error("objects must be an array.");
  if (input.objects.length === 0) throw new Error("Import must contain at least one object.");

  const sources: ImportSource[] = input.sources.map((raw, index) => {
    const path = `sources[${index}]`;
    if (!isRecord(raw)) throw new Error(`${path} must be an object.`);
    const key = requiredString(raw.key, `${path}.key`);
    const type = raw.type as ImportSourceType;
    if (!IMPORT_SOURCE_TYPES.has(type)) {
      throw new Error(`${path}.type must be HTML, DOC, DOCX, PDF, XLSX, PNG, JPG, JPEG, ZIP, RAR, 7Z, TAR, GZ or TGZ.`);
    }
    const url = optionalString(raw.url, `${path}.url`);
    if (url !== undefined) BurbotCore.coerce(url, "url");
    if (!isRecord(raw.snapshot)) throw new Error(`${path}.snapshot must be an object.`);
    const snapshot: ImportSnapshot = {
      text:
        typeof raw.snapshot.text === "string"
          ? raw.snapshot.text
          : (() => {
              throw new Error(`${path}.snapshot.text must be a string.`);
            })(),
      captured_at: optionalString(raw.snapshot.captured_at, `${path}.snapshot.captured_at`),
      content_hash: optionalString(raw.snapshot.content_hash, `${path}.snapshot.content_hash`),
      parser_version: optionalString(raw.snapshot.parser_version, `${path}.snapshot.parser_version`),
    };
    if (raw.snapshot.pages !== undefined)
      snapshot.pages = parsePages(raw.snapshot.pages, Array.from(snapshot.text).length, `${path}.snapshot.pages`);
    if (
      snapshot.captured_at !== undefined &&
      Number.isNaN(Date.parse(snapshot.captured_at))
    ) {
      throw new Error(`${path}.snapshot.captured_at must be an ISO date-time.`);
    }
    return { key, type, url, snapshot };
  });

  const objects: ImportObject[] = input.objects.map((raw, index) => {
    const path = `objects[${index}]`;
    if (!isRecord(raw)) throw new Error(`${path} must be an object.`);
    const key = requiredString(raw.key, `${path}.key`);
    const type = raw.type as LegacyObjectType;
    if (!IMPORTABLE_OBJECT_TYPES.has(type)) {
      throw new Error(`${path}.type must be project, recruitment or operator.`);
    }
    if (!isRecord(raw.data)) throw new Error(`${path}.data must be an object.`);

    const evidence = parseEvidenceMap(raw, path);
    const sourceUrl = optionalString(raw.source_url, `${path}.source_url`);
    if (sourceUrl !== undefined) BurbotCore.coerce(sourceUrl, "url");

    let files: ImportFileAttachment[] | undefined;
    if (raw.files !== undefined) {
      if (!Array.isArray(raw.files)) throw new Error(`${path}.files must be an array.`);
      files = raw.files.map((entry, fileIndex) => {
        const filePath = `${path}.files[${fileIndex}]`;
        if (!isRecord(entry)) throw new Error(`${filePath} must be an object.`);
        const withoutTemplate =
          entry.without_template === undefined
            ? false
            : typeof entry.without_template === "boolean"
              ? entry.without_template
              : (() => {
                  throw new Error(`${filePath}.without_template must be true or false.`);
                })();
        const source = optionalString(entry.source, `${filePath}.source`);
        const key = optionalString(entry.key, `${filePath}.key`);
        const metadata = parseFileMetadata(entry.metadata, `${filePath}.metadata`);
        if (entry.source_files !== undefined && !Array.isArray(entry.source_files)) {
          throw new Error(`${filePath}.source_files must be an array.`);
        }
        if (entry.attachment_only !== undefined && typeof entry.attachment_only !== "boolean" ||
            entry.attachment_only === true && (withoutTemplate || entry.source_files !== undefined)) {
          throw new Error(`${filePath}.attachment_only requires a physical row without requirement links.`);
        }

        if (withoutTemplate) {
          if (source !== undefined) {
            throw new Error(
              `${filePath}: without_template=true must not contain source. Use one files[] row, not a physical file plus a duplicate document row.`,
            );
          }
          if (!key) {
            throw new Error(`${filePath}.key is required when without_template=true.`);
          }
          if (!metadata?.display_name) {
            throw new Error(
              `${filePath}.metadata.display_name is required when without_template=true.`,
            );
          }
        } else if (!source) {
          throw new Error(
            `${filePath}.source is required unless without_template=true.`,
          );
        }

        return {
          ...(key ? { key } : {}),
          ...(source ? { source } : {}),
          ...(withoutTemplate ? { without_template: true } : {}),
          ...(entry.attachment_only === true ? { attachment_only: true } : {}),
          source_page: optionalString(entry.source_page, `${filePath}.source_page`),
          source_files: entry.source_files?.map((value, i) => requiredString(value, `${filePath}.source_files[${i}]`)),
          name: optionalString(entry.name, `${filePath}.name`),
          metadata,
          evidence: parseEvidenceMap(entry, filePath),
        };
      });
      const fileKeys = files
        .map((file) => file.key)
        .filter((key): key is string => typeof key === "string");
      if (new Set(fileKeys).size !== fileKeys.length) {
        throw new Error(`Duplicate ${path} files[].key.`);
      }
    }


    let operators: ImportOperatorAssignment[] | undefined;
    if (raw.operators !== undefined) {
      if (!Array.isArray(raw.operators)) {
        throw new Error(`${path}.operators must be an array.`);
      }
      if (type !== "project" && type !== "recruitment") {
        throw new Error(`${path}.operators is supported only for project and recruitment.`);
      }
      operators = raw.operators.map((entry, operatorIndex) => {
        const operatorPath = `${path}.operators[${operatorIndex}]`;
        if (!isRecord(entry)) throw new Error(`${operatorPath} must be an object.`);
        if (!isReference(entry.operator)) {
          throw new Error(`${operatorPath}.operator must use {"$ref":"operator-key"}.`);
        }
        const operatorType = requiredString(
          entry.operator_type,
          `${operatorPath}.operator_type`,
        );
        if (!["GLOWNY", "DODATKOWY"].includes(operatorType)) {
          throw new Error(`${operatorPath}.operator_type must be GLOWNY or DODATKOWY.`);
        }
        return {
          key: requiredString(entry.key, `${operatorPath}.key`),
          operator: entry.operator,
          operator_type: operatorType as "GLOWNY" | "DODATKOWY",
        };
      });
      uniqueByKey(operators, `${path} operators`);
      const refs = new Set<string>();
      for (const operator of operators) {
        if (refs.has(operator.operator.$ref)) {
          throw new Error(`Duplicate operator reference in ${path}.operators: ${operator.operator.$ref}`);
        }
        refs.add(operator.operator.$ref);
      }
      const mainCount = operators.filter(
        (operator) => operator.operator_type === "GLOWNY",
      ).length;
      if (mainCount > 1) {
        throw new Error(`${path}.operators can contain only one GLOWNY operator.`);
      }
      if (operators.length && mainCount === 0) {
        operators[0].operator_type = "GLOWNY";
      }
    }

    let geography: ImportGeography[] | undefined;
    if (raw.geography !== undefined) {
      if (!Array.isArray(raw.geography)) {
        throw new Error(`${path}.geography must be an array.`);
      }
      geography = raw.geography.map((entry, geographyIndex) => {
        const geographyPath = `${path}.geography[${geographyIndex}]`;
        if (!isRecord(entry)) throw new Error(`${geographyPath} must be an object.`);
        const role = requiredString(entry.role, `${geographyPath}.role`);
        if (!Object.hasOwn(geographyRoles, role)) {
          throw new Error(`${geographyPath}.role must be OBEJMUJE or WYKLUCZA.`);
        }
        let identity;
        try {
          identity = convertGeographyInput(entry);
        } catch (error) {
          throw new Error(`${geographyPath}: ${error instanceof Error ? error.message : String(error)}`);
        }
        return {
          key: requiredString(entry.key, `${geographyPath}.key`),
          ...identity,
          role: role as GeographyRole,
          operator:
            entry.operator === undefined
              ? undefined
              : isReference(entry.operator)
                ? entry.operator
                : (() => {
                    throw new Error(
                      `${geographyPath}.operator must use {"$ref":"operator-key"}.`,
                    );
                  })(),
          evidence: parseEvidenceMap(entry, geographyPath),
        };
      });
      uniqueByKey(geography, `${path} geography`);
    }

    let contacts: ImportOperatorContact[] | undefined;
    if (raw.contacts !== undefined) {
      if (!Array.isArray(raw.contacts)) {
        throw new Error(`${path}.contacts must be an array.`);
      }
      contacts = raw.contacts.map((entry, contactIndex) => {
        const contactPath = `${path}.contacts[${contactIndex}]`;
        if (!isRecord(entry)) throw new Error(`${contactPath} must be an object.`);
        const kind = requiredString(entry.kind, `${contactPath}.kind`);
        if (!isOperatorContactKind(kind)) {
          throw new Error(`${contactPath}.kind must be EMAIL or PHONE.`);
        }
        return {
          key: requiredString(entry.key, `${contactPath}.key`),
          kind,
          value: requiredString(entry.value, `${contactPath}.value`),
          evidence: parseEvidenceMap(entry, contactPath),
        };
      });
      uniqueByKey(contacts, `${path} contacts`);
    }

    let documents: ImportDocumentRequirement[] | undefined;
    if (raw.documents !== undefined) {
      if (!Array.isArray(raw.documents)) {
        throw new Error(`${path}.documents must be an array.`);
      }
      documents = raw.documents.map((entry, documentIndex) => {
        const documentPath = `${path}.documents[${documentIndex}]`;
        if (!isRecord(entry)) throw new Error(`${documentPath} must be an object.`);
        if (!isRecord(entry.data)) {
          throw new Error(`${documentPath}.data must be an object.`);
        }

        const documentTypeKey = optionalString(
          entry.document_type_key,
          `${documentPath}.document_type_key`,
        );
        const originalFile =
          entry.original_file === null
            ? null
            : optionalString(
                entry.original_file,
                `${documentPath}.original_file`,
              );

        let sourceFiles: string[] | undefined;
        if (entry.source_files !== undefined) {
          if (!Array.isArray(entry.source_files)) {
            throw new Error(`${documentPath}.source_files must be an array.`);
          }
          sourceFiles = entry.source_files.map((value, sourceIndex) =>
            requiredString(
              value,
              `${documentPath}.source_files[${sourceIndex}]`,
            ),
          );
          if (new Set(sourceFiles).size !== sourceFiles.length) {
            throw new Error(
              `${documentPath}.source_files contains duplicate file keys.`,
            );
          }
        }

        if (
          !documentTypeKey &&
          !Object.prototype.hasOwnProperty.call(entry.data, "label")
        ) {
          throw new Error(
            `${documentPath}.data.label is required for a dynamic document requirement.`,
          );
        }

        return {
          key: requiredString(entry.key, `${documentPath}.key`),
          ...(documentTypeKey
            ? { document_type_key: documentTypeKey }
            : {}),
          data: entry.data,
          ...(originalFile !== undefined
            ? { original_file: originalFile }
            : {}),
          ...(sourceFiles ? { source_files: sourceFiles } : {}),
          evidence: parseEvidenceMap(entry, documentPath),
        };
      });
      uniqueByKey(documents, `${path} documents`);

    }

    let services: ImportServiceCategory[] | undefined;
    if (raw.services !== undefined) {
      if (type !== "project") {
        throw new Error(`${path}.services is supported only for project objects.`);
      }
      if (!Array.isArray(raw.services)) {
        throw new Error(`${path}.services must be an array.`);
      }
      services = raw.services.map((entry, serviceIndex) => {
        const servicePath = `${path}.services[${serviceIndex}]`;
        if (!isRecord(entry)) throw new Error(`${servicePath} must be an object.`);
        const label = requiredString(entry.label, `${servicePath}.label`).trim();
        if (!label || label.length > 200) {
          throw new Error(`${servicePath}.label must have 1-200 characters.`);
        }
        return {
          key: requiredString(entry.key, `${servicePath}.key`),
          label,
        };
      });
      uniqueByKey(services, `${path} services`);
    }

    let financing: ImportFinancingVariant[] | undefined;
    if (raw.financing !== undefined) {
      if (!Array.isArray(raw.financing)) {
        throw new Error(`${path}.financing must be an array.`);
      }
      financing = raw.financing.map((entry, financeIndex) => {
        const financePath = `${path}.financing[${financeIndex}]`;
        if (!isRecord(entry)) throw new Error(`${financePath} must be an object.`);
        const companySize = requiredString(
          entry.company_size,
          `${financePath}.company_size`,
        );
        if (!FUNDING_SIZES.has(companySize)) {
          throw new Error(`${financePath}.company_size must be MICRO, SMALL, MEDIUM, LARGE, B2C, NGO, NON_PUBLIC_FINANCE_EMPLOYER or OTHER_EMPLOYER.`);
        }
        if (!isRecord(entry.data)) throw new Error(`${financePath}.data must be an object.`);
        return {
          key: requiredString(entry.key, `${financePath}.key`),
          company_size: companySize,
          service: optionalString(entry.service, `${financePath}.service`),
          data: entry.data,
          evidence: parseEvidenceMap(entry, financePath),
        };
      });
      uniqueByKey(financing, `${path} financing`);
      if (type === "project") {
        const serviceKeys = new Set((services ?? []).map((service) => service.key));
        for (const variant of financing) {
          if (variant.service && !serviceKeys.has(variant.service)) {
            throw new Error(
              `${path}.financing.${variant.key}.service references unknown services[].key ${variant.service}.`,
            );
          }
        }
      }
    }

    const declaredFileKeys = new Set(
      (files ?? [])
        .map((file) => file.key)
        .filter((fileKey): fileKey is string => typeof fileKey === "string"),
    );
    for (const document of documents ?? []) {
      const references = [
        ...(document.original_file ? [document.original_file] : []),
        ...(document.source_files ?? []),
      ];
      for (const fileKey of references) {
        if (!declaredFileKeys.has(fileKey)) {
          throw new Error(
            `${path}.documents.${document.key} references unknown files[].key ${fileKey}.`,
          );
        }
      }
    }

    return {
      key,
      type,
      ...(sourceUrl ? { source_url: sourceUrl } : {}),
      data: raw.data,
      evidence,
      operators,
      files,
      geography,
      contacts,
      services,
      financing,
      documents,
    };
  });

  uniqueByKey(sources, "source");
  uniqueByKey(objects, "object");
  return { version: 1, offset_unit: "unicode_codepoint", sources, objects };
}

function isReference(value: unknown): value is ImportReference {
  return isRecord(value) && Object.keys(value).length === 1 && typeof value.$ref === "string";
}

const supplementaryByText = new Map<string, number[]>();

function supplementaryCharacters(text: string): number[] {
  const cached = supplementaryByText.get(text);
  if (cached) return cached;
  const positions = Array.from(text.matchAll(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g),
    (match, index) => match.index - index);
  // Snapshots may be shared by hundreds of objects. Bound the text retained
  // outside an import and index only the positions that differ from UTF-16.
  if (supplementaryByText.size >= 8) supplementaryByText.delete(supplementaryByText.keys().next().value!);
  supplementaryByText.set(text, positions);
  return positions;
}

function codeUnitOffset(supplementary: number[], point: number): number {
  let lo = 0;
  let hi = supplementary.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (supplementary[mid] < point) lo = mid + 1;
    else hi = mid;
  }
  return point + lo;
}

function unifiedRequirementFromMetadata(
  metadata: ImportFileMetadata,
  objectId: string,
  id: string,
  importKey: string,
  linkedFile?: LegacyStoredFileSource,
): LegacyStoredDocumentRequirement {
  if (linkedFile) {
    const row = documentRequirementFromFile(
      linkedFile,
      id,
      objectId,
      importKey,
    );
    // The source/without_template discriminator is authoritative, including
    // informational regulations and instructions. Requirement is independent.
    row.fulfillment_mode = "OPERATOR_TEMPLATE";
    row.original_file_source_id = linkedFile.id;
    if (row.requirement === "CONDITIONAL" && metadata.condition?.trim()) {
      row.condition = metadata.condition.trim().slice(0, 1000);
    } else {
      delete row.condition;
    }
    // A physical operator file/template is one document, not a second
    // no-template delivery requirement. delivery_stage, responsibility and
    // required_evidence belong only to files[] entries with without_template.
    delete row.delivery_stage;
    delete row.responsibility;
    delete row.required_evidence;
    if (metadata.source_url) row.source_url = metadata.source_url;
    if (metadata.source_description)
      row.source_description = metadata.source_description.slice(0, 1000);
    return row;
  }

  const requirement =
    metadata.client_requirement === "Obowiązkowy"
      ? "REQUIRED"
      : metadata.client_requirement === "Warunkowy"
        ? "CONDITIONAL"
        : metadata.client_requirement === "Informacyjny"
          ? "INFORMATIONAL"
          : "UNKNOWN";
  const signature =
    metadata.signature_requirement === "Nie jest wymagany"
      ? "NOT_REQUIRED"
      : metadata.signature_requirement === "Wymagany podpisany plik"
        ? "REQUIRED_FILE"
        : metadata.signature_requirement === "Dowód w systemie operatora"
          ? "EXTERNAL_OPERATOR"
          : "UNKNOWN";

  return {
    id,
    objectId,
    importKey,
    label: metadata.display_name ?? "Dokument",
    purpose: (metadata.intended_use ?? metadata.purpose ?? "").slice(0, 1000),
    requirement,
    ...(requirement === "CONDITIONAL" && metadata.condition
      ? { condition: metadata.condition.slice(0, 1000) }
      : {}),
    fulfillment_mode: "WITHOUT_OPERATOR_TEMPLATE",
    ...(metadata.delivery_stage
      ? { delivery_stage: metadata.delivery_stage.slice(0, 60) }
      : {}),
    ...(metadata.responsibility === "FUNDPILOT" ||
    metadata.responsibility === "CLIENT" ||
    metadata.responsibility === "SHARED"
      ? { responsibility: metadata.responsibility }
      : requirement === "INFORMATIONAL"
        ? {}
        : { responsibility: "CLIENT" }),
    ...(metadata.required_evidence
      ? { required_evidence: metadata.required_evidence.slice(0, 4000) }
      : {}),
    ...(metadata.source_url ? { source_url: metadata.source_url } : {}),
    ...(metadata.source_description
      ? { source_description: metadata.source_description.slice(0, 1000) }
      : {}),
    signature_requirement:
      requirement === "INFORMATIONAL" && signature === "UNKNOWN"
        ? "NOT_REQUIRED"
        : signature,
    source_file_source_ids: [],
  };
}

function fileNameFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const name = decodeURIComponent(pathname.split("/").filter(Boolean).at(-1) ?? "");
    return name || "document";
  } catch {
    return "document.pdf";
  }
}

function storeEvidence(
  itemKey: string,
  field: string,
  entries: ImportEvidence[],
  sourceByKey: Map<string, ImportedSource>,
): ImportedEvidence[] {
  const storedEntries: ImportedEvidence[] = [];
  for (const entry of entries) {
    if (entry.kind === "source_reference") {
      const source = entry.source ? sourceByKey.get(entry.source) : undefined;
      if (entry.source && !source) throw new Error(`Unknown evidence source: ${entry.source}.`);
      if (source?.url && sourceIdentity(source.url) !== sourceIdentity(entry.provenance.url))
        throw new Error("Evidence source URL disagrees with the source reference.");
      storedEntries.push({
        kind: "source_reference",
        ...(source ? { sourceId: source.id } : {}),
        provenance: {
          ...entry.provenance,
          source_type: source?.type ?? entry.provenance.source_type ?? sourceType(entry.provenance.url),
        },
      });
      continue;
    }
    const source = sourceByKey.get(entry.source);
    if (!source) throw new Error(`Unknown evidence source: ${entry.source}.`);
    const { text } = source.snapshot;
    const positions = supplementaryCharacters(text);
    const textLength = text.length - positions.length;
    if (entry.char_end > textLength) {
      throw new Error(`Evidence range for ${itemKey}.${field} is outside source ${entry.source}.`);
    }
    const actual = text.slice(codeUnitOffset(positions, entry.char_start), codeUnitOffset(positions, entry.char_end));
    if (actual !== entry.raw_value) {
      throw new Error(
        `Evidence mismatch for ${itemKey}.${field}: source text at [${entry.char_start}, ${entry.char_end}) does not equal raw_value.`,
      );
    }
    const provenance = entry.provenance;
    if (provenance && (provenance.quote !== actual ||
        sourceIdentity(provenance.url) !== sourceIdentity(source.url) ||
        (provenance.content_hash !== undefined && provenance.content_hash !== source.snapshot.contentHash) ||
        (provenance.char_start !== undefined &&
          (provenance.char_start !== entry.char_start || provenance.char_end !== entry.char_end)))) {
      throw new Error(`Evidence provenance for ${itemKey}.${field} disagrees with the verified source range.`);
    }
    const matchedPage = source.snapshot.pages?.find((page) =>
      entry.char_start >= page.start && entry.char_end <= page.end,
    )?.page;
    storedEntries.push({
      sourceId: source.id,
      charStart: entry.char_start,
      charEnd: entry.char_end,
      rawValue: entry.raw_value,
      ...(Object.prototype.hasOwnProperty.call(entry, "normalized_value")
        ? { normalizedValue: entry.normalized_value }
        : {}),
      ...(provenance ? { provenance: {
        ...provenance, source_type: source.type,
        ...(matchedPage ? { matched_page: matchedPage } : {}),
      } } : {}),
    });
  }
  return mergeProofs([], storedEntries);
}


function storeTargetEvidence(
  state: LegacyStorageState,
  objectId: string,
  target: { kind: string; id: string },
  targetImportKey: string,
  itemKey: string,
  field: string,
  entries: ImportEvidence[],
  sourceByKey: Map<string, ImportedSource>,
  uuid: () => string,
): void {
  const stored = storeEvidence(itemKey, field, entries, sourceByKey);
  for (const evidence of stored) {
    (state.importTargetEvidence ||= []).push({
      id: uuid(),
      objectId,
      field,
      target,
      targetImportKey,
      ...evidence,
    });
  }
}

function validateTargetEvidenceFields(
  evidence: Record<string, ImportEvidence[]> | undefined,
  allowedFields: Record<string, unknown>,
  presentValues: Record<string, unknown>,
  path: string,
): void {
  if (!evidence) return;
  for (const field of Object.keys(evidence)) {
    if (!Object.prototype.hasOwnProperty.call(allowedFields, field)) {
      throw new Error(`Unknown evidence field ${path}.${field}.`);
    }
    if (!Object.prototype.hasOwnProperty.call(presentValues, field)) {
      throw new Error(
        `Evidence for ${path}.${field} requires a value in the same imported row.`,
      );
    }
  }
}

export function importDocumentIntoState(
  original: LegacyStorageState,
  input: unknown,
  expectedRevision: unknown,
  uuid: () => string,
  now: string,
): LegacyStorageState {
  if (expectedRevision !== original.revision) {
    throw new Error("Data changed in another panel. Review the refreshed values and retry.");
  }

  const document = parseDocument(isAiImport(input) ? prepareAiImport(input) : normalizePortableInput(input));
  const state = JSON.parse(JSON.stringify(original)) as LegacyStorageState;
  const sourceByKey = new Map<string, ImportedSource>();

  for (const source of document.sources) {
    const stored: ImportedSource = {
      id: uuid(),
      importKey: source.key,
      type: source.type,
      ...(source.url ? { url: BurbotCore.coerce(source.url, "url") } : {}),
      snapshot: {
        text: source.snapshot.text,
        ...(source.snapshot.captured_at ? { capturedAt: source.snapshot.captured_at } : {}),
        ...(source.snapshot.content_hash ? { contentHash: source.snapshot.content_hash } : {}),
        ...(source.snapshot.parser_version ? { parserVersion: source.snapshot.parser_version } : {}),
        ...(source.snapshot.pages ? { pages: source.snapshot.pages } : {}),
      },
      importedAt: now,
    };
    sourceByKey.set(source.key, stored);
    (state.importSources ||= []).push(stored);
  }

  const objectIdByKey = new Map<string, string>();
  const importedByKey = new Map<string, LegacyStoredObject>();

  for (const item of document.objects) {
    const schema = BurbotSchema[item.type];
    if (!schema?.primary || !schema.fields) {
      throw new Error(`No schema for object type ${item.type}.`);
    }
    if (!Object.prototype.hasOwnProperty.call(item.data, schema.primary)) {
      throw new Error(`objects.${item.key}.data.${schema.primary} is required.`);
    }
    for (const field of Object.keys(item.data)) {
      if (!Object.prototype.hasOwnProperty.call(schema.fields, field)) {
        throw new Error(`Unknown field ${item.type}.${field}.`);
      }
      if (schema.fields[field]?.system) {
        throw new Error(
          `${item.type}.${field} is managed automatically and must not be imported.`,
        );
      }
    }

    const id = uuid();
    objectIdByKey.set(item.key, id);
    const object: LegacyStoredObject = {
      id,
      type: item.type,
      importKey: item.key,
      ...(item.source_url ? { sourceUrl: item.source_url } : {}),
      values: {},
      createdAt: now,
      updatedAt: now,
    };
    for (const [field, definition] of Object.entries(schema.fields)) {
      if (Object.prototype.hasOwnProperty.call(definition, "default")) {
        object.values[field] = definition.default;
      }
    }
    state.objects.push(object);
    importedByKey.set(item.key, object);
  }

  const serviceIdByProjectAndKey = new Map<string, string>();
  for (const item of document.objects) {
    if (item.type !== "project" || !item.services?.length) continue;
    const object = importedByKey.get(item.key)!;
    for (const service of item.services) {
      const id = uuid();
      (state.serviceCategories ||= []).push({
        id,
        objectId: object.id,
        importKey: service.key,
        label: service.label,
      });
      serviceIdByProjectAndKey.set(`${item.key}\u001f${service.key}`, id);
    }
  }

  for (const item of document.objects) {
    const object = importedByKey.get(item.key)!;
    const schema = BurbotSchema[item.type];

    for (const [field, rawValue] of Object.entries(item.data)) {
      const definition = schema.fields![field];
      let value = rawValue;
      if (definition.type === "reference") {
        if (!isReference(rawValue)) {
          throw new Error(`${item.key}.${field} must use {"$ref":"object-key"}.`);
        }
        const targetId = objectIdByKey.get(rawValue.$ref);
        const target = document.objects.find((candidate) => candidate.key === rawValue.$ref);
        if (!targetId || !target) throw new Error(`Unknown object reference: ${rawValue.$ref}.`);
        if (target.type !== definition.references) {
          throw new Error(`${item.key}.${field} must reference a ${definition.references}.`);
        }
        value = targetId;
      } else if (isReference(rawValue)) {
        throw new Error(`${item.key}.${field} is not a reference field.`);
      }
      object.values[field] = BurbotCore.coerceField(value, definition, state);
    }

    object.label = String(object.values[schema.primary!]);

    if (item.type === "project" || item.type === "recruitment") {
      const explicit = item.operators ?? [];
      const legacyOperatorId =
        typeof object.values.operator_id === "string"
          ? object.values.operator_id
          : undefined;

      const assignments = explicit.length
        ? explicit.map((assignment) => ({
            key: assignment.key,
            operatorRef: assignment.operator.$ref,
            operatorType: assignment.operator_type,
          }))
        : legacyOperatorId
          ? [
              {
                key: `${item.key}:legacy-operator`,
                operatorRef:
                  document.objects.find(
                    (candidate) =>
                      objectIdByKey.get(candidate.key) === legacyOperatorId,
                  )?.key ?? "",
                operatorType: "GLOWNY" as const,
              },
            ]
          : [];

      for (const assignment of assignments) {
        if (!assignment.operatorRef) continue;
        const target = document.objects.find(
          (candidate) => candidate.key === assignment.operatorRef,
        );
        const targetId = objectIdByKey.get(assignment.operatorRef);
        if (!target || !targetId) {
          throw new Error(
            `Unknown operator reference ${assignment.operatorRef} in ${item.key}.operators.`,
          );
        }
        if (target.type !== "operator") {
          throw new Error(
            `${item.key}.operators must reference operator objects.`,
          );
        }
        const exists = (state.operatorAssignments ?? []).some(
          (row) =>
            row.objectId === object.id &&
            row.operatorId === targetId,
        );
        if (exists) continue;
        (state.operatorAssignments ||= []).push({
          id: uuid(),
          objectId: object.id,
          operatorId: targetId,
          importKey: assignment.key,
          operatorType: assignment.operatorType,
        });
      }
    }

    if (item.evidence) {
      for (const [field, entries] of Object.entries(item.evidence)) {
        if (!schema.fields?.[field]) {
          throw new Error(`Unknown evidence field ${item.type}.${field}.`);
        }
        if (!Object.prototype.hasOwnProperty.call(item.data, field)) {
          throw new Error(`Evidence for ${item.key}.${field} requires a value in data.`);
        }
        const storedEntries = storeEvidence(item.key, field, entries, sourceByKey);
        if (storedEntries.length) {
          (object.evidence ||= {})[field] = storedEntries;
          const firstText = storedEntries.find(hasTextEvidence);
          const source = firstText && (state.importSources ?? []).find((entry) => entry.id === firstText.sourceId);
          if (!object.sourceUrl && source?.url) object.sourceUrl = source.url;
        }
      }
    }

    const fileIdByKey = new Map<string, string>();
    const fileLinks: { row: LegacyStoredDocumentRequirement; keys: string[] }[] = [];
    const legacyDocumentFileKeys = new Set(
      (item.documents ?? [])
        .map((row) => row.original_file)
        .filter((key): key is string => typeof key === "string" && !!key),
    );
    const sourceFileIds = (keys: string[], path: string) => [...new Set(keys.map((key) => {
      const id = fileIdByKey.get(key);
      if (!id) throw new Error(`${path}.source_files references unknown physical file ${key}.`);
      return id;
    }))];

    if (item.files?.length) {
      for (const [fileIndex, file] of item.files.entries()) {
        const metadata = file.metadata ?? {};

        if (file.without_template) {
          if (!schema.configuration) {
            throw new Error(
              `objects.${item.key}.files[${fileIndex}] uses without_template but ${item.type} does not support document requirements.`,
            );
          }
          const documentId = uuid();
          const importKey = file.key!;
          const requirement = unifiedRequirementFromMetadata(
            metadata,
            object.id,
            documentId,
            importKey,
          );
          (state.documentRequirements ||= []).push(requirement);
          if (file.source_files) fileLinks.push({ row: requirement, keys: file.source_files });

          validateTargetEvidenceFields(
            file.evidence,
            FILE_METADATA_EVIDENCE_FIELDS,
            metadata,
            `${item.key}.files[${fileIndex}]`,
          );
          const documentEvidenceField = {
            display_name: "label",
            intended_use: "purpose",
            client_requirement: "requirement",
            signature_requirement: "signature_requirement",
            condition: "condition",
            delivery_stage: "delivery_stage",
            responsibility: "responsibility",
            required_evidence: "required_evidence",
            source_url: "source_url",
            source_description: "source_description",
          } as const;
          for (const [field, entries] of Object.entries(file.evidence ?? {})) {
            const targetField =
              documentEvidenceField[
                field as keyof typeof documentEvidenceField
              ];
            if (!targetField) continue;
            storeTargetEvidence(
              state,
              object.id,
              { kind: "document", id: requirement.id },
              requirement.importKey ?? requirement.id,
              item.key,
              targetField,
              entries,
              sourceByKey,
              uuid,
            );
          }
          continue;
        }

        if (!file.source) {
          throw new Error(
            `objects.${item.key}.files[${fileIndex}].source is required for a physical operator file.`,
          );
        }
        const source = sourceByKey.get(file.source);
        if (!source) throw new Error(`Unknown file source: ${file.source}.`);
        if (!isSourceFileType(source.type) || !source.url) {
          throw new Error(
            `objects.${item.key}.files[${fileIndex}].source must reference a supported file source with an HTTP(S) URL.`,
          );
        }
        const pageSource = file.source_page
          ? sourceByKey.get(file.source_page)
          : undefined;
        if (file.source_page && !pageSource) {
          throw new Error(`Unknown file source page: ${file.source_page}.`);
        }
        if (file.source_page && !pageSource?.url) {
          throw new Error(
            `objects.${item.key}.files[${fileIndex}].source_page must reference a source with a URL.`,
          );
        }
        const technicalName = fileNameFromUrl(source.url);
        const resolvedMetadata = {
          ...inferFileMetadataFromName(technicalName),
          ...metadata,
          display_name:
            metadata.display_name ??
            file.name ??
            technicalName,
        };
        // Only conditional documents carry a condition; the other workflow
        // fields remain exclusive to documents without an operator template.
        if (resolvedMetadata.client_requirement !== "Warunkowy") {
          delete resolvedMetadata.condition;
        }
        for (const field of [
          "delivery_stage",
          "responsibility",
          "required_evidence",
          "delivery_method",
          "document_kind",
        ] as const) delete resolvedMetadata[field];
        const physicalEvidence = Object.fromEntries(
          Object.entries(file.evidence ?? {}).filter(([field]) =>
            [
              "url",
              "display_name",
              "purpose",
              "has_fields",
              "intended_use",
              "client_requirement",
              "signature_requirement",
              "condition",
              "source_url",
              "source_description",
            ].includes(field) && (field === "url" || Object.hasOwn(resolvedMetadata, field)),
          ),
        );
        const row: LegacyStoredFileSource = {
          id: uuid(),
          objectId: object.id,
          ...(file.key ? { importKey: file.key } : {}),
          fileType: source.type as SourceFileType,
          url: source.url,
          name: technicalName,
          sourcePageUrl: pageSource?.url ?? object.sourceUrl ?? source.url,
          addedAt: now,
          metadataInferenceVersion: FILE_METADATA_INFERENCE_VERSION,
          sourceImportKey: source.importKey,
          ...(pageSource ? { sourcePageImportKey: pageSource.importKey } : {}),
          ...resolvedMetadata,
        };
        (state.fileSources ||= []).push(row);
        if (file.key) fileIdByKey.set(file.key, row.id);

        validateTargetEvidenceFields(
          physicalEvidence,
          { ...FILE_METADATA_EVIDENCE_FIELDS, url: true },
          { ...resolvedMetadata, url: source.url },
          `${item.key}.files[${fileIndex}]`,
        );
        for (const [field, entries] of Object.entries(physicalEvidence)) {
          storeTargetEvidence(
            state,
            object.id,
            { kind: "file_source", id: row.id },
            row.importKey ?? row.id,
            item.key,
            field,
            entries,
            sourceByKey,
            uuid,
          );
        }

        // Canonical v1 represents a physical operator document only once in
        // files[]. Internally we still keep the richer requirement row so the
        // unified Documents UI can edit it. Legacy imports that explicitly
        // provide documents[].original_file keep their old path and are not
        // promoted twice.
        if (
          schema.configuration &&
          !file.attachment_only &&
          !(file.key && legacyDocumentFileKeys.has(file.key))
        ) {
          const requirement = unifiedRequirementFromMetadata(
            resolvedMetadata,
            object.id,
            uuid(),
            file.key ?? `DOC_FILE_${row.id}`,
            row,
          );
          (state.documentRequirements ||= []).push(requirement);
          if (file.source_files) fileLinks.push({ row: requirement, keys: file.source_files });
        }
      }
    }
    for (const { row, keys } of fileLinks) {
      row.source_file_source_ids = sourceFileIds(keys, `${item.key}.files.${row.importKey}`);
    }


    if (item.geography?.length) {
      if (!schema.geography) {
        throw new Error(`Object type ${item.type} does not support geography.`);
      }
      const conditions = new Set<string>();
      for (const [geographyIndex, geography] of item.geography.entries()) {
        let operatorId: string | undefined;
        if (item.type === "project" || item.type === "recruitment") {
          const assigned = (state.operatorAssignments ?? []).filter(
            (assignment) => assignment.objectId === object.id,
          );

          if (geography.operator) {
            const target = document.objects.find(
              (candidate) => candidate.key === geography.operator?.$ref,
            );
            const targetId = objectIdByKey.get(geography.operator.$ref);
            if (!target || !targetId || target.type !== "operator") {
              throw new Error(
                `${item.key}.geography[${geographyIndex}].operator must reference an imported operator.`,
              );
            }
            if (!assigned.some((assignment) => assignment.operatorId === targetId)) {
              throw new Error(
                `${item.key}.geography[${geographyIndex}] references an operator that is not assigned to the ${item.type}.`,
              );
            }
            operatorId = targetId;
          } else if (assigned.length === 1) {
            operatorId = assigned[0].operatorId;
          } else {
            throw new Error(
              `${item.key}.geography[${geographyIndex}].operator is required when the ${item.type} has ${assigned.length} operators.`,
            );
          }
        }

        const row = {
          id: uuid(),
          objectId: object.id,
          importKey: geography.key,
          ...geographyFields(geography),
          role: geography.role,
          ...(operatorId ? { operatorId } : {}),
        };
        const condition = geographyConditionKey(row);
        if (conditions.has(condition))
          throw new Error(`${item.key}.geography[${geographyIndex}] duplicates another geography condition.`);
        conditions.add(condition);
        (state.geographies ||= []).push(row);

        validateTargetEvidenceFields(
          geography.evidence,
          globalThis.BurbotGeography.fields,
          { [geographyEvidenceField]: geography.name },
          `${item.key}.geography.${geography.key}`,
        );
        for (const [field, entries] of Object.entries(geography.evidence ?? {})) {
          storeTargetEvidence(
            state,
            object.id,
            { kind: "geography", id: row.id },
            geography.key,
            item.key,
            field,
            entries,
            sourceByKey,
            uuid,
          );
        }
      }
    }

    if (item.contacts?.length) {
      if (item.type !== "operator" || !schema.contacts) {
        throw new Error(`Object type ${item.type} does not support operator contacts.`);
      }
      const variantsByKind = new Map<string, number>();
      for (const contact of item.contacts) {
        const variant = (variantsByKind.get(contact.kind) ?? 0) + 1;
        variantsByKind.set(contact.kind, variant);
        const definition = globalThis.BurbotOperatorContacts?.fields?.[contact.kind]?.value;
        if (!definition) {
          throw new Error(`Unknown operator contact kind ${contact.kind}.`);
        }
        const value = BurbotCore.coerceField(contact.value, definition, state);
        if (typeof value !== "string") {
          throw new Error(`Invalid value for operator contact ${contact.kind}.`);
        }
        const row = {
          id: uuid(),
          objectId: object.id,
          importKey: contact.key,
          kind: contact.kind,
          variant_no: variant,
          value,
        };
        (state.operatorContacts ||= []).push(row);

        validateTargetEvidenceFields(
          contact.evidence,
          globalThis.BurbotOperatorContacts.fields[contact.kind],
          { value: contact.value },
          `${item.key}.contacts.${contact.key}`,
        );
        for (const [field, entries] of Object.entries(contact.evidence ?? {})) {
          storeTargetEvidence(
            state,
            object.id,
            { kind: "operator_contact", id: row.id },
            contact.key,
            item.key,
            field,
            entries,
            sourceByKey,
            uuid,
          );
        }
      }
    }

    if (item.documents?.length) {
      if (!schema.configuration) {
        throw new Error(`Object type ${item.type} does not support document requirements.`);
      }
      for (const importedDocument of item.documents) {
        const legacyType = importedDocument.document_type_key;
        const catalogEntry = legacyType
          ? globalThis.BurbotDocuments?.catalog?.find(
              (entry: { key: string }) => entry.key === legacyType,
            )
          : undefined;
        if (legacyType && !catalogEntry) {
          throw new Error(
            `Unknown document type ${legacyType} in ${item.key}.`,
          );
        }

        const rowId = uuid();
        const row: Record<string, unknown> = legacyType
          ? {
              id: rowId,
              objectId: object.id,
              importKey: importedDocument.key,
              document_type_key: legacyType,
            }
          : {
              id: rowId,
              objectId: object.id,
              importKey: importedDocument.key,
              label: importedDocument.data.label,
              purpose: Object.prototype.hasOwnProperty.call(
                importedDocument.data,
                "purpose",
              )
                ? importedDocument.data.purpose
                : "",
              requirement: Object.prototype.hasOwnProperty.call(
                importedDocument.data,
                "requirement",
              )
                ? importedDocument.data.requirement
                : "UNKNOWN",
              fulfillment_mode: Object.prototype.hasOwnProperty.call(
                importedDocument.data,
                "fulfillment_mode",
              )
                ? importedDocument.data.fulfillment_mode
                : "WITHOUT_OPERATOR_TEMPLATE",
              signature_requirement: Object.prototype.hasOwnProperty.call(
                importedDocument.data,
                "signature_requirement",
              )
                ? importedDocument.data.signature_requirement
                : "UNKNOWN",
              source_file_source_ids: [],
            };

        for (const [field, rawValue] of Object.entries(importedDocument.data)) {
          const definition = globalThis.BurbotDocuments?.fields?.[field];
          if (!definition) {
            throw new Error(
              `Unknown document field ${field} in ${item.key}.${importedDocument.key}.`,
            );
          }
          row[field] = BurbotCore.coerceField(rawValue, definition, state);
        }

        const originalFileId =
          importedDocument.original_file === null ||
          importedDocument.original_file === undefined
            ? undefined
            : fileIdByKey.get(importedDocument.original_file);
        if (
          importedDocument.original_file &&
          !originalFileId
        ) {
          throw new Error(
            `${item.key}.documents.${importedDocument.key}.original_file could not be resolved.`,
          );
        }
        if (originalFileId) row.original_file_source_id = originalFileId;

        row.source_file_source_ids = sourceFileIds(importedDocument.source_files ?? [], `${item.key}.documents.${importedDocument.key}`);

        if (!legacyType) {
          if (
            row.fulfillment_mode !== "OPERATOR_TEMPLATE" &&
            row.requirement === "CONDITIONAL" &&
            (typeof row.condition !== "string" || !row.condition.trim())
          ) {
            throw new Error(
              `${item.key}.documents.${importedDocument.key} is CONDITIONAL but data.condition is empty.`,
            );
          }
          // An explicit original_file always means an operator-supplied
          // template, even when the document is informational. No-template
          // documents do not have an original_file.
          if (originalFileId) row.fulfillment_mode = "OPERATOR_TEMPLATE";
          if (row.fulfillment_mode === "OPERATOR_TEMPLATE") {
            delete row.delivery_stage;
            delete row.responsibility;
            delete row.required_evidence;
          }
          if (
            row.fulfillment_mode === "OPERATOR_TEMPLATE" &&
            !row.original_file_source_id
          ) {
            throw new Error(
              `${item.key}.documents.${importedDocument.key} uses OPERATOR_TEMPLATE but has no original_file.`,
            );
          }
          if (
            row.fulfillment_mode !== "OPERATOR_TEMPLATE" &&
            row.original_file_source_id
          ) {
            throw new Error(
              `${item.key}.documents.${importedDocument.key} has original_file but is not OPERATOR_TEMPLATE.`,
            );
          }
        }

        (state.documentRequirements ||= []).push(
          row as unknown as NonNullable<
            LegacyStorageState["documentRequirements"]
          >[number],
        );

        validateTargetEvidenceFields(
          importedDocument.evidence,
          globalThis.BurbotDocuments.fields,
          importedDocument.data,
          `${item.key}.documents.${importedDocument.key}`,
        );
        for (const [field, entries] of Object.entries(
          importedDocument.evidence ?? {},
        )) {
          storeTargetEvidence(
            state,
            object.id,
            { kind: "document", id: rowId },
            importedDocument.key,
            item.key,
            field,
            entries,
            sourceByKey,
            uuid,
          );
        }
      }
    }

    if (item.financing?.length) {
      if (!schema.configuration) {
        throw new Error(`Object type ${item.type} does not support financing configuration.`);
      }
      const variantsPerSize = new Map<string, number>();
      for (const variant of item.financing) {
        const row: Record<string, unknown> = {
          id: uuid(),
          objectId: object.id,
          importKey: variant.key,
          company_size: variant.company_size,
          variant_no: (variantsPerSize.get(variant.company_size) ?? 0) + 1,
          own_contribution_form: "UNSPECIFIED",
        };
        if (variant.service) {
          let projectKey = item.key;
          if (item.type === "recruitment") {
            const projectRef = item.data.project_id;
            if (!isReference(projectRef)) {
              throw new Error(
                `${item.key}.financing.${variant.key}.service requires recruitment.data.project_id.`,
              );
            }
            projectKey = projectRef.$ref;
          }
          const serviceId = serviceIdByProjectAndKey.get(
            `${projectKey}\u001f${variant.service}`,
          );
          if (!serviceId) {
            throw new Error(
              `${item.key}.financing.${variant.key}.service references unknown project service ${variant.service}.`,
            );
          }
          row.service_category_id = serviceId;
        }
        variantsPerSize.set(variant.company_size, Number(row.variant_no));

        for (const [field, rawValue] of Object.entries(variant.data)) {
          const definition = BurbotFunding.fields[field];
          if (!definition) {
            throw new Error(
              `Unknown financing field ${field} in ${item.key}.${variant.key}.`,
            );
          }
          row[field] = BurbotCore.coerceField(rawValue, definition, state);
        }
        (state.financingRules ||= []).push(row);

        validateTargetEvidenceFields(
          variant.evidence,
          BurbotFunding.fields,
          variant.data,
          `${item.key}.financing.${variant.key}`,
        );
        for (const [field, entries] of Object.entries(variant.evidence ?? {})) {
          storeTargetEvidence(
            state,
            object.id,
            { kind: "funding", id: String(row.id) },
            variant.key,
            item.key,
            field,
            entries,
            sourceByKey,
            uuid,
          );
        }
      }
    }
  }

  for (const object of importedByKey.values()) {
    for (const [field, proofs] of Object.entries(object.evidence ?? {})) {
      const target = evidenceTargetValue(state, object, field);
      for (const proof of proofs)
        if (proof.provenance) proof.provenance.value_status = evidenceValueStatus(proof, target, state);
    }
  }
  const objectById = new Map([...importedByKey.values()].map((object) => [object.id, object]));
  for (const proof of state.importTargetEvidence ?? []) {
    const object = objectById.get(proof.objectId);
    if (object && proof.provenance)
      proof.provenance.value_status = evidenceValueStatus(proof,
        evidenceTargetValue(state, object, proof.field, proof.target), state);
  }
  state.revision++;
  return state;
}
