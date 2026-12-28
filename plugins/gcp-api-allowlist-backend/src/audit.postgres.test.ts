// The journal and its CSV export (spec §4.3, #24), through the really started plugin.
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

const user = (name: string) => ({
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'User',
  metadata: { name, namespace: 'default' },
  spec: { profile: { email: `${name}@example.com` }, memberOf: [] },
});

describeWithPostgres('the journal (#24)', () => {
  let stop: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of stop.reverse()) await close();
    stop = [];
  });

  async function started() {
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
              accessResolver: {
                simulated: {
                  adminPrincipals: ['dev@example.com', 'admin@example.com'],
                },
              },
            },
            gcpApiAllowlist: {
              simulated: true,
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
    await post('/super/catalog/sync', ADMIN);
    const project = (await get('/projects', DEV)).body.items[0].projectId;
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

  /** A dry run with a reason a spreadsheet would run, then an exception asked and rejected. */
  async function journal() {
    const a = await started();
    const rows = (await a.get(`/projects/${a.project}/apis`, DEV)).body.rows;
    const api = rows.find((r: any) => r.service === 'allowed.googleapis.com');
    await a.post(`/projects/${a.project}/changes`, DEV, {
      toggles: [{ service: api.service, enable: api.state !== 'ENABLED' }],
      reason: '=HYPERLINK("https://evil.example.com")',
    });
    const asked = await a.ask();
    await a.post(`/super/exceptions/${asked.id}/reject`, ADMIN, {
      reason: 'Not now',
    });
    return a;
  }

  it('is for administrators only, as is its export', async () => {
    const a = await started();
    expect((await a.post('/super/audit/search', DEV)).status).toBe(403);
    expect((await a.post('/super/audit/export', DEV)).status).toBe(403);
  });

  // An address is filtered by: it must not reach a URL, so an access log.
  it('records who asked for a catalog sync and what it gave', async () => {
    const a = await started();
    const before = (await a.audit('gcp-api-allowlist.catalog.sync')).length;
    await a.post('/super/catalog/sync', DEV);
    await a.post('/super/catalog/sync', ADMIN);
    const entries = await a.audit('gcp-api-allowlist.catalog.sync');
    expect(entries).toHaveLength(before + 1);
    expect(entries[entries.length - 1]).toEqual({ outcome: 'ok' });
    const listed = await a.post('/super/audit/search', ADMIN, {
      action: 'gcp-api-allowlist.catalog.sync',
    });
    expect(listed.body.items[0]).toMatchObject({
      actor: 'admin@example.com',
      project: '*',
      outcome: 'ok',
    });
  });

  it('takes its filters in the body, never in the URL', async () => {
    const a = await started();
    for (const url of ['/super/audit', '/super/audit.csv']) {
      const res = await a.get(`${url}?actor=dev%40example.com`, ADMIN);
      expect(res.status).toBe(404);
    }
    for (const url of ['/super/audit/search', '/super/audit/export']) {
      const res = await a.post(`${url}?actor=nobody%40example.com`, ADMIN);
      expect(res.status).toBe(200);
    }
  });

  it('lists the entries, newest first, a page at a time, with the actions to filter by', async () => {
    const a = await journal();
    const res = await a.post('/super/audit/search', ADMIN, { pageSize: 2 });
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.total).toBeGreaterThan(3);
    expect(res.body.actions).toEqual(
      expect.arrayContaining([
        'gcp-api-allowlist.change.open',
        'gcp-api-allowlist.exception.reject',
      ]),
    );
    const dates = res.body.items.map((i: any) => i.occurredAt);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it('says the APIs of each entry and filters by who, what, project and day', async () => {
    const a = await journal();
    const by = async (filter: object) =>
      (await a.post('/super/audit/search', ADMIN, filter)).body;
    const opened = await by({ action: 'gcp-api-allowlist.change.open' });
    expect(opened.total).toBe(1);
    expect(opened.items[0]).toMatchObject({
      actor: 'dev@example.com',
      project: a.project,
      dryRun: true,
      apis: [expect.stringMatching(/^[+-]allowed\.googleapis\.com$/)],
    });
    expect((await by({ actor: 'Admin@example.com' })).total).toBeGreaterThan(0);
    expect((await by({ actor: 'nobody@example.com' })).total).toBe(0);
    expect((await by({ project: a.project })).total).toBeGreaterThan(3);
    expect((await by({ project: 'nowhere' })).total).toBe(0);
    const today = new Date().toISOString().slice(0, 10);
    expect((await by({ from: today, to: today })).total).toBeGreaterThan(3);
    expect((await by({ to: '2001-01-01' })).total).toBe(0);
    expect(
      (await a.post('/super/audit/search', ADMIN, { from: 'yesterday' }))
        .status,
    ).toBe(400);
  });

  it('exports every matching row as CSV, safe for a spreadsheet, and records the export', async () => {
    const a = await journal();
    const res = await a.post('/super/audit/export', ADMIN, {
      action: 'gcp-api-allowlist.change.open',
      delimiter: ';',
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('attachment');
    const lines = res.text.trim().split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Date;Actor;Action;Project');
    expect(lines[1]).toContain("'=HYPERLINK");
    expect(lines[1]).toContain('enable allowed.googleapis.com');
    expect(await a.audit('gcp-api-allowlist.audit.export')).toHaveLength(1);
  });
});
