import type { CatalogIssue, LoadedCatalog } from '../engine/catalog';
import { z } from 'zod';
import type { MergedApiRow } from '../engine/merge';
import type { ToggleBatchDiff } from '../engine/batch';

// The REST v1 contract of `/api/gcp-api-allowlist/v1` (spec §6.2), shared by the backend router and the frontend
// client. Request bodies are Zod schemas (validated on the server, reused by the client); responses are types.

/** Longest change reason or exception justification, in characters. @public */
export const MAX_REASON_LENGTH = 2000;

/**
 * Body of `POST /v1/projects/:projectId/changes`: the staged toggles of one batch and an optional reason.
 *
 * @public
 */
export const changeBatchRequestSchema = z.strictObject({
  toggles: z
    .array(
      z.strictObject({
        service: z.string().min(1).max(255),
        enable: z.boolean(),
      }),
    )
    .min(1)
    .max(200),
  reason: z.string().max(MAX_REASON_LENGTH).optional(),
  /**
   * `true` when the sender was told that this change may merge by itself (the preview). Without it the change is never
   * set to merge by itself: it waits for a review, as announced.
   */
  autoMerge: z.boolean().optional(),
});

/** @public */
export type ChangeBatchRequest = z.infer<typeof changeBatchRequestSchema>;

/**
 * Answer of `POST /v1/projects/:projectId/changes/preview`, computed by the server from the state of this moment;
 * nothing is written. `autoMerge` is present when `gitops.autoMergeAllowedTier` is on and writes are live: `mayMerge`,
 * the change may merge by itself if it is sent with `autoMerge: true`; else it waits for a review.
 *
 * @public
 */
export interface ChangePreviewResponse {
  autoMerge?: { mayMerge: boolean };
  /** With `autoMerge`: what reading the Git repository said of the change. */
  repositoryCheck?: RepositoryCheck;
}

/**
 * What the read-only check of the Git repository said of a change (gcp-core `previewChangeRequest`). It tests the
 * right to read, the target file, symbolic links and the branch name.
 *
 * @public
 */
export interface RepositoryCheck {
  /**
   * `false`: the repository was not checked. The GitOps provider offers no read-only preview, is a simulator
   * (`simulated`), or, with a `refusal`, the Git provider did not answer.
   */
  checked: boolean;
  /** What no read can tell, as gcp-core names it: `write_access`, `repository_rules`. */
  notChecked: string[];
  /** Why the change would be refused, or why nothing could be read. */
  refusal?: string;
  /** The Git provider is a simulator, nothing was tested: the configuration to set. */
  simulated?: { configure: string };
}

/**
 * Body of `POST /v1/projects/:projectId/exceptions`: one restricted API and the justification the catalog's
 * `approvalGuidance` asks for. A blank justification is refused.
 *
 * @public
 */
export const exceptionRequestSchema = z.strictObject({
  service: z.string().min(1).max(255),
  justification: z.string().trim().min(1).max(MAX_REASON_LENGTH),
});

/** @public */
export type ExceptionRequest = z.infer<typeof exceptionRequestSchema>;

/**
 * Status of a stored change request (spec §6.1). `MERGED`: the merge or pull request was merged and the live state
 * does not show the batch yet; `APPLIED`: the live state of the project shows the batch (ADR 0007).
 *
 * @public
 */
export const CHANGE_REQUEST_STATUSES = [
  'PENDING_APPROVAL',
  'MR_OPEN',
  'MERGED',
  'APPLIED',
  'REJECTED',
  'FAILED',
] as const;

/** @public */
export type ChangeRequestStatus = (typeof CHANGE_REQUEST_STATUSES)[number];

/**
 * What the change history shows (spec §4.2 item 4): the stored status refined by the GitOps provider.
 * `PIPELINE_RUNNING` and `UNKNOWN` are read live and never stored; `DRY_RUN` is a request recorded in shadow mode.
 *
 * @public
 */
export type GitOpsTrackingStatus =
  | ChangeRequestStatus
  | 'PIPELINE_RUNNING'
  | 'UNKNOWN'
  | 'DRY_RUN';

/**
 * What became of the auto-merge of a change request (#34), when `gitops.autoMergeAllowedTier` is on. It is what was
 * known when the request was opened; `status` says whether it is merged. `enabled`: the forge accepted to merge it
 * once its own rules are met. `already_set`, `already_merged`: somebody else had done it. `unknown`, `not_confirmed`:
 * it may or may not merge. `unsupported_or_blocked`: the forge did not set it. `not_allowed`: the operator's switch in
 * gcp-core is off for the environment. `not_requested`: the change does not qualify.
 *
 * @public
 */
