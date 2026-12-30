// Auto-merge (#34) through the started plugin, on the real gcp-core service and its shadow boundary: only the forge
// (and the project list and Service Usage) are stand-ins.
import {
  createBackendModule,
  createServiceFactory,
} from '@backstage/backend-plugin-api';
import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import {
  createBuiltInPatcher,
  gcpApiGitOpsPatcherExtensionPoint,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-node';
import {
  GcpCoreError,
  GitOpsRefusal,
  GitOpsRefusalReason,
  ScopedGcpProject,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  createGcpCoreService,
  createGithubGitOpsProvider,
  GcpCoreService,
  createSimulatedGitOpsProvider,
  createSimulatedServiceUsageClient,
  GcpGitOpsProvider,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import {
  createTestDatabase,
  describeWithPostgres,
} from './database/testDatabase';
import { gcpApiAllowlistPlugin } from './plugin';

// Each test starts a backend and a database: slow on a loaded machine.
jest.setTimeout(30_000);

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
)}${api('restricted', 'restricted')}${api('locked', 'locked')}${api(
  'deep',
  'allowed',
  '    dependencies: [needsrestricted.googleapis.com]\n',
)}${api(
  'needselsewhere',
  'allowed',
  '    dependencies: [elsewhere.googleapis.com]\n',
)}${api('elsewhere', 'allowed', '    environments: [env-z]\n')}`;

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
  /** A provider that gives no id for the request it opened. */
  noId?: boolean;
  /** A provider that gives no version of what it reads. */
  noVersion?: boolean;
  /** What the next opening throws. */
  refuseOpen?: Error;
  attempts: number;
  opened: Array<{
    autoMerge?: boolean;
    environment?: string;
    description: string;
    expectedVersions?: Record<string, string | null>;
    written: string[];
  }>;
}

const enabling = (services: string[]) =>
  services.map(s => ({ service: `${s}.googleapis.com`, enable: true }));

const versionOf = (content: string) =>
  createHash('sha1').update(content).digest('hex');

async function start(
  options: {
    /** `gcpCore.clients.mode` left unset: gcp-core simulates the states. */
    simulatedClients?: boolean;
    plugin?: Record<string, unknown>;
    gitops?: Record<string, unknown>;
    coreShadow?: boolean;
    environments?: string[];
    projectEnvironment?: string;
    filePathTemplate?: string;
    /** `gitops.patcher` names one added by a backend module: the tfvars one under another id. */
    customPatcher?: boolean;
    wrap?: (standIn: GcpGitOpsProvider) => GcpGitOpsProvider;
    logger?: ReturnType<typeof mockServices.logger.mock>;
    /** An adopter's own composition of the gcp-core service. */
    compose?: (service: GcpCoreService) => GcpCoreService;
    /** No `gcpCore.gitops.provider` and no provider of ours: gcp-core's own default, its simulator. */
    noProvider?: boolean;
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
    attempts: 0,
  };
  let provider: GcpGitOpsProvider = {
    id: 'stand-in',
    // As a provider of the adopter must, for gcp-core to ask it for auto-merge.
    honoursExpectedVersions: true,
    readFile: async () => forge.contentAtOpen ?? forge.content,
    readFileVersion: async () => ({
      content: forge.content,
      commitSha: 'c0',
      ...(forge.noVersion ? {} : { version: versionOf(forge.content) }),
    }),
    async openChangeRequest(input) {
      forge.attempts += 1;
      if (forge.refuseOpen) throw forge.refuseOpen;
      const current = forge.contentAtOpen ?? forge.content;
      // As gcp-core's providers: a named file that is not what was read any more, nothing is written.
      for (const [file, version] of Object.entries(
        input.expectedVersions ?? {},
      )) {
        if (version !== versionOf(current)) {
          throw new GcpCoreError('CONFLICT', 'moved', {
            reason: 'file_moved',
            paths: [file],
          });
        }
      }
      const files = input.mutations.map(m => ({
        path: m.path,
        before: current,
        after: m.apply(current),
      }));
      forge.opened.push({
        autoMerge: input.autoMerge,
        environment: input.environment,
        description: input.description,
        expectedVersions: input.expectedVersions,
        written: input.mutations.map(m => m.path),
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
          ...(forge.noId ? ({} as { id: string }) : { id: n }),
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
  if (options.wrap) provider = options.wrap(provider);
  const projects = [
    project(ID_A, 'env-a'),
    project(ID_B, options.projectEnvironment),
  ];
  const data = {
    gcpCore: {
      shadowMode: options.coreShadow ?? false,
      // Real states unless a test asks for gcp-core's default, its simulator.
      ...(options.simulatedClients ? {} : { clients: { mode: 'google' } }),
      gitops: {
        ...(options.noProvider ? {} : { provider: 'gitlab' }),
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
        ...(options.customPatcher ? { patcher: 'ours' } : {}),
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
    factory: () => {
      const service = createGcpCoreService({
        config,
        logger: mockServices.logger.mock(),
        overrides: {
          ...(options.noProvider ? {} : { gitops: provider }),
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
      });
      return options.compose ? options.compose(service) : service;
    },
  });
  const backend = await startTestBackend({
    features: [
      gcpApiAllowlistPlugin,
      core,
      ...(options.customPatcher
        ? [
            createBackendModule({
              pluginId: 'gcp-api-allowlist',
              moduleId: 'ours',
              register(env) {
                env.registerInit({
                  deps: { patchers: gcpApiGitOpsPatcherExtensionPoint },
                  async init({ patchers }) {
                    patchers.addPatcher({
                      ...createBuiltInPatcher('tfvars-list', {
                        filePathTemplate:
                          'projects/{environment}/{projectId}/apis.auto.tfvars',
                        variableName: 'activate_apis',
                      }),
                      id: 'ours',
                    });
                  },
                });
              },
            }),
          ]
        : []),
      ...(options.logger ? [options.logger.factory] : []),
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
    // As the page sends it after it announced that the change may merge by itself.
    send: (services: string[], id = ID_A, announced: boolean | null = true) =>
      request(server)
        .post(`${base}/projects/${id}/changes`)
        .send({
          toggles: enabling(services),
          ...(announced === null ? {} : { autoMerge: announced }),
        }),
    exception: (service: string) =>
      request(server)
        .post(`${base}/projects/${ID_A}/exceptions`)
        .send({
          service: `${service}.googleapis.com`,
          justification: 'needed for the test',
        }),
    decide: (id: string, decision: 'approve' | 'reject', body: object) =>
      request(server)
        .post(`${base}/super/exceptions/${id}/${decision}`)
        .send(body),
    queue: (status: 'pending' | 'decided') =>
      request(server).get(`${base}/super/exceptions?status=${status}`),
    preview: (services: string[], id = ID_A) =>
      request(server)
        .post(`${base}/projects/${id}/changes/preview`)
        .send({ toggles: enabling(services) }),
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
    expect(a.forge.opened[0].autoMerge).toBeUndefined();
    expect(a.forge.opened[0].description).not.toContain('Auto-merge');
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

  // gcp-core never asks the forge for a provider of the adopter that does not say it honours `expectedVersions`.
  it('neither announces nor asks it for a provider that does not honour expectedVersions', async () => {
    const logger = mockServices.logger.mock();
    logger.child.mockReturnValue(logger);
    const a = await started({
      logger,
      wrap: ({ honoursExpectedVersions: _, ...provider }) => provider,
    });
    expect((await a.apis()).body.autoMerge).toEqual({ possible: false });
    expect((await a.preview(['alpha'])).body.autoMerge).toEqual({
      mayMerge: false,
    });
    await notAsked(a, await a.send(['alpha']), 'provider-unchecked');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('does not say it honours expectedVersions'),
    );
  });

  // As gcp-core's GitHub provider refuses a linked file, after the plugin read it through the link.
  it('says that the file is a link, in the answer, the log and the audit', async () => {
    const logger = mockServices.logger.mock();
    logger.child.mockReturnValue(logger);
    const a = await started({ logger });
    a.forge.refuseOpen = new GcpCoreError(
      'INVALID_REQUEST',
      'projects/env-a/proj-a/apis.auto.tfvars is a symbolic link in infra/gcp',
      { reason: 'symlink', paths: ['projects/env-a/proj-a/apis.auto.tfvars'] },
    );

    const res = await a.send(['alpha']);

    const sentence =
      'name the file it points to in gcpApiAllowlist.gitops.projectFiles';
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain(sentence);
    expect(res.body.error.details).toEqual({ reason: 'iac-file-link' });
    expect(JSON.stringify(res.body)).not.toContain('<redacted>');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(sentence));
    expect(
      (await a.audit('gcp-api-allowlist.change.open')).at(-1)!.details,
    ).toMatchObject({
      outcome: 'failed',
      reason: 'iac-file-link',
      message: expect.stringContaining('name the file it points to'),
    });
  });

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

  it('opens with the version of the file it read and decided on', async () => {
    const a = await started();
    await a.send(['alpha']);
    expect(a.forge.opened[0].expectedVersions).toEqual({
      'projects/env-a/proj-a/apis.auto.tfvars': versionOf(CONTENT),
    });
  });

  it('names the version of every file it writes, without which gcp-core asks no merge', async () => {
    const a = await started();
    await a.send(['alpha']);
    const [{ expectedVersions, written, autoMerge }] = a.forge.opened;
    expect(Object.keys(expectedVersions!)).toEqual(written);
    expect(autoMerge).toBe(true);
  });

  it('never asks for a file the provider gives no version of', async () => {
    const a = await started();
    a.forge.noVersion = true;
    expect((await a.preview(['alpha'])).body.autoMerge).toEqual({
      mayMerge: false,
    });
    await notAsked(a, await a.send(['alpha']), 'file-unversioned');
    expect(a.forge.opened[0].expectedVersions).toBeUndefined();
  });

  it('opens nothing when the file of a provider without versions moved since it was read', async () => {
    const a = await started();
    a.forge.noVersion = true;
    a.forge.contentAtOpen =
      'activate_apis = [\n  "compute.googleapis.com",\n  "zulu.googleapis.com",\n]\n';
    const res = await a.send(['alpha']);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: 'file-changed' });
    expect(a.forge.opened).toEqual([]);
  });

  it('keeps another conflict of the provider a matter of branch names', async () => {
    const a = await started();
    a.forge.refuseOpen = new GcpCoreError('CONFLICT', 'exists', {
      reason: 'branch_exists',
    });
    const res = await a.send(['alpha']);
    expect(res.body.error.details).toMatchObject({ reason: 'branch-exists' });
    expect(a.forge.attempts).toBe(3);
  });

  it('opens nothing, once, when the provider says the file moved', async () => {
    const a = await started();
    a.forge.refuseOpen = new GcpCoreError('CONFLICT', 'moved', {
      reason: 'file_moved',
    });
    const res = await a.send(['alpha']);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: 'file-changed' });
    expect(a.forge.attempts).toBe(1);
  });

  it('undoes nothing that was merged between its reading and the opening, on the provider of gcp-core', async () => {
    const file = 'projects/env-a/proj-a/apis.auto.tfvars';
    const merged = CONTENT.replace(']\n', '  "zulu.googleapis.com",\n]\n');
    const simulated = createSimulatedGitOpsProvider({
      files: { 'infra/gcp': { [file]: CONTENT } },
    });
    const a = await started({
      wrap: () => ({
        ...simulated,
        async openChangeRequest(input) {
          // Somebody else's change, merged in between.
          const other = await simulated.openChangeRequest({
            ...input,
            branch: 'other',
            expectedVersions: undefined,
            autoMerge: undefined,
            mutations: [{ path: file, apply: () => merged }],
          });
          simulated.merge(other.changeRequest!);
          return simulated.openChangeRequest(input);
        },
      }),
    });
    const res = await a.send(['alpha']);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: 'file-changed' });
    expect(await simulated.readFile('infra/gcp', file)).toBe(merged);
  });

  it.each([
    ['a request that waits for a review', {}, false],
    ['auto-merge off', { gitops: { autoMergeAllowedTier: false } }, null],
  ] as const)(
    'opens nothing either for %s when the file moved since it was read',
    async (_name, options, announced) => {
      const a = await started(options);
      a.forge.contentAtOpen =
        'activate_apis = [\n  "compute.googleapis.com",\n  "zulu.googleapis.com",\n]\n';
      const res = await a.send(['alpha'], ID_A, announced);
      expect(res.status).toBe(409);
      expect(res.body.error.details).toMatchObject({ reason: 'file-changed' });
      expect(a.forge.opened).toEqual([]);
    },
  );

  it.each([
    ['a template without the placeholder', `${ID_A}/{environment}.tfvars`],
    // Project `b-c` of environment `a` and project `c` of environment `a-b` would share `a-b-c`.
    [
      'a name that joins the environment to the project',
      '{environment}-{projectId}.tfvars',
    ],
    [
      'a name that joins the project to the environment',
      'x/{projectId}.{environment}.tfvars',
    ],
    [
      'a template that walks back out of the folder of the project',
      '{projectId}/../apis.tfvars',
    ],
  ])(
    'does not take a path from %s for the file of the project',
    async (_name, template) => {
      const a = await started({ filePathTemplate: template });
      expect((await a.preview(['alpha'])).body.autoMerge).toEqual({
        mayMerge: false,
      });
      expect((await a.apis()).body.autoMerge).toEqual({ possible: false });
    },
  );

  it.each([
    ['a file named after the project', 'tfvars/{projectId}.tfvars'],
    [
      'a folder with fixed text around the project',
      'x-{projectId}/apis.tfvars',
    ],
    [
      'the environment in another folder',
      '{environment}/app-{projectId}.tfvars',
    ],
  ])('takes %s for the file of the project', async (_name, template) => {
    const a = await started({ filePathTemplate: template });
    expect((await a.preview(['alpha'])).body.autoMerge).toEqual({
      mayMerge: true,
    });
    await a.send(['alpha']);
    expect(a.forge.opened[0].autoMerge).toBe(true);
  });

  it('takes an entry of projectFiles for the own file of its project, whatever its name', async () => {
    const a = await started({
      filePathTemplate: 'environments/{environment}/apis.auto.tfvars',
      gitops: { projectFiles: { [ID_A]: 'teams/payments.tfvars' } },
    });
    expect((await a.apis()).body.autoMerge).toEqual({ possible: true });
    await a.send(['alpha']);
    expect(a.forge.opened[0].autoMerge).toBe(true);
  });

  it('keeps a refusal of the patcher a refusal: nothing is sent, with or without auto-merge', async () => {
    const a = await started();
    a.forge.content =
      'activate_apis = [\n  "compute.googleapis.com", # one\n  "compute.googleapis.com", # two\n]\n';
    const res = await a.send(['alpha']);
    expect(res.status).toBe(409);
    expect(a.forge.opened).toEqual([]);
  });

  it.each([
    ['a dependency of a dependency is restricted', 'deep'],
    ['a dependency is not allowed in this environment', 'needselsewhere'],
  ])('does not ask when %s', async (_name, service) => {
    const a = await started();
    await notAsked(a, await a.send([service]), 'not-only-allowed');
  });

  it('does not ask when the source of the catalog is gone', async () => {
    const a = await started();
    fs.rmSync(a.catalogFile);
    await notAsked(a, await a.send(['alpha']), 'catalog-unconfirmed');
  });

  it('does not ask on a source that allows what the active catalog does not yet', async () => {
    const a = await started();
    // needsrestricted's dependency is lowered to allowed in the source, not yet in the active catalog.
    fs.writeFileSync(
      a.catalogFile,
      CATALOG.replace(
        api('restricted', 'restricted'),
        api('restricted', 'allowed'),
      ),
    );
    await notAsked(a, await a.send(['needsrestricted']), 'not-only-allowed');
  });

  it('names the configuration as the reason before anything about the file', async () => {
    const a = await started({
      filePathTemplate: 'environments/{environment}/apis.auto.tfvars',
    });
    a.forge.content =
      'activate_apis = [\n  "zulu.googleapis.com",\n  "compute.googleapis.com",\n]\n';
    await notAsked(a, await a.send(['alpha']), 'shared-file');
  });

  it('is not held up by an exception request waiting for its approval', async () => {
    const a = await started();
    const exception = await a.exception('restricted');
    expect(exception.status).toBe(201);
    await a.send(['alpha']);
    expect(a.forge.opened.at(-1)!.autoMerge).toBe(true);
  });

  it('does not ask for the file of a custom patcher', async () => {
    const a = await started({ customPatcher: true });
    expect((await a.apis()).body.autoMerge).toEqual({ possible: false });
    await notAsked(a, await a.send(['alpha']), 'custom-patcher');
  });

  it('does not ask while the state of an open request cannot be read', async () => {
    const a = await started();
    await a.send(['alpha']);
    a.forge.state = 'unreadable';
    await notAsked(a, await a.send(['beta']), 'open-change');
  });

  it('does not ask while an open request has no id to ask the forge about', async () => {
    const a = await started();
    a.forge.noId = true;
    await a.send(['alpha']);
    // The forge would answer "merged" for anything: without an id it is not asked.
    a.forge.state = 'merged';
    await notAsked(a, await a.send(['beta']), 'open-change');
  });

  it.each([
    ['announced a review', false],
    ['announced nothing', null],
  ])('never asks when the sender %s', async (_name, announced) => {
    const a = await started();
    await notAsked(
      a,
      await a.send(['alpha'], ID_A, announced),
      'not-announced',
    );
  });

  describe('the preview of a change, computed when the review is opened', () => {
    const mayMerge = async (
      a: Awaited<ReturnType<typeof start>>,
      services = ['alpha'],
      id = ID_A,
    ) => {
      const res = await a.preview(services, id);
      expect(res.status).toBe(200);
      return res.body.autoMerge?.mayMerge;
    };

    it('says that the change may merge, and writes nothing', async () => {
      const a = await started();
      expect(await mayMerge(a)).toBe(true);
      expect(a.forge.opened).toEqual([]);
      expect((await a.history()).body.items).toEqual([]);
      // The catalog sync of the set-up is the only entry: a preview records nothing.
      expect(
        await a
          .knex('api_audit_log')
          .whereNot({ action: 'gcp-api-allowlist.catalog.sync' }),
      ).toEqual([]);
    });

    it('asks the forge about the open request, not the stored status', async () => {
      const a = await started();
      await a.send(['alpha']);
      expect(await mayMerge(a, ['beta'])).toBe(false);
      // Merged on the forge; nobody has read the history since.
      a.forge.state = 'merged';
      expect(await mayMerge(a, ['beta'])).toBe(true);
      await a.send(['beta']);
      expect(a.forge.opened.at(-1)!.autoMerge).toBe(true);
    });

    it.each([
      ['a dependency is restricted', ['needsrestricted'], {}],
      [
        'gcp-core does not allow the environment',
        ['alpha'],
        { environments: [] },
      ],
      ['the patcher is a custom one', ['alpha'], { customPatcher: true }],
      [
        'the file is shared',
        ['alpha'],
        { filePathTemplate: 'e/{environment}' },
      ],
    ])('announces a review when %s', async (_name, services, options) => {
      const a = await started(options);
      expect(await mayMerge(a, services)).toBe(false);
    });

    it('announces a review when the tier was lowered, the catalog is unreadable or the file would be rewritten', async () => {
      const a = await started();
      a.forge.content =
        'activate_apis = [\n  "zulu.googleapis.com",\n  "compute.googleapis.com",\n]\n';
      expect(await mayMerge(a)).toBe(false);
      a.forge.content = CONTENT;
      fs.writeFileSync(
        a.catalogFile,
        CATALOG.replace(api('alpha', 'allowed'), api('alpha', 'restricted')),
      );
      expect(await mayMerge(a)).toBe(false);
      fs.writeFileSync(a.catalogFile, 'not: [a catalog');
      expect(await mayMerge(a)).toBe(false);
    });

    it('announces a review, not an error, when the file cannot be read or patched', async () => {
      const a = await started();
      a.forge.content = '';
      expect(await mayMerge(a)).toBe(false);
      a.forge.content =
        'activate_apis = [\n  "compute.googleapis.com", # one\n  "compute.googleapis.com", # two\n]\n';
      expect(await mayMerge(a)).toBe(false);
    });

    it('announces a review for a batch the sending would refuse', async () => {
      const a = await started();
      await a.send(['alpha']);
      a.forge.state = 'merged';
      // Nobody has read the history: alpha is still pending in the plugin.
      expect(await mayMerge(a)).toBe(false);
    });

    it('says nothing when auto-merge is off, and refuses a project out of scope', async () => {
      const a = await started({ gitops: { autoMergeAllowedTier: false } });
      expect((await a.preview(['alpha'])).body).toEqual({});
      expect((await a.preview(['alpha'], 'proj-zz')).status).toBe(404);
    });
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
    expect((await a.preview(['alpha'])).body).toEqual({});
    const res = await a.send(['alpha']);
    expect(res.body.request).toMatchObject({ shadow: true });
    expect(res.body.request.autoMerge).toBeUndefined();
    expect(a.forge.opened).toEqual([]);
  });
});

/** gcp-core's own GitHub provider, the forge faked at the HTTP level: what it reads, and whether it writes. */
function github(
  options: {
    link?: 'file' | 'directory';
    refused?: boolean;
    hangs?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const tree = (name: string, mode: string, sha: string) => ({
    tree: [{ path: name, mode, sha }],
  });
  const trees: Record<string, unknown> = {
    t0: tree('projects', '040000', 't1'),
    t1: tree('env-a', options.link === 'directory' ? '120000' : '040000', 't2'),
    t2: tree('proj-a', '040000', 't3'),
    t3: tree(
      'apis.auto.tfvars',
      options.link === 'file' ? '120000' : '100644',
      'b1',
    ),
  };
  const provider = createGithubGitOpsProvider({
    apiBaseUrl: 'https://api.github.example.com',
    token: 'test-token',
    shadowMode: false,
    fetch: async (url, init) => {
      const { pathname } = new URL(url);
      const route = decodeURIComponent(pathname).replace(
        '/repos/infra/gcp',
        '',
      );
      calls.push(`${init.method} ${route}`);
      let status = 200;
      let json: unknown = {};
      if (route.startsWith('/contents/')) {
        json = {
          type: 'file',
          encoding: 'base64',
          content: Buffer.from(CONTENT).toString('base64'),
          sha: 'b1',
        };
      } else if (route === '/commits') json = [{ sha: 'c0' }];
      else if (route === '/git/ref/heads/main') {
        if (options.hangs) await new Promise(() => {});
        status = options.refused ? 403 : 200;
        json = { object: { sha: 'base' } };
      } else if (route === '/git/commits/base') json = { tree: { sha: 't0' } };
      else if (route.startsWith('/git/trees/')) {
        json = trees[route.slice('/git/trees/'.length)];
      } else if (route.startsWith('/git/matching-refs/')) json = [];
      else status = 404;
      return {
        status,
        ok: status < 300,
        text: async () => JSON.stringify(json),
      };
    },
  });
  // In shadow mode, and for an announcement, this method is never to be called.
  const open = jest.fn(async () => {
    throw new Error('openChangeRequest called');
  });
  Object.assign(provider, { openChangeRequest: open });
  return { provider, calls, open };
}

describeWithPostgres('the repository check of gcp-core (#91)', () => {
  let app: Awaited<ReturnType<typeof start>> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  const writes = (calls: string[]) => calls.filter(c => !c.startsWith('GET '));
  const logger = () => {
    const mock = mockServices.logger.mock();
    mock.child.mockReturnValue(mock);
    return mock;
  };

  it.each([
    ['gcp-core is in shadow mode', { coreShadow: true }],
    ['only the plugin is', { plugin: { shadowMode: true } }],
    ['both are', { coreShadow: true, plugin: { shadowMode: true } }],
  ])(
    'plans the dry run from reads alone when %s, and says what it could not check',
    async (_name, shadow) => {
      const forge = github();
      app = await start({ ...shadow, wrap: () => forge.provider });
      const res = await app.send(['alpha']);
      expect(res.status).toBe(201);
      expect(res.body.request).toMatchObject({
        status: 'REJECTED',
        shadow: true,
      });
      expect(res.body.repositoryCheck).toEqual({
        checked: true,
        notChecked: ['write_access', 'repository_rules'],
      });
      expect(
        (await app.audit('gcp-api-allowlist.change.open')).at(-1)!.details,
      ).toMatchObject({
        outcome: 'shadow_skip',
        repositoryCheck: { checked: true },
      });
      // Read only by the check, not by the plugin's own reading of the file.
      expect(forge.calls).toContain('GET /git/trees/t3');
      expect(writes(forge.calls)).toEqual([]);
      expect(forge.open).not.toHaveBeenCalled();
    },
  );

  const SET = 'gcpCore.gitops.provider (gitlab or github)';
  const NOTHING = `the Git provider is simulated, nothing was tested: set ${SET}`;

  it('says that nothing was tested with the default configuration, gcp-core simulator (#97)', async () => {
    app = await start({ coreShadow: true, noProvider: true });
    const res = await app.send(['alpha']);
    // The simulator holds no file: not "the file is missing", which nothing has looked at.
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      message: NOTHING,
      details: { reason: 'provider-simulated', simulated: { configure: SET } },
    });
    expect(
      (await app.audit('gcp-api-allowlist.change.failed')).at(-1)!.details,
    ).toMatchObject({
      reason: 'provider-simulated',
      repositoryCheck: { checked: false, simulated: { configure: SET } },
    });
  });

  it('says so too when the simulator holds the file: not checked, in the answer and the audit (#97)', async () => {
    const simulated = createSimulatedGitOpsProvider({
      shadowMode: true,
      files: {
        'infra/gcp': { [`projects/env-a/${ID_A}/apis.auto.tfvars`]: CONTENT },
      },
    });
    app = await start({ coreShadow: true, wrap: () => simulated });
    const res = await app.send(['alpha']);
    expect(res.status).toBe(201);
    const check = {
      checked: false,
      notChecked: [],
      simulated: { configure: SET },
    };
    expect(res.body.repositoryCheck).toEqual(check);
    expect(
      (await app.audit('gcp-api-allowlist.change.open')).at(-1)!.details,
    ).toMatchObject({ outcome: 'shadow_skip', repositoryCheck: check });
  });

  it('never calls openChangeRequest on a provider an adopter put into the service itself', async () => {
    const forge = github();
    app = await start({
      coreShadow: true,
      compose: service => ({ ...service, gitops: forge.provider }),
    });
    expect((await app.send(['alpha'])).status).toBe(201);
    expect(forge.open).not.toHaveBeenCalled();
    expect(writes(forge.calls)).toEqual([]);
  });

  it.each([
    [
      'a linked file',
      { link: 'file' as const },
      409,
      'iac-file-link',
      'name the file it points to',
    ],
    [
      'a linked directory',
      { link: 'directory' as const },
      409,
      'iac-file-link',
      'under a linked directory (projects/env-a)',
    ],
    [
      'a refused token',
      { refused: true },
      502,
      'token-refused',
      'lacks a right',
    ],
  ])(
    'tells %s in the dry run, in the answer, the log and the audit',
    async (_name, options, status, reason, words) => {
      const forge = github(options);
      const log = logger();
      app = await start({
        coreShadow: true,
        wrap: () => forge.provider,
        logger: log,
      });

      const res = await app.send(['alpha']);

      expect(res.status).toBe(status);
      expect(res.body.error.message).toContain(words);
      expect(res.body.error.details).toEqual({ reason });
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(words));
      const failed = await app.audit('gcp-api-allowlist.change.failed');
      expect(failed.at(-1)!.details).toMatchObject({
        reason,
        message: expect.stringContaining(words),
      });
      expect(
        (await app.knex('api_change_requests').select('status')).map(
          r => r.status,
        ),
      ).toEqual(['FAILED']);
      expect(writes(forge.calls)).toEqual([]);
      expect(forge.open).not.toHaveBeenCalled();
    },
  );

  it('says the repository was not checked for a provider with no read-only preview', async () => {
    app = await start({ coreShadow: true });
    const res = await app.send(['alpha']);
    expect(res.status).toBe(201);
    expect(res.body.repositoryCheck).toEqual({
      checked: false,
      notChecked: [],
    });
    expect(app.forge.attempts).toBe(0);
  });

  it('announces no merge for a file that cannot be written, and says why, before anything is sent', async () => {
    const forge = github({ link: 'file' });
    app = await start({ wrap: () => forge.provider });
    const res = await app.preview(['alpha']);
    expect(res.body).toEqual({
      autoMerge: { mayMerge: false },
      repositoryCheck: {
        checked: true,
        notChecked: ['write_access', 'repository_rules'],
        refusal: expect.stringContaining('name the file it points to'),
      },
    });
    expect(forge.open).not.toHaveBeenCalled();
    expect(writes(forge.calls)).toEqual([]);
  });
  // Not an answer about the change: nothing says it would be refused.
  it('says the repository could not be checked when the forge does not answer the preview', async () => {
    app = await start({
      wrap: provider => ({
        ...provider,
        previewChangeRequest: async () => ({
          status: 'refused',
          files: [],
          notChecked: ['write_access', 'repository_rules'],
          refusal: {
            reason: 'unavailable',
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'x',
          },
        }),
      }),
    });
    expect((await app.preview(['alpha'])).body).toEqual({
      autoMerge: { mayMerge: false },
      repositoryCheck: {
        checked: false,
        notChecked: ['write_access', 'repository_rules'],
        refusal: expect.stringContaining('try again later'),
      },
    });
  });
});

type Preview = NonNullable<GcpGitOpsProvider['previewChangeRequest']>;
const NOT_TESTED = ['write_access' as const, 'repository_rules' as const];
const refusing = (
  reason: GitOpsRefusalReason,
  code: GitOpsRefusal['code'] = 'UPSTREAM_ERROR',
): Preview => {
  return async () => ({
    status: 'refused',
    files: [],
    notChecked: NOT_TESTED,
    refusal: { reason, code, message: 'provider text' },
  });
};

describeWithPostgres('what counts as the repository checked (#94)', () => {
  let app: Awaited<ReturnType<typeof start>> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  // The provider's behaviour, whether the repository answered for this change, and the status of the dry run.
  it.each<[string, Preview | undefined, boolean, number]>([
    [
      'would write it',
      async () => ({ status: 'ready', files: [], notChecked: NOT_TESTED }),
      true,
      201,
    ],
    [
      'finds nothing to change',
      async () => ({ status: 'no_change', files: [], notChecked: NOT_TESTED }),
      true,
      201,
    ],
    ['finds a link', refusing('symlink', 'INVALID_REQUEST'), true, 409],
    ['refuses the token', refusing('forbidden', 'FORBIDDEN'), true, 502],
    ['does not find it', refusing('not_found', 'NOT_FOUND'), true, 502],
    [
      'is unavailable',
      refusing('unavailable', 'UPSTREAM_UNAVAILABLE'),
      false,
      503,
    ],
    [
      'limits requests',
      refusing('rate_limited', 'UPSTREAM_UNAVAILABLE'),
      false,
      503,
    ],
    ['answers with an error', refusing('upstream_error'), false, 502],
    [
      'is misconfigured',
      refusing('misconfigured', 'CONFIG_INVALID'),
      false,
      502,
    ],
    [
      'refuses before any read',
      refusing('invalid_request', 'INVALID_REQUEST'),
      false,
      502,
    ],
    [
      'fails in a way it cannot name',
      refusing('unexpected', 'INTERNAL'),
      false,
      502,
    ],
    [
      'throws',
      async () => {
        throw new Error('boom');
      },
      false,
      502,
    ],
    ['has no preview', undefined, false, 201],
  ])(
    'says what was checked, in the announcement, the dry run and the audit, when the provider %s',
    async (_name, previewChangeRequest, checked, status) => {
      const wrap = (provider: GcpGitOpsProvider) => ({
        ...provider,
        ...(previewChangeRequest ? { previewChangeRequest } : {}),
      });
      app = await start({ wrap });
      const announced = (await app.preview(['alpha'])).body;
      expect(announced.repositoryCheck.checked).toBe(checked);
      await app.close();

      app = await start({ coreShadow: true, wrap });
      const res = await app.send(['alpha']);
      expect(res.status).toBe(status);
      // A refused dry run answers an error, which carries no check.
      expect(res.body.repositoryCheck?.checked).toBe(
        status === 201 ? checked : undefined,
      );
      const action = status === 201 ? 'open' : 'failed';
      expect(
        (await app.audit(`gcp-api-allowlist.change.${action}`)).at(-1)!.details,
      ).toMatchObject({ repositoryCheck: { checked } });
    },
    20_000,
  );
});

// Operator, on #21: simulated states while writes are on block the real sending.
describeWithPostgres('simulated states with writes on', () => {
  let app: Awaited<ReturnType<typeof start>> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('makes a change a dry run only, and says why on the response and in the audit log', async () => {
    app = await start({ simulatedClients: true });
    const res = await app.send(['alpha']);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      request: { status: 'REJECTED', shadow: true },
      dryRunReason: 'simulated-states',
    });
    expect(app.forge.opened).toEqual([]);
    expect(
      (await app.audit('gcp-api-allowlist.change.open')).at(-1)!.details,
    ).toMatchObject({ dryRunReason: 'simulated-states' });
    expect((await app.apis()).body.autoMerge).toBeUndefined();
  });

  it('sends as before with real states', async () => {
    app = await start();
    const res = await app.send(['alpha']);
    expect(res.body.request.shadow).toBe(false);
    expect(res.body.dryRunReason).toBeUndefined();
    expect(app.forge.opened).toHaveLength(1);
  });
});

describeWithPostgres('what invented states are allowed to decide', () => {
  let app: Awaited<ReturnType<typeof start>> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  const logger = () => {
    const mock = mockServices.logger.mock();
    mock.child.mockReturnValue(mock);
    return mock;
  };
  /** A request merged on the forge, whose API the simulated client shows as enabled. */
  const merged = (a: Awaited<ReturnType<typeof start>>) => {
    const now = new Date();
    return a.knex('api_change_requests').insert({
      project_id: ID_A,
      actor_email: 'dev@example.com',
      kind: 'SELF_SERVICE',
      apis_enable_json: JSON.stringify(['compute.googleapis.com']),
      apis_disable_json: '[]',
      status: 'MERGED',
      created_at: now,
      updated_at: now,
    });
  };

  it.each([
    ['simulated: stays merged', true, 'MERGED'],
    ['real: applied', false, 'APPLIED'],
  ])('states %s', async (_name, simulatedClients, status) => {
    app = await start({ simulatedClients });
    await merged(app);
    expect((await app.history()).body.items[0].status).toBe(status);
  });

  it('says at start that nothing is sent, and not that shadow mode is on', async () => {
    const log = logger();
    app = await start({ simulatedClients: true, logger: log });
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('nothing is sent although shadow mode is off'),
    );
    const started = log.info.mock.calls
      .map(([line]) => line)
      .find(line => line.includes('gcp-api-allowlist started'));
    expect(started).toContain('shadow mode off, dry run');
    expect(started).not.toContain('shadow mode on');
  });

  it('says why an approval is a dry run, in its answer and in the audit log, one’s own or not', async () => {
    app = await start({ simulatedClients: true });
    const asked = await app.exception('restricted');
    expect(asked.status).toBe(201);
    const res = await app.decide(asked.body.request.id, 'approve', {
      expiresAt: null,
    });
    expect(res.body.dryRunReason).toBe('simulated-states');
    const [entry] = await app.audit('gcp-api-allowlist.exception.approve');
    expect(entry.details).toMatchObject({
      dryRunReason: 'simulated-states',
      ownRequest: true,
    });
  });
});

describeWithPostgres(
  'the administration queue and an old applied exception',
  () => {
    let app: Awaited<ReturnType<typeof start>> | undefined;
    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    it.each([
      ['real: judged again before it is shown', false, 'MERGED'],
      ['simulated: left as stored, and said unchecked', true, 'APPLIED'],
    ])('states %s', async (_name, simulatedClients, status) => {
      app = await start({ simulatedClients });
      const now = new Date();
      await app.knex('api_change_requests').insert({
        project_id: ID_A,
        actor_email: 'dev@example.com',
        kind: 'EXCEPTION',
        apis_enable_json: JSON.stringify(['restricted.googleapis.com']),
        apis_disable_json: '[]',
        status: 'APPLIED',
        created_at: now,
        updated_at: now,
      });
      const res = await app.queue('decided');
      expect(res.body.items.map((i: any) => i.status)).toEqual([status]);
      expect(res.body.unchecked ?? []).toEqual(
        simulatedClients ? [res.body.items[0].id] : [],
      );
    });
  },
);
