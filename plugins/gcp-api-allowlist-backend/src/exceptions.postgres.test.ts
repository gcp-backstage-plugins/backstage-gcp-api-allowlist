// The admin's side of an exception request (spec §4.3, #21), through the really started plugin: the queue, the
// approval with an optional expiry, the rejection with its reason, and the requester told.
import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import {
  coreServices,
  createServiceFactory,
} from '@backstage/backend-plugin-api';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { AUDIT_LOG_TABLE } from './database/migrations';
import { TEST_CATALOG_YAML } from './database/testFixtures';
import {
  createTestDatabase,
  describeWithPostgres,
} from './database/testDatabase';
import { gcpApiAllowlistPlugin } from './plugin';

const BASE = '/api/gcp-api-allowlist/v1';
const ADMIN = 'user:default/admin';
const DEV = 'user:default/dev';
const SERVICE = 'restricted.googleapis.com';
const SEEDED = 'demo-payments-dev';
const FOR_EVER = { expiresAt: null };

const user = (name: string) => ({
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'User',
  metadata: { name, namespace: 'default' },
  spec: { profile: { email: `${name}@example.com` }, memberOf: [] },
});

describeWithPostgres('exception decisions (#21)', () => {
  let stop: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of stop.reverse()) await close();
    stop = [];
  });

  async function started(
    shadow: { plugin?: boolean; core?: boolean } = {},
    live: {
      simulated?: boolean;
      gitops?: object;
      core?: object;
      noSync?: boolean;
    } = {},
  ) {
    const { knex, drop } = await createTestDatabase();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allowlist-'));
    const catalogFile = path.join(dir, 'catalog.yaml');
    fs.writeFileSync(catalogFile, TEST_CATALOG_YAML);
    const backend = await startTestBackend({
      features: [
        gcpApiAllowlistPlugin,
        mockServices.database.factory({ knex }),
        // The admin permission is the administrator's alone.
        createServiceFactory({
          service: coreServices.permissions,
          deps: { auth: coreServices.auth },
          factory: ({ auth }) => ({
            authorize: async (requests, options) =>
              requests.map(({ permission }) => ({
                result:
                  permission.name !== 'gcp.apiallowlist.admin.manage' ||
                  (auth.isPrincipal(options.credentials, 'user') &&
                    options.credentials.principal.userEntityRef === ADMIN)
                    ? AuthorizeResult.ALLOW
                    : AuthorizeResult.DENY,
              })),
            authorizeConditional: async () => {
              throw new Error('not used');
            },
          }),
        }),
        mockServices.httpAuth.factory(),
        catalogServiceMock.factory({ entities: [user('dev'), user('admin')] }),
        mockServices.rootConfig.factory({
          data: {
            app: { baseUrl: 'https://backstage.example.com' },
            gcpCore: {
              ...(shadow.core === undefined ? {} : { shadowMode: shadow.core }),
              ...live.core,
              accessResolver: {
                simulated: {
                  adminPrincipals: ['dev@example.com', 'admin@example.com'],
                },
              },
            },
            gcpApiAllowlist: {
              simulated: live.simulated ?? true,
              ...(live.gitops ? { gitops: live.gitops } : {}),
              ...(shadow.plugin === undefined
                ? {}
                : { shadowMode: shadow.plugin }),
              itsm: { recordExceptionDecisions: true },
              catalog: { source: 'local', filePath: catalogFile },
            },
          },
        }),
      ],
    });
    stop.push(drop, async () => {
      await backend.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { server } = backend;
    const as = (ref: string) => ({
      Authorization: mockCredentials.user.header(ref),
    });
    const post = (url: string, ref: string, body: object = {}) =>
      request(server).post(`${BASE}${url}`).set(as(ref)).send(body);
    const get = (url: string, ref: string) =>
      request(server).get(`${BASE}${url}`).set(as(ref));
    if (!live.noSync) await post('/super/catalog/sync', ADMIN);
    const project = (await get('/projects', DEV)).body.items[0]?.projectId;
    const ask = async (ref = DEV) =>
      (
        await post(`/projects/${project}/exceptions`, ref, {
          service: SERVICE,
          justification: 'Forecasting model, internal data',
        })
      ).body.request;
    const audit = async (action: string) =>
      (await knex(AUDIT_LOG_TABLE).where({ action }).orderBy('id')).map(
        row => row.details_json,
      );
    return { knex, server, project, ask, post, get, audit };
  }

  // Either switch keeps every effect of a decision inside: merge request, ticket, message.
  it.each([
    ['the plugin’s', { plugin: true, core: false }],
    ['gcp-core’s', { plugin: false, core: true }],
  ])(
    'records no ticket and sends nothing with %s shadow mode alone',
    async (_switch, shadow) => {
      const a = await started(shadow);
      const first = await a.ask();
      await a.post(`/super/exceptions/${first.id}/approve`, ADMIN, FOR_EVER);
      const second = await a.ask();
      await a.post(`/super/exceptions/${second.id}/reject`, ADMIN, {
        reason: 'Not now',
      });
      const rows = await a.knex('api_change_requests').orderBy('id');
      expect(rows.map(r => r.status)).toEqual(['REJECTED', 'REJECTED']);
      expect(rows.map(r => r.itsm_ticket_key)).toEqual([null, null]);
      expect(rows.map(r => r.mr_url)).toEqual([null, null]);
      expect(await a.knex('api_exceptions').select()).toEqual([]);
      expect(await a.audit('gcp-api-allowlist.exception.notify')).toMatchObject(
        [{ outcome: 'skipped' }, { outcome: 'skipped' }],
      );
    },
  );

  it('lets one of two approvals sent at once through', async () => {
    const a = await started();
    const asked = await a.ask();
    const both = await Promise.all([
      a.post(`/super/exceptions/${asked.id}/approve`, ADMIN, FOR_EVER),
      a.post(`/super/exceptions/${asked.id}/approve`, ADMIN, FOR_EVER),
    ]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await a.audit('gcp-api-allowlist.exception.approve')).toHaveLength(
      1,
    );
  });

  it('tells an administrator whether a decision will be a dry run', async () => {
    const a = await started();
    expect((await a.get('/me', ADMIN)).body.dryRun).toBe(true);
    expect((await a.get('/me', DEV)).body.dryRun).toBeUndefined();
  });

  // "No expiry" is said, never guessed from a date that is missing or wrong.
  it.each([
    ['nothing', {}],
    ['half a date', { expiresAt: '2100-01' }],
    ['an empty date', { expiresAt: '' }],
    ['a date that does not exist', { expiresAt: '2100-02-30T00:00:00.000Z' }],
  ])('refuses an approval that says %s about its expiry', async (_n, body) => {
    const a = await started();
    const asked = await a.ask();
    const res = await a.post(
      `/super/exceptions/${asked.id}/approve`,
      ADMIN,
      body,
    );
    expect(res.status).toBe(400);
    expect((await a.get('/super/exceptions', ADMIN)).body.total).toBe(1);
  });

  it('says who is an administrator', async () => {
    const a = await started();
    expect((await a.get('/me', ADMIN)).body).toMatchObject({
      admin: true,
      email: 'admin@example.com',
    });
    expect((await a.get('/me', DEV)).body).toEqual({ admin: false });
  });

  it('refuses the queue and the decisions without the admin permission', async () => {
    const a = await started();
    const asked = await a.ask();
    for (const res of [
      await a.get('/super/exceptions', DEV),
      await a.post(`/super/exceptions/${asked.id}/approve`, DEV),
      await a.post(`/super/exceptions/${asked.id}/reject`, DEV, {
        reason: 'no',
      }),
    ]) {
      expect(res.status).toBe(403);
    }
  });

  it('lists the pending requests, a page at a time, filtered by project', async () => {
    const a = await started();
    const asked = await a.ask();
    const queue = await a.get('/super/exceptions', ADMIN);
    expect(queue.status).toBe(200);
    expect(queue.body).toMatchObject({
      total: 1,
      items: [
        {
          id: asked.id,
          projectId: a.project,
          actorEmail: 'dev@example.com',
          apisToEnable: [SERVICE],
          justification: 'Forecasting model, internal data',
          status: 'PENDING_APPROVAL',
        },
      ],
    });
    const other = await a.get('/super/exceptions?project=nope', ADMIN);
    expect(other.body).toEqual({ total: 0, items: [] });
    const next = await a.get('/super/exceptions?page=2&pageSize=1', ADMIN);
    expect(next.body).toEqual({ total: 1, items: [] });
    expect((await a.get('/super/exceptions?page=0', ADMIN)).status).toBe(400);
  });

  it('approves with an expiry: recorded, audited, the requester told, a dry run in shadow mode', async () => {
    const a = await started();
    const asked = await a.ask();
    const res = await a.post(`/super/exceptions/${asked.id}/approve`, ADMIN, {
      expiresAt: '2100-01-31T00:00:00.000Z',
    });
    expect(res.body.error).toBeUndefined();
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({
      status: 'REJECTED',
      shadow: true,
      approvedBy: 'admin@example.com',
    });
    // A dry run leaves no active exception behind: the drift is judged as if nothing had been approved.
    expect(await a.knex('api_exceptions').select()).toEqual([]);
    expect(await a.audit('gcp-api-allowlist.exception.approve')).toMatchObject([
      { requestId: asked.id, expiresAt: '2100-01-31T00:00:00.000Z' },
    ]);
    // Shadow mode: no message leaves.
    expect(await a.audit('gcp-api-allowlist.exception.notify')).toMatchObject([
      { requestId: asked.id, outcome: 'skipped', reason: 'shadow' },
    ]);
    expect((await a.get('/super/exceptions', ADMIN)).body.total).toBe(0);
    expect(
      (await a.get('/super/exceptions?status=decided', ADMIN)).body.total,
    ).toBe(1);
  });

  it('refuses an expiry in the past', async () => {
    const a = await started();
    const asked = await a.ask();
    const res = await a.post(`/super/exceptions/${asked.id}/approve`, ADMIN, {
      expiresAt: '2001-01-01T00:00:00.000Z',
    });
    expect(res.status).toBe(400);
  });

  it('rejects with a reason, which the requester reads in the history', async () => {
    const a = await started();
    const asked = await a.ask();
    const blank = await a.post(`/super/exceptions/${asked.id}/reject`, ADMIN, {
      reason: '  ',
    });
    expect(blank.status).toBe(400);

    const res = await a.post(`/super/exceptions/${asked.id}/reject`, ADMIN, {
      reason: 'Use the shared project instead',
    });

    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({
      status: 'REJECTED',
      shadow: false,
      decisionReason: 'Use the shared project instead',
    });
    const history = await a.get(`/projects/${a.project}/history`, DEV);
    expect(history.body.items[0]).toMatchObject({
      gitopsStatus: 'REJECTED',
      decisionReason: 'Use the shared project instead',
    });
    expect(await a.audit('gcp-api-allowlist.exception.reject')).toMatchObject([
      { requestId: asked.id },
    ]);
    expect(await a.audit('gcp-api-allowlist.exception.notify')).toHaveLength(1);
    expect(await a.knex('api_exceptions').select()).toEqual([]);
  });

  it('decides a request once, and not one that is not there', async () => {
    const a = await started();
    const asked = await a.ask();
    const reject = () =>
      a.post(`/super/exceptions/${asked.id}/reject`, ADMIN, { reason: 'no' });
    expect((await reject()).status).toBe(200);
    const again = await a.post(
      `/super/exceptions/${asked.id}/approve`,
      ADMIN,
      FOR_EVER,
    );
    expect(again.status).toBe(409);
    expect(again.body.error.details).toEqual({ reason: 'already-decided' });
    expect(
      (await a.post('/super/exceptions/999/approve', ADMIN, FOR_EVER)).status,
    ).toBe(404);
    expect(
      (await a.post('/super/exceptions/abc/approve', ADMIN, FOR_EVER)).status,
    ).toBe(404);
  });

  // Operator, on #21: allowed, always an explicit decision, and recorded in the audit log as GCA records it.
  it('lets a holder of the approval permission decide their own request, and records that it was theirs', async () => {
    const a = await started();
    const own = await a.ask(ADMIN);
    // Asked by an administrator, it still waits for a decision.
    expect(own.status).toBe('PENDING_APPROVAL');
    const approved = await a.post(
      `/super/exceptions/${own.id}/approve`,
      ADMIN,
      FOR_EVER,
    );
    expect(approved.status).toBe(200);
    expect(await a.audit('gcp-api-allowlist.exception.approve')).toMatchObject([
      { ownRequest: true },
    ]);
    const second = await a.ask(ADMIN);
    const rejected = await a.post(
      `/super/exceptions/${second.id}/reject`,
      ADMIN,
      { reason: 'Not needed' },
    );
    expect(rejected.status).toBe(200);
    const other = await a.ask(DEV);
    await a.post(`/super/exceptions/${other.id}/reject`, ADMIN, {
      reason: 'No',
    });
    expect(await a.audit('gcp-api-allowlist.exception.reject')).toMatchObject([
      { ownRequest: true },
      { ownRequest: false },
    ]);
    const journal = await a.post('/super/audit/search', ADMIN, {
      action: 'gcp-api-allowlist.exception.approve',
    });
    expect(journal.body.items[0].ownRequest).toBe(true);
    const csv = await a.post('/super/audit/export', ADMIN, {
      action: 'gcp-api-allowlist.exception.reject',
    });
    const [header, ...lines] = csv.text.trim().split('\r\n');
    expect(header).toContain('Own request');
    expect(
      lines.map(l => l.split(',')[header.split(',').indexOf('Own request')]),
    ).toEqual(['no', 'yes']);
  });

  // A simulated plugin knows no merge request it did not open: "unreadable", never "closed".
  it('does not take a merge request its simulator never opened for a closed one', async () => {
    const a = await started();
    const asked = await a.ask();
    await a
      .knex('api_change_requests')
      .where({ id: asked.id })
      .update({ branch: 'change/one', mr_id: '999' });
    const res = await a.post(`/super/exceptions/${asked.id}/reject`, ADMIN, {
      reason: 'no',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({
      reason: 'merge-request-unreadable',
    });
  });

  // Nothing tested gcp-core's simulated clients: with writes on, they alone make a decision a dry run.
  it('says sample data and decides as a dry run with gcp-core’s simulated clients alone, writes on', async () => {
    const a = await started(
      { plugin: false, core: false },
      {
        simulated: false,
        gitops: { targetRepoUrl: 'https://git.example.com/infra/gcp' },
        core: {
          gitops: {
            provider: 'gitlab',
            baseUrl: 'https://git.example.com',
            token: 'not-a-token',
          },
          itsm: { mode: 'log' },
        },
        noSync: true,
      },
    );
    expect((await a.get('/me', ADMIN)).body.dryRun).toBe(true);
    expect((await a.get('/projects', DEV)).body).toMatchObject({
      // Writes are on, the states are invented: nothing is sent.
      shadowMode: true,
      sampleData: true,
      dryRunReason: 'simulated-states',
    });
    // And the decision itself: nothing is sent for it.
    const now = new Date();
    const [row] = await a
      .knex('api_change_requests')
      .insert({
        project_id: SEEDED,
        actor_email: 'dev@example.com',
        kind: 'EXCEPTION',
        apis_enable_json: JSON.stringify([SERVICE]),
        apis_disable_json: '[]',
        status: 'PENDING_APPROVAL',
        created_at: now,
        updated_at: now,
      })
      .returning('id');
    await a.post(`/super/exceptions/${row.id}/reject`, ADMIN, { reason: 'no' });
    expect(await a.audit('gcp-api-allowlist.exception.notify')).toMatchObject([
      { outcome: 'skipped', reason: 'shadow' },
    ]);
  });
});
