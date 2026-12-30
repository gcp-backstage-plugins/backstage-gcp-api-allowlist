import type { BackstageCredentials } from '@backstage/backend-plugin-api';
import { mockCredentials, mockServices } from '@backstage/backend-test-utils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import {
  gcpApiAllowlistAdminManagePermission,
  gcpApiAllowlistProjectReadPermission,
  gcpApiAllowlistProjectTogglePermission,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  createInMemoryAuditLog,
  createSimulatedGitOpsProvider,
  createSimulatedItsmHook,
  createSimulatedProjectAccessResolver,
  createSimulatedServiceUsageClient,
  GcpGitOpsProvider,
  SimulatedProject,
  UserIdentityResolver,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { createBuiltInPatcher } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-node';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import express from 'express';
import request from 'supertest';
import {
  ChangeSubmitter,
  createChangeSubmitter,
  directLedger,
} from '../changes/submitChanges';
import { UnprocessableError } from '../changes/errors';
import { createExceptionRequester } from '../changes/requestException';
import { createHistoryTracker } from '../changes/history';
import { createMemoryChangeStore } from '../changes/memoryChanges';
import { testCatalog } from '../database/testFixtures';
import { createProjectApiReader } from '../projects/projectApis';
import { createApiRouter } from './router';

const PROJECT_A = 'proj-a';
const PROJECT_HIDDEN = 'proj-hidden';

const REPO = 'infra/gcp-projects';
const FILE = `projects/dev/${PROJECT_A}/apis.auto.tfvars`;

function app(options: {
  allow: string[];
  syncResult?: 'ran' | 'already-running';
  submitter?: Pick<ChangeSubmitter, 'submit' | 'preview'>;
  /** Extra projects of the simulated resolver. */
  extraProjects?: SimulatedProject[];
  credentials?: BackstageCredentials;
  /** Replaces the simulated GitOps provider's request opening. */
  openChangeRequest?: GcpGitOpsProvider['openChangeRequest'];
  branchPrefix?: string;
}) {
  const permissions = mockServices.permissions.mock({
    authorize: async requests =>
      requests.map(r => ({
        result: options.allow.includes(r.permission.name)
          ? AuthorizeResult.ALLOW
          : AuthorizeResult.DENY,
      })),
  });
  const identity: UserIdentityResolver = {
    resolve: async () => ({
      email: 'dev@example.com',
      userEntityRef: 'user:default/dev',
      ownershipEntityRefs: ['user:default/dev'],
      groupEmails: ['team-a@example.com'],
      userGroups: ['team-a@example.com'],
    }),
  };
  const changes = createMemoryChangeStore();
  const reader = createProjectApiReader({
    projects: createSimulatedProjectAccessResolver({
      everyoneReads: false,
      projects: [
        {
          projectId: PROJECT_A,
          displayName: 'A',
          environment: 'dev',
          labels: {},
          grants: [{ principal: 'team-a@example.com', level: 'configure' }],
        },
        {
          projectId: PROJECT_HIDDEN,
          displayName: 'H',
          labels: {},
          grants: [{ principal: 'x@example.com', level: 'admin' }],
        },
        ...(options.extraProjects ?? []),
      ],
    }),
    serviceUsage: createSimulatedServiceUsageClient({
      [PROJECT_A]: ['locked.googleapis.com'],
    }),
    catalog: () => testCatalog(),
    openChanges: id => changes.listOpen(id),
    activeExceptions: async () => [],
    ignoreServices: [],
  });
  const simulated = createSimulatedGitOpsProvider({
    files: { [REPO]: { [FILE]: 'activate_apis = []\n' } },
  });
  const gitops = options.openChangeRequest
    ? { ...simulated, openChangeRequest: options.openChangeRequest }
    : simulated;
  const submitter = createChangeSubmitter({
    reader,
    changes,
    gitops,
    itsm: createSimulatedItsmHook(),
    audit: createInMemoryAuditLog(),
    logger: mockServices.logger.mock(),
    patcher: createBuiltInPatcher('tfvars-list', {
      filePathTemplate: 'projects/{environment}/{projectId}/apis.auto.tfvars',
      variableName: 'activate_apis',
    }),
    settings: {
      repository: REPO,
      targetBranch: 'main',
      branchPrefix: options.branchPrefix ?? 'backstage/api-allowlist',
      shadowMode: false,
      recordInItsm: true,
    },
  });
  const syncCatalog = jest.fn(async () =>
    options.syncResult === 'already-running'
      ? ({ status: 'already-running' } as const)
      : ({
          status: 'ran',
          outcome: 'ok',
          details: {},
        } as const),
  );
  const router = createApiRouter({
    httpAuth: mockServices.httpAuth({
      defaultCredentials:
        options.credentials ?? mockCredentials.user('user:default/dev'),
    }),
    permissions,
    identity,
    reader,
    submitter: options.submitter ?? submitter,
    exceptions: createExceptionRequester({
      reader,
      changes,
      audit: createInMemoryAuditLog(),
    }),
    history: createHistoryTracker({
      changes,
      ledger: directLedger(changes, createInMemoryAuditLog()),
      gitops,
      repository: REPO,
      logger: mockServices.logger.mock(),
    }).list,
    shadowMode: true,
    catalog: () => ({ catalog: testCatalog() }),
    syncCatalog,
    logger: mockServices.logger.mock(),
  });
  const server = express().use(router);
  return { server, syncCatalog, gitops: simulated };
}

