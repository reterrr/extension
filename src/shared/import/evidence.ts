import type { LegacyStorageState } from "../types/legacy-storage";
import { staleEvidence } from "./evidenceTargets";

export function discardStaleImportedEvidence(
  next: LegacyStorageState,
  previous: LegacyStorageState,
  message: Record<string, unknown>,
): void {
  if (typeof message.objectId === "string")
    staleEvidence(previous, next, message.objectId);
}
