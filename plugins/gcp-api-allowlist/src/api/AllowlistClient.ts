import { createApiRef } from '@backstage/core-plugin-api';
import {
  ApiErrorBody,
  ApproveException,
  AuditFilter,
  CatalogResponse,
  CatalogSyncResponse,
  JournalResponse,
  approveExceptionSchema,
  ExceptionDecisionResponse,
  ExceptionQueueResponse,
  MeResponse,
  RejectException,
  rejectExceptionSchema,
  ChangeBatchRequest,
  ChangePreviewResponse,
  changeBatchRequestSchema,
  ChangeSubmitResponse,
  ExceptionRequest,
  exceptionRequestSchema,
  ExceptionSubmitResponse,
  GCP_API_ALLOWLIST_PLUGIN_ID,
  HistoryResponse,
  ProjectApisResponse,
  ProjectsResponse,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';

/**
 * Client of the REST v1 API of the backend (`/api/gcp-api-allowlist/v1`, spec §6.2).
 *
 * @public
 */
export interface GcpApiAllowlistApi {
  listProjects(): Promise<ProjectsResponse>;
  getProjectApis(projectId: string): Promise<ProjectApisResponse>;
  /** What sending this batch would decide now; nothing is written. */
  previewChanges(
    projectId: string,
    batch: ChangeBatchRequest,
  ): Promise<ChangePreviewResponse>;
  submitChanges(
    projectId: string,
    batch: ChangeBatchRequest,
  ): Promise<ChangeSubmitResponse>;
  requestException(
    projectId: string,
    request: ExceptionRequest,
  ): Promise<ExceptionSubmitResponse>;
  getHistory(projectId: string): Promise<HistoryResponse>;
  /** What the user may do beyond their projects. */
  getMe(): Promise<MeResponse>;
  getCatalog(): Promise<CatalogResponse>;
  /** Reads the catalog source now. */
  syncCatalog(): Promise<CatalogSyncResponse>;
  listAudit(filter: AuditFilter & { page: number }): Promise<JournalResponse>;
  /** The address of the CSV export of every entry that matches. */
  auditCsvUrl(filter: AuditFilter): Promise<string>;
  listExceptions(query: {
    status: 'pending' | 'decided';
    project?: string;
    page: number;
  }): Promise<ExceptionQueueResponse>;
  approveException(
    id: string,
    body: ApproveException,
  ): Promise<ExceptionDecisionResponse>;
  rejectException(
    id: string,
    body: RejectException,
  ): Promise<ExceptionDecisionResponse>;
}

/**
 * API reference of the allowlist client, usable from the new frontend system and from the legacy one.
 *
 * @public
 */
export const gcpApiAllowlistApiRef = createApiRef<GcpApiAllowlistApi>({
  id: 'plugin.gcp-api-allowlist.api',
});

/**
 * An error answered by the backend (`{ error: { code, message, details? } }`, SUITE §5), or `UNAVAILABLE` when
 * the answer is not one (backend not installed, proxy error).
 *
 * @public
 */
export class AllowlistApiError extends Error {
  readonly name = 'AllowlistApiError';
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** @public */
export interface AllowlistClientDeps {
  discoveryApi: { getBaseUrl(pluginId: string): Promise<string> };
  fetchApi: { fetch: typeof fetch };
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/**
 * REST client through Backstage discovery and the authenticated fetch. Request bodies are validated with the
 * contract's Zod schemas before they leave the browser; the backend validates them again.
 *
 * @public
 */
export class GcpApiAllowlistClient implements GcpApiAllowlistApi {
  constructor(private readonly deps: AllowlistClientDeps) {}

  listProjects(): Promise<ProjectsResponse> {
    return this.call('/projects');
  }

  getProjectApis(projectId: string): Promise<ProjectApisResponse> {
    return this.call(`/projects/${encodeURIComponent(projectId)}/apis`);
  }

  previewChanges(
    projectId: string,
    batch: ChangeBatchRequest,
  ): Promise<ChangePreviewResponse> {
    const body = changeBatchRequestSchema.safeParse(batch);
    if (!body.success) return invalid();
    return this.call(
      `/projects/${encodeURIComponent(projectId)}/changes/preview`,
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body.data),
      },
    );
  }

  submitChanges(
    projectId: string,
    batch: ChangeBatchRequest,
  ): Promise<ChangeSubmitResponse> {
    const body = changeBatchRequestSchema.safeParse(batch);
    if (!body.success) return invalid();
    return this.call(`/projects/${encodeURIComponent(projectId)}/changes`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body.data),
    });
  }

  requestException(
    projectId: string,
    request: ExceptionRequest,
  ): Promise<ExceptionSubmitResponse> {
    const body = exceptionRequestSchema.safeParse(request);
    if (!body.success) return invalid();
    return this.call(`/projects/${encodeURIComponent(projectId)}/exceptions`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body.data),
    });
  }

  getHistory(projectId: string): Promise<HistoryResponse> {
    return this.call(`/projects/${encodeURIComponent(projectId)}/history`);
  }

  getMe(): Promise<MeResponse> {
    return this.call('/me');
  }

  listExceptions(query: {
    status: 'pending' | 'decided';
    project?: string;
    page: number;
  }): Promise<ExceptionQueueResponse> {
    const params = new URLSearchParams({
      status: query.status,
      page: String(query.page),
      ...(query.project ? { project: query.project } : {}),
    });
    return this.call(`/super/exceptions?${params}`);
  }

  approveException(
    id: string,
    body: ApproveException,
  ): Promise<ExceptionDecisionResponse> {
    return this.decide(id, 'approve', approveExceptionSchema.safeParse(body));
  }

  rejectException(
    id: string,
    body: RejectException,
  ): Promise<ExceptionDecisionResponse> {
    return this.decide(id, 'reject', rejectExceptionSchema.safeParse(body));
  }

  getCatalog(): Promise<CatalogResponse> {
    return this.call('/catalog');
  }

  syncCatalog(): Promise<CatalogSyncResponse> {
    return this.call('/super/catalog/sync', { method: 'POST' });
  }

  listAudit(filter: AuditFilter & { page: number }): Promise<JournalResponse> {
    return this.call(`/super/audit?${search(filter)}`);
  }

  async auditCsvUrl(filter: AuditFilter): Promise<string> {
    const base = await this.deps.discoveryApi.getBaseUrl(
      GCP_API_ALLOWLIST_PLUGIN_ID,
    );
    return `${base}/v1/super/audit.csv?${search(filter)}`;
  }

  private decide(
    id: string,
    decision: 'approve' | 'reject',
    body: { success: boolean; data?: unknown },
  ): Promise<ExceptionDecisionResponse> {
    if (!body.success) return invalid();
    return this.call(
      `/super/exceptions/${encodeURIComponent(id)}/${decision}`,
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body.data),
      },
    );
  }

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const base = await this.deps.discoveryApi.getBaseUrl(
      GCP_API_ALLOWLIST_PLUGIN_ID,
    );
    const res = await this.deps.fetchApi.fetch(`${base}/v1${path}`, init);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    if (res.ok) return body as T;
    const error = (body as Partial<ApiErrorBody> | undefined)?.error;
    if (error && typeof error.code === 'string') {
      throw new AllowlistApiError(
        error.code,
        error.message ?? error.code,
        res.status,
        error.details,
      );
    }
    throw new AllowlistApiError(
      'UNAVAILABLE',
      `the allowlist backend answered HTTP ${res.status}`,
      res.status,
    );
  }
}

/** The given filters only, as a query string. */
function search(filter: Record<string, string | number | undefined>) {
  return new URLSearchParams(
    Object.entries(filter).flatMap(([key, value]) =>
      value ? [[key, String(value)]] : [],
    ),
  ).toString();
}

function invalid(): Promise<never> {
  return Promise.reject(
    new AllowlistApiError('INVALID_REQUEST', 'the request is not valid'),
  );
}