export const AUTO_MERGE_STATUSES = [
  'enabled',
  'already_set',
  'already_merged',
  'unknown',
  'unsupported_or_blocked',
  'not_allowed',
  'not_requested',
  'not_confirmed',
] as const;

/** @public */
export type AutoMergeStatus = (typeof AUTO_MERGE_STATUSES)[number];

/** A self-service batch or an exception request, as the REST API returns it. @public */
export interface ChangeRequestView {
  id: string;
  projectId: string;
  environment?: string;
  actorEmail: string;
  kind: 'SELF_SERVICE' | 'EXCEPTION';
  apisToEnable: string[];
  apisToDisable: string[];
  justification?: string;
  status: ChangeRequestStatus;
  approvedBy?: string;
  decisionReason?: string;
  branch?: string;
  /** Merge or pull request id at the provider (MR iid, PR number). */
  mrId?: string;
  mrUrl?: string;
  /** Absent when auto-merge is switched off, in shadow mode and on requests opened before it existed. */
  autoMerge?: AutoMergeStatus;
  pipelineUrl?: string;
  itsmTicketKey?: string;
  itsmTicketUrl?: string;
  /** Recorded in shadow mode: nothing was sent. */
  shadow: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A row of `GET /v1/projects/:projectId/history`. @public */
export interface HistoryItem extends ChangeRequestView {
  gitopsStatus: GitOpsTrackingStatus;
}

/** @public */
export interface HistoryResponse {
  items: HistoryItem[];
}

/** A project of the user, as gcp-core scopes it (subset of gcp-core's `ScopedGcpProject`). @public */
export interface AllowlistProject {
  projectId: string;
  displayName: string;
  environment?: string;
  accessLevel: 'read' | 'configure' | 'admin';
}

/**
 * Per-project counts of the project selector (spec §4.2 item 1). `unreadable`: the reader identity may not list
 * the project's services; `skipped`: beyond the number of projects summarised in one call.
 *
 * @public
 */
export type ProjectSummary =
  | {
      status: 'ok';
      enabledCount: number;
      driftCount: number;
      pendingCount: number;
    }
  | { status: 'unreadable' | 'skipped' | 'error' };

/** @public */
export interface ProjectListItem extends AllowlistProject {
  summary?: ProjectSummary;
}

/** `GET /v1/projects`. @public */
export interface ProjectsResponse {
  items: ProjectListItem[];
  /** Writes are recorded, not sent (SUITE §5): the UI shows a dry-run banner. */
  shadowMode: boolean;
  /** The API states and the drift are made up by a simulator, whatever the projects: the UI says so. */
  sampleData?: boolean;
  /** Why nothing is sent; set with `shadowMode`. */
  dryRunReason?: DryRunReason;
}

/**
 * Why writes are recorded and not sent: a shadow mode switch, or writes turned on while the states of the APIs are
 * still made up (`gcpCore.clients.mode: simulated`, its default).
 *
 * @public
 */
export type DryRunReason = 'shadow-mode' | 'simulated-states';

/** `GET /v1/projects/:projectId/apis` (spec §6.2). @public */
export type ProjectApisResponse =
  | {
      status: 'ok';
      project: AllowlistProject;
      canToggle: boolean;
      catalogLoaded: boolean;
      rows: MergedApiRow[];
      /** As in {@link ProjectsResponse.sampleData}. */
      sampleData?: boolean;
      /**
       * Present when `gitops.autoMergeAllowedTier` is on and writes are live. `possible`: a change of this project
       * that only adds `allowed` APIs may be merged without a review.
       */
      autoMerge?: { possible: boolean };
    }
  | {
      status: 'unreadable';
      project: AllowlistProject;
      canToggle: false;
      missingPermission: string;
    };

/** `POST /v1/projects/:projectId/changes`. @public */
export interface ChangeSubmitResponse {
  request: ChangeRequestView;
  diff: ToggleBatchDiff;
  /** In shadow mode: what the dry run could check in the Git repository. */
  repositoryCheck?: RepositoryCheck;
  /** A dry run: why. */
  dryRunReason?: DryRunReason;
}

/** `POST /v1/projects/:projectId/exceptions`. @public */
export interface ExceptionSubmitResponse {
  request: ChangeRequestView;
}

/** `GET /v1/me`: what the signed-in user may do beyond their projects. @public */
export interface MeResponse {
  /** Holds `gcp.apiallowlist.admin.manage`. */
  admin: boolean;
  /** For an administrator: their address, so that the page says which requests are their own. */
  email?: string;
  /** For an administrator: a decision would be recorded and nothing sent (shadow mode or sample data). */
  dryRun?: boolean;
}

/**
 * `GET /v1/super/exceptions` (spec §4.3): the exception requests waiting for a decision, oldest first, or the decided
 * ones, latest first.
 *
 * @public
 */
export const exceptionQueueQuerySchema = z.strictObject({
  status: z.enum(['pending', 'decided']).default('pending'),
  /** A part of the project id. */
  project: z.string().trim().max(64).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

/** @public */
export interface ExceptionQueueResponse {
  /** Ids of requests stored `APPLIED` that could not be checked on their project: not to be shown as checked. */
  unchecked?: string[];
  items: ChangeRequestView[];
  total: number;
}

/** Body of `POST /v1/super/exceptions/:id/approve`. @public */
export const approveExceptionSchema = z.strictObject({
  /** When the exception ends; `null`: it does not. Said, never assumed from a missing or unreadable date. */
  expiresAt: z.iso.datetime().nullable(),
});

/** @public */
export type ApproveException = z.infer<typeof approveExceptionSchema>;

/** Body of `POST /v1/super/exceptions/:id/reject`. @public */
export const rejectExceptionSchema = z.strictObject({
  reason: z.string().trim().min(1).max(MAX_REASON_LENGTH),
  /**
   * For a request whose approval may have left a merge request that cannot be found again: the administrator has
   * checked that none of its branch is open or merged.
   */
  mergeRequestClosed: z.boolean().optional(),
});

/** @public */
export type RejectException = z.infer<typeof rejectExceptionSchema>;

/** Answer of an approval or a rejection. @public */
export interface ExceptionDecisionResponse {
  request: ChangeRequestView;
  /** An approval in shadow mode: what reading the Git repository said. */
  repositoryCheck?: RepositoryCheck;
  /** An approval recorded as a dry run: why. */
  dryRunReason?: DryRunReason;
}

const day = z.iso.date();

/** Filters of the journal (spec §4.3): exact actor, action and project; days are UTC, both included. @public */
export const auditFilterSchema = z.strictObject({
  actor: z.string().trim().max(320).optional(),
  action: z.string().trim().max(128).optional(),
  project: z.string().trim().max(64).optional(),
  from: day.optional(),
  to: day.optional(),
});

/**
 * Body of `POST /v1/super/audit/search`: a person is filtered by their address, which never goes in a URL.
 *
 * @public
 */
export const auditQuerySchema = auditFilterSchema.extend({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

/** Body of `POST /v1/super/audit/export`. @public */
export const auditExportSchema = auditFilterSchema.extend({
  delimiter: z.enum([',', ';']).default(','),
});

/** @public */
export type AuditFilter = z.infer<typeof auditFilterSchema>;

/** One line of the journal. @public */
export interface JournalEntry {
  id: number;
  occurredAt: string;
  actor: string;
  action: string;
  project: string;
  reason?: string;
  /** Recorded in shadow mode: nothing was sent. */
  dryRun: boolean;
  /** A decision on an exception: whether whoever decided had asked for it. */
  ownRequest?: boolean;
  /** `+api` enabled, `-api` disabled. */
  apis?: string[];
  outcome?: string;
  mrUrl?: string;
  ticketKey?: string;
  ticketUrl?: string;
}

/** @public */
export interface JournalResponse {
  items: JournalEntry[];
  total: number;
  /** The actions the journal holds, to filter by. */
  actions: string[];
}

/** `GET /v1/catalog`: the active catalog, and the last time its source was read. @public */
export interface CatalogResponse {
  catalog: LoadedCatalog | null;
  /** Commit of the source, or a hash of its content. */
  commitSha: string | null;
  /** When the active catalog was taken. */
  syncedAt: string | null;
  lastAttempt: {
    at: string;
    commitSha?: string;
    status: 'ok' | 'kept-last-known-good' | 'invalid' | 'source-error';
    issues: CatalogIssue[];
    warnings: CatalogIssue[];
  } | null;
}

/** `POST /v1/super/catalog/sync`. @public */
export interface CatalogSyncResponse {
  status: 'ran';
  outcome: string;
}

/** Error envelope of every route (SUITE §5). @public */
export interface ApiErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}
