import data from "../data/geography-catalog.json" with { type: "json" };
import {
  geographyFields,
  geographyKey,
  geographyTypes,
  normalizeGeographySearch,
} from "./geography.js";

/** @typedef {import("../types/geography").GeographyIdentity} GeographyIdentity */
/** @typedef {import("../types/geography").GeographyType} GeographyType */
/** @typedef {import("../types/geography").GeographyCatalogEntry} GeographyCatalogEntry */

/** @type {Readonly<Partial<Record<GeographyType, RegExp>>>} */
const tercPatterns = Object.freeze({
  WOJEWODZTWO: /^[0-9]{2}$/,
  POWIAT: /^[0-9]{4}$/,
  MIASTO_NA_PRAWACH_POWIATU: /^[0-9]{4}$/,
  GMINA: /^[0-9]{6}[123]$/,
});
const nutsPattern = /^PL[A-Z0-9]{3}$/;
const municipalityKinds = Object.freeze({
  1: "gmina miejska",
  2: "gmina wiejska",
  3: "gmina miejsko-wiejska",
});
const voivodeships = new Map(data.units.WOJEWODZTWO);
const counties = new Map(
  ["POWIAT", "MIASTO_NA_PRAWACH_POWIATU"].flatMap((type) =>
    data.units[type].map(([code, name]) => [code, { name, type }]),
  ),
);

export const geographyCatalogSources = data.sources;

/** @type {readonly GeographyCatalogEntry[]} */
export const geographyCatalog = Object.freeze([
  Object.freeze({
    type: "POLSKA",
    name: "Polska",
    label: "Polska",
    terytCode: null,
    search: "polska kraj",
  }),
  ...Object.entries(data.units).flatMap(([type, units]) =>
    units.map(([code, name, nutsRegion, nutsVoivodeship]) => {
      const isNuts = type === "PODREGION";
      const voivodeshipCode = isNuts ? nutsVoivodeship : code.slice(0, 2);
      const voivodeship = voivodeships.get(voivodeshipCode);
      const countyCode =
        !isNuts && code.length >= 4 ? code.slice(0, 4) : undefined;
      const county = counties.get(countyCode);
      const municipalityKind =
        type === "GMINA" ? municipalityKinds[code.at(-1)] : undefined;
      const parentCounty =
        county?.type === "POWIAT" ? `powiat ${county.name}` : county?.name;
      const context = [
        municipalityKind,
        type === "GMINA" ? parentCounty : null,
        isNuts &&
        normalizeGeographySearch(nutsRegion) !==
          normalizeGeographySearch(voivodeship)
          ? nutsRegion
          : null,
        type !== "WOJEWODZTWO" ? voivodeship : null,
      ]
        .filter(Boolean)
        .join(" · ");
      return Object.freeze({
        type,
        name,
        terytCode: isNuts ? null : code,
        ...(isNuts ? { nutsCode: code, nutsRegion } : {}),
        label: name,
        context,
        voivodeshipCode,
        voivodeship,
        countyCode,
        county: county?.name,
        countyType: county?.type,
        municipalityKind,
        search: normalizeGeographySearch(
          [
            name,
            code,
            geographyTypes[type],
            context,
            parentCounty,
            voivodeship,
            countyCode,
            voivodeshipCode,
          ]
            .filter(Boolean)
            .join(" "),
        ),
      });
    }),
  ),
]);

const entriesByKey = new Map(
  geographyCatalog.map((entry) => [geographyKey(entry), entry]),
);
const entriesByType = new Map(
  Object.keys(geographyTypes).map((type) => [
    type,
    geographyCatalog.filter((entry) => entry.type === type),
  ]),
);

export function findGeography(row) {
  return entriesByKey.get(geographyKey(row));
}

export class GeographyResolutionError extends Error {
  constructor(reason, message, candidates = []) {
    super(message);
    this.reason = reason;
    this.candidates = candidates.map(geographyFields);
  }
}

function requireType(type) {
  if (!entriesByType.has(type))
    throw new GeographyResolutionError(
      "invalid-type",
      `Unsupported geography type ${String(type)}.`,
    );
}

function lookupCode(type, code, pattern, system) {
  if (code === undefined || code === null || code === "")
    throw new GeographyResolutionError(
      "missing-code",
      `${type} requires a ${system} code.`,
    );
  if (typeof code !== "string" || !pattern.test(code))
    throw new GeographyResolutionError(
      "invalid-code",
      `Invalid ${system} code ${JSON.stringify(code)} for ${type}.`,
    );
  const entry = entriesByKey.get(`${type}:${code}`);
  if (!entry)
    throw new GeographyResolutionError(
      "invalid-code",
      `Unknown ${system} code ${code} for ${type}.`,
    );
  return entry;
}

function uniqueName(type, text, candidates) {
  if (candidates.length === 1) return candidates[0];
  throw new GeographyResolutionError(
    candidates.length ? "ambiguous" : "unknown-identity",
    candidates.length
      ? `Ambiguous geography ${JSON.stringify(text)} for ${type}.`
      : `Unknown geography ${JSON.stringify(text)} for ${type}.`,
    candidates,
  );
}

// These prefixes are presentation labels in source text and legacy spreadsheets.
function localityText(value, type) {
  const text = normalizeGeographySearch(value);
  const prefixes = {
    WOJEWODZTWO: /^(wojewodztwo|woj) /,
    POWIAT: /^powiat /,
    GMINA: /^(gmina(?: miejsko wiejska| miejska| wiejska)?|m st|miasto|m) /,
    MIASTO_NA_PRAWACH_POWIATU: /^(miasto na prawach powiatu|m st|miasto|m) /,
    PODREGION: /^podregion /,
  };
  return text.replace(prefixes[type] ?? /^$/, "");
}

