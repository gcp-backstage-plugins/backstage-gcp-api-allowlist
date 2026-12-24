import { ConfigReader } from '@backstage/config';
import {
  AllowlistSettings,
  changeSubmitterSettings,
  readAllowlistConfig,
  requestPageUrl,
} from './config';

describe('readAllowlistConfig', () => {
  it('applies the documented defaults (config.d.ts), shadow mode on', () => {
    const settings = readAllowlistConfig(
      new ConfigReader({ gcpApiAllowlist: {} }),
    );

    expect(settings).toEqual({
      configured: true,
      shadowMode: true,
      simulated: false,
      pagePath: '/gcp-api-allowlist',
      catalog: {
        source: 'git',
        branch: 'main',
        syncScheduleCron: '*/30 * * * *',
      },
      gitops: {
        targetBranch: 'main',
        patcher: 'tfvars-list',
        filePathTemplate: 'projects/{environment}/{projectId}/apis.auto.tfvars',
        variableName: 'activate_apis',
        autoMergeAllowedTier: false,
        branchPrefix: 'backstage/api-allowlist',
      },
      itsm: { recordSelfServiceChanges: true, recordExceptionDecisions: true },
      driftScan: {
        enabled: true,
        scheduleCron: '0 4 * * *',
        ignoreServices: [],
      },
    });
  });

  it('reports a missing section as not configured', () => {
    expect(readAllowlistConfig(new ConfigReader({})).configured).toBe(false);
  });

  it('reads every key', () => {
    const settings = readAllowlistConfig(
      new ConfigReader({
        gcpApiAllowlist: {
          shadowMode: false,
          simulated: true,
          catalog: {
            source: 'local',
            filePath: 'catalog/allowlist.yaml',
            syncScheduleCron: '0 * * * *',
          },
          gitops: {
            targetRepoUrl: 'https://git.example.com/platform/iac.git',
            patcher: 'yaml-list',
            variableName: 'gcp.enabled_apis',
          },
          driftScan: { ignoreServices: ['example.googleapis.com'] },
        },
      }),
    );

    expect(settings.shadowMode).toBe(false);
    expect(settings.simulated).toBe(true);
    expect(settings.catalog).toMatchObject({
      source: 'local',
      filePath: 'catalog/allowlist.yaml',
    });
    expect(settings.gitops).toMatchObject({
      targetRepoUrl: 'https://git.example.com/platform/iac.git',
      patcher: 'yaml-list',
      variableName: 'gcp.enabled_apis',
    });
    expect(settings.driftScan.ignoreServices).toEqual([
      'example.googleapis.com',
    ]);
  });

  it.each<[object, string]>([
    [{ catalog: { source: 'svn' } }, 'gcpApiAllowlist.catalog.source'],
    [
      { gitops: { targetRepoUrl: 'http://git.example.com/iac.git' } },
      'gcpApiAllowlist.gitops.targetRepoUrl',
    ],
    [
      { catalog: { url: 'ftp://git.example.com/c.git' } },
      'gcpApiAllowlist.catalog.url',
    ],
    [
      { gitops: { branchPrefix: 'b'.repeat(101) } },
      'gcpApiAllowlist.gitops.branchPrefix',
    ],
    ...[
      'gcp-api-allowlist',
      '/gcp-api-allowlist/',
      '//evil.example.com',
      '/apis?x=1',
      '/apis#top',
      '/a b',
      '/',
    ].map((pagePath): [object, string] => [
      { pagePath },
      'gcpApiAllowlist.pagePath',
    ]),
  ])('refuses %j, naming the key', (section, key) => {
    expect(() =>
      readAllowlistConfig(new ConfigReader({ gcpApiAllowlist: section })),
    ).toThrow(key);
  });

  it('accepts a branch prefix of 100 characters, so that every branch stays under 200', () => {
    const branchPrefix = 'b'.repeat(100);
    expect(
      readAllowlistConfig(
        new ConfigReader({ gcpApiAllowlist: { gitops: { branchPrefix } } }),
      ).gitops.branchPrefix,
    ).toBe(branchPrefix);
  });
});

describe('gitops.projectFiles', () => {
  const read = (projectFiles: unknown) =>
    readAllowlistConfig(
      new ConfigReader({
        gcpApiAllowlist: { gitops: { projectFiles } as never },
      }),
    );

  it('reads the map', () => {
    const projectFiles = { 'proj-a': 'teams/{environment}/a-x1.tfvars' };
    expect(read(projectFiles).gitops.projectFiles).toEqual(projectFiles);
  });

  it.each<[unknown, string]>([
    [{ 'proj-a': '../a.tfvars' }, 'gcpApiAllowlist.gitops.projectFiles.proj-a'],
    [{ 'proj-a': 7 }, 'gcpApiAllowlist.gitops.projectFiles.proj-a'],
    ['a.tfvars', 'gcpApiAllowlist.gitops.projectFiles'],
    [
      { 'proj-a': 'same.tfvars', 'proj-b': 'same.tfvars' },
      'gcpApiAllowlist.gitops.projectFiles.proj-a, gcpApiAllowlist.gitops.projectFiles.proj-b',
    ],
  ])('refuses %j at start, naming the keys', (projectFiles, keys) => {
    expect(() => read(projectFiles)).toThrow(keys);
  });

  it('is handed to the change submitter', () => {
    const root = new ConfigReader({
      gcpApiAllowlist: {
        gitops: {
          targetRepoUrl: 'https://git.example.com/platform/iac.git',
          projectFiles: { 'proj-a': 'a.tfvars' },
        },
      },
    });
    expect(
      changeSubmitterSettings(root, readAllowlistConfig(root), false)
        ?.projectFiles,
    ).toEqual(new Map([['proj-a', 'a.tfvars']]));
  });
});

