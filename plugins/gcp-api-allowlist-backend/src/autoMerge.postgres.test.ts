// Auto-merge (#34) through the started plugin, on the real gcp-core service and its shadow boundary: only the forge
// (and the project list and Service Usage) are stand-ins.
import { createServiceFactory } from '@backstage/backend-plugin-api';
import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import type { ScopedGcpProject } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  createGcpCoreService,
  createSimulatedServiceUsageClient,
  GcpGitOpsProvider,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import {
  createTestDatabase,
  describeWithPostgres,
} from './database/testDatabase';
import { gcpApiAllowlistPlugin } from './plugin';

const api = (
  name: string,
  tier: string,
  extra = '',
) => `  - service: ${name}.googleapis.com
    displayName: ${name}
    category: Examples
    tier: ${tier}
${extra}`;

const CATALOG = `apiVersion: gcp-api-allowlist.gcp-backstage-plugins.github.io/v1alpha1
kind: ApiAllowlistCatalog
metadata:
  name: test
apis:
${api('alpha', 'allowed')}${api('beta', 'allowed')}${api(
  'needsrestricted',
  'allowed',
  '    dependencies: [restricted.googleapis.com]\n',
)}${api(
  'needsalpha',
  'allowed',
  '    dependencies: [alpha.googleapis.com]\n',
)}${api('restricted', 'restricted')}${api('locked', 'locked')}`;

const ID_A = 'proj-a';
const ID_B = 'proj-b';
const CONTENT = 'activate_apis = [\n  "compute.googleapis.com",\n]\n';

function project(projectId: string, environment?: string): ScopedGcpProject {
  return {
    projectId,
    displayName: projectId,
    ...(environment ? { environment } : {}),
    labels: {},
    accessLevel: 'configure',
    accessSource: 'test',
  };
}

interface Forge {
  content: string;
  /** What gcp-core reads when it opens the request, when the file moved since the plugin read it. */
  contentAtOpen?: string;
  outcome: string | undefined;
  state: 'open' | 'merged' | 'closed' | 'unreadable';
  opened: Array<{
    autoMerge?: boolean;
    environment?: string;
    description: string;
  }>;
}

async function start(
  options: {
    plugin?: Record<string, unknown>;
    gitops?: Record<string, unknown>;
    coreShadow?: boolean;
    environments?: string[];
    projectEnvironment?: string;
    filePathTemplate?: string;
  } = {},
) {
  const { knex, drop } = await createTestDatabase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allowlist-'));
  const catalogFile = path.join(dir, 'catalog.yaml');
  fs.writeFileSync(catalogFile, CATALOG);
  const forge: Forge = {
    content: CONTENT,
    outcome: 'enabled',
    state: 'open',
    opened: [],
  };
  const provider: GcpGitOpsProvider = {
    id: 'stand-in',
    readFile: async () => forge.contentAtOpen ?? forge.content,
    readFileVersion: async () => ({ content: forge.content, commitSha: 'c0' }),
    async openChangeRequest(input) {
      const current = forge.contentAtOpen ?? forge.content;
      const files = input.mutations.map(m => ({
        path: m.path,
        before: current,
        after: m.apply(current),
      }));
      forge.opened.push({
        autoMerge: input.autoMerge,
        environment: input.environment,
        description: input.description,
      });
      const n = String(forge.opened.length);
      return {
        status: 'opened',
        files,
        ...(input.autoMerge && forge.outcome !== undefined
          ? { autoMerge: forge.outcome as never }
          : {}),
        changeRequest: {
          repository: input.repository,
          id: n,
          url: `https://git.example.com/mr/${n}`,
          branch: input.branch,
        },
      };
    },
    getChangeRequestState: async () => {
      if (forge.state === 'unreadable') throw new Error('down');
      return forge.state;
    },
    getPipelineStatus: async () => ({ state: 'running' }),
  };
  const projects = [
    project(ID_A, 'env-a'),
    project(ID_B, options.projectEnvironment),
  ];
  const data = {
    gcpCore: {
      shadowMode: options.coreShadow ?? false,
      gitops: {
        provider: 'gitlab',
        autoMerge: { environments: options.environments ?? ['env-a'] },
      },
    },
    gcpApiAllowlist: {
      shadowMode: false,
      catalog: { source: 'local', filePath: catalogFile },
      gitops: {
        targetRepoUrl: 'https://git.example.com/infra/gcp',
        autoMergeAllowedTier: true,
        ...(options.filePathTemplate
          ? { filePathTemplate: options.filePathTemplate }
          : {}),
        ...options.gitops,
      },
      itsm: { recordSelfServiceChanges: false },
      ...options.plugin,
    },
  };
  const config = mockServices.rootConfig({ data });
  const core = createServiceFactory({
    service: gcpCoreServiceRef,
    deps: {},
    createRootContext: () => undefined,
    factory: () =>
      createGcpCoreService({
        config,
        logger: mockServices.logger.mock(),
        overrides: {
          gitops: provider,
          projects: {
            id: 'test',
            listUserProjects: async () => projects,
            checkProjectAccess: async () => true,
          },
          clients: {
            serviceUsage: createSimulatedServiceUsageClient({
              [ID_A]: ['compute.googleapis.com'],
              [ID_B]: ['compute.googleapis.com'],
            }),
          },
        },
      }),
  });
  const backend = await startTestBackend({
    features: [
      gcpApiAllowlistPlugin,
      core,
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
      mockServices.rootConfig.factory({ data }),
    ],
  });
  const base = '/api/gcp-api-allowlist/v1';
  const { server } = backend;
  const sync = await request(server).post(`${base}/super/catalog/sync`);
  expect(sync.body).toMatchObject({ outcome: 'ok' });
  return {
    forge,
    knex,
    catalogFile,
    apis: (id = ID_A) => request(server).get(`${base}/projects/${id}/apis`),
    history: () => request(server).get(`${base}/projects/${ID_A}/history`),
    send: (services: string[], id = ID_A) =>
      request(server)
        .post(`${base}/projects/${id}/changes`)
        .send({
          toggles: services.map(s => ({
            service: `${s}.googleapis.com`,
            enable: true,
          })),
        }),
    audit: async (action: string) =>
      (await knex('api_audit_log').where({ action })).map(row => ({
        actor: row.actor as string,
        details: row.details_json,
      })),
    close: async () => {
      await backend.stop();
      fs.rmSync(dir, { recursive: true, force: true });
      await drop();
    },
  };
}

