import { mockServices } from '@backstage/backend-test-utils';
import {
  createInMemoryAuditLog,
  createSimulatedGitOpsProvider,
  createSimulatedItsmHook,
  createSimulatedProjectAccessResolver,
  createSimulatedServiceUsageClient,
  GcpGitOpsProvider,
  GcpItsmHook,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  AuditEntry,
  GcpCoreError,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  LoadedCatalog,
  parseCatalog,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { createBuiltInPatcher } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-node';
import { testCatalog } from '../database/testFixtures';
import { createProjectApiReader } from '../projects/projectApis';
import { createMemoryLedger } from './ledger';
import { createMemoryChangeStore } from './memoryChanges';
import { FORGE_TITLE_MAX_LENGTH } from './forgeText';
import {
  gitlabIssueRecorder,
  gitlabRecorder,
  postedDescriptionBlock,
} from './gitlabRecorder.testUtils';
import { UnprocessableError } from './errors';
import {
  ChangeLock,
  changeBranchName,
  changeDescription,
  createChangeSubmitter,
  fileChangeSummary,
  MAX_AUDIT_DIFF_LENGTH,
  MAX_BRANCH_ATTEMPTS,
} from './submitChanges';

const PROJECT_A = 'proj-a';

const USER = { email: 'dev@example.com', userGroups: ['team-a@example.com'] };
const NOW = new Date('2026-12-06T10:00:00Z');
const REPO = 'infra/gcp-projects';
const FILE = `projects/dev/${PROJECT_A}/apis.auto.tfvars`;
const TFVARS = 'activate_apis = [\n  "locked.googleapis.com",\n]\n';

function setup(
  options: {
    variableName?: string;
    shadowMode?: boolean;
    forgeDeadlineMs?: number;
    gitops?: GcpGitOpsProvider;
    itsm?: GcpItsmHook;
    environment?: string | null;
    lock?: ChangeLock;
    /** The audit append of this action fails (inside the ledger transaction). */
    failAuditOn?: string;
    requestPageUrl?: string;
    projectId?: string;
    catalog?: LoadedCatalog;
    /** APIs enabled on the project besides the locked one (the simulated Service Usage). */
    enabled?: string[];
    patchMessageIsSafe?: boolean;
    /** `gitops.projectFiles`. */
    projectFiles?: Record<string, string>;
  } = {},
) {
  const projectId = options.projectId ?? PROJECT_A;
  const changes = createMemoryChangeStore();
  const memoryAudit = createInMemoryAuditLog({ now: () => NOW });
  const audit = Object.assign(Object.create(memoryAudit), {
    entries: memoryAudit.entries,
    append: async (entry: AuditEntry) => {
      if (entry.action === options.failAuditOn) {
        throw new Error('audit table unavailable');
      }
      return memoryAudit.append(entry);
    },
  }) as typeof memoryAudit;
  const gitops =
    options.gitops ??
    createSimulatedGitOpsProvider({
      files: {
        [REPO]: { [`projects/dev/${projectId}/apis.auto.tfvars`]: TFVARS },
      },
    });
  // Here the in-memory provider stands for a real one: under its own id, the plugin would say nothing is tested (#97).
  if (gitops.id === 'simulated') Object.assign(gitops, { id: 'stand-in' });
  const itsm = options.itsm ?? createSimulatedItsmHook();
  const projects = createSimulatedProjectAccessResolver({
    everyoneReads: false,
    projects: [
      {
        projectId,
        displayName: 'A',
        ...(options.environment === null
          ? {}
          : { environment: options.environment ?? 'dev' }),
        labels: {},
        grants: [{ principal: 'team-a@example.com', level: 'configure' }],
      },
    ],
  });
  const reader = createProjectApiReader({
    projects,
    serviceUsage: createSimulatedServiceUsageClient({
      [projectId]: ['locked.googleapis.com', ...(options.enabled ?? [])],
    }),
    catalog: () => options.catalog ?? testCatalog(),
    openChanges: id => changes.listOpen(id),
    activeExceptions: async () => [],
    ignoreServices: [],
    now: () => NOW,
  });
  const submitter = createChangeSubmitter({
    ...(options.patchMessageIsSafe === undefined
      ? {}
      : { patchMessageIsSafe: options.patchMessageIsSafe }),
    reader,
    changes,
    gitops,
    itsm,
    audit,
    logger: mockServices.logger.mock(),
    patcher: createBuiltInPatcher('tfvars-list', {
      filePathTemplate: 'projects/{environment}/{projectId}/apis.auto.tfvars',
      variableName: options.variableName ?? 'activate_apis',
    }),
    settings: {
      repository: REPO,
      targetBranch: 'main',
      branchPrefix: 'backstage/api-allowlist',
      shadowMode: options.shadowMode ?? false,
      recordInItsm: true,
      ...(options.forgeDeadlineMs
        ? { forgeDeadlineMs: options.forgeDeadlineMs }
        : {}),
      ...(options.projectFiles
        ? { projectFiles: new Map(Object.entries(options.projectFiles)) }
        : {}),
      ...(options.requestPageUrl
        ? { requestPageUrl: options.requestPageUrl }
        : {}),
    },
    now: () => NOW,
    ledger: createMemoryLedger(changes, audit),
    ...(options.lock ? { lock: options.lock } : {}),
  });
  return { submitter, changes, audit, gitops, itsm, projects };
}

const ENABLE_ALLOWED = {
  toggles: [{ service: 'allowed.googleapis.com', enable: true }],
  reason: 'needed for a feature',
};

describe('createChangeSubmitter when the forge does not answer', () => {
  // The dry run holds the lock of the project: it cannot wait for as long as the forge takes.
  it.each(['readFileVersion', 'previewChangeRequest'])(
    'ends the dry run in bounded time when %s hangs',
    async method => {
      const simulated = createSimulatedGitOpsProvider({
        files: { [REPO]: { [FILE]: TFVARS } },
      });
      const gitops = {
        ...simulated,
        [method]: () => new Promise(() => {}),
      };
      const { submitter, changes } = setup({
        gitops,
        shadowMode: true,
        forgeDeadlineMs: 20,
      });

      const error = await submitter
        .submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true })
        .catch(e => e);

      expect(error).toMatchObject({
        code: 'UPSTREAM_UNAVAILABLE',
        details: { reason: 'forge-unavailable' },
      });
      expect(error.message).toContain('try again later');
      expect(changes.rows.map(r => r.status)).toEqual(['FAILED']);
    },
    2000,
  );
});

