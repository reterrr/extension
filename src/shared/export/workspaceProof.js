import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// Match the committed business graph, including the internal identities that
// distinguish workspaces with the same Portable import keys.
export function workspaceProof(state) {
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) return undefined;
  const graph = [(state.objects ?? []).map(({ id, type, importKey, values }) => ({ id, type, importKey, values })),
    state.operatorAssignments ?? [], state.operatorContacts ?? [], state.geographies ?? [],
    state.serviceCategories ?? []];
  const canonical = JSON.stringify(graph, (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);
  return { revision: state.revision, fingerprint: bytesToHex(sha256(new TextEncoder().encode(canonical))) };
}