function qualifiers(entry) {
  return [
    entry.voivodeship,
    entry.county,
    entry.municipalityKind,
    entry.municipalityKind?.replace(/^gmina /, ""),
    entry.nutsRegion,
    entry.terytCode,
    entry.nutsCode,
  ]
    .filter(Boolean)
    .map(normalizeGeographySearch);
}

function nameCandidates(type, text) {
  const parts = text
    .split(/[,;·()]/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return [];
  const [name, ...context] = parts;
  const normalizedName = normalizeGeographySearch(name);
  const kind =
    /^(gmina (?:miejsko wiejska|miejska|wiejska))\b/.exec(
      normalizedName,
    )?.[1] ??
    (type === "GMINA" && /^(m st|miasto|m) /.test(normalizedName)
      ? "gmina miejska"
      : undefined);
  return entriesByType.get(type).filter((entry) => {
    if (
      normalizedName !== normalizeGeographySearch(entry.name) &&
      localityText(name, type) !== normalizeGeographySearch(entry.name)
    )
      return false;
    const labels = qualifiers(entry);
    return (
      (!kind || labels.includes(kind)) &&
      context.every((part) => {
        const qualifier = normalizeGeographySearch(part).replace(
          /^(wojewodztwo|woj|powiat|teryt|nuts) /,
          "",
        );
        return labels.includes(qualifier);
      })
    );
  });
}

/** Translate old portable and SQLite identities without guessing among names. */
export function resolveLegacyGeography(type, value) {
  requireType(type);
  if (typeof value !== "string" || !value.trim())
    throw new GeographyResolutionError(
      "missing-code",
      `Missing legacy geography value for ${type}.`,
    );
  const text = value.trim();
  if (/^[0-9]+$/.test(text) && tercPatterns[type])
    return lookupCode(type, text, tercPatterns[type], "TERC");
  if (type === "PODREGION" && nutsPattern.test(text))
    return lookupCode(type, text, nutsPattern, "NUTS 3");
  if (text.includes("|")) {
    const parts = text.split("|");
    const segment =
      type === "POWIAT"
        ? "powiat"
        : type === "MIASTO_NA_PRAWACH_POWIATU"
          ? "miasto"
          : null;
    const candidates =
      parts.length === 3 && segment && parts[1] === segment
        ? nameCandidates(type, `${parts[2]}, ${parts[0]}`)
        : [];
    return uniqueName(type, text, candidates);
  }
  return uniqueName(type, text, nameCandidates(type, text));
}

/** @param {Record<string, unknown> | GeographyIdentity} row @returns {GeographyIdentity} */
export function resolveGeography(row) {
  const { type, name, terytCode, nutsCode } = row;
  requireType(type);
  const pattern = tercPatterns[type];
  let entry;
  if (type === "PODREGION" || type === "POLSKA") {
    if (terytCode !== null)
      throw new GeographyResolutionError(
        "invalid-code",
        `${type} requires terytCode: null.`,
      );
    entry =
      type === "PODREGION"
        ? lookupCode(type, nutsCode, nutsPattern, "NUTS 3")
        : entriesByKey.get("POLSKA:");
  } else {
    entry = lookupCode(type, terytCode, pattern, "TERC");
  }
  if (type !== "PODREGION" && nutsCode != null)
    throw new GeographyResolutionError(
      "invalid-code",
      `${type} does not take a NUTS code.`,
    );
  if (
    typeof name !== "string" ||
    name.trim().normalize("NFC").toLowerCase() !== entry.name.toLowerCase()
  ) {
    throw new GeographyResolutionError(
      "invalid-name",
      `Expected official geography name ${JSON.stringify(entry.name)} for ${geographyKey(entry)}.`,
      [entry],
    );
  }
  return geographyFields(entry);
}

/** @param {Record<string, unknown>} row @returns {GeographyIdentity} */
export function convertGeographyInput(row) {
  if (!Object.hasOwn(row, "value")) return resolveGeography(row);
  if (["name", "terytCode", "nutsCode"].some((key) => Object.hasOwn(row, key)))
    throw new GeographyResolutionError(
      "invalid-code",
      "Geography mixes legacy and canonical fields.",
    );
  return geographyFields(resolveLegacyGeography(row.type, row.value));
}

/** Resolve captured text against the selected condition's type and administrative context. */
export function confirmGeographyName(row, value) {
  const text = String(value ?? "").trim();
  const candidates =
    text.includes("|") || /^[0-9]+$/.test(text) || nutsPattern.test(text)
      ? [resolveLegacyGeography(row.type, text)]
      : nameCandidates(row.type, text);
  if (candidates.some((entry) => geographyKey(entry) === geographyKey(row)))
    return row.name;
  throw new GeographyResolutionError(
    "unknown-identity",
    `The source text does not identify ${row.name} (${row.terytCode ?? row.nutsCode ?? row.type}).`,
    candidates,
  );
}

/** Convert old JSON snapshots at their compatibility boundary. */
export function convertStoredGeographies(state) {
  if (!state.geographies?.some((row) => Object.hasOwn(row, "value")))
    return state;
  return {
    ...state,
    geographies: state.geographies.map((row) => {
      if (!Object.hasOwn(row, "value")) return row;
      const identity = convertGeographyInput(row);
      const { value, ...stored } = row;
      return { ...stored, ...identity };
    }),
  };
}
