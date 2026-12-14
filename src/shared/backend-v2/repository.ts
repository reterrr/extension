/** Opt-in read-only adapter for backend-first workspaces. No SQLite business reads. */
import { readSyncSettings } from "../backend-sync/client";
import type {
  Registry,
  ResolvedBusinessObject,
  ServerId,
  SyncSettings,
} from "../backend-sync/types";

export const backendFirstV2StorageKey = "burbotBackendFirstV2";

export interface BackendFirstV2Config {
  enabled: true;
  /** A NEW server-provisioned workspace, never the legacy SQLite workspace. */
  workspaceUuid: string;
}

export interface ObjectQuery {
  entity?: string;
  search?: string;
  limit?: number;
  cursor?: ServerId;
  signal?: AbortSignal;
}

export interface ObjectPage {
  workspaceUuid: string;
  schemaRevisionId: ServerId;
  items: ResolvedBusinessObject[];
  nextCursor: ServerId | null;
}

export interface BackendRepository {
  getSchema(signal?: AbortSignal): Promise<Registry>;
  listObjects(query?: ObjectQuery): Promise<ObjectPage>;
  getObject(objectId: ServerId, signal?: AbortSignal): Promise<ResolvedBusinessObject>;
}

/** Does not use legacy /backend-sync/continuous, SQLite state or its outbox. */
export class HttpBackendRepository implements BackendRepository {
  private readonly origin: string;

  constructor(
    private readonly connection: Pick<SyncSettings, "origin" | "token">,
    private readonly workspaceUuid: string,
    private readonly http: typeof fetch = fetch,
  ) {
    const url = new URL(connection.origin);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      (url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/"
    ) {
      throw new Error("Invalid backend origin.");
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(workspaceUuid)) {
      throw new Error("Invalid v2 workspace UUID.");
    }
    this.origin = url.origin;
  }

  private async request<T>(path: string, signal?: AbortSignal): Promise<T> {
    const response = await this.http(this.origin + "/api/v1/extension-sync" + path, {
      method: "GET",
      headers: { Authorization: "Bearer " + this.connection.token },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
    if (!response.ok) throw new Error("Backend read failed (HTTP " + response.status + ").");
    return (await response.json()) as T;
  }

  private checkWorkspace(value: { workspaceUuid: string }): void {
    if (value.workspaceUuid !== this.workspaceUuid) {
      throw new Error("Backend v2 workspace mismatch. Refusing to read legacy workspace.");
    }
  }

  async getSchema(signal?: AbortSignal): Promise<Registry> {
    const schema = await this.request<Registry>("/schema", signal);
    this.checkWorkspace(schema);
    return schema;
  }

  async listObjects(query: ObjectQuery = {}): Promise<ObjectPage> {
    const params = new URLSearchParams();
    if (query.entity) params.set("entity", query.entity);
    if (query.search) params.set("search", query.search);
    if (query.limit != null) params.set("limit", String(query.limit));
    if (query.cursor) params.set("cursor", query.cursor);
    const suffix = params.toString();
    const page = await this.request<ObjectPage>(
      "/objects" + (suffix ? "?" + suffix : ""), query.signal,
    );
    this.checkWorkspace(page);
    return page;
  }

  async getObject(objectId: ServerId, signal?: AbortSignal): Promise<ResolvedBusinessObject> {
    if (!/^[1-9][0-9]*$/.test(objectId)) throw new Error("Invalid canonical object ID.");
    const object = await this.request<ResolvedBusinessObject>(
      "/objects/" + encodeURIComponent(objectId), signal,
    );
    if (!object || object.businessObjectId !== objectId) {
      throw new Error("Backend returned an unexpected canonical object.");
    }
    return object;
  }
}

/**
 * Explicit v2 opt-in. The legacy UI never calls this function by default.
 * A separate SQLite service/profile must be configured before enabling v2.
 */
export async function connectBackendFirstV2(): Promise<BackendRepository | null> {
  const stored = await browser.storage.local.get(backendFirstV2StorageKey);
  const config = stored[backendFirstV2StorageKey] as Partial<BackendFirstV2Config> | undefined;
  if (config?.enabled !== true || !config.workspaceUuid) return null;
  const settings = await readSyncSettings();
  if (!settings) return null;
  const repository = new HttpBackendRepository(settings, config.workspaceUuid);
  await repository.getSchema();
  return repository;
}
