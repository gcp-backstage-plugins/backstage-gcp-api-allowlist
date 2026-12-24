import { AuthorizeResult } from '@backstage/plugin-permission-common';
import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import {
  createTestDatabase,
  describeWithPostgres,
} from './database/testDatabase';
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
        const id = projects.body.items[0].projectId;
        const apis = await request(server).get(
          `/api/gcp-api-allowlist/v1/projects/${id}/apis`,
        );
        expect(apis.status).toBe(200);
        expect(apis.body.status).toBe('ok');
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
  },
);
