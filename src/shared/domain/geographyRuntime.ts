import {
  geographyEvidenceField,
  geographyRoles,
  geographyTypes,
} from "./geography.js";
import {
  confirmGeographyName,
  findGeography,
  geographyCatalog,
  resolveGeography,
} from "./geographyCatalog.js";

export type { GeographyCatalogEntry } from "../types/geography";
export { geographyCatalog };

export const geographyRuntime = Object.freeze({
  types: geographyTypes,
  roles: geographyRoles,
  fields: Object.freeze({
    [geographyEvidenceField]: Object.freeze({
      label: "Geografia",
      type: "geography",
      group: "Geografia",
    }),
  }),
  catalog: geographyCatalog,
  find: findGeography,
  resolve: resolveGeography,
  confirm: confirmGeographyName,
});

globalThis.BurbotGeography = geographyRuntime;
