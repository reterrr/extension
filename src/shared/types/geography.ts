export type TercGeographyType =
  "WOJEWODZTWO" | "POWIAT" | "GMINA" | "MIASTO_NA_PRAWACH_POWIATU";

export type GeographyType = TercGeographyType | "POLSKA" | "PODREGION";
export type GeographyRole = "OBEJMUJE" | "WYKLUCZA";

export type GeographyIdentity = { name: string } & (
  | { type: TercGeographyType; terytCode: string; nutsCode?: never }
  | { type: "POLSKA"; terytCode: null; nutsCode?: never }
  | { type: "PODREGION"; terytCode: null; nutsCode: string }
);

export type GeographyCatalogEntry = GeographyIdentity & {
  label: string;
  context?: string;
  search: string;
  voivodeship?: string;
  county?: string;
  countyType?: "POWIAT" | "MIASTO_NA_PRAWACH_POWIATU";
  voivodeshipCode?: string;
  countyCode?: string;
  municipalityKind?: string;
  nutsRegion?: string;
};