describe('boolean keys given as ${ENV_VAR} strings', () => {
  const KEYS: Array<[string, (s: AllowlistSettings) => boolean]> = [
    ['shadowMode', s => s.shadowMode],
    ['simulated', s => s.simulated],
    ['gitops.autoMergeAllowedTier', s => s.gitops.autoMergeAllowedTier],
    ['itsm.recordSelfServiceChanges', s => s.itsm.recordSelfServiceChanges],
    ['itsm.recordExceptionDecisions', s => s.itsm.recordExceptionDecisions],
    ['driftScan.enabled', s => s.driftScan.enabled],
  ];
  const withKey = (key: string, value: unknown) => {
    const data: Record<string, any> = {};
    const parts = key.split('.');
    let node = data;
    for (const part of parts.slice(0, -1)) node = node[part] = {};
    node[parts[parts.length - 1]] = value;
    return new ConfigReader({ gcpApiAllowlist: data });
  };

  it.each(KEYS)(
    '%s accepts the strings "true" and "false" (gcp-core configBoolean)',
    (key, get) => {
      expect(get(readAllowlistConfig(withKey(key, 'true')))).toBe(true);
      expect(get(readAllowlistConfig(withKey(key, 'false')))).toBe(false);
      expect(get(readAllowlistConfig(withKey(key, ' FALSE ')))).toBe(false);
    },
  );

  it.each(KEYS)(
    '%s refuses any other string at start, never falling back to the default',
    key => {
      for (const value of [
        'yes',
        '1',
        '0',
        '',
        'off',
        'tru',
        '${SHADOW_MODE}',
      ]) {
        expect(() => readAllowlistConfig(withKey(key, value))).toThrow(
          `gcpApiAllowlist.${key}`,
        );
      }
      expect(() => readAllowlistConfig(withKey(key, 1))).toThrow(
        `gcpApiAllowlist.${key}`,
      );
    },
  );

  it('keeps the safe defaults when the keys are absent', () => {
    const s = readAllowlistConfig(new ConfigReader({ gcpApiAllowlist: {} }));
    expect(s.shadowMode).toBe(true);
    expect(s.gitops.autoMergeAllowedTier).toBe(false);
    expect(s.itsm.recordSelfServiceChanges).toBe(true);
  });
});

describe('requestPageUrl', () => {
  it.each([
    [
      'https://backstage.example.com',
      'https://backstage.example.com/gcp-api-allowlist',
    ],
    [
      'https://backstage.example.com/',
      'https://backstage.example.com/gcp-api-allowlist',
    ],
    [
      'https://example.com/portal',
      'https://example.com/portal/gcp-api-allowlist',
    ],
    ['http://localhost:3000', 'http://localhost:3000/gcp-api-allowlist'],
  ])('links the page under app.baseUrl %s', (baseUrl, expected) => {
    expect(requestPageUrl(new ConfigReader({ app: { baseUrl } }))).toBe(
      expected,
    );
  });

  it('links the page at the configured path', () => {
    expect(
      requestPageUrl(
        new ConfigReader({ app: { baseUrl: 'https://example.com/portal/' } }),
        '/platform/api-allowlist',
      ),
    ).toBe('https://example.com/portal/platform/api-allowlist');
  });

  it.each([
    ['no app.baseUrl', {}],
    ['a non-HTTP scheme', { app: { baseUrl: 'ftp://example.com' } }],
    ['text that is not a URL', { app: { baseUrl: 'not a url' } }],
    ['a URL with a query', { app: { baseUrl: 'https://example.com/?x=1' } }],
  ])('gives no link for %s', (_name, data) => {
    expect(requestPageUrl(new ConfigReader(data))).toBeUndefined();
  });
});

describe('changeSubmitterSettings', () => {
  const read = (data: object) => {
    const root = new ConfigReader(data);
    return { root, settings: readAllowlistConfig(root) };
  };

  it('is undefined without gitops.targetRepoUrl', () => {
    const { root, settings } = read({ gcpApiAllowlist: {} });
    expect(changeSubmitterSettings(root, settings, true)).toBeUndefined();
  });

  it('wires the repository, the branches, shadow mode, ITSM and the page link at the configured path', () => {
    const { root, settings } = read({
      app: { baseUrl: 'https://backstage.example.com' },
      gcpApiAllowlist: {
        pagePath: '/platform/apis',
        gitops: {
          targetRepoUrl: 'https://git.example.com/platform/iac.git',
          targetBranch: 'trunk',
          branchPrefix: 'bot/apis',
        },
        itsm: { recordSelfServiceChanges: false },
      },
    });

    expect(changeSubmitterSettings(root, settings, false)).toEqual({
      repository: 'platform/iac',
      targetBranch: 'trunk',
      branchPrefix: 'bot/apis',
      shadowMode: false,
      recordInItsm: false,
      requestPageUrl: 'https://backstage.example.com/platform/apis',
    });
  });

  it('links the default page path and passes shadow mode on', () => {
    const { root, settings } = read({
      app: { baseUrl: 'https://backstage.example.com' },
      gcpApiAllowlist: {
        gitops: { targetRepoUrl: 'https://git.example.com/platform/iac' },
      },
    });

    expect(changeSubmitterSettings(root, settings, true)).toMatchObject({
      shadowMode: true,
      recordInItsm: true,
      requestPageUrl: 'https://backstage.example.com/gcp-api-allowlist',
    });
  });

  it('has no page link without a usable app.baseUrl', () => {
    const { root, settings } = read({
      gcpApiAllowlist: {
        gitops: { targetRepoUrl: 'https://git.example.com/platform/iac' },
      },
    });

    expect(changeSubmitterSettings(root, settings, true)).not.toHaveProperty(
      'requestPageUrl',
    );
  });
});