describe('createChangeSubmitter and the check of the repository', () => {
  const after = <T>(ms: number, value: T) =>
    new Promise<T>(resolve => setTimeout(resolve, ms, value));
  const taken = {
    status: 'refused' as const,
    files: [],
    notChecked: [],
    refusal: {
      reason: 'branch_exists' as const,
      code: 'CONFLICT' as const,
      message: 'x',
    },
  };

  // One limit for the whole check: the project is locked while it runs.
  it('gives all the reads of a dry run one limit, not one each', async () => {
    const simulated = createSimulatedGitOpsProvider({
      files: { [REPO]: { [FILE]: TFVARS } },
    });
    const previewChangeRequest = jest.fn(() => after(60, taken));
    const { submitter } = setup({
      gitops: {
        ...simulated,
        readFileVersion: async (...a) =>
          after(60, await simulated.readFileVersion(...a)),
        previewChangeRequest,
      },
      shadowMode: true,
      forgeDeadlineMs: 100,
    });

    const error = await submitter
      .submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true })
      .catch(e => e);

    expect(error.details).toEqual({ reason: 'forge-unavailable' });
    expect(previewChangeRequest).toHaveBeenCalledTimes(1);
  });

  // gcp-core plans with our mutation: it says itself that the file is no longer the one the plugin read.
  it('says the file changed when the preview finds another one', async () => {
    const simulated = createSimulatedGitOpsProvider({
      files: { [REPO]: { [FILE]: TFVARS } },
    });
    const gitops = Object.assign(simulated, {
      // Read without a version, as some providers give it: only the content tells.
      readFileVersion: async () => ({
        content: TFVARS.replace('locked', 'compute'),
        commitSha: 'c0',
      }),
    });
    const { submitter } = setup({ gitops, shadowMode: true });

    const error = await submitter
      .submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true })
      .catch(e => e);

    expect(error.details).toEqual({ reason: 'file-changed' });
  });
});

describe('createChangeSubmitter with gitops.projectFiles', () => {
  const submit = (context: ReturnType<typeof setup>) =>
    context.submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });
  const simulated = (files: Record<string, string>) =>
    createSimulatedGitOpsProvider({ files: { [REPO]: files } });

  it('patches the mapped file, not the one of the template', async () => {
    const mapped = 'teams/dev/proj-a-x1.tfvars';
    const gitops = simulated({ [FILE]: TFVARS, [mapped]: TFVARS });
    const context = setup({
      gitops,
      projectFiles: { [PROJECT_A]: 'teams/{environment}/proj-a-x1.tfvars' },
    });
    await submit(context);
    expect(gitops.requests[0].mutations.map(m => m.path)).toEqual([mapped]);
  });

  it('writes nothing when the template path is mapped to another project', async () => {
    const gitops = simulated({ [FILE]: TFVARS });
    const context = setup({ gitops, projectFiles: { 'proj-b': FILE } });
    await expect(submit(context)).rejects.toMatchObject({
      status: 422,
      details: { reason: 'iac-file-shared' },
    });
    expect(gitops.requests).toHaveLength(0);
    expect(context.changes.rows).toMatchObject([{ status: 'FAILED' }]);
    expect(context.audit.entries).toMatchObject([
      {
        action: 'gcp-api-allowlist.change.failed',
        details: { reason: 'iac-file-shared' },
      },
    ]);
  });

  it('records the mapped file in the audit entry', async () => {
    const mapped = 'teams/dev/proj-a-x1.tfvars';
    const context = setup({
      gitops: simulated({ [mapped]: TFVARS }),
      projectFiles: { [PROJECT_A]: mapped },
    });
    await submit(context);
    expect(context.audit.entries.at(-1)?.details).toMatchObject({
      file: mapped,
    });
  });

  it.each([
    [true, 'activate_apis is not a list'],
    [false, undefined],
  ])(
    'returns why the file cannot be patched when the message is safe: %s',
    async (safe, message) => {
      const context = setup({
        gitops: simulated({ [FILE]: 'activate_apis = "x"\n' }),
        patchMessageIsSafe: safe,
      });
      const error = await submit(context).catch(e => e);
      expect(error.details).toMatchObject({ reason: 'not-a-list' });
      expect(error.details.message).toBe(message);
    },
  );

  it('fails as today on a mapped file that is missing', async () => {
    const context = setup({ projectFiles: { [PROJECT_A]: 'none.tfvars' } });
    await expect(submit(context)).rejects.toMatchObject({
      details: { reason: 'iac-file-missing', file: 'none.tfvars' },
    });
  });

  it('says that the project has no environment when its mapped file needs one', async () => {
    const context = setup({
      environment: null,
      projectFiles: { [PROJECT_A]: '{environment}/a.tfvars' },
    });
    await expect(submit(context)).rejects.toMatchObject({
      details: { reason: 'environment-missing' },
    });
  });
});

