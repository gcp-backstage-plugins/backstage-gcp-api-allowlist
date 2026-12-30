import type {
  HttpAuthService,
  LoggerService,
  PermissionsService,
} from '@backstage/backend-plugin-api';
import {
  AuthorizeResult,
  BasicPermission,
} from '@backstage/plugin-permission-common';
import {
  approveExceptionSchema,
  auditExportSchema,
  auditQuerySchema,
  changeBatchRequestSchema,
  exceptionQueueQuerySchema,
  DryRunReason,
  MeResponse,
  rejectExceptionSchema,
  exceptionRequestSchema,
  gcpApiAllowlistAdminManagePermission,
  gcpApiAllowlistProjectReadPermission,
  gcpApiAllowlistProjectTogglePermission,
  HistoryItem,
  ProjectApisResponse,
  ProjectsResponse,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  GcpCoreError,
  toErrorBody,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { UserIdentityResolver } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import express, { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { CatalogSnapshot } from '../catalog/catalogSync';
import type { ChangeSubmitter } from '../changes/submitChanges';
import type { JobResult } from '../database/jobs';
import { UnprocessableError } from '../changes/errors';
import type { ExceptionDecisions } from '../changes/decideException';
import type { Journal } from '../changes/journal';
import type { ExceptionRequester } from '../changes/requestException';
import {
  ProjectApiReader,
  toAllowlistProject,
  UserScope,
} from '../projects/projectApis';

// Project ID shape: 6 to 30 characters, lowercase letters, digits and hyphens, starting with a letter, not ending
// with a hyphen (https://docs.cloud.google.com/resource-manager/docs/creating-managing-projects).
const projectIdParam = z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);

/** A Zod failure as issue paths and codes, never the values (they may be sensitive). */
function invalidRequest(error: z.ZodError): GcpCoreError {
  return new GcpCoreError('INVALID_REQUEST', 'invalid request', {
    issues: error.issues.map(issue => ({
      path: `/${issue.path.map(String).join('/')}`,
      code: issue.code,
    })),
  });
}

/**
 * The REST routes of spec §6.2 under `/api/gcp-api-allowlist/v1`. Every route checks a `gcp.apiallowlist.*`
 * permission, then gcp-core's project access level; a project outside the user's scope answers 404. Errors use
 * gcp-core's envelope (`toErrorBody`), which never leaks the message of an unknown error.
 */
export function createApiRouter(options: {
  httpAuth: HttpAuthService;
  permissions: PermissionsService;
  identity: UserIdentityResolver;
  reader: ProjectApiReader;
  submitter: Pick<ChangeSubmitter, 'submit' | 'preview'>;
  exceptions: ExceptionRequester;
  /** The administrator's side of the exception requests. */
  decisions?: ExceptionDecisions;
  /** The audit log as the administrator reads it. */
  journal?: Journal;
  history: (projectId: string, limit: number) => Promise<HistoryItem[]>;
  /** Effective shadow mode, shown to users as a dry-run banner. */
  shadowMode: boolean;
  /** The live states come from a simulator. */
  sampleData?: boolean;
  /** Why nothing is sent. */
  dryRunReason?: DryRunReason;
  catalog: () => CatalogSnapshot;
  /** Set when auto-merge is on (#34): whether a change of a project in this environment may merge by itself. */
  autoMergePossible?: (
    projectId: string,
    environment: string | undefined,
  ) => boolean;
  syncCatalog: () => Promise<JobResult>;
  /** Audits a sync somebody asked for ("Sync now"). */
  recordSync?: (actor: string, outcome: string) => Promise<void>;
  /** Reloads the catalog when another replica changed it (catalogSync.refresh). */
  refreshCatalog?: () => Promise<void>;
  logger: LoggerService;
}) {
  const router = express.Router();
  router.use(express.json({ limit: '64kb' }));
  router.use((_req, _res, next) => {
    if (!options.refreshCatalog) {
      next();
      return;
    }
    options.refreshCatalog().then(
      () => next(),
      // A failed check keeps the catalog in memory: serving stays possible, the next request checks again.
      () => {
        options.logger.warn('gcp-api-allowlist: catalog version check failed');
        next();
      },
    );
  });

  async function allowed(req: Request, permission: BasicPermission) {
    const credentials = await options.httpAuth.credentials(req, {
      allow: ['user'],
    });
    const [decision] = await options.permissions.authorize([{ permission }], {
      credentials,
    });
    return { credentials, ok: decision.result === AuthorizeResult.ALLOW };
  }

  async function requireUser(
    req: Request,
    permission: BasicPermission,
  ): Promise<UserScope> {
    const { credentials, ok } = await allowed(req, permission);
    if (!ok) throw new GcpCoreError('FORBIDDEN', 'forbidden');
    const identity = await options.identity.resolve(credentials);
    return { email: identity.email, userGroups: identity.userGroups };
  }

  function projectId(req: Request): string {
    const parsed = projectIdParam.safeParse(req.params.projectId);
    // An invalid id cannot be one of the user's projects: same answer as out of scope.
    if (!parsed.success)
      throw new GcpCoreError('NOT_FOUND', 'project not found');
    return parsed.data;
  }

  const handle =
    (fn: (req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response, next: NextFunction) => {
      fn(req, res).catch(next);
    };

  /** Why a change that was recorded and not sent was not: a switch, or made-up states. */
  const whyDry = (request: { shadow?: boolean }) =>
    request.shadow && options.dryRunReason
      ? { dryRunReason: options.dryRunReason }
      : {};

  router.get(
    '/v1/catalog',
    handle(async (req, res) => {
      await requireUser(req, gcpApiAllowlistProjectReadPermission);
      const snapshot = options.catalog();
      res.json({
        catalog: snapshot.catalog ?? null,
        commitSha: snapshot.commitSha ?? null,
        syncedAt: snapshot.syncedAt?.toISOString() ?? null,
        lastAttempt: snapshot.lastAttempt ?? null,
      });
    }),
  );

  router.get(
    '/v1/projects',
    handle(async (req, res) => {
      const user = await requireUser(req, gcpApiAllowlistProjectReadPermission);
      const body: ProjectsResponse = {
        items: await options.reader.listProjectSummaries(user),
        shadowMode: options.shadowMode,
        sampleData: Boolean(options.sampleData),
        ...(options.dryRunReason ? { dryRunReason: options.dryRunReason } : {}),
      };
      res.json(body);
    }),
  );

  router.get(
    '/v1/projects/:projectId/apis',
    handle(async (req, res) => {
      const user = await requireUser(req, gcpApiAllowlistProjectReadPermission);
      const toggle = await allowed(req, gcpApiAllowlistProjectTogglePermission);
      const apis = await options.reader.getProjectApis(user, projectId(req), {
        mayToggle: toggle.ok,
      });
      const body: ProjectApisResponse = {
        ...apis,
        ...(apis.status === 'ok' && options.sampleData
          ? { sampleData: true }
          : {}),
        project: toAllowlistProject(apis.project),
        ...(apis.status === 'ok' && options.autoMergePossible
          ? {
              autoMerge: {
                possible: options.autoMergePossible(
                  apis.project.projectId,
                  apis.project.environment,
                ),
              },
            }
          : {}),
      };
      res.json(body);
    }),
  );

  router.post(
    '/v1/projects/:projectId/changes',
    handle(async (req, res) => {
      const user = await requireUser(
        req,
        gcpApiAllowlistProjectTogglePermission,
      );
      const id = projectId(req);
      const body = changeBatchRequestSchema.safeParse(req.body);
      if (!body.success) throw invalidRequest(body.error);
      const result = await options.submitter.submit(user, id, body.data, {
        mayToggle: true,
      });
      res.status(201).json({ ...result, ...whyDry(result.request) });
    }),
  );

  router.post(
    '/v1/projects/:projectId/changes/preview',
    handle(async (req, res) => {
      const user = await requireUser(
        req,
        gcpApiAllowlistProjectTogglePermission,
      );
      const id = projectId(req);
      const body = changeBatchRequestSchema.safeParse(req.body);
      if (!body.success) throw invalidRequest(body.error);
      res.json(
        await options.submitter.preview(user, id, body.data, {
          mayToggle: true,
        }),
      );
    }),
  );

  router.post(
    '/v1/projects/:projectId/exceptions',
    handle(async (req, res) => {
      const user = await requireUser(
        req,
        gcpApiAllowlistProjectTogglePermission,
      );
      const id = projectId(req);
      const body = exceptionRequestSchema.safeParse(req.body);
      if (!body.success) throw invalidRequest(body.error);
      const result = await options.exceptions.request(user, id, body.data, {
        mayToggle: true,
      });
      res.status(201).json(result);
    }),
  );

  router.get(
    '/v1/projects/:projectId/history',
    handle(async (req, res) => {
      const user = await requireUser(req, gcpApiAllowlistProjectReadPermission);
      const project = await options.reader.findProject(user, projectId(req));
      res.json({ items: await options.history(project.projectId, 50) });
    }),
  );

  router.get(
    '/v1/me',
    handle(async (req, res) => {
      const { credentials, ok } = await allowed(
        req,
        gcpApiAllowlistAdminManagePermission,
      );
      const body: MeResponse = { admin: ok };
      if (ok) {
        body.dryRun = options.shadowMode;
        // An administrator the catalog does not name still gets the views.
        body.email = await options.identity.resolve(credentials).then(
          identity => identity.email,
          () => undefined,
        );
      }
      res.json(body);
    }),
  );

  router.get(
    '/v1/super/exceptions',
    handle(async (req, res) => {
      await requireUser(req, gcpApiAllowlistAdminManagePermission);
      const query = exceptionQueueQuerySchema.safeParse(req.query);
      if (!query.success) throw invalidRequest(query.error);
      const { status, project, page, pageSize } = query.data;
      res.json(
        await options.decisions!.list({
          decided: status === 'decided',
          project: project || undefined,
          limit: pageSize,
          offset: (page - 1) * pageSize,
        }),
      );
    }),
  );

  router.post(
    '/v1/super/exceptions/:id/approve',
    handle(async (req, res) => {
      const admin = await requireUser(
        req,
        gcpApiAllowlistAdminManagePermission,
      );
      const body = approveExceptionSchema.safeParse(req.body ?? {});
      if (!body.success) throw invalidRequest(body.error);
      const answer = await options.decisions!.approve(
        admin.email,
        String(req.params.id),
        body.data,
      );
      res.json({ ...answer, ...whyDry(answer.request) });
    }),
  );

  router.post(
    '/v1/super/exceptions/:id/reject',
    handle(async (req, res) => {
      const admin = await requireUser(
        req,
        gcpApiAllowlistAdminManagePermission,
      );
      const body = rejectExceptionSchema.safeParse(req.body);
      if (!body.success) throw invalidRequest(body.error);
      res.json(
        await options.decisions!.reject(
          admin.email,
          String(req.params.id),
          body.data,
        ),
      );
    }),
  );

  // The filters name people by their address: they come in the body, so that no URL or access log holds them.
  router.post(
    '/v1/super/audit/search',
    handle(async (req, res) => {
      await requireUser(req, gcpApiAllowlistAdminManagePermission);
      const query = auditQuerySchema.safeParse(req.body ?? {});
      if (!query.success) throw invalidRequest(query.error);
      const { page, pageSize, ...filter } = query.data;
      res.json(await options.journal!.list(filter, page, pageSize));
    }),
  );

  router.post(
    '/v1/super/audit/export',
    handle(async (req, res) => {
      const admin = await requireUser(
        req,
        gcpApiAllowlistAdminManagePermission,
      );
      const query = auditExportSchema.safeParse(req.body ?? {});
      if (!query.success) throw invalidRequest(query.error);
      const { delimiter, ...filter } = query.data;
      const lines: string[] = [];
      for await (const line of options.journal!.csv(
        admin.email,
        filter,
        delimiter,
      )) {
        lines.push(line);
      }
      res
        .type('text/csv; charset=utf-8')
        .attachment('api-allowlist-audit.csv')
        .send(lines.join(''));
    }),
  );

  router.post(
    '/v1/super/catalog/sync',
    handle(async (req, res) => {
      const admin = await requireUser(
        req,
        gcpApiAllowlistAdminManagePermission,
      );
      const result = await options.syncCatalog();
      if (result.status === 'already-running') {
        throw new GcpCoreError(
          'CONFLICT',
          'a catalog sync is already running',
          {
            reason: 'already-running',
          },
        );
      }
      await options.recordSync?.(admin.email, result.outcome);
      res.json(result);
    }),
  );

  router.use(
    (error: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (res.headersSent) {
        next(error);
        return;
      }
      if (error instanceof UnprocessableError) {
        res.status(422).json({
          error: {
            code: error.code,
            message: error.message,
            details: error.details,
          },
        });
        return;
      }
      // body-parser errors of express.json() (`type` values listed in the "Errors" section of the body-parser
      // README, package `body-parser`): a client error, never an unexpected one.
      const bodyError = (error as { type?: unknown } | undefined)?.type;
      if (bodyError === 'entity.parse.failed') {
        res.status(400).json(
          toErrorBody(
            new GcpCoreError('INVALID_REQUEST', 'the body is not valid JSON', {
              reason: 'malformed-body',
            }),
          ),
        );
        return;
      }
      if (bodyError === 'entity.too.large') {
        res.status(413).json(
          toErrorBody(
            new GcpCoreError('INVALID_REQUEST', 'the body is too large', {
              reason: 'body-too-large',
            }),
          ),
        );
        return;
      }
      if (!(error instanceof GcpCoreError)) {
        // Backstage auth errors (NotAllowedError, AuthenticationError) keep their status; others are 500.
        const name = (error as { name?: string })?.name;
        if (name === 'AuthenticationError') {
          res
            .status(401)
            .json(
              toErrorBody(
                new GcpCoreError('UNAUTHENTICATED', 'unauthenticated'),
              ),
            );
          return;
        }
        if (name === 'NotAllowedError') {
          res
            .status(403)
            .json(toErrorBody(new GcpCoreError('FORBIDDEN', 'forbidden')));
          return;
        }
        options.logger.error('Unexpected error in a gcp-api-allowlist route', {
          name: name ?? 'unknown',
        });
        res.status(500).json(toErrorBody(error));
        return;
      }
      res.status(error.status).json(toErrorBody(error));
    },
  );

  return router;
}
