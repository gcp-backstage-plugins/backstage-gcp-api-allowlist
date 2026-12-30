import {
  ApiException,
  API_TIERS,
  ChangeRequestStatus,
  ChangeRequestView,
  ApiTier,
  CatalogEntry,
  CatalogIssue,
  LoadedCatalog,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import type { Knex } from 'knex';

/** Status of a change request (spec §6.1), from the REST contract. */
export type { ChangeRequestStatus };

/** Requests still open: they block a new change on the same services. */
export const OPEN_STATUSES: ChangeRequestStatus[] = [
  'PENDING_APPROVAL',
  'MR_OPEN',
];

/** A stored change request: the REST view of the contract. */
export type ChangeRequest = ChangeRequestView;

export interface NewChangeRequest {
  projectId: string;
  environment?: string;
  actorEmail: string;
  kind: ChangeRequest['kind'];
  apisToEnable: string[];
  apisToDisable: string[];
  justification?: string;
  status: ChangeRequestStatus;
  shadow?: boolean;
  now: Date;
}

export type ChangeRequestUpdate = Partial<
  Pick<
    ChangeRequest,
    | 'status'
    | 'approvedBy'
    | 'decisionReason'
    | 'branch'
    | 'mrId'
    | 'mrUrl'
    | 'autoMerge'
    | 'pipelineUrl'
    | 'itsmTicketKey'
    | 'itsmTicketUrl'
    | 'shadow'
  >
> & {
  now: Date;
  /** Kept in the row only, never part of a request as the API gives it. */
  appliedFromRealState?: boolean;
};

export interface CatalogAttempt {
  at: Date;
  commitSha?: string;
  status: 'ok' | 'kept-last-known-good' | 'invalid' | 'source-error';
  issues: CatalogIssue[];
  warnings: CatalogIssue[];
}

const iso = (value: Date | string | null | undefined) =>
  value === null || value === undefined
    ? undefined
    : new Date(value).toISOString();
const opt = <T>(value: T | null | undefined) =>
  value === null || value === undefined ? undefined : value;

function toChangeRequest(row: any): ChangeRequest {
  const request: ChangeRequest = {
    id: String(row.id),
    projectId: row.project_id,
    actorEmail: row.actor_email,
    kind: row.kind,
    apisToEnable: JSON.parse(row.apis_enable_json),
    apisToDisable: JSON.parse(row.apis_disable_json),
    status: row.status,
    shadow: Boolean(row.shadow),
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
  const optional: Array<[keyof ChangeRequest, unknown]> = [
    ['environment', row.environment],
    ['justification', row.justification],
    ['approvedBy', row.approved_by],
    ['decisionReason', row.decision_reason],
    ['branch', row.branch],
    ['mrId', row.mr_id],
    ['mrUrl', row.mr_url],
    ['autoMerge', row.auto_merge],
    ['pipelineUrl', row.pipeline_url],
    ['itsmTicketKey', row.itsm_ticket_key],
    ['itsmTicketUrl', row.itsm_ticket_url],
  ];
  for (const [key, value] of optional) {
    if (opt(value) !== undefined) (request as any)[key] = value;
  }
  return request;
}

/** Whether `candidate` is `branch` itself or one of its retries `branch-<n>`. */
export function isBranchAttempt(candidate: string, branch: string) {
  return (
    candidate === branch ||
    (candidate.startsWith(`${branch}-`) &&
      /^\d+$/.test(candidate.slice(branch.length + 1)))
  );
}

export function createStores(knex: Knex) {
  const catalog = {
    /** Replaces the cached catalog in one transaction (the last known good survives a restart). */
    async saveActive(
      active: LoadedCatalog,
      commitSha: string | undefined,
      now: Date,
    ) {
      await knex.transaction(async trx => {
        await trx('api_catalog_cache').delete();
        if (active.entries.length > 0) {
          await trx('api_catalog_cache').insert(
            active.entries.map(e => ({
              service: e.service,
              display_name: e.displayName,
              category: e.category,
              tier: e.tier,
              environments_json: e.environments
                ? JSON.stringify(e.environments)
                : null,
              cost_impact: e.costImpact ?? null,
              metadata_json: JSON.stringify(e),
              commit_sha: commitSha ?? null,
              synced_at: now,
            })),
          );
        }
        const header = {
          name: active.name,
          updated_at: active.updatedAt ?? null,
          commit_sha: commitSha ?? null,
          synced_at: now,
        };
        await trx('api_catalog_state')
          .insert({ id: 1, ...header })
          .onConflict('id')
          .merge(header);
      });
    },

    async loadActive(): Promise<
      { catalog: LoadedCatalog; commitSha?: string; syncedAt: Date } | undefined
    > {
      const state = await knex('api_catalog_state').where({ id: 1 }).first();
      if (!state?.synced_at) return undefined;
      const rows = await knex('api_catalog_cache').orderBy('service');
      const entries: CatalogEntry[] = rows.map(r =>
        JSON.parse(r.metadata_json),
      );
      const countsByTier = Object.fromEntries(
        API_TIERS.map(t => [t, 0]),
      ) as Record<ApiTier, number>;
      entries.forEach(e => (countsByTier[e.tier] += 1));
      return {
        catalog: {
          name: state.name,
          ...(state.updated_at ? { updatedAt: state.updated_at } : {}),
          entries,
          countsByTier,
        },
        ...(state.commit_sha ? { commitSha: state.commit_sha } : {}),
        syncedAt: new Date(state.synced_at),
      };
    },

    /** What identifies the shared state: another instance reloads when it differs (one primary-key read). */
    async version(): Promise<{
      commitSha?: string;
      syncedAt?: Date;
      attemptAt?: Date;
    }> {
      const state = await knex('api_catalog_state')
        .select('commit_sha', 'synced_at', 'attempt_at')
        .where({ id: 1 })
        .first();
      return {
        ...(state?.commit_sha ? { commitSha: state.commit_sha } : {}),
        ...(state?.synced_at ? { syncedAt: new Date(state.synced_at) } : {}),
        ...(state?.attempt_at ? { attemptAt: new Date(state.attempt_at) } : {}),
      };
    },

    async recordAttempt(attempt: CatalogAttempt) {
      const values = {
        attempt_at: attempt.at,
        attempt_commit_sha: attempt.commitSha ?? null,
        attempt_status: attempt.status,
        attempt_issues_json: JSON.stringify(attempt.issues),
        attempt_warnings_json: JSON.stringify(attempt.warnings),
      };
      await knex('api_catalog_state')
        .insert({ id: 1, ...values })
        .onConflict('id')
        .merge(values);
    },

    async lastAttempt(): Promise<CatalogAttempt | undefined> {
      const state = await knex('api_catalog_state').where({ id: 1 }).first();
      if (!state?.attempt_at) return undefined;
      return {
        at: new Date(state.attempt_at),
        ...(state.attempt_commit_sha
          ? { commitSha: state.attempt_commit_sha }
          : {}),
        status: state.attempt_status,
        issues: JSON.parse(state.attempt_issues_json ?? '[]'),
        warnings: JSON.parse(state.attempt_warnings_json ?? '[]'),
      };
    },
  };

  const changes = {
    async create(input: NewChangeRequest): Promise<ChangeRequest> {
      const [row] = await knex('api_change_requests')
        .insert({
          project_id: input.projectId,
          environment: input.environment ?? null,
          actor_email: input.actorEmail,
          kind: input.kind,
          apis_enable_json: JSON.stringify(input.apisToEnable),
          apis_disable_json: JSON.stringify(input.apisToDisable),
          justification: input.justification ?? null,
          status: input.status,
          shadow: input.shadow ?? false,
          created_at: input.now,
          updated_at: input.now,
        })
        .returning('*');
      return toChangeRequest(row);
    },

    /**
     * Writes the given columns. With `guard.fromStatus`, only while the row still has that status (a compare-and-set:
     * two writers that read the same status change it once). Answers whether a row changed.
     */
    async update(
      id: string,
      update: ChangeRequestUpdate,
      guard: { fromStatus?: ChangeRequestStatus } = {},
    ): Promise<boolean> {
      const columns: Record<string, unknown> = { updated_at: update.now };
      const map: Array<[keyof ChangeRequestUpdate, string]> = [
        ['status', 'status'],
        ['approvedBy', 'approved_by'],
        ['decisionReason', 'decision_reason'],
        ['branch', 'branch'],
        ['mrId', 'mr_id'],
        ['mrUrl', 'mr_url'],
        ['autoMerge', 'auto_merge'],
        ['pipelineUrl', 'pipeline_url'],
        ['itsmTicketKey', 'itsm_ticket_key'],
        ['itsmTicketUrl', 'itsm_ticket_url'],
        ['shadow', 'shadow'],
        ['appliedFromRealState', 'applied_from_real_state'],
      ];
      for (const [key, column] of map) {
        if (update[key] !== undefined) columns[column] = update[key];
      }
      const query = knex('api_change_requests').where({ id });
      if (guard.fromStatus) query.andWhere({ status: guard.fromStatus });
      return (await query.update(columns)) > 0;
    },

    async listByProject(
      projectId: string,
      limit = 50,
    ): Promise<ChangeRequest[]> {
      const rows = await knex('api_change_requests')
        .where({ project_id: projectId })
        .orderBy([
          { column: 'created_at', order: 'desc' },
          { column: 'id', order: 'desc' },
        ])
        .limit(limit);
      return rows.map(toChangeRequest);
    },

    /**
     * How many requests of a project already used this branch or one of its `-n` retries: the next attempt of the
     * same batch takes a new branch, since a branch left by a closed request blocks its name.
     */
    async countBranchAttempts(
      projectId: string,
      branch: string,
    ): Promise<number> {
      const like = `${branch.replace(/[\\%_]/g, '\\$&')}-%`;
      const rows: { branch: string }[] = await knex('api_change_requests')
        .select('branch')
        .where({ project_id: projectId })
        .andWhere(q =>
          q.where('branch', branch).orWhere('branch', 'like', like),
        );
      return rows.filter(r => isBranchAttempt(r.branch, branch)).length;
    },

    async get(id: string): Promise<ChangeRequest | undefined> {
      const row = await knex('api_change_requests').where({ id }).first();
      return row ? toChangeRequest(row) : undefined;
    },

    /** The requests an audit entry can name: by id, or by the branch it wrote. */
    async findNamed(
      projects: string[],
      ids: string[],
      branches: string[],
    ): Promise<ChangeRequest[]> {
      if (projects.length === 0) return [];
      const rows = await knex('api_change_requests')
        .whereIn('project_id', projects)
        .andWhere(q => q.whereIn('id', ids).orWhereIn('branch', branches));
      return rows.map(toChangeRequest);
    },

    /** Exception requests, pending ones oldest first, decided ones latest first. */
    async listExceptions(query: {
      decided: boolean;
      project?: string;
      limit: number;
      offset: number;
    }): Promise<{ items: ChangeRequest[]; total: number }> {
      const match = () => {
        const q = knex('api_change_requests').where({ kind: 'EXCEPTION' });
        if (query.decided) q.whereNot({ status: 'PENDING_APPROVAL' });
        else q.where({ status: 'PENDING_APPROVAL' });
        if (query.project) {
          const like = `%${query.project.replace(/[\\%_]/g, '\\$&')}%`;
          q.where('project_id', 'like', like);
        }
        return q;
      };
      const [{ count }] = await match().count({ count: '*' });
      const order = query.decided ? 'desc' : 'asc';
      const rows = await match()
        .orderBy([
          { column: query.decided ? 'updated_at' : 'created_at', order },
          { column: 'id', order },
        ])
        .limit(query.limit)
        .offset(query.offset);
      return { items: rows.map(toChangeRequest), total: Number(count) };
    },

    /** The `APPLIED` requests of a project not yet judged on real states. */
    async listUnjudgedApplied(projectId: string): Promise<string[]> {
      const rows = await knex('api_change_requests')
        .where({ project_id: projectId, status: 'APPLIED' })
        .whereNull('applied_from_real_state')
        .select('id');
      return rows.map(row => String(row.id));
    },

    /** The merged and applied requests of a project made after one: those that can explain what it no longer shows. */
    async listMergedAfter(
      projectId: string,
      id: string,
    ): Promise<ChangeRequest[]> {
      const rows = await knex('api_change_requests')
        .where({ project_id: projectId })
        .whereIn('status', ['MERGED', 'APPLIED'])
        .andWhere('id', '>', id);
      return rows.map(toChangeRequest);
    },

    async listOpen(projectId: string): Promise<ChangeRequest[]> {
      const rows = await knex('api_change_requests')
        .where({ project_id: projectId })
        .whereIn('status', OPEN_STATUSES)
        .orderBy('id');
      return rows.map(toChangeRequest);
    },
  };

  const exceptions = {
    async create(input: {
      projectId: string;
      service: string;
      approvedBy: string;
      reason: string;
      expiresAt?: Date;
      changeRequestId?: string;
      now: Date;
    }) {
      await knex('api_exceptions').insert({
        project_id: input.projectId,
        service: input.service,
        approved_by: input.approvedBy,
        reason: input.reason,
        expires_at: input.expiresAt ?? null,
        change_request_id: input.changeRequestId ?? null,
        created_at: input.now,
      });
    },

    /** Exceptions of the project not revoked and not expired at `now` (expiry exclusive). */
    async listActive(projectId: string, now: Date): Promise<ApiException[]> {
      const rows = await knex('api_exceptions')
        .where({ project_id: projectId })
        .whereNull('revoked_at')
        .andWhere(q =>
          q.whereNull('expires_at').orWhere('expires_at', '>', now),
        )
        .orderBy(['service', 'id']);
      return rows.map(r => ({
        service: r.service,
        ...(r.expires_at ? { expiresAt: iso(r.expires_at) } : {}),
      }));
    },
  };

  const jobs = {
    async start(job: string, now: Date): Promise<string> {
      const [row] = await knex('api_job_runs')
        .insert({ job, started_at: now })
        .returning('id');
      return String(typeof row === 'object' ? row.id : row);
    },
    async finish(
      id: string,
      outcome: string,
      details: Record<string, unknown>,
      now: Date,
    ) {
      await knex('api_job_runs')
        .where({ id })
        .update({
          finished_at: now,
          outcome,
          details_json: JSON.stringify(details),
        });
    },
    async last(job: string) {
      const row = await knex('api_job_runs')
        .where({ job })
        .orderBy('id', 'desc')
        .first();
      return row
        ? {
            job: row.job,
            startedAt: iso(row.started_at)!,
            finishedAt: iso(row.finished_at),
            outcome: opt<string>(row.outcome),
            details: JSON.parse(row.details_json ?? '{}'),
          }
        : undefined;
    },
  };

  return { catalog, changes, exceptions, jobs };
}

export type Stores = ReturnType<typeof createStores>;
