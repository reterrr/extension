/** @typedef {import("../types/geography").GeographyIdentity} GeographyIdentity */

export const geographyTypes = Object.freeze({
  POLSKA: "Polska",
  WOJEWODZTWO: "Województwo",
  PODREGION: "Podregion",
  POWIAT: "Powiat",
  GMINA: "Gmina",
  MIASTO_NA_PRAWACH_POWIATU: "Miasto na prawach powiatu",
});

export const geographyRoles = Object.freeze({
  OBEJMUJE: "Obejmuje",
  WYKLUCZA: "Wyklucza",
});

// Selector and evidence field keys have their own durable identity.
export const geographyEvidenceField = "value";

/** @param {{ type: string, terytCode?: string | null, nutsCode?: string | null }} row */
export function geographyKey(row) {
  return `${row.type}:${row.terytCode ?? row.nutsCode ?? ""}`;
}

/** @param {GeographyIdentity} row @returns {GeographyIdentity} */
export function geographyFields(row) {
  if (row.type === "PODREGION") {
    return {
      type: row.type,
      name: row.name,
      terytCode: null,
      nutsCode: row.nutsCode,
    };
  }
  return { type: row.type, name: row.name, terytCode: row.terytCode };
}

/** @param {{ objectId: string, operatorId?: string | null, role: string, type: string, terytCode?: string | null, nutsCode?: string | null }} row */
export function geographyConditionKey(row) {
  return JSON.stringify([
    row.objectId,
    row.operatorId ?? "",
    row.role,
    geographyKey(row),
  ]);
}

export function normalizeGeographySearch(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll("ł", "l")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
