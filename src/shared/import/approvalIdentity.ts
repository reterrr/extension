import type { LegacyStoredObject } from "../types/legacy-storage";

export function naturalImportIdentity(
  object: LegacyStoredObject,
): string | undefined {
  if (object.type === "project") {
    const number = String(object.values.number ?? "")
      .normalize("NFKC")
      .trim()
      .toLocaleLowerCase("pl-PL");
    return number ? `Numer projektu ${number}` : undefined;
  }
  if (object.type === "operator") {
    const nip = String(object.values.nip ?? "").replace(/\D/g, "");
    return nip ? `NIP ${nip}` : undefined;
  }
  return undefined;
}

export function importIdentityIndex(objects: LegacyStoredObject[]) {
  const stable = new Map<string, Set<LegacyStoredObject>>();
  const natural = new Map<string, Set<LegacyStoredObject>>();
  const add = (
    index: typeof stable,
    key: string,
    object: LegacyStoredObject,
  ) => {
    let matches = index.get(key);
    if (!matches) index.set(key, (matches = new Set()));
    matches.add(object);
  };
  for (const object of objects) {
    add(stable, object.id, object);
    if (object.importKey) add(stable, object.importKey, object);
    const identity = naturalImportIdentity(object);
    if (identity) add(natural, identity, object);
  }
  return (
    object: LegacyStoredObject,
  ): { target?: LegacyStoredObject; issue?: string } => {
    const byKey = object.importKey
      ? [...(stable.get(object.importKey) ?? [])]
      : [];
    const identity = naturalImportIdentity(object);
    const byIdentity = identity ? [...(natural.get(identity) ?? [])] : [];
    if (
      byKey.length > 1 ||
      byKey.some((candidate) => candidate.type !== object.type)
    ) {
      return {
        issue: `Klucz ${object.importKey} w View ma niejednoznaczne dopasowanie lub wskazuje inny typ obiektu.`,
      };
    }
    const target = byKey[0] ?? byIdentity[0];
    if (
      byIdentity.length > 1 ||
      (target && byIdentity.some((candidate) => candidate.id !== target.id))
    ) {
      return {
        issue: `${identity} wskazuje kilka obiektów w View lub inny obiekt niż klucz importu.`,
      };
    }
    return { target };
  };
}
