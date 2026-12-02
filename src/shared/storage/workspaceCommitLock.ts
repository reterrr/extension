/** Coordinate the durable draft update with an explicit SQLite Commit. */
export async function withWorkspaceCommitLock<T>(
  work: () => Promise<T>,
): Promise<T> {
  const locks = globalThis.navigator?.locks;
  return locks ? await locks.request("burbot-workspace-commit", work) : work();
}
