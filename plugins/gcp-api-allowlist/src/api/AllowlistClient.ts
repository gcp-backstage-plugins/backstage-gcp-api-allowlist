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
  /** The CSV of every entry that matches. */
  exportAudit(filter: AuditFilter): Promise<Blob>;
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

const post = (body: object): RequestInit => ({
  method: 'POST',
  headers: JSON_HEADERS,
  body: JSON.stringify(body),
});

/**
 * Backstage adds the token before it sends a call: when the session cannot be renewed, the call fails with one of the
 * sign-in errors and nothing leaves the browser. A `ResponseError` can come from any answer: it counts only when its
 * address is under the sign-in's (`signIn`).
 */
function sessionNotRenewed(error: unknown, signIn: string) {
  if (!(error instanceof Error)) return false;
  if (error.name === 'ResponseError') {
    const { response } = error as { response?: { url?: string } };
    return Boolean(response?.url?.startsWith(`${signIn}/`));
  }
  return (
    [
      'PopupRejectedError',
      'PopupClosedError',
      'RejectedError',
      'AuthConnectionError',
    ].includes(error.name) ||
    /^(Auth refresh|No session available)/.test(error.message)
  );
}

/** The error of a refused call, as the backend tells it. */
async function refusal(res: Response, body?: unknown) {
  const told = body ?? (await res.json().catch(() => undefined));
  const error = (told as Partial<ApiErrorBody> | undefined)?.error;
  if (error && typeof error.code === 'string') {
    return new AllowlistApiError(
      error.code,
      error.message ?? error.code,
      res.status,
      error.details,
    );
  }
  // A 401 that is not the backend's own: Backstage answers an ended session in its shape, not the suite's.
  if (res.status === 401) {
    return new AllowlistApiError(
      'UNAUTHENTICATED',
      'your session has expired: sign in again',
      401,
    );
  }
  return new AllowlistApiError(
    'UNAVAILABLE',
    `the allowlist backend answered HTTP ${res.status}`,
    res.status,
  );
}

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

  // A person is filtered by their address: the filters go in the body, never in the URL.
  listAudit(filter: AuditFilter & { page: number }): Promise<JournalResponse> {
    return this.call('/super/audit/search', post(filter));
  }

  async exportAudit(filter: AuditFilter): Promise<Blob> {
    const res = await this.send('/super/audit/export', post(filter));
    if (!res.ok) throw await refusal(res);
    return res.blob();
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

  private async send(path: string, init?: RequestInit) {
    const base = await this.deps.discoveryApi.getBaseUrl(
      GCP_API_ALLOWLIST_PLUGIN_ID,
    );
    try {
      return await this.deps.fetchApi.fetch(`${base}/v1${path}`, init);
    } catch (error) {
      const signIn = await this.deps.discoveryApi.getBaseUrl('auth');
      if (!sessionNotRenewed(error, signIn)) throw error;
      throw new AllowlistApiError(
        'UNAUTHENTICATED',
        'your session could not be renewed, so nothing was sent: reload the page or sign in again',
        401,
      );
    }
  }

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.send(path, init);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    if (res.ok && typeof body === 'object' && body !== null) return body as T;
    // An answer cut after its status: what was sent may have been recorded, and nothing says so.
    if (res.ok) {
      throw new AllowlistApiError(
        'UNAVAILABLE',
        'the answer of the allowlist backend was cut off or could not be read',
        res.status,
      );
    }
    throw await refusal(res, body ?? {});
  }
}

function invalid(): Promise<never> {
  return Promise.reject(
    new AllowlistApiError('INVALID_REQUEST', 'the request is not valid'),
  );
}