describe('createChangeSubmitter', () => {
  it('opens one change request with only the target file, a deterministic branch, and records it', async () => {
    const { submitter, changes, gitops, itsm } = setup();
    const result = await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });

    const sim = gitops as ReturnType<typeof createSimulatedGitOpsProvider>;
    expect(sim.requests).toHaveLength(1);
    const request = sim.requests[0];
    expect(request.branch).toMatch(
      /^backstage\/api-allowlist\/proj-a\/[0-9a-f]{12}$/,
    );
    expect(request.mutations.map(m => m.path)).toEqual([FILE]);
    expect(request.mutations[0].apply(TFVARS)).toContain(
      '"allowed.googleapis.com"',
    );
    expect(request.actorEmail).toBe('dev@example.com');
    // gcp-core checks it and keeps it intact where it stands in the title and description.
    expect(request.projectId).toBe(PROJECT_A);

    expect(result.request).toMatchObject({
      status: 'MR_OPEN',
      shadow: false,
      apisToEnable: ['allowed.googleapis.com'],
      apisToDisable: [],
      branch: request.branch,
      itsmTicketKey: 'SIM-1',
    });
    expect(result.request.mrUrl).toBeDefined();
    expect(changes.rows[0].mrUrl).toBe(result.request.mrUrl);
    expect(changes.rows[0].mrId).toBe('1');
    const events = (itsm as ReturnType<typeof createSimulatedItsmHook>).events;
    expect(events[0]).toMatchObject({
      plugin: 'gcp-api-allowlist',
      action: 'api.toggle',
      projectId: PROJECT_A,
      externalUrl: result.request.mrUrl,
    });
  });

  it.each([
    ['a GitLab quick action', 'x\n/merge\n/approve'],
    ['a mention and a closing keyword', 'cc @my-group\nFixes #12'],
    ['a fence break', '```\n/merge'],
    [
      'a closing pattern with an issue URL',
      'Closes https://gitlab.example.com/grp/iac/-/issues/12',
    ],
    ['a tracker key', 'Resolves PROJ-123'],
    ['a GitLab reference form', 'Implementing GL-12 and [issue:12]'],
  ])(
    'keeps the reason out of every forge text and in the request row and audit: %s',
    async (_name, text) => {
      const reason = `${text} zq-reason-marker`;
      const { submitter, gitops, changes, audit } = setup({
        requestPageUrl: 'https://backstage.example.com/gcp-api-allowlist',
      });
      const result = await submitter.submit(
        USER,
        PROJECT_A,
        { ...ENABLE_ALLOWED, reason },
        { mayToggle: true },
      );

      const sent = (gitops as ReturnType<typeof createSimulatedGitOpsProvider>)
        .requests[0];
      const forgeTexts: string[] = [
        sent.title,
        sent.description ?? '',
        sent.commitMessage ?? '',
        sent.branch,
      ];
      for (const forgeText of forgeTexts) {
        expect(forgeText).not.toContain('zq-reason-marker');
        // No closing keyword at all: whatever closing pattern an administrator set, nothing can match.
        expect(forgeText).not.toMatch(
          /\b(?:[Cc]los|[Ff]ix|[Rr]esolv|[Ii]mplement)/,
        );
        expect(forgeText).not.toMatch(/(^|[^\w.])@\S/m);
        expect(forgeText.split('\n').some(l => l.startsWith('/'))).toBe(false);
      }
      // The facts a reviewer needs, all from the catalog and the request; the reason is one click away.
      expect(sent.description).toContain(PROJECT_A);
      expect(sent.description).toContain('allowed.googleapis.com');
      expect(sent.description).toContain(sent.branch);
      expect(sent.description).toContain(
        'https://backstage.example.com/gcp-api-allowlist?project=proj-a',
      );
      expect(result.request.justification).toBe(reason);
      expect(changes.rows[0].justification).toBe(reason);
      expect(
        audit.entries.find(e => e.action === 'gcp-api-allowlist.change.open')
          ?.reason,
      ).toBe(reason);
    },
  );

  it('caps the title and the commit subject of a 200-API batch, and keeps the full list in the description', async () => {
    const projectId = `p${'x'.repeat(28)}1`;
    const many = Array.from(
      { length: 200 },
      (_, i) => `service-${String(i).padStart(3, '0')}.googleapis.com`,
    );
    const parsed = parseCatalog(
      `apiVersion: gcp-api-allowlist.gcp-backstage-plugins.github.io/v1alpha1
kind: ApiAllowlistCatalog
metadata:
  name: large
  updatedAt: "2026-12-01"
apis:
${many
  .map(
    s =>
      `  - service: ${s}\n    displayName: ${s}\n    category: Examples\n    tier: allowed`,
  )
  .join('\n')}
`,
    );
    if (!parsed.ok) throw new Error('invalid large catalog');
    const { submitter, gitops, itsm } = setup({
      projectId,
      catalog: parsed.catalog,
    });
    expect(projectId).toHaveLength(30);

    const result = await submitter.submit(
      USER,
      projectId,
      { toggles: many.map(service => ({ service, enable: true })) },
      { mayToggle: true },
    );

    expect(result.request.status).toBe('MR_OPEN');
    const sent = (gitops as ReturnType<typeof createSimulatedGitOpsProvider>)
      .requests[0];
    for (const line of [sent.title, sent.commitMessage ?? '']) {
      expect(line.length).toBeLessThanOrEqual(255);
      expect(line).toMatch(
        new RegExp(
          `^API allowlist: ${projectId}: \\+200 / -0 \\(\\+service-000\\.googleapis\\.com, .* and \\d+ more\\)$`,
        ),
      );
    }
    expect(sent.branch.length).toBeLessThanOrEqual(200);
    for (const service of many) expect(sent.description).toContain(service);
    const event = (itsm as ReturnType<typeof createSimulatedItsmHook>)
      .events[0];
    expect(event.summary.length).toBeLessThanOrEqual(
      250 - '[gcp-api-allowlist] '.length - projectId.length - 2,
    );
    expect(event.summary).toMatch(/^\+200 \/ -0 \(.* and \d+ more\)$/);
    expect(event.details).toMatchObject({ apisToEnable: many });
  });

  it('fits a list longer than gcp-core keeps: the forge texts list the first APIs, count the others, and are not cut', async () => {
    // A project id with digits: gcp-core keeps it intact only when the plugin passes it as `projectId`.
    const id = 'demo-project-001';
    const many = Array.from(
      { length: 150 },
      (_, i) =>
        `service-${String(i).padStart(3, '0')}-${'x'.repeat(
          50,
        )}.googleapis.com`,
    );
    const parsed = parseCatalog(
      `apiVersion: gcp-api-allowlist.gcp-backstage-plugins.github.io/v1alpha1
kind: ApiAllowlistCatalog
metadata:
  name: large
  updatedAt: "2026-12-01"
apis:
${many
  .map(
    s =>
      `  - service: ${s}\n    displayName: ${s}\n    category: Examples\n    tier: allowed`,
  )
  .join('\n')}
`,
    );
    if (!parsed.ok) throw new Error('invalid large catalog');
    const gitlab = gitlabRecorder({
      [`projects/dev/${id}/apis.auto.tfvars`]: TFVARS,
    });
    const { submitter } = setup({
      projectId: id,
      catalog: parsed.catalog,
      gitops: gitlab.provider,
    });

    const result = await submitter.submit(
      USER,
      id,
      { toggles: many.map(service => ({ service, enable: true })) },
      { mayToggle: true },
    );

    expect(result.request.status).toBe('MR_OPEN');
    const mr = gitlab.posted.mergeRequest!;
    const posted = postedDescriptionBlock(mr.description);
    expect(posted).not.toContain('(truncated)');
    // gcp-core breaks a digit run after a letter or `-` with a zero-width space; the project id stays intact.
    expect(posted).toContain(`Project: ${id} `);
    const block = posted.replace(/\u200B/g, '');
    expect(block).toContain(`Project: ${id}`);
    expect(block).toContain(many[0]);
    const [, more] = /- and (\d+) more /.exec(block) ?? [];
    const listed = many.filter(s => block.includes(s)).length;
    expect(listed + Number(more)).toBe(many.length);
    // The title gcp-core posts keeps the project id intact and is not cut by gcp-core.
    expect(mr.title.startsWith(`API allowlist: ${id}: `)).toBe(true);
    expect(mr.title.length).toBeLessThanOrEqual(FORGE_TITLE_MAX_LENGTH);
    expect(mr.title).toMatch(/ and \d+ more\)$/);
    // The subject; gcp-core adds its own trailer below it.
    expect(gitlab.posted.commit!.commit_message.split('\n\n')[0]).toBe(
      mr.title,
    );
  });

  it('fits the title and the ITSM summary by their inert length: digit-heavy names that fit by length are not cut by gcp-core', async () => {
    // Every digit after a letter gets a zero-width space from gcp-core, and this project id gets six (`gh-<digits>`).
    const id = 'gh-1-gh-2-gh-3-gh-4-gh-5-gh-67';
    const many = Array.from(
      { length: 40 },
      (_, i) =>
        `a1b2c3d4e5f6g7h8i9-${String(i).padStart(2, '0')}.googleapis.com`,
    );
    const parsed = parseCatalog(
      `apiVersion: gcp-api-allowlist.gcp-backstage-plugins.github.io/v1alpha1
kind: ApiAllowlistCatalog
metadata:
  name: digits
  updatedAt: "2026-12-01"
apis:
${many
  .map(
    s =>
      `  - service: ${s}\n    displayName: ${s}\n    category: Examples\n    tier: allowed`,
  )
  .join('\n')}
`,
    );
    if (!parsed.ok) throw new Error('invalid digit catalog');
    const gitlab = gitlabRecorder({
      [`projects/dev/${id}/apis.auto.tfvars`]: TFVARS,
    });
    const tickets = gitlabIssueRecorder();
    const { submitter } = setup({
      projectId: id,
      catalog: parsed.catalog,
      gitops: gitlab.provider,
      itsm: tickets.hook,
    });

    const result = await submitter.submit(
      USER,
      id,
      { toggles: many.map(service => ({ service, enable: true })) },
      { mayToggle: true },
    );

    expect(result.request.status).toBe('MR_OPEN');
    const plain = (text: string) => text.replace(/\u200B/g, '');
    const title = gitlab.posted.mergeRequest!.title;
    expect(title.endsWith('…')).toBe(false);
    expect(title.length).toBeLessThanOrEqual(FORGE_TITLE_MAX_LENGTH);
    expect(plain(title)).toMatch(
      new RegExp(`^API allowlist: ${id}: \\+40 / -0 \\(.* and \\d+ more\\)$`),
    );
    const ticket = tickets.posted.issue!.title;
    expect(ticket.endsWith('…')).toBe(false);
    expect(plain(ticket)).toMatch(
      new RegExp(
        `^\\[gcp-api-allowlist\\] ${id}: \\+40 / -0 \\(.* and \\d+ more\\)$`,
      ),
    );
  });

  it('fits the ITSM details of a 200-API batch under the gcp-core cap: the first APIs, then "and n more", not cut (#37)', async () => {
    const many = Array.from(
      { length: 200 },
      (_, i) =>
        `service-${String(i).padStart(3, '0')}-${'x'.repeat(
          40,
        )}.googleapis.com`,
    );
    const parsed = parseCatalog(
      `apiVersion: gcp-api-allowlist.gcp-backstage-plugins.github.io/v1alpha1
kind: ApiAllowlistCatalog
metadata:
  name: large
  updatedAt: "2026-12-01"
apis:
${many
  .map(
    s =>
      `  - service: ${s}\n    displayName: ${s}\n    category: Examples\n    tier: allowed`,
  )
  .join('\n')}
`,
    );
    if (!parsed.ok) throw new Error('invalid large catalog');
    const tickets = gitlabIssueRecorder();
    const { submitter } = setup({
      catalog: parsed.catalog,
      itsm: tickets.hook,
    });

    const result = await submitter.submit(
      USER,
      PROJECT_A,
      { toggles: many.map(service => ({ service, enable: true })) },
      { mayToggle: true },
    );

    expect(result.request.status).toBe('MR_OPEN');
    // gcp-core breaks a digit run after `-` with a zero-width space.
    const body = tickets.posted.issue!.description.replace(/\u200B/g, '');
    // gcp-core's marker when it cuts the user text (inertText.ts, `TRUNCATED`).
    expect(body).not.toContain('(truncated)');
    expect(body).toContain(many[0]);
    const listed = many.filter(s => body.includes(s)).length;
    const [, more] = /"and (\d+) more"/.exec(body) ?? [];
    expect(listed).toBeLessThan(many.length);
    expect(listed + Number(more)).toBe(many.length);
  });

  it.each(['webhook', 'my-cmdb', 'simulated', 'log'])(
    'sends the whole API list to the ITSM hook %s, which gcp-core does not cap (#37)',
    async hookId => {
      const many = Array.from(
        { length: 200 },
        (_, i) =>
          `service-${String(i).padStart(3, '0')}-${'x'.repeat(
            40,
          )}.googleapis.com`,
      );
      const parsed = parseCatalog(
        `apiVersion: gcp-api-allowlist.gcp-backstage-plugins.github.io/v1alpha1
kind: ApiAllowlistCatalog
metadata:
  name: large
  updatedAt: "2026-12-01"
apis:
${many
  .map(
    s =>
      `  - service: ${s}\n    displayName: ${s}\n    category: Examples\n    tier: allowed`,
  )
  .join('\n')}
`,
      );
      if (!parsed.ok) throw new Error('invalid large catalog');
      const sent: { details?: { apisToEnable?: string[] } }[] = [];
      const hook: GcpItsmHook = {
        id: hookId,
        recordEvent: async input => {
          sent.push(input);
          return { status: 'recorded' };
        },
      };
      const { submitter } = setup({ catalog: parsed.catalog, itsm: hook });
      await submitter.submit(
        USER,
        PROJECT_A,
        { toggles: many.map(service => ({ service, enable: true })) },
        { mayToggle: true },
      );
      expect(sent[0].details?.apisToEnable).toEqual(many);
    },
  );

  it('fits both lists of a batch that enables and disables APIs (#37)', async () => {
    const mk = (prefix: string) =>
      Array.from(
        { length: 100 },
        (_, i) =>
          `${prefix}-${String(i).padStart(3, '0')}-${'x'.repeat(
            40,
          )}.googleapis.com`,
      );
    const on = mk('on');
    const off = mk('off');
    const parsed = parseCatalog(
      `apiVersion: gcp-api-allowlist.gcp-backstage-plugins.github.io/v1alpha1
kind: ApiAllowlistCatalog
metadata:
  name: large
  updatedAt: "2026-12-01"
apis:
${[...on, ...off]
  .map(
    s =>
      `  - service: ${s}\n    displayName: ${s}\n    category: Examples\n    tier: allowed`,
  )
  .join('\n')}
`,
    );
    if (!parsed.ok) throw new Error('invalid large catalog');
    const tfvars = `activate_apis = [\n  "locked.googleapis.com",\n${off
      .map(s => `  "${s}",\n`)
      .join('')}]\n`;
    const tickets = gitlabIssueRecorder();
    const { submitter } = setup({
      catalog: parsed.catalog,
      itsm: tickets.hook,
      enabled: off,
      gitops: createSimulatedGitOpsProvider({
        files: {
          [REPO]: { [`projects/dev/${PROJECT_A}/apis.auto.tfvars`]: tfvars },
        },
      }),
    });
    await submitter.submit(
      USER,
      PROJECT_A,
      {
        toggles: [
          ...on.map(service => ({ service, enable: true })),
          ...off.map(service => ({ service, enable: false })),
        ],
      },
      { mayToggle: true },
    );
    const body = tickets.posted.issue!.description.replace(/\u200B/g, '');
    expect(body).not.toContain('(truncated)');
    const parse = (key: string): string[] => {
      const line = body.split('\n').find(l => l.startsWith(`${key}: `))!;
      return JSON.parse(line.slice(key.length + 2)) as string[];
    };
    // The cut keeps the first APIs across both lists, in order (enable, then disable): the list to enable is listed
    // whole and the list to disable is the one cut, ending with "and n more".
    expect(parse('apisToEnable')).toEqual(on);
    const disable = parse('apisToDisable');
    const more = /^and (\d+) more$/.exec(disable[disable.length - 1]);
    const listed = disable.slice(0, -1);
    expect(more).not.toBeNull();
    expect(listed.length).toBeGreaterThan(0);
    expect(listed).toEqual(off.slice(0, listed.length));
    expect(listed.length + Number(more![1])).toBe(off.length);
  });

  it('records no link when gcp-core gives an empty merge request URL (a provider link it would not keep)', async () => {
    const simulated = createSimulatedGitOpsProvider({
      files: { [REPO]: { [FILE]: TFVARS } },
    });
    const gitops: GcpGitOpsProvider = {
      ...simulated,
      openChangeRequest: async input => {
        const result = await simulated.openChangeRequest(input);
        return result.changeRequest
          ? { ...result, changeRequest: { ...result.changeRequest, url: '' } }
          : result;
      },
    };
    const { submitter, changes, itsm } = setup({ gitops });
    const result = await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });

    expect(result.request.status).toBe('MR_OPEN');
    expect(result.request.mrUrl).toBeUndefined();
    expect(changes.rows[0].mrUrl).toBeUndefined();
    const events = (itsm as ReturnType<typeof createSimulatedItsmHook>).events;
    expect(events[0].externalUrl).toBeUndefined();
  });

  it('lists every API in a title that fits', async () => {
    const { submitter, gitops } = setup();
    await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });

    const sent = (gitops as ReturnType<typeof createSimulatedGitOpsProvider>)
      .requests[0];
    expect(sent.title).toBe(
      'API allowlist: proj-a: +1 / -0 (+allowed.googleapis.com)',
    );
    expect(sent.commitMessage).toBe(sent.title);
  });

  describe('the environment in the description', () => {
    const input = {
      actorEmail: 'dev@example.com',
      projectId: PROJECT_A,
      apisToEnable: ['allowed.googleapis.com'],
      apisToDisable: [],
      branch: 'backstage/api-allowlist/proj-a/abc',
    };

    it('names a plain environment', () => {
      expect(
        changeDescription({ ...input, environment: 'prod-eu.1' }),
      ).toContain('Project: proj-a (environment prod-eu.1)');
    });

    it.each([
      ['no environment', undefined],
      ['an empty environment', ''],
      ['a quick action', 'dev\n/merge'],
      ['a mention', 'dev @my-group'],
      ['a code span break', 'dev` x'],
    ])('leaves out %s', (_name, environment) => {
      const text = changeDescription({
        ...input,
        ...(environment === undefined ? {} : { environment }),
      });
      expect(text).toContain('Project: proj-a\n');
      expect(text).not.toContain('environment');
    });
  });

  it('without a page URL the description names the request branch only', async () => {
    const { submitter, gitops } = setup();
    await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });

    const sent = (gitops as ReturnType<typeof createSimulatedGitOpsProvider>)
      .requests[0];
    expect(sent.description).toContain(sent.branch);
    expect(sent.description).not.toMatch(/https?:/);
    expect(sent.description).not.toContain(ENABLE_ALLOWED.reason);
  });

  it('gives the same branch for the same batch (deterministic)', async () => {
    const a = setup();
    const b = setup();
    const ra = await a.submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });
    const rb = await b.submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });
    expect(ra.request.branch).toBe(rb.request.branch);
  });

  it('in shadow mode sends nothing, audits shadow_skip with the would-be file, and does not block a new batch', async () => {
    const { submitter, gitops, itsm, audit, changes } = setup({
      shadowMode: true,
    });
    const result = await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });

    expect(
      (gitops as ReturnType<typeof createSimulatedGitOpsProvider>).requests,
    ).toHaveLength(0);
    expect(
      (itsm as ReturnType<typeof createSimulatedItsmHook>).events,
    ).toHaveLength(0);
    expect(result.request).toMatchObject({ shadow: true });
    expect(await changes.listOpen(PROJECT_A)).toEqual([]);
    const entry = audit.entries.find(e => e.dryRun);
    const base = await gitops.readFileVersion(REPO, FILE);
    expect(entry?.details).toMatchObject({
      outcome: 'shadow_skip',
      file: FILE,
      baseCommitSha: base?.commitSha,
    });
    expect(base?.commitSha).toMatch(/^[0-9a-f]{40}$/);
    // The audit log is append-only: a digest of each version and the changed lines, never the whole file twice.
    expect(entry?.details).not.toHaveProperty('before');
    expect(entry?.details).not.toHaveProperty('after');
    expect(entry?.details).toMatchObject({
      fileChange: {
        beforeSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        afterSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        diff: expect.stringContaining('+  "allowed.googleapis.com",'),
      },
    });
  });

  describe('fileChangeSummary', () => {
    it('keeps the changed lines only, removed then added', () => {
      const summary = fileChangeSummary('a\nb\nc\n', 'a\nc\nd\n');
      expect(summary.diff).toBe('-b\n+d');
      expect(summary.truncated).toBe(false);
      expect(summary.beforeSha256).not.toBe(summary.afterSha256);
    });

    it('caps the diff of a large change and says so', () => {
      const after = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join(
        '\n',
      );
      const summary = fileChangeSummary('', after);
      expect(summary.diff.length).toBeLessThanOrEqual(MAX_AUDIT_DIFF_LENGTH);
      expect(summary.truncated).toBe(true);
    });
  });

  it('lets a closed (REJECTED) batch be submitted again, on a new branch', async () => {
    const { submitter, changes, gitops } = setup();
    const first = await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });
    // The reviewer closed the request; the history stored REJECTED. The branch is left on the forge.
    await changes.update(first.request.id, { status: 'REJECTED', now: NOW });

    const second = await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });

    expect(second.request.status).toBe('MR_OPEN');
    expect(second.request.branch).toBe(`${first.request.branch}-2`);
    expect(
      (gitops as ReturnType<typeof createSimulatedGitOpsProvider>).requests,
    ).toHaveLength(2);
  });

  it('moves to the next branch when the provider says the branch exists (an orphan with no row)', async () => {
    const sim = createSimulatedGitOpsProvider({
      files: { [REPO]: { [FILE]: TFVARS } },
    });
    const tried: string[] = [];
    const orphan: GcpGitOpsProvider = {
      ...sim,
      openChangeRequest: async input => {
        tried.push(input.branch);
        if (tried.length === 1) {
          throw new GcpCoreError('CONFLICT', `Branch ${input.branch} exists`, {
            reason: 'branch_exists',
          });
        }
        return sim.openChangeRequest(input);
      },
    };
    const { submitter, audit } = setup({ gitops: orphan });

    const result = await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });

    expect(result.request.status).toBe('MR_OPEN');
    expect(tried).toEqual([tried[0], `${tried[0]}-2`]);
    expect(result.request.branch).toBe(`${tried[0]}-2`);
    // The audit entry names the branch the request was opened on, not the first one tried.
    expect(
      audit.entries.find(e => e.action === 'gcp-api-allowlist.change.open')
        ?.details,
    ).toMatchObject({ branch: `${tried[0]}-2` });
  });

  it('answers 409 branch-exists after a bounded number of taken branches, and records FAILED', async () => {
    const tried: string[] = [];
    const taken: GcpGitOpsProvider = {
      ...createSimulatedGitOpsProvider({
        files: { [REPO]: { [FILE]: TFVARS } },
      }),
      openChangeRequest: async input => {
        tried.push(input.branch);
        throw new GcpCoreError('CONFLICT', `Branch ${input.branch} exists`, {
          reason: 'branch_exists',
        });
      },
    };
    const { submitter, changes, audit } = setup({ gitops: taken });

    await expect(
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'branch-exists' },
    });
    expect(tried).toHaveLength(MAX_BRANCH_ATTEMPTS);
    expect(changes.rows.map(r => r.status)).toEqual(['FAILED']);
    // Row and audit entry agree on the last branch tried.
    expect(changes.rows[0].branch).toBe(tried[tried.length - 1]);
    expect(
      audit.entries
        .filter(e => e.details?.branch !== undefined)
        .map(e => e.details?.branch),
    ).toEqual([tried[tried.length - 1]]);
  });

  it.each([
    ['gives no reason', undefined],
    ['gives another reason', { reason: 'locked_branch' }],
  ])(
    'tries no other branch name on a conflict that %s',
    async (_name, details) => {
      const tried: string[] = [];
      const conflicting: GcpGitOpsProvider = {
        ...createSimulatedGitOpsProvider({
          files: { [REPO]: { [FILE]: TFVARS } },
        }),
        openChangeRequest: async input => {
          tried.push(input.branch);
          throw new GcpCoreError('CONFLICT', 'refused', details);
        },
      };
      const { submitter, changes } = setup({ gitops: conflicting });

      await expect(
        submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
      ).rejects.toMatchObject({ details: { reason: 'open-failed' } });
      expect(tried).toHaveLength(1);
      expect(changes.rows.map(r => r.status)).toEqual(['FAILED']);
    },
  );

  it.each([
    ['a failed write', 'UPSTREAM_UNAVAILABLE', undefined],
    ['a taken branch', 'CONFLICT', 'branch_exists'],
    ['a moved file', 'CONFLICT', 'file_moved'],
  ] as const)(
    'stops at once and says where to look when gcp-core left a branch, after %s',
    async (_name, code, reason) => {
      const tried: string[] = [];
      const leaving: GcpGitOpsProvider = {
        ...createSimulatedGitOpsProvider({
          files: { [REPO]: { [FILE]: TFVARS } },
        }),
        openChangeRequest: async input => {
          tried.push(input.branch);
          throw new GcpCoreError(code, 'token=s3cret', {
            ...(reason ? { reason } : {}),
            branchLeft: input.branch,
          });
        },
      };
      const { submitter, changes } = setup({ gitops: leaving });

      const error = await submitter
        .submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true })
        .catch(e => e);

      expect(tried).toHaveLength(1);
      expect(error.details).toEqual({
        reason: 'branch-left',
        branchPrefix: 'backstage/api-allowlist',
        projectId: PROJECT_A,
      });
      expect(error.message).toContain(
        `under the prefix backstage/api-allowlist (gitops.branchPrefix) for project ${PROJECT_A}`,
      );
      expect(error.message).toContain('maybe its change request');
      expect(error.message).not.toContain('s3cret');
      expect(changes.rows.map(r => [r.status, r.branch])).toEqual([
        ['FAILED', tried[0]],
      ]);
    },
  );

  it('marks the request FAILED and opens no ticket when the git provider fails', async () => {
    const failing: GcpGitOpsProvider = {
      ...createSimulatedGitOpsProvider({
        files: { [REPO]: { [FILE]: TFVARS } },
      }),
      openChangeRequest: async () => {
        throw new GcpCoreError('UPSTREAM_ERROR', 'gitops: HTTP 502');
      },
    };
    const itsm = createSimulatedItsmHook();
    const { submitter, changes } = setup({ gitops: failing, itsm });

    await expect(
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    expect(changes.rows.map(r => r.status)).toEqual(['FAILED']);
    expect(itsm.events).toHaveLength(0);
  });

  it.each(['down', 'INVALID_REQUEST'])(
    'keeps MR_OPEN and audits a warning when the ITSM hook fails after the MR (%s)',
    async error => {
      const itsm: GcpItsmHook = {
        id: 'broken',
        recordEvent: async () => ({ status: 'failed', error }),
      };
      const { submitter, audit } = setup({ itsm });
      const result = await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
        mayToggle: true,
      });
      expect(result.request.status).toBe('MR_OPEN');
      expect(result.request.itsmTicketKey).toBeUndefined();
      expect(audit.entries.map(e => e.action)).toContain(
        'gcp-api-allowlist.change.itsm_failed',
      );
    },
  );

  it('refuses the same batch while the first is pending (duplicate-pending)', async () => {
    const { submitter } = setup();
    await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });
    await expect(
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'duplicate-pending' },
    });
  });

  it('refuses a batch the switchboard would refuse, with the reasons', async () => {
    const { submitter } = setup();
    await expect(
      submitter.submit(
        USER,
        PROJECT_A,
        { toggles: [{ service: 'locked.googleapis.com', enable: false }] },
        { mayToggle: true },
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      details: {
        refusals: [{ service: 'locked.googleapis.com', reason: 'locked' }],
      },
    });
  });

  it('refuses without the toggle right (FORBIDDEN)', async () => {
    const { submitter } = setup();
    await expect(
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: false }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('changes the branch when the base file changed, so that a batch can be sent again', () => {
    const name = (base: string) =>
      changeBranchName('p', PROJECT_A, ['a.googleapis.com'], [], base);
    expect(name(TFVARS)).toBe(name(TFVARS));
    expect(name(TFVARS)).not.toBe(name(`${TFVARS}# edited\n`));
  });

  it('records a FAILED row and an audit entry when the IaC file cannot be read, without the provider text', async () => {
    const failing: GcpGitOpsProvider = {
      ...createSimulatedGitOpsProvider(),
      readFileVersion: async () => {
        throw new Error('GET https://user:SECRET-TOKEN@git.example.com failed');
      },
    };
    const { submitter, changes, audit } = setup({ gitops: failing });
    await expect(
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
    ).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      details: { reason: 'read-failed' },
    });
    expect(changes.rows.map(r => r.status)).toEqual(['FAILED']);
    expect(audit.entries).toEqual([
      expect.objectContaining({
        action: 'gcp-api-allowlist.change.failed',
        details: expect.objectContaining({ reason: 'read-failed' }),
      }),
    ]);
    expect(JSON.stringify(audit.entries)).not.toContain('SECRET-TOKEN');
  });

  it('records a FAILED row and answers 409 with the reason when the file cannot be patched', async () => {
    const gitops = createSimulatedGitOpsProvider({
      files: { [REPO]: { [FILE]: 'activate_apis = "not a list"\n' } },
    });
    const { submitter, changes, audit } = setup({ gitops });
    await expect(
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'not-a-list' },
    });
    expect(changes.rows.map(r => r.status)).toEqual(['FAILED']);
    expect(audit.entries.map(e => e.action)).toEqual([
      'gcp-api-allowlist.change.failed',
    ]);
  });

  it('answers 422 environment-missing for a project without environment when the path needs one', async () => {
    const { submitter, changes } = setup({ environment: null });
    const error = await submitter
      .submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true })
      .catch(e => e);
    expect(error).toBeInstanceOf(UnprocessableError);
    expect(error).toMatchObject({
      status: 422,
      details: { reason: 'environment-missing' },
    });
    expect(changes.rows.map(r => r.status)).toEqual(['FAILED']);
  });

  it('never copies the provider error text into the audit when the merge request fails', async () => {
    const failing: GcpGitOpsProvider = {
      ...createSimulatedGitOpsProvider({
        files: { [REPO]: { [FILE]: TFVARS } },
      }),
      openChangeRequest: async () => {
        throw new Error('POST https://user:SECRET-TOKEN@git.example.com: 500');
      },
    };
    const { submitter, audit } = setup({ gitops: failing });
    await expect(
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    expect(JSON.stringify(audit.entries)).not.toContain('SECRET-TOKEN');
    expect(audit.entries.length).toBeGreaterThan(0);
  });

  it('answers 409 busy, and writes nothing, when another submission holds the project lock', async () => {
    const { submitter, changes, gitops } = setup({
      lock: async () => ({ acquired: false }),
    });
    await expect(
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
    ).rejects.toMatchObject({ code: 'CONFLICT', details: { reason: 'busy' } });
    expect(changes.rows).toHaveLength(0);
    expect(
      (gitops as ReturnType<typeof createSimulatedGitOpsProvider>).requests,
    ).toHaveLength(0);
  });

  it('serialises two identical concurrent submissions: one MR_OPEN, the other 409', async () => {
    const held = new Set<string>();
    const lock: ChangeLock = async (projectId, fn) => {
      if (held.has(projectId)) return { acquired: false };
      held.add(projectId);
      try {
        return { acquired: true, result: await fn() };
      } finally {
        held.delete(projectId);
      }
    };
    const { submitter, changes } = setup({ lock });
    const results = await Promise.allSettled([
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    const rejected = results.find(
      r => r.status === 'rejected',
    ) as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'CONFLICT' });
    expect(changes.rows.map(r => r.status)).toEqual(['MR_OPEN']);
  });

  describe('the request row and its audit entry commit together', () => {
    it('leaves no FAILED row when the audit entry of the failure cannot be written', async () => {
      const gitops = createSimulatedGitOpsProvider({
        files: { [REPO]: { [FILE]: 'activate_apis = "not a list"\n' } },
      });
      const { submitter, changes } = setup({
        gitops,
        failAuditOn: 'gcp-api-allowlist.change.failed',
      });
      await expect(
        submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
      ).rejects.toThrow('audit table unavailable');
      expect(changes.rows).toEqual([]);
    });

    it('leaves no MR_OPEN row without its audit entry, and says that the merge request is open', async () => {
      const { submitter, changes, audit, gitops } = setup({
        failAuditOn: 'gcp-api-allowlist.change.open',
      });
      await expect(
        submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
      ).rejects.toMatchObject({
        code: 'INTERNAL',
        details: {
          reason: 'not-recorded',
          mrUrl: expect.stringMatching(/^https:/),
        },
      });
      expect(
        (gitops as ReturnType<typeof createSimulatedGitOpsProvider>).requests,
      ).toHaveLength(1);
      expect(changes.rows).toEqual([]);
      expect(audit.entries).toEqual([]);
    });

    it('writes the MR_OPEN row with its branch and link and the open audit entry in one step', async () => {
      const { submitter, changes, audit } = setup();
      const result = await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
        mayToggle: true,
      });
      expect(changes.rows).toEqual([
        expect.objectContaining({
          status: 'MR_OPEN',
          branch: result.request.branch,
          mrUrl: result.request.mrUrl,
        }),
      ]);
      expect(audit.entries.map(e => e.action)).toEqual([
        'gcp-api-allowlist.change.open',
      ]);
    });
  });

  describe('the patch base', () => {
    it.each([
      ['missing', {}, 'iac-file-missing'],
      ['empty', { [FILE]: '' }, 'iac-file-empty'],
      ['blank', { [FILE]: '  \n' }, 'iac-file-empty'],
    ])(
      'refuses a %s IaC file instead of planning a patch from an empty base',
      async (_label, files, reason) => {
        const gitops = createSimulatedGitOpsProvider({
          files: { [REPO]: files as Record<string, string> },
        });
        const { submitter, changes, audit } = setup({ gitops });
        await expect(
          submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
            mayToggle: true,
          }),
        ).rejects.toMatchObject({ code: 'CONFLICT', details: { reason } });
        expect(gitops.requests).toHaveLength(0);
        expect(changes.rows.map(r => r.status)).toEqual(['FAILED']);
        expect(audit.entries[0]?.details).toMatchObject({ reason, file: FILE });
      },
    );
  });

  it('checks configure access with gcp-core checkProjectAccess on every write, whatever the project list says', async () => {
    const ctx = setup();
    const checkProjectAccess = jest.fn(async () => false);
    ctx.projects.checkProjectAccess = checkProjectAccess;
    const { submitter } = ctx;
    await expect(
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(checkProjectAccess).toHaveBeenCalledWith(
      USER.email,
      USER.userGroups,
      PROJECT_A,
      'configure',
    );
  });
});

describe('tfvars-list with a dotted variableName (#60)', () => {
  const dotted = (content: string) => {
    const gitops = createSimulatedGitOpsProvider({
      files: { [REPO]: { [FILE]: content } },
    });
    return { ...setup({ gitops, variableName: 'project.services' }), gitops };
  };

  it('opens a request that changes only the list inside the object', async () => {
    const file =
      'project = {\n  name     = "demo"\n  services = ["locked.googleapis.com"]\n}\n';
    const { submitter, gitops } = dotted(file);

    await submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, {
      mayToggle: true,
    });

    expect(gitops.requests[0].mutations[0].apply(file)).toBe(
      'project = {\n  name     = "demo"\n  services = [\n    "allowed.googleapis.com",\n    "locked.googleapis.com",\n  ]\n}\n',
    );
  });

  it('refuses a file without the path, and opens nothing', async () => {
    const { submitter, gitops } = dotted('activate_apis = []\n');

    await expect(
      submitter.submit(USER, PROJECT_A, ENABLE_ALLOWED, { mayToggle: true }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'invalid-path', file: FILE },
    });
    expect(gitops.requests).toHaveLength(0);
  });
});
