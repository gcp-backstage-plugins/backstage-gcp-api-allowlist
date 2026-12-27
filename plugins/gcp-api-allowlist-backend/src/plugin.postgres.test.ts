import { AuthorizeResult } from '@backstage/plugin-permission-common';
import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import {
  coreServices,
  createServiceFactory,
} from '@backstage/backend-plugin-api';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import {
  createTestDatabase,
  describeWithPostgres,
} from './database/testDatabase';
import { AUDIT_LOG_TABLE } from './database/migrations';
import { TEST_CATALOG_YAML } from './database/testFixtures';
import { gcpApiAllowlistPlugin } from './plugin';

describeWithPostgres(
  'gcpApiAllowlistPlugin, configured (PostgreSQL 16)',
  () => {
    it('migrates, syncs the catalog on demand and serves the simulated switchboard', async () => {
      const { knex, drop } = await createTestDatabase();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allowlist-'));
      const catalogFile = path.join(dir, 'catalog.yaml');
      fs.writeFileSync(catalogFile, TEST_CATALOG_YAML);
      const logger = mockServices.logger.mock();
      try {
        const { server } = await startTestBackend({
          features: [
            gcpApiAllowlistPlugin,
            logger.factory,
            mockServices.database.factory({ knex }),
            mockServices.permissions.factory({ result: AuthorizeResult.ALLOW }),
            mockServices.httpAuth.factory({
              defaultCredentials: mockCredentials.user('user:default/dev'),
            }),
            catalogServiceMock.factory({
              entities: [
                {
                  apiVersion: 'backstage.io/v1alpha1',
                  kind: 'User',
                  metadata: { name: 'dev', namespace: 'default' },
                  spec: { profile: { email: 'dev@example.com' }, memberOf: [] },
                },
              ],
            }),
            mockServices.rootConfig.factory({
              data: {
                gcpApiAllowlist: {
                  simulated: true,
                  catalog: { source: 'local', filePath: catalogFile },
                  gitops: {
                    targetRepoUrl: 'https://git.example.com/infra/gcp',
                    autoMergeAllowedTier: true,
                  },
                },
              },
            }),
          ],
        });

        const before = await request(server).get(
          '/api/gcp-api-allowlist/v1/health',
        );
        expect(before.body).toMatchObject({
          status: 'degraded',
          shadowMode: true,
          checks: { database: 'ok', catalog: 'missing', resolver: 'unknown' },
        });

        const sync = await request(server).post(
          '/api/gcp-api-allowlist/v1/super/catalog/sync',
        );
        expect(sync.status).toBe(200);
        expect(sync.body).toMatchObject({ status: 'ran', outcome: 'ok' });

        const catalog = await request(server).get(
          '/api/gcp-api-allowlist/v1/catalog',
        );
        expect(catalog.body.catalog.entries).toHaveLength(4);

        const projects = await request(server).get(
          '/api/gcp-api-allowlist/v1/projects',
        );
        expect(projects.status).toBe(200);
        expect(projects.body.items.length).toBeGreaterThan(0);
        expect(projects.body.shadowMode).toBe(true);
        // Invented states and drift say so, in the API and at start, not only once a change is sent (#15).
        expect(projects.body.sampleData).toBe(true);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(/sample data.*invented/i),
        );
        const id = projects.body.items[0].projectId;
        const apis = await request(server).get(
          `/api/gcp-api-allowlist/v1/projects/${id}/apis`,
        );
        expect(apis.status).toBe(200);
        expect(apis.body.status).toBe('ok');
        expect(apis.body.sampleData).toBe(true);
        // Shadow mode: nothing to announce about auto-merge, even with the switch on (#34).
        expect(apis.body.autoMerge).toBeUndefined();
        expect(
          apis.body.rows.find((r: any) => r.service === 'locked.googleapis.com')
            ?.state,
        ).toBe('ENABLED');

        const exception = await request(server)
          .post(`/api/gcp-api-allowlist/v1/projects/${id}/exceptions`)
          .send({
            service: 'restricted.googleapis.com',
            justification: 'models, spend, data class',
          });
        // The simulated resolver grants this user (no group) read access only: the route is wired and refuses.
        expect(exception.status).toBe(403);
        expect(exception.body.error.code).toBe('FORBIDDEN');
        const history = await request(server).get(
          `/api/gcp-api-allowlist/v1/projects/${id}/history`,
        );
        expect(history.status).toBe(200);
        expect(history.body.items).toEqual([]);

        const after = await request(server).get(
          '/api/gcp-api-allowlist/v1/health',
        );
        expect(after.body).toMatchObject({
          status: 'ok',
          checks: { database: 'ok', catalog: 'ok', resolver: 'ok' },
        });
        const calls = await knex('api_call_telemetry').select(
          'target',
          'operation',
          'origin',
          'outcome',
        );
        expect(calls).toEqual(
          expect.arrayContaining([
            {
              target: 'serviceusage',
              operation: 'services.list',
              origin: 'UX',
              outcome: 'ok',
            },
          ]),
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        await drop();
      }
    });

    it('serves on a second instance the catalog a first instance synced, on the same database', async () => {
      const { knex, drop } = await createTestDatabase();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allowlist-'));
      const catalogFile = path.join(dir, 'catalog.yaml');
      fs.writeFileSync(catalogFile, TEST_CATALOG_YAML);
      const start = () =>
        startTestBackend({
          features: [
            gcpApiAllowlistPlugin,
            mockServices.database.factory({ knex }),
            mockServices.permissions.factory({ result: AuthorizeResult.ALLOW }),
            mockServices.httpAuth.factory({
              defaultCredentials: mockCredentials.user('user:default/dev'),
            }),
            catalogServiceMock.factory({
              entities: [
                {
                  apiVersion: 'backstage.io/v1alpha1',
                  kind: 'User',
                  metadata: { name: 'dev', namespace: 'default' },
                  spec: { profile: { email: 'dev@example.com' }, memberOf: [] },
                },
              ],
            }),
            mockServices.rootConfig.factory({
              data: {
                gcpApiAllowlist: {
                  simulated: true,
                  catalog: { source: 'local', filePath: catalogFile },
                },
              },
            }),
          ],
        });
      try {
        const a = await start();
        const b = await start();
        const tierOnB = async () =>
          (
            await request(b.server).get('/api/gcp-api-allowlist/v1/catalog')
          ).body.catalog?.entries.find(
            (e: any) => e.service === 'allowed.googleapis.com',
          )?.tier;

        await request(a.server).post(
          '/api/gcp-api-allowlist/v1/super/catalog/sync',
        );
        expect(await tierOnB()).toBe('allowed');

        fs.writeFileSync(
          catalogFile,
          TEST_CATALOG_YAML.replace('tier: allowed', 'tier: forbidden'),
        );
        await request(a.server).post(
          '/api/gcp-api-allowlist/v1/super/catalog/sync',
        );
        expect(await tierOnB()).toBe('forbidden');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        await drop();
      }
    });

    it('refuses a user whose catalog e-mail is outside the suite format and logs the address once, from the identity resolver', async () => {
      const { knex, drop } = await createTestDatabase();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allowlist-'));
      const catalogFile = path.join(dir, 'catalog.yaml');
      fs.writeFileSync(catalogFile, TEST_CATALOG_YAML);
      const logger = mockServices.logger.mock();
      try {
        const { server } = await startTestBackend({
          features: [
            gcpApiAllowlistPlugin,
            logger.factory,
            mockServices.database.factory({ knex }),
            mockServices.permissions.factory({ result: AuthorizeResult.ALLOW }),
            mockServices.httpAuth.factory({
              defaultCredentials: mockCredentials.user('user:default/dev'),
            }),
            catalogServiceMock.factory({
              entities: [
                {
                  apiVersion: 'backstage.io/v1alpha1',
                  kind: 'User',
                  metadata: { name: 'dev', namespace: 'default' },
                  spec: { profile: { email: 'x-@example.com' }, memberOf: [] },
                },
              ],
            }),
            mockServices.rootConfig.factory({
              data: {
                gcpApiAllowlist: {
                  simulated: true,
                  catalog: { source: 'local', filePath: catalogFile },
                },
              },
            }),
          ],
        });

        for (let i = 0; i < 2; i++) {
          const res = await request(server).get(
            '/api/gcp-api-allowlist/v1/projects',
          );
          expect(res.status).toBe(401);
          expect(res.body.error.code).toBe('UNAUTHENTICATED');
        }
        const refused = logger.warn.mock.calls.filter(([message]) =>
          String(message).includes(
            "an e-mail outside the suite's e-mail format was ignored",
          ),
        );
        expect(refused).toHaveLength(1);
        expect(refused[0][1]).toMatchObject({ source: 'identity' });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        await drop();
      }
    });

    it('patches the file mapped to a project, and refuses the project whose template path it takes', async () => {
      const { knex, drop } = await createTestDatabase();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allowlist-'));
      const catalogFile = path.join(dir, 'catalog.yaml');
      fs.writeFileSync(catalogFile, TEST_CATALOG_YAML);
      const group = (name: string) => ({
        apiVersion: 'backstage.io/v1alpha1',
        kind: 'Group',
        metadata: { name, namespace: 'default' },
        spec: {
          type: 'team',
          children: [],
          profile: { email: `${name}@example.com` },
        },
      });
      try {
        const { server } = await startTestBackend({
          features: [
            gcpApiAllowlistPlugin,
            mockServices.database.factory({ knex }),
            mockServices.permissions.factory({ result: AuthorizeResult.ALLOW }),
            mockServices.httpAuth.factory({
              defaultCredentials: mockCredentials.user('user:default/dev'),
            }),
            // The groups of a signed-in user are their ownership references.
            createServiceFactory({
              service: coreServices.userInfo,
              deps: {},
              factory: () => ({
                getUserInfo: async () => ({
                  userEntityRef: 'user:default/dev',
                  ownershipEntityRefs: [
                    'group:default/team-payments',
                    'group:default/team-search',
                  ],
                }),
              }),
            }),
            catalogServiceMock.factory({
              entities: [
                group('team-payments'),
                group('team-search'),
                {
                  apiVersion: 'backstage.io/v1alpha1',
                  kind: 'User',
                  metadata: { name: 'dev', namespace: 'default' },
                  spec: {
                    profile: { email: 'dev@example.com' },
                    memberOf: [],
                  },
                },
              ],
            }),
            mockServices.rootConfig.factory({
              data: {
                gcpApiAllowlist: {
                  simulated: true,
                  catalog: { source: 'local', filePath: catalogFile },
                  gitops: {
                    targetRepoUrl: 'https://git.example.com/infra/gcp',
                    projectFiles: {
                      'demo-payments-dev':
                        'projects/{environment}/demo-search-dev/apis.auto.tfvars',
                    },
                  },
                },
              },
            }),
          ],
        });
        await request(server).post(
          '/api/gcp-api-allowlist/v1/super/catalog/sync',
        );
        // Toggles the allowed API of a project from whatever state the simulated project has it in.
        const change = async (projectId: string) => {
          const base = `/api/gcp-api-allowlist/v1/projects/${projectId}`;
          const apis = await request(server).get(`${base}/apis`);
          const row = apis.body.rows.find(
            (r: any) => r.service === 'allowed.googleapis.com',
          );
          return request(server)
            .post(`${base}/changes`)
            .send({
              toggles: [
                { service: row.service, enable: row.state !== 'ENABLED' },
              ],
            });
        };

        // The simulated provider holds no file: the audit log names the file that would have been patched.
        const mapped = await change('demo-payments-dev');
        // The plugin's own simulator: nothing was looked at, so not `iac-file-missing`, and both keys are named.
        expect(mapped.body.error.details).toMatchObject({
          reason: 'provider-simulated',
          simulated: {
            configure:
              'gcpApiAllowlist.simulated: false, and gcpCore.gitops.provider (gitlab or github)',
          },
        });
        expect(mapped.body.error.message).toBe(
          'the Git provider is simulated, nothing was tested: set gcpApiAllowlist.simulated: false, and gcpCore.gitops.provider (gitlab or github)',
        );
        expect(JSON.stringify(await knex(AUDIT_LOG_TABLE).select())).toContain(
          'projects/dev/demo-search-dev/apis.auto.tfvars',
        );
        const shared = await change('demo-search-dev');
        expect(shared.status).toBe(422);
        expect(shared.body.error.details).toEqual({
          reason: 'iac-file-shared',
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        await drop();
      }
    });
  },
);

describeWithPostgres(
  'gcpApiAllowlistPlugin, simulated, with no Git settings',
  () => {
    // What the playbook proposes to try the screens without cloud access: a change can be sent, as a dry run.
    it.each([
      ['tfvars-list', 'activate_apis'],
      ['tfvars-list', 'project.services'],
      ['yaml-list', 'gcp.enabled_apis'],
      ['json-list', 'gcp.enabled_apis'],
    ])(
      'records a dry run of a change, with %s and %s',
      async (patcher, variableName) => {
        const { knex, drop } = await createTestDatabase();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allowlist-'));
        const catalogFile = path.join(dir, 'catalog.yaml');
        fs.writeFileSync(catalogFile, TEST_CATALOG_YAML);
        try {
          const { server } = await startTestBackend({
            features: [
              gcpApiAllowlistPlugin,
              mockServices.database.factory({ knex }),
              mockServices.permissions.factory({
                result: AuthorizeResult.ALLOW,
              }),
              mockServices.httpAuth.factory({
                defaultCredentials: mockCredentials.user('user:default/dev'),
              }),
              catalogServiceMock.factory({
                entities: [
                  {
                    apiVersion: 'backstage.io/v1alpha1',
                    kind: 'User',
                    metadata: { name: 'dev', namespace: 'default' },
                    spec: {
                      profile: { email: 'dev@example.com' },
                      memberOf: [],
                    },
                  },
                ],
              }),
              mockServices.rootConfig.factory({
                data: {
                  gcpCore: {
                    accessResolver: {
                      simulated: { adminPrincipals: ['dev@example.com'] },
                    },
                  },
                  gcpApiAllowlist: {
                    simulated: true,
                    catalog: { source: 'local', filePath: catalogFile },
                    gitops: { patcher, variableName },
                  },
                },
              }),
            ],
          });
          const base = '/api/gcp-api-allowlist/v1';
          await request(server).post(`${base}/super/catalog/sync`);
          const projects = await request(server).get(`${base}/projects`);
          const id = projects.body.items[0].projectId;
          const rows = (
            await request(server).get(`${base}/projects/${id}/apis`)
          ).body.rows;
          const row = rows.find(
            (r: any) => r.service === 'allowed.googleapis.com',
          );

          const res = await request(server)
            .post(`${base}/projects/${id}/changes`)
            .send({
              toggles: [
                { service: row.service, enable: row.state !== 'ENABLED' },
              ],
            });

          expect(res.body.error).toBeUndefined();
          expect(res.status).toBe(201);
          expect(res.body.request).toMatchObject({
            status: 'REJECTED',
            shadow: true,
          });
          const history = await request(server).get(
            `${base}/projects/${id}/history`,
          );
          expect(history.body.items[0]).toMatchObject({
            gitopsStatus: 'DRY_RUN',
          });
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
          await drop();
        }
      },
    );
  },
);