const ALL = [
  gcpApiAllowlistProjectReadPermission.name,
  gcpApiAllowlistProjectTogglePermission.name,
  gcpApiAllowlistAdminManagePermission.name,
];
const READ_ONLY = [gcpApiAllowlistProjectReadPermission.name];

describe('createApiRouter', () => {
  it('lists the user projects and the catalog with the read permission', async () => {
    const { server } = app({ allow: READ_ONLY });
    const projects = await request(server).get('/v1/projects');
    expect(projects.status).toBe(200);
    expect(projects.body.items.map((p: any) => p.projectId)).toEqual([
      PROJECT_A,
    ]);
    expect(projects.body.shadowMode).toBe(true);
    expect(projects.body.items[0]).toEqual({
      projectId: PROJECT_A,
      displayName: 'A',
      environment: 'dev',
      accessLevel: 'configure',
      summary: {
        status: 'ok',
        enabledCount: 1,
        driftCount: 0,
        pendingCount: 0,
      },
    });
    const catalog = await request(server).get('/v1/catalog');
    expect(catalog.status).toBe(200);
    expect(catalog.body.catalog.entries).toHaveLength(4);
  });

  it.each([
    ['backstage/api-allowlist', 'backstage/api-allowlist'],
    // 32 characters or more without a space or a dot: gcp-core's filter would replace it.
    [
      'automation/backstage/api-allowlist',
      'automation / backstage / api-allowlist',
    ],
  ])(
    'says where to look for a branch gcp-core left under %s, in an answer that keeps it readable',
    async (branchPrefix, shown) => {
      const tried: string[] = [];
      const { server } = app({
        allow: ALL,
        branchPrefix,
        openChangeRequest: async input => {
          tried.push(input.branch);
          throw new GcpCoreError('CONFLICT', 'token=s3cret', {
            branchLeft: input.branch,
          });
        },
      });

      const res = await request(server)
        .post(`/v1/projects/${PROJECT_A}/changes`)
        .send({
          toggles: [{ service: 'allowed.googleapis.com', enable: true }],
        });

      expect(res.status).toBe(502);
      expect(res.body.error.message).toContain(
        `under the prefix ${shown} (gitops.branchPrefix) for project ${PROJECT_A}`,
      );
      expect(res.body.error.message).toContain('maybe its change request');
      expect(res.body.error.message).toMatch(/before sending again$/);
      expect(res.body.error.details).toEqual({
        reason: 'branch-left',
        branchPrefix: shown,
        projectId: PROJECT_A,
      });
      // The full name is one opaque run to gcp-core's filter: whatever is said of it must survive the filter.
      expect(JSON.stringify(res.body)).not.toContain('<redacted>');
      expect(JSON.stringify(res.body)).not.toContain('s3cret');
      expect(tried).toHaveLength(1);
    },
  );

  it('answers 403 FORBIDDEN without the read permission', async () => {
    const { server } = app({ allow: [] });
    const res = await request(server).get('/v1/projects');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('answers 404 for a project outside the user scope', async () => {
    const { server } = app({ allow: ALL });
    const res = await request(server).get(
      `/v1/projects/${PROJECT_HIDDEN}/apis`,
    );
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    const history = await request(server).get(
      `/v1/projects/${PROJECT_HIDDEN}/history`,
    );
    expect(history.status).toBe(404);
  });

  it('answers 404 for a project id of an invalid shape, even one the resolver returns', async () => {
    // Upper case is not a valid project id (creating-managing-projects); the resolver is not trusted to filter it.
    const shouting = PROJECT_A.toUpperCase();
    const { server } = app({
      allow: ALL,
      extraProjects: [
        {
          projectId: shouting,
          displayName: 'S',
          environment: 'dev',
          labels: {},
          grants: [{ principal: 'team-a@example.com', level: 'configure' }],
        },
      ],
    });
    for (const path of ['apis', 'history']) {
      const res = await request(server).get(`/v1/projects/${shouting}/${path}`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    const change = await request(server)
      .post(`/v1/projects/${shouting}/changes`)
      .send({ toggles: [{ service: 'allowed.googleapis.com', enable: true }] });
    expect(change.status).toBe(404);
  });

  it('refuses service credentials: only a signed-in user may read or change a project', async () => {
    const { server } = app({
      allow: ALL,
      credentials: mockCredentials.service('plugin:other'),
    });
    const projects = await request(server).get('/v1/projects');
    expect(projects.status).toBe(403);
    const change = await request(server)
      .post(`/v1/projects/${PROJECT_A}/changes`)
      .send({ toggles: [{ service: 'allowed.googleapis.com', enable: true }] });
    expect(change.status).toBe(403);
  });

  it('returns the switchboard rows, without toggles when the toggle permission is denied', async () => {
    const full = await request(app({ allow: ALL }).server).get(
      `/v1/projects/${PROJECT_A}/apis`,
    );
    expect(full.status).toBe(200);
    expect(full.body.canToggle).toBe(true);
    const readOnly = await request(app({ allow: READ_ONLY }).server).get(
      `/v1/projects/${PROJECT_A}/apis`,
    );
    expect(readOnly.body.canToggle).toBe(false);
    expect(readOnly.body.rows.some((r: any) => r.action === 'toggle')).toBe(
      false,
    );
  });

  it('answers 400 with issue paths only (no values) for an invalid payload', async () => {
    const { server } = app({ allow: ALL });
    const res = await request(server)
      .post(`/v1/projects/${PROJECT_A}/changes`)
      .send({ toggles: [{ service: 'secret-value-xyz', enable: 'yes' }] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
    expect(res.body.error.details.issues).toEqual([
      { path: '/toggles/0/enable', code: 'invalid_type' },
    ]);
    expect(JSON.stringify(res.body)).not.toContain('secret-value-xyz');
  });

  it('answers 400 for a malformed JSON body, not 500', async () => {
    const { server } = app({ allow: ALL });
    const res = await request(server)
      .post(`/v1/projects/${PROJECT_A}/changes`)
      .set('Content-Type', 'application/json')
      .send('{"toggles": [');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'INVALID_REQUEST',
      details: { reason: 'malformed-body' },
    });
  });

  it('answers 413 for a body over the size limit, not 500', async () => {
    const { server } = app({ allow: ALL });
    const res = await request(server)
      .post(`/v1/projects/${PROJECT_A}/changes`)
      .send({
        toggles: [{ service: 'allowed.googleapis.com', enable: true }],
        reason: 'x'.repeat(70 * 1024),
      });
    expect(res.status).toBe(413);
    expect(res.body.error).toMatchObject({
      code: 'INVALID_REQUEST',
      details: { reason: 'body-too-large' },
    });
  });

  it('answers 403 on a change without the toggle permission', async () => {
    const { server } = app({ allow: READ_ONLY });
    const res = await request(server)
      .post(`/v1/projects/${PROJECT_A}/changes`)
      .send({ toggles: [{ service: 'allowed.googleapis.com', enable: true }] });
    expect(res.status).toBe(403);
  });

  it('opens a change request (201) and shows it in the history', async () => {
    const { server } = app({ allow: ALL });
    const res = await request(server)
      .post(`/v1/projects/${PROJECT_A}/changes`)
      .send({
        toggles: [{ service: 'allowed.googleapis.com', enable: true }],
        reason: 'feature',
      });
    expect(res.status).toBe(201);
    expect(res.body.request.status).toBe('MR_OPEN');
    const history = await request(server).get(
      `/v1/projects/${PROJECT_A}/history`,
    );
    expect(history.body.items).toHaveLength(1);
    expect(history.body.items[0]).toMatchObject({
      status: 'MR_OPEN',
      mrId: '1',
      gitopsStatus: 'MR_OPEN',
    });
  });

  it('lets a batch whose request was closed without merge be submitted again (201, next branch)', async () => {
    const { server, gitops } = app({ allow: ALL });
    const batch = {
      toggles: [{ service: 'allowed.googleapis.com', enable: true }],
    };
    const first = await request(server)
      .post(`/v1/projects/${PROJECT_A}/changes`)
      .send(batch);
    expect(first.status).toBe(201);
    gitops.close({
      repository: REPO,
      id: first.body.request.mrId,
      url: first.body.request.mrUrl,
      branch: first.body.request.branch,
    });
    const history = await request(server).get(
      `/v1/projects/${PROJECT_A}/history`,
    );
    expect(history.body.items[0]).toMatchObject({ status: 'REJECTED' });

    const second = await request(server)
      .post(`/v1/projects/${PROJECT_A}/changes`)
      .send(batch);

    expect(second.status).toBe(201);
    expect(second.body.request).toMatchObject({
      status: 'MR_OPEN',
      branch: `${first.body.request.branch}-2`,
    });
  });

  it('answers 409 with its own reason when every branch of the batch is taken, never 502', async () => {
    const { server } = app({
      allow: ALL,
      openChangeRequest: async input => {
        throw new GcpCoreError('CONFLICT', `Branch ${input.branch} exists`, {
          reason: 'branch_exists',
        });
      },
    });
    const res = await request(server)
      .post(`/v1/projects/${PROJECT_A}/changes`)
      .send({ toggles: [{ service: 'allowed.googleapis.com', enable: true }] });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'branch-exists' },
    });
    expect(JSON.stringify(res.body)).not.toContain('Branch ');
  });

  it('records an exception request (201, PENDING_APPROVAL) and shows it on the row', async () => {
    const { server } = app({ allow: ALL });
    const res = await request(server)
      .post(`/v1/projects/${PROJECT_A}/exceptions`)
      .send({
        service: 'restricted.googleapis.com',
        justification: 'models, spend, data class',
      });
    expect(res.status).toBe(201);
    expect(res.body.request).toMatchObject({
      kind: 'EXCEPTION',
      status: 'PENDING_APPROVAL',
    });
    const apis = await request(server).get(`/v1/projects/${PROJECT_A}/apis`);
    expect(
      apis.body.rows.find(
        (r: any) => r.service === 'restricted.googleapis.com',
      ),
    ).toMatchObject({ pendingStatus: 'PENDING_APPROVAL', state: 'DISABLED' });
    const again = await request(server)
      .post(`/v1/projects/${PROJECT_A}/exceptions`)
      .send({ service: 'restricted.googleapis.com', justification: 'again' });
    expect(again.status).toBe(409);
    expect(again.body.error.details.reason).toBe('duplicate-pending');
  });

  it('refuses a blank justification (400) and an exception without the toggle permission (403)', async () => {
    const blank = await request(app({ allow: ALL }).server)
      .post(`/v1/projects/${PROJECT_A}/exceptions`)
      .send({ service: 'restricted.googleapis.com', justification: '  ' });
    expect(blank.status).toBe(400);
    expect(blank.body.error.details.issues).toEqual([
      { path: '/justification', code: 'too_small' },
    ]);
    const denied = await request(app({ allow: READ_ONLY }).server)
      .post(`/v1/projects/${PROJECT_A}/exceptions`)
      .send({ service: 'restricted.googleapis.com', justification: 'why' });
    expect(denied.status).toBe(403);
  });

  it('exposes only the contract fields of the project on the switchboard', async () => {
    const res = await request(app({ allow: ALL }).server).get(
      `/v1/projects/${PROJECT_A}/apis`,
    );
    expect(res.body.project).toEqual({
      projectId: PROJECT_A,
      displayName: 'A',
      environment: 'dev',
      accessLevel: 'configure',
    });
  });

  it('runs a manual catalog sync for an admin, 409 when one is already running, 403 otherwise', async () => {
    const ok = app({ allow: ALL });
    expect(
      (await request(ok.server).post('/v1/super/catalog/sync')).status,
    ).toBe(200);
    const busy = app({ allow: ALL, syncResult: 'already-running' });
    const res = await request(busy.server).post('/v1/super/catalog/sync');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    const denied = app({ allow: READ_ONLY });
    expect(
      (await request(denied.server).post('/v1/super/catalog/sync')).status,
    ).toBe(403);
    expect(denied.syncCatalog).not.toHaveBeenCalled();
  });

  it('answers 422 with the reason when the project cannot be changed as configured', async () => {
    const { server } = app({
      allow: ALL,
      submitter: {
        preview: async () => ({}),
        submit: async () => {
          throw new UnprocessableError('no environment', {
            reason: 'environment-missing',
          });
        },
      },
    });
    const res = await request(server)
      .post(`/v1/projects/${PROJECT_A}/changes`)
      .send({ toggles: [{ service: 'allowed.googleapis.com', enable: true }] });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      error: {
        code: 'UNPROCESSABLE',
        message: 'no environment',
        details: { reason: 'environment-missing' },
      },
    });
  });
});