const AUTO = 'gcp-api-allowlist.change.auto_merge';

describeWithPostgres('auto-merge of allowed-tier change requests (#34)', () => {
  let app: Awaited<ReturnType<typeof start>> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  const started = async (options?: Parameters<typeof start>[0]) => {
    app = await start(options);
    return app;
  };

  it('asks for it with the environment of the project when every API is allowed', async () => {
    const a = await started();
    expect((await a.apis()).body.autoMerge).toEqual({ possible: true });
    const res = await a.send(['alpha', 'needsalpha']);
    expect(res.status).toBe(201);
    expect(a.forge.opened[0]).toMatchObject({
      autoMerge: true,
      environment: 'env-a',
    });
    expect(a.forge.opened[0].description).toContain('Auto-merge requested');
    expect(res.body.request).toMatchObject({
      status: 'MR_OPEN',
      autoMerge: 'enabled',
    });
    expect((await a.history()).body.items[0]).toMatchObject({
      autoMerge: 'enabled',
    });
    expect(await a.audit(AUTO)).toEqual([
      {
        actor: 'dev@example.com',
        details: expect.objectContaining({
          asked: true,
          outcome: 'enabled',
          environment: 'env-a',
        }),
      },
    ]);
  });

  it.each([
    ['enabled', 'enabled', 'MR_OPEN'],
    ['already_set', 'already_set', 'MR_OPEN'],
    ['already_merged', 'already_merged', 'MERGED'],
    ['unknown', 'unknown', 'MR_OPEN'],
    ['unsupported_or_blocked', 'unsupported_or_blocked', 'MR_OPEN'],
    [undefined, 'unsupported_or_blocked', 'MR_OPEN'],
    ['a_value_of_tomorrow', 'not_confirmed', 'MR_OPEN'],
  ])('records the outcome %s as %s, %s', async (outcome, recorded, status) => {
    const a = await started();
    a.forge.outcome = outcome;
    const res = await a.send(['alpha']);
    expect(res.body.request).toMatchObject({ autoMerge: recorded, status });
  });

  it('records the request as merged when the forge already merged it', async () => {
    const a = await started();
    a.forge.state = 'merged';
    const res = await a.send(['alpha']);
    expect(res.body.request).toMatchObject({
      autoMerge: 'enabled',
      status: 'MERGED',
    });
  });

  it('keeps what was asked when the state cannot be read after opening', async () => {
    const a = await started();
    a.forge.state = 'unreadable';
    const res = await a.send(['alpha']);
    expect(res.body.request).toMatchObject({
      autoMerge: 'enabled',
      status: 'MR_OPEN',
    });
  });

  it('keeps in the audit log that auto-merge was asked, when the history sees the merge', async () => {
    const a = await started();
    await a.send(['alpha']);
    a.forge.state = 'merged';
    await a.history();
    expect(await a.audit('gcp-api-allowlist.change.tracked')).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          to: 'MERGED',
          autoMerge: 'enabled',
        }),
      }),
    ]);
  });

  it('says not_allowed, and asks the forge nothing, when gcp-core does not allow the environment', async () => {
    const a = await started({ environments: ['env-b'] });
    expect((await a.apis()).body.autoMerge).toEqual({ possible: false });
    const res = await a.send(['alpha']);
    expect(a.forge.opened[0].autoMerge).toBe(false);
    expect(res.body.request).toMatchObject({ autoMerge: 'not_allowed' });
  });

  const notAsked = async (
    a: Awaited<ReturnType<typeof start>>,
    res: request.Response,
    reason: string,
  ) => {
    expect(res.status).toBe(201);
    expect(a.forge.opened.at(-1)!.autoMerge).toBeUndefined();
    expect(a.forge.opened.at(-1)!.description).not.toContain('Auto-merge');
    expect(res.body.request).toMatchObject({
      status: 'MR_OPEN',
      autoMerge: 'not_requested',
    });
    expect((await a.audit(AUTO)).at(-1)!.details).toMatchObject({
      asked: false,
      reason,
    });
  };

  it('does not ask when an API pulls in a restricted dependency', async () => {
    const a = await started();
    await notAsked(a, await a.send(['needsrestricted']), 'not-only-allowed');
  });

  it('does not ask for a project without an environment', async () => {
    const a = await started({
      filePathTemplate: 'projects/{projectId}/apis.auto.tfvars',
    });
    await notAsked(a, await a.send(['alpha'], ID_B), 'environment-unknown');
  });

  it('does not ask when the file of the project may be shared with others', async () => {
    const a = await started({
      filePathTemplate: 'environments/{environment}/apis.auto.tfvars',
    });
    await notAsked(a, await a.send(['alpha']), 'shared-file');
  });

  it('reads the catalog again when sending: a tier lowered since the last sync stops it', async () => {
    const a = await started();
    fs.writeFileSync(
      a.catalogFile,
      CATALOG.replace(api('alpha', 'allowed'), api('alpha', 'restricted')),
    );
    await notAsked(a, await a.send(['alpha']), 'not-only-allowed');
  });

  it('does not ask when the catalog cannot be read again', async () => {
    const a = await started();
    fs.writeFileSync(a.catalogFile, 'not: [a catalog');
    await notAsked(a, await a.send(['alpha']), 'catalog-unconfirmed');
  });

  it('does not ask when the file would change more than the added APIs', async () => {
    const a = await started();
    // Unsorted: the patcher would also move lines that are already there.
    a.forge.content =
      'activate_apis = [\n  "zulu.googleapis.com",\n  "compute.googleapis.com",\n]\n';
    await notAsked(a, await a.send(['alpha']), 'file-change');
  });

  it('asks nothing while another change request of the project is open, and asks again once it is merged', async () => {
    const a = await started();
    await a.send(['alpha']);
    await notAsked(a, await a.send(['beta']), 'open-change');
    a.forge.state = 'merged';
    const third = await a.send(['needsalpha']);
    // needsalpha's dependency is still pending in the plugin, and is allowed.
    expect(third.status).toBe(201);
    expect(a.forge.opened.at(-1)!.autoMerge).toBe(true);
  });

  it('opens nothing when the file changed between the check and the opening', async () => {
    const a = await started();
    a.forge.contentAtOpen =
      'activate_apis = [\n  "compute.googleapis.com",\n  "zulu.googleapis.com",\n]\n';
    const res = await a.send(['alpha']);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: 'file-changed' });
    expect(a.forge.opened).toEqual([]);
  });

  it('follows the file map of a project: its own file may merge unread, a name without its id may not', async () => {
    const own = await started({
      filePathTemplate: 'environments/{environment}/apis.auto.tfvars',
      gitops: {
        projectFiles: {
          [ID_A]: `projects/{environment}/${ID_A}-x1/apis.tfvars`,
        },
      },
    });
    expect((await own.apis()).body.autoMerge).toEqual({ possible: true });
    await own.send(['alpha']);
    expect(own.forge.opened[0].autoMerge).toBe(true);
    await own.close();

    const other = await started({
      gitops: { projectFiles: { [ID_A]: 'teams/payments.tfvars' } },
    });
    expect((await other.apis()).body.autoMerge).toEqual({ possible: false });
    await notAsked(other, await other.send(['alpha']), 'shared-file');
  });

  it('keeps a refusal of the patcher a refusal: nothing is sent, with or without auto-merge', async () => {
    const a = await started();
    a.forge.content =
      'activate_apis = [\n  "compute.googleapis.com", # one\n  "compute.googleapis.com", # two\n]\n';
    const res = await a.send(['alpha']);
    expect(res.status).toBe(409);
    expect(a.forge.opened).toEqual([]);
  });

  it('asks nothing when its own switch is off', async () => {
    const a = await started({ gitops: { autoMergeAllowedTier: false } });
    expect((await a.apis()).body.autoMerge).toBeUndefined();
    const res = await a.send(['alpha']);
    expect(a.forge.opened[0].autoMerge).toBeUndefined();
    expect(res.body.request.autoMerge).toBeUndefined();
    expect(await a.audit(AUTO)).toEqual([]);
  });

  it('asks nothing in shadow mode', async () => {
    const a = await started({ coreShadow: true });
    expect((await a.apis()).body.autoMerge).toBeUndefined();
    const res = await a.send(['alpha']);
    expect(res.body.request).toMatchObject({ shadow: true });
    expect(res.body.request.autoMerge).toBeUndefined();
    expect(a.forge.opened).toEqual([]);
  });
});
