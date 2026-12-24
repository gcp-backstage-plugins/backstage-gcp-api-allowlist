import {
  coreServices,
  createServiceFactory,
} from '@backstage/backend-plugin-api';
import { mockServices, startTestBackend } from '@backstage/backend-test-utils';
import request from 'supertest';
import { gcpApiAllowlistPlugin } from './plugin';

describe('gcpApiAllowlistPlugin', () => {
  it('registers under the id gcp-api-allowlist and answers GET /v1/health without credentials', async () => {
    const { server } = await startTestBackend({
      features: [gcpApiAllowlistPlugin],
    });

    const res = await request(server).get('/api/gcp-api-allowlist/v1/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      modes: { plugin: 'unconfigured' },
      checks: {},
    });
  });

  it('stays up and reports degraded when the database is unreachable at start', async () => {
    const logger = mockServices.logger.mock();
    const { server } = await startTestBackend({
      features: [
        gcpApiAllowlistPlugin,
        logger.factory,
        createServiceFactory({
          service: coreServices.database,
          deps: {},
          factory: () => ({
            getClient: async () => {
              throw new Error('connect ECONNREFUSED db.internal.test:5432');
            },
          }),
        }),
        mockServices.rootConfig.factory({
          data: {
            gcpApiAllowlist: {
              simulated: true,
              catalog: { source: 'local', filePath: 'catalog.yaml' },
            },
          },
        }),
      ],
    });

    const res = await request(server).get('/api/gcp-api-allowlist/v1/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'degraded',
      checks: { database: 'unreachable' },
    });
    expect(JSON.stringify(res.body)).not.toContain('db.internal.test');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('database is unreachable'),
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(
      'db.internal.test',
    );
    const projects = await request(server).get(
      '/api/gcp-api-allowlist/v1/projects',
    );
    expect(projects.status).toBe(404);
  });

  it.each([
    ['the plugin', { shadowMode: true }, { shadowMode: false }],
    ['gcp-core', { shadowMode: false }, { shadowMode: true }],
  ])(
    'keeps shadow mode on when only %s asks for it: either switch is enough, shadow wins',
    async (_label, allowlist, gcpCore) => {
      const { server } = await startTestBackend({
        features: [
          gcpApiAllowlistPlugin,
          createServiceFactory({
            service: coreServices.database,
            deps: {},
            factory: () => ({
              getClient: async () => {
                throw new Error('no database in this test');
              },
            }),
          }),
          mockServices.rootConfig.factory({
            data: {
              gcpCore,
              gcpApiAllowlist: {
                simulated: true,
                catalog: { source: 'local', filePath: 'catalog.yaml' },
                ...allowlist,
              },
            },
          }),
        ],
      });

      const res = await request(server).get('/api/gcp-api-allowlist/v1/health');

      expect(res.body).toMatchObject({ shadowMode: true });
    },
  );

  it('logs one warning and still starts when there is no gcpApiAllowlist section', async () => {
    const logger = mockServices.logger.mock();
    await startTestBackend({
      features: [gcpApiAllowlistPlugin, logger.factory],
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('not configured'),
    );
  });

  it.each([
    [
      'the plugin simulated',
      { simulated: true },
      {
        shadowMode: false,
        gitops: {
          provider: 'gitlab',
          baseUrl: 'https://git.example.com',
          token: 'not-a-token',
        },
      },
    ],
    ['gcp-core GitOps simulated (its default)', {}, { shadowMode: false }],
  ])(
    'refuses to start with shadow mode off and %s: a write would only be pretended',
    async (_label, allowlist, gcpCore) => {
      await expect(
        startTestBackend({
          features: [
            gcpApiAllowlistPlugin,
            mockServices.rootConfig.factory({
              data: {
                gcpCore,
                gcpApiAllowlist: {
                  shadowMode: false,
                  catalog: { source: 'local', filePath: 'catalog.yaml' },
                  ...allowlist,
                },
              },
            }),
          ],
        }),
      ).rejects.toThrow(/shadowMode is false but .*simulated/);
    },
  );

  it('warns once about a projectFiles key that is not a project id', async () => {
    const logger = mockServices.logger.mock();
    await startTestBackend({
      features: [
        gcpApiAllowlistPlugin,
        logger.factory,
        createServiceFactory({
          service: coreServices.database,
          deps: {},
          factory: () => ({
            getClient: async () => {
              throw new Error('no database in this test');
            },
          }),
        }),
        mockServices.rootConfig.factory({
          data: {
            gcpApiAllowlist: {
              simulated: true,
              catalog: { source: 'local', filePath: 'catalog.yaml' },
              gitops: {
                projectFiles: { Proj_A: 'a.tfvars', 'proj-b1': 'b.tfvars' },
              },
            },
          },
        }),
      ],
    });

    const warnings = logger.warn.mock.calls
      .map(call => String(call[0]))
      .filter(text => text.includes('projectFiles'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"Proj_A"');
    expect(warnings[0]).not.toContain('proj-b1');
  });
});
