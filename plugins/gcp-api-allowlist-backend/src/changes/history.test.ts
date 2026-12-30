import { mockServices } from '@backstage/backend-test-utils';
import {
  createInMemoryAuditLog,
  createSimulatedGitOpsProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { GcpGitOpsProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { createMemoryChangeStore } from './memoryChanges';
import { createMemoryLedger } from './ledger';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createHistoryTracker } from './history';

const PROJECT_A = 'proj-a';
const REPO = 'infra/gcp-projects';
const NOW = new Date('2026-12-06T10:00:00Z');

async function seed(
  changes: ReturnType<typeof createMemoryChangeStore>,
  status: 'MR_OPEN' | 'MERGED' | 'APPLIED' | 'REJECTED',
  extra: { mrId?: string; shadow?: boolean } = {},
) {
  const row = await changes.create({
    projectId: PROJECT_A,
    actorEmail: 'dev@example.com',
    kind: 'SELF_SERVICE',
    apisToEnable: ['allowed.googleapis.com'],
    apisToDisable: [],
    status,
    shadow: extra.shadow,
    now: NOW,
  });
  await changes.update(row.id, {
    branch: 'backstage/api-allowlist/proj-a/abc',
    ...(extra.mrId
      ? {
          mrId: extra.mrId,
          mrUrl: `https://git.example.com/${REPO}/-/merge_requests/${extra.mrId}`,
        }
      : {}),
    now: NOW,
  });
  return row.id;
}

/** The ledger of a test: the row updates and their audit entries, all or nothing. */
function ledgerOf(
  changes: ReturnType<typeof createMemoryChangeStore>,
  audit = createInMemoryAuditLog({ now: () => NOW }),
) {
  return createMemoryLedger(changes, audit);
}

function provider(
  answers: Partial<
    Pick<GcpGitOpsProvider, 'getChangeRequestState' | 'getPipelineStatus'>
  >,
): GcpGitOpsProvider {
  return { ...createSimulatedGitOpsProvider(), ...answers };
}

describe('createHistoryTracker', () => {
  it('asks the provider about open merge requests only, and stores a final state', async () => {
    const changes = createMemoryChangeStore();
    const open = await seed(changes, 'MR_OPEN', { mrId: '7' });
    await seed(changes, 'APPLIED', { mrId: '6' });
    await seed(changes, 'REJECTED', { shadow: true });
    const getChangeRequestState = jest.fn(async () => 'merged' as const);
    const getPipelineStatus = jest.fn(async () => ({
      state: 'success' as const,
      url: 'https://git.example.com/pipelines/1',
    }));
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({ getChangeRequestState, getPipelineStatus }),
      repository: REPO,
      logger: mockServices.logger.mock(),
      now: () => NOW,
    });

    const items = await tracker.list(PROJECT_A, 50);

    // A green pipeline before the merge is not the apply: merged is stored as MERGED.
    expect(items.map(i => [i.status, i.gitopsStatus])).toEqual([
      ['REJECTED', 'DRY_RUN'],
      ['APPLIED', 'APPLIED'],
      ['MERGED', 'MERGED'],
    ]);
    expect(getChangeRequestState).toHaveBeenCalledTimes(1);
    expect(getChangeRequestState).toHaveBeenCalledWith(
      expect.objectContaining({ repository: REPO, id: '7' }),
    );
    const stored = changes.rows.find(r => r.id === open)!;
    expect(stored.status).toBe('MERGED');
    expect(stored.pipelineUrl).toBe('https://git.example.com/pipelines/1');
  });

  it('refreshes every open request, whatever its rank, and lists the older ones after the latest', async () => {
    const changes = createMemoryChangeStore();
    const old = await seed(changes, 'MR_OPEN', { mrId: '7' });
    // Fifty later requests (failed attempts add one each) push the open one out of the latest fifty.
    for (let i = 0; i < 50; i++) {
      await changes.create({
        projectId: PROJECT_A,
        actorEmail: 'dev@example.com',
        kind: 'SELF_SERVICE',
        apisToEnable: ['allowed.googleapis.com'],
        apisToDisable: [],
        status: 'FAILED',
        now: NOW,
      });
    }
    const getChangeRequestState = jest.fn(async () => 'merged' as const);
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({
        getChangeRequestState,
        getPipelineStatus: async () => ({ state: 'success' }),
      }),
      repository: REPO,
      logger: mockServices.logger.mock(),
      now: () => NOW,
    });

    const items = await tracker.list(PROJECT_A, 50);

    expect(getChangeRequestState).toHaveBeenCalledTimes(1);
    expect(changes.rows.find(r => r.id === old)!.status).toBe('MERGED');
    expect(items).toHaveLength(51);
    expect(items[50]).toMatchObject({ id: old, status: 'MERGED' });
  });

  it('shows PIPELINE_RUNNING without storing it', async () => {
    const changes = createMemoryChangeStore();
    await seed(changes, 'MR_OPEN', { mrId: '7' });
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({
        getChangeRequestState: async () => 'open',
        getPipelineStatus: async () => ({ state: 'running' }),
      }),
      repository: REPO,
      logger: mockServices.logger.mock(),
    });
    const [item] = await tracker.list(PROJECT_A, 50);
    expect(item.gitopsStatus).toBe('PIPELINE_RUNNING');
    expect(changes.rows[0].status).toBe('MR_OPEN');
  });

  it('shows UNKNOWN, never FAILED, when the provider fails, and keeps the request open', async () => {
    const changes = createMemoryChangeStore();
    await seed(changes, 'MR_OPEN', { mrId: '7' });
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({
        getChangeRequestState: async () => {
          throw new Error('provider down');
        },
      }),
      repository: REPO,
      logger: mockServices.logger.mock(),
    });
    const [item] = await tracker.list(PROJECT_A, 50);
    expect(item.gitopsStatus).toBe('UNKNOWN');
    expect(changes.rows[0].status).toBe('MR_OPEN');
  });

  it('keeps MR_OPEN for a request without a merge request id (recorded before it was stored)', async () => {
    const changes = createMemoryChangeStore();
    await seed(changes, 'MR_OPEN');
    const getChangeRequestState = jest.fn();
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({ getChangeRequestState }),
      repository: REPO,
      logger: mockServices.logger.mock(),
    });
    const [item] = await tracker.list(PROJECT_A, 50);
    expect(item.gitopsStatus).toBe('MR_OPEN');
    expect(getChangeRequestState).not.toHaveBeenCalled();
  });

  it('stores REJECTED with a reason when the merge request was closed without merge', async () => {
    const changes = createMemoryChangeStore();
    await seed(changes, 'MR_OPEN', { mrId: '7' });
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({
        getChangeRequestState: async () => 'closed',
        getPipelineStatus: async () => ({ state: 'unknown' }),
      }),
      repository: REPO,
      logger: mockServices.logger.mock(),
    });
    const [item] = await tracker.list(PROJECT_A, 50);
    expect(item).toMatchObject({
      gitopsStatus: 'REJECTED',
      status: 'REJECTED',
      decisionReason: 'closed-without-merge',
    });
  });

  it.each(['unknown', 'running', 'failed', 'canceled'] as const)(
    'stores MERGED for a merged request with a %s pipeline: it stops blocking its APIs',
    async pipeline => {
      const changes = createMemoryChangeStore();
      await seed(changes, 'MR_OPEN', { mrId: '7' });
      const tracker = createHistoryTracker({
        changes,
        ledger: ledgerOf(changes),
        gitops: provider({
          getChangeRequestState: async () => 'merged',
          getPipelineStatus: async () => ({ state: pipeline }),
        }),
        repository: REPO,
        logger: mockServices.logger.mock(),
      });

      const [item] = await tracker.list(PROJECT_A, 50);

      expect(item).toMatchObject({ status: 'MERGED', gitopsStatus: 'MERGED' });
      expect(await changes.listOpen(PROJECT_A)).toEqual([]);
    },
  );

  it('stores APPLIED once the live state of the project shows the merged batch', async () => {
    const changes = createMemoryChangeStore();
    await seed(changes, 'MR_OPEN', { mrId: '7' });
    const enabledServices = jest.fn(async () => ['ALLOWED.googleapis.com']);
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({
        getChangeRequestState: async () => 'merged',
        getPipelineStatus: async () => ({ state: 'unknown' }),
      }),
      repository: REPO,
      enabledServices,
      logger: mockServices.logger.mock(),
    });

    const [item] = await tracker.list(PROJECT_A, 50);

    expect(item).toMatchObject({ status: 'APPLIED', gitopsStatus: 'APPLIED' });
    expect(changes.rows[0].status).toBe('APPLIED');
    expect(enabledServices).toHaveBeenCalledWith(PROJECT_A);
  });

  it('keeps MERGED while the live state does not show the batch, and asks once per list', async () => {
    const changes = createMemoryChangeStore();
    await seed(changes, 'MERGED');
    await seed(changes, 'MERGED');
    const enabledServices = jest.fn(async () => ['other.googleapis.com']);
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({}),
      repository: REPO,
      enabledServices,
      logger: mockServices.logger.mock(),
    });

    const items = await tracker.list(PROJECT_A, 50);

    expect(items.map(i => i.gitopsStatus)).toEqual(['MERGED', 'MERGED']);
    expect(changes.rows.map(r => r.status)).toEqual(['MERGED', 'MERGED']);
    expect(enabledServices).toHaveBeenCalledTimes(1);
  });

  it('keeps MERGED when the live state cannot be read', async () => {
    const changes = createMemoryChangeStore();
    await seed(changes, 'MERGED');
    const logger = mockServices.logger.mock();
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({}),
      repository: REPO,
      enabledServices: async () => {
        throw new Error('permission denied');
      },
      logger,
    });

    const [item] = await tracker.list(PROJECT_A, 50);

    expect(item.gitopsStatus).toBe('MERGED');
    expect(changes.rows[0].status).toBe('MERGED');
    expect(logger.warn).toHaveBeenCalled();
  });

  it('does not read the live state when no request is merged', async () => {
    const changes = createMemoryChangeStore();
    const id = await seed(changes, 'APPLIED');
    // Already judged on real states: nothing left to read.
    await changes.update(id, { appliedFromRealState: true, now: NOW });
    const enabledServices = jest.fn(async () => []);
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({}),
      repository: REPO,
      enabledServices,
      logger: mockServices.logger.mock(),
    });

    await tracker.list(PROJECT_A, 50);

    expect(enabledServices).not.toHaveBeenCalled();
  });

  it('stores each final state with its audit entry, in one transaction', async () => {
    const changes = createMemoryChangeStore();
    const id = await seed(changes, 'MR_OPEN', { mrId: '7' });
    const audit = createInMemoryAuditLog({ now: () => NOW });
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes, audit),
      gitops: provider({
        getChangeRequestState: async () => 'merged',
        getPipelineStatus: async () => ({ state: 'unknown' }),
      }),
      repository: REPO,
      enabledServices: async () => ['allowed.googleapis.com'],
      logger: mockServices.logger.mock(),
      now: () => NOW,
    });

    await tracker.list(PROJECT_A, 50);

    expect(audit.entries.map(e => [e.action, e.target, e.details])).toEqual([
      [
        'gcp-api-allowlist.change.tracked',
        PROJECT_A,
        { requestId: id, from: 'MR_OPEN', to: 'MERGED' },
      ],
      [
        'gcp-api-allowlist.change.tracked',
        PROJECT_A,
        { requestId: id, from: 'MERGED', to: 'APPLIED' },
      ],
    ]);
    expect(changes.rows[0].status).toBe('APPLIED');
  });

  it('stores one transition and one audit entry when two reads observe the same change', async () => {
    const changes = createMemoryChangeStore();
    await seed(changes, 'MR_OPEN', { mrId: '7' });
    const audit = createInMemoryAuditLog({ now: () => NOW });
    let arrived = 0;
    let release!: () => void;
    const bothAsked = new Promise<void>(resolve => {
      release = resolve;
    });
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes, audit),
      gitops: provider({
        getChangeRequestState: async () => {
          arrived += 1;
          if (arrived === 2) release();
          await bothAsked;
          return 'merged';
        },
        getPipelineStatus: async () => ({ state: 'unknown' }),
      }),
      repository: REPO,
      enabledServices: async () => ['allowed.googleapis.com'],
      logger: mockServices.logger.mock(),
      now: () => NOW,
    });

    await Promise.all([
      tracker.list(PROJECT_A, 50),
      tracker.list(PROJECT_A, 50),
    ]);

    // MR_OPEN -> MERGED once, MERGED -> APPLIED once; the late reader never writes MERGED over APPLIED.
    expect(audit.entries.map(e => e.details)).toEqual([
      expect.objectContaining({ from: 'MR_OPEN', to: 'MERGED' }),
      expect.objectContaining({ from: 'MERGED', to: 'APPLIED' }),
    ]);
    expect(changes.rows[0].status).toBe('APPLIED');
  });

  it('returns the status it read, and stores nothing more, when another read moved the row first', async () => {
    const changes = createMemoryChangeStore();
    await seed(changes, 'MR_OPEN', { mrId: '7' });
    const audit = createInMemoryAuditLog({ now: () => NOW });
    const enabledServices = jest.fn(async () => ['allowed.googleapis.com']);
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes, audit),
      gitops: provider({
        getChangeRequestState: async () => {
          // Another reader stores a final state between this read and its write.
          changes.rows[0].status = 'REJECTED';
          return 'merged';
        },
        getPipelineStatus: async () => ({ state: 'unknown' }),
      }),
      repository: REPO,
      enabledServices,
      logger: mockServices.logger.mock(),
      now: () => NOW,
    });

    const [item] = await tracker.list(PROJECT_A, 50);

    // Not MERGED (not stored here), hence not APPLIED either.
    expect(item.status).toBe('MR_OPEN');
    expect(enabledServices).not.toHaveBeenCalled();
    expect(audit.entries).toEqual([]);
    expect(changes.rows[0].status).toBe('REJECTED');
  });

  it('keeps the stored status when its audit entry cannot be written, and shows what was observed', async () => {
    const changes = createMemoryChangeStore();
    await seed(changes, 'MR_OPEN', { mrId: '7' });
    const memoryAudit = createInMemoryAuditLog({ now: () => NOW });
    const failing = Object.assign(Object.create(memoryAudit), {
      entries: memoryAudit.entries,
      append: async () => {
        throw new Error('audit table unavailable');
      },
    }) as typeof memoryAudit;
    const logger = mockServices.logger.mock();
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes, failing),
      gitops: provider({
        getChangeRequestState: async () => 'merged',
        getPipelineStatus: async () => ({ state: 'unknown' }),
      }),
      repository: REPO,
      logger,
    });

    const [item] = await tracker.list(PROJECT_A, 50);

    expect(item.gitopsStatus).toBe('MERGED');
    expect(changes.rows[0].status).toBe('MR_OPEN');
    expect(logger.warn).toHaveBeenCalled();
  });

  it.each([
    'http://git.example.com/pipelines/1',
    // eslint-disable-next-line no-script-url -- the refused input is the point of the test.
    'javascript:alert(1)',
    'https://git.example.com/pipelines/1 onclick=x',
  ])(
    'never stores or returns a pipeline link that is not a plain HTTPS URL: %s',
    async url => {
      const changes = createMemoryChangeStore();
      await seed(changes, 'MR_OPEN', { mrId: '7' });
      const tracker = createHistoryTracker({
        changes,
        ledger: ledgerOf(changes),
        gitops: provider({
          getChangeRequestState: async () => 'open',
          getPipelineStatus: async () => ({ state: 'running', url }),
        }),
        repository: REPO,
        logger: mockServices.logger.mock(),
      });

      const [item] = await tracker.list(PROJECT_A, 50);

      expect(item.pipelineUrl).toBeUndefined();
      expect(changes.rows[0].pipelineUrl).toBeUndefined();
    },
  );
});

// ADR 0007: applied is what the live state shows; an earlier version could store it from invented states.
describe('a request stored as applied before the states were known to be real', () => {
  async function judged(enabled: string[] | undefined) {
    const changes = createMemoryChangeStore();
    const old = await seed(changes, 'APPLIED', { mrId: '6' });
    const audit = createInMemoryAuditLog();
    const tracker = createHistoryTracker({
      changes,
      ledger: createMemoryLedger(changes, audit),
      gitops: provider({}),
      repository: REPO,
      logger: mockServices.logger.mock(),
      now: () => NOW,
      ...(enabled ? { enabledServices: async () => enabled } : {}),
    });
    const items = await tracker.list(PROJECT_A, 50);
    const item = items.find(i => i.id === old)!;
    return {
      status: item.status,
      item,
      unjudged: await changes.listUnjudgedApplied(PROJECT_A),
      audit: audit.entries,
    };
  }
  const contradicted: string[] = [];
  const shown = async () => {
    const changes = createMemoryChangeStore();
    await seed(changes, 'APPLIED');
    return changes.rows[0].apisToEnable;
  };

  it('is judged again: merged, not applied, when the project does not show it', async () => {
    const a = await judged(contradicted);
    expect(a.status).toBe('MERGED');
    expect(a.audit).toMatchObject([
      { details: { from: 'APPLIED', to: 'MERGED' } },
    ]);
  });

  it('stays applied when the project shows it, and is not judged a second time', async () => {
    const a = await judged(await shown());
    expect(a.status).toBe('APPLIED');
    expect(a.unjudged).toEqual([]);
    expect(a.item).not.toHaveProperty('appliedFromRealState');
    expect(a.audit).toEqual([]);
  });

  it('is left alone while the states are samples', async () => {
    const a = await judged(undefined);
    expect(a.status).toBe('APPLIED');
    expect(a.unjudged).toHaveLength(1);
  });
});

// Which later requests can have changed an API since: the ones that were merged, and only towards the other state.
describe('what explains that an old applied request no longer shows', () => {
  const X = 'allowed.googleapis.com';
  type Later = {
    status:
      | 'MR_OPEN'
      | 'MERGED'
      | 'APPLIED'
      | 'REJECTED'
      | 'FAILED'
      | 'PENDING_APPROVAL';
    enable?: boolean;
    shadow?: boolean;
  };
  async function add(
    changes: ReturnType<typeof createMemoryChangeStore>,
    { status, enable = false, shadow = false }: Later,
  ) {
    const row = await changes.create({
      projectId: PROJECT_A,
      actorEmail: 'dev@example.com',
      kind: 'SELF_SERVICE',
      apisToEnable: enable ? [X] : [],
      apisToDisable: enable ? [] : [X],
      status,
      shadow,
      now: NOW,
    });
    return row.id;
  }
  /** The status of the old "enable X", judged while the project does not show X. */
  async function judge(before: Later[], after: Later[]) {
    const changes = createMemoryChangeStore();
    for (const request of before) await add(changes, request);
    const old = await add(changes, { status: 'APPLIED', enable: true });
    for (const request of after) await add(changes, request);
    const tracker = createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({}),
      repository: REPO,
      logger: mockServices.logger.mock(),
      enabledServices: async () => [],
    });
    await tracker.judge(changes.rows);
    return changes.rows.find(r => r.id === old)!.status;
  }

  it.each<[string, Later, string]>([
    ['merged, disabling it', { status: 'MERGED' }, 'APPLIED'],
    ['applied, disabling it', { status: 'APPLIED' }, 'APPLIED'],
    ['merged, enabling it too', { status: 'MERGED', enable: true }, 'MERGED'],
    ['still open', { status: 'MR_OPEN' }, 'MERGED'],
    ['closed without a merge', { status: 'REJECTED' }, 'MERGED'],
    ['a dry run', { status: 'REJECTED', shadow: true }, 'MERGED'],
    ['failed', { status: 'FAILED' }, 'MERGED'],
    ['waiting for an approval', { status: 'PENDING_APPROVAL' }, 'MERGED'],
  ])('a later request %s: %s', async (_name, later, expected) => {
    expect(await judge([], [later])).toBe(expected);
  });

  it('is never an earlier request', async () => {
    expect(await judge([{ status: 'MERGED' }], [])).toBe('MERGED');
  });

  it('orders requests by number, not as text: the tenth comes after the ninth', async () => {
    const eight: Later[] = Array.from({ length: 8 }, () => ({
      status: 'FAILED',
    }));
    expect(await judge(eight, [{ status: 'MERGED' }])).toBe('APPLIED');
  });
});

// #109: the administration queue asks only what it must, a few at once, and never waits for a Google that hangs.
describe('judging the applied requests of a queue', () => {
  const X = 'allowed.googleapis.com';
  const Y = 'other.googleapis.com';
  type Changes = ReturnType<typeof createMemoryChangeStore>;
  const add = (
    changes: Changes,
    projectId: string,
    status: 'APPLIED' | 'MERGED',
    apisToEnable: string[] = [X],
    apisToDisable: string[] = [],
  ) =>
    changes.create({
      projectId,
      actorEmail: 'dev@example.com',
      kind: 'EXCEPTION',
      apisToEnable,
      apisToDisable,
      status,
      now: NOW,
    });
  const trackerOf = (
    changes: Changes,
    enabledServices?: (projectId: string) => Promise<readonly string[]>,
  ) =>
    createHistoryTracker({
      changes,
      ledger: ledgerOf(changes),
      gitops: provider({}),
      repository: REPO,
      logger: mockServices.logger.mock(),
      judgeTimeoutMs: 100,
      ...(enabledServices ? { enabledServices } : {}),
    });
  async function projects(count: number) {
    const changes = createMemoryChangeStore();
    for (let i = 0; i < count; i++) await add(changes, `p-${i}`, 'APPLIED');
    return changes;
  }

  it('asks no project that has nothing left to judge, merged requests or not', async () => {
    const changes = await projects(1);
    await add(changes, 'p-0', 'MERGED');
    const enabled = jest.fn(async () => [X]);
    const tracker = trackerOf(changes, enabled);
    await tracker.judge(changes.rows);
    enabled.mockClear();
    expect(await tracker.judge(changes.rows)).toEqual({ unchecked: [] });
    expect(enabled).not.toHaveBeenCalled();
  });

  it('asks a few projects at once, not one after the other nor all together', async () => {
    const changes = await projects(12);
    let running = 0;
    let most = 0;
    await trackerOf(changes, async () => {
      most = Math.max(most, ++running);
      await new Promise(resolve => setTimeout(resolve, 2));
      running--;
      return [X];
    }).judge(changes.rows);
    expect(most).toBe(4);
  });

  it('stops asking at the first failure, and says which were not checked', async () => {
    const changes = await projects(12);
    const enabled = jest.fn(async () => {
      throw new Error('down');
    });
    const { unchecked } = await trackerOf(changes, enabled).judge(changes.rows);
    expect(enabled.mock.calls.length).toBeLessThanOrEqual(4);
    expect(unchecked).toHaveLength(12);
    expect(changes.rows.every(r => r.status === 'APPLIED')).toBe(true);
  });

  it('gives up on a Google that hangs, within its time for the whole page', async () => {
    const changes = await projects(12);
    const before = Date.now();
    const { unchecked } = await trackerOf(
      changes,
      () => new Promise<never>(() => {}),
    ).judge(changes.rows);
    expect(Date.now() - before).toBeLessThan(1_000);
    expect(unchecked).toHaveLength(12);
  });

  it('says that nothing was checked while the states are samples', async () => {
    const changes = await projects(2);
    expect((await trackerOf(changes).judge(changes.rows)).unchecked).toEqual([
      '1',
      '2',
    ]);
  });

  it('judges a request however many came after it', async () => {
    const changes = createMemoryChangeStore();
    await add(changes, 'p', 'APPLIED');
    for (let i = 0; i < 600; i++) await add(changes, 'p', 'MERGED', [Y]);
    const tracker = trackerOf(changes, async () => []);
    await tracker.judge([changes.rows[0]]);
    expect(changes.rows[0].status).toBe('MERGED');
  });

  it.each([
    ['every API that differs is asked back later', [X, Y], 'APPLIED'],
    ['one of them is not', [X], 'MERGED'],
  ])('with several APIs: %s', async (_name, disabledLater, status) => {
    const changes = createMemoryChangeStore();
    await add(changes, 'p', 'APPLIED', [X, Y]);
    await add(changes, 'p', 'MERGED', [], disabledLater);
    await trackerOf(changes, async () => []).judge([changes.rows[0]]);
    expect(changes.rows[0].status).toBe(status);
  });

  it('lets a later enable explain an old disable', async () => {
    const changes = createMemoryChangeStore();
    await add(changes, 'p', 'APPLIED', [], [X]);
    await add(changes, 'p', 'MERGED', [X]);
    await trackerOf(changes, async () => [X]).judge([changes.rows[0]]);
    expect(changes.rows[0].status).toBe('APPLIED');
  });
});

// A refusal of one project says nothing of the others; only a general failure ends the asking.
describe('judging a page when some projects cannot be read', () => {
  const X = 'allowed.googleapis.com';
  async function page(count: number) {
    const changes = createMemoryChangeStore();
    for (let i = 0; i < count; i++) {
      await changes.create({
        projectId: `p-${i}`,
        actorEmail: 'dev@example.com',
        kind: 'EXCEPTION',
        apisToEnable: [X],
        apisToDisable: [],
        status: 'APPLIED',
        now: NOW,
      });
    }
    return changes;
  }
  let clock = NOW.getTime();
  const trackerOf = (
    changes: ReturnType<typeof createMemoryChangeStore>,
    enabledServices: (projectId: string) => Promise<readonly string[]>,
    ledger = ledgerOf(changes),
  ) =>
    createHistoryTracker({
      changes,
      ledger,
      gitops: provider({}),
      repository: REPO,
      logger: mockServices.logger.mock(),
      enabledServices,
      judgeTimeoutMs: 100,
      now: () => new Date(clock),
    });
  const firstFour = (error: () => Error) =>
    jest.fn(async (projectId: string) => {
      if (Number(projectId.slice(2)) < 4) throw error();
      return [X];
    });

  it.each([
    ['refused (403)', 'FORBIDDEN', { status: 403 }],
    ['missing (404)', 'NOT_FOUND', { status: 404 }],
    ['rejected by Google (400)', 'UPSTREAM_ERROR', { status: 400 }],
    ['in conflict (409)', 'CONFLICT', { status: 409 }],
  ] as const)(
    'skips a project that is %s and checks the others',
    async (_name, code, details) => {
      const changes = await page(20);
      const tracker = trackerOf(
        changes,
        firstFour(() => new GcpCoreError(code, 'no', details)),
      );
      const { unchecked } = await tracker.judge(changes.rows);
      expect(unchecked).toEqual(['1', '2', '3', '4']);
    },
  );

  it.each([
    ['network or a time-out', 'UPSTREAM_UNAVAILABLE', { network: true }],
    ['a quota (429)', 'UPSTREAM_UNAVAILABLE', { status: 429 }],
    ['a server error (503)', 'UPSTREAM_UNAVAILABLE', { status: 503 }],
    ['the sign-in (401)', 'FORBIDDEN', { status: 401 }],
    [
      'a rate limit told as 403',
      'FORBIDDEN',
      { status: 403, rateLimited: true },
    ],
    ['credentials that cannot be had', 'UNAUTHENTICATED', {}],
  ] as const)('stops at %s', async (_name, code, details) => {
    const changes = await page(20);
    const enabled = jest.fn(async () => {
      throw new GcpCoreError(code, 'down', details);
    });
    const { unchecked } = await trackerOf(changes, enabled).judge(changes.rows);
    expect(enabled.mock.calls.length).toBeLessThanOrEqual(4);
    expect(unchecked).toHaveLength(20);
  });

  it('does not ask a refused project again at each view, and asks it again later', async () => {
    const changes = await page(2);
    const enabled = jest.fn(async (projectId: string) => {
      if (projectId === 'p-0') {
        throw new GcpCoreError('FORBIDDEN', 'no', { status: 403 });
      }
      return [X];
    });
    const tracker = trackerOf(changes, enabled);
    await tracker.judge(changes.rows);
    enabled.mockClear();
    expect((await tracker.judge(changes.rows)).unchecked).toEqual(['1']);
    expect(enabled).not.toHaveBeenCalled();
    clock += 2 * 60 * 60 * 1000;
    await tracker.judge(changes.rows);
    expect(enabled).toHaveBeenCalledWith('p-0');
  });

  it('starts no other read once the page has failed, though reads in flight go on', async () => {
    const changes = await page(12);
    const enabled = jest.fn(async (projectId: string) => {
      if (projectId === 'p-0') throw new Error('down');
      await new Promise(resolve => setTimeout(resolve, 10));
      return [X];
    });
    const { unchecked } = await trackerOf(changes, enabled).judge(changes.rows);
    expect(enabled).toHaveBeenCalledTimes(4);
    expect(unchecked).toHaveLength(9);
  });

  it('has one time limit for the page, not one for each read', async () => {
    const changes = await page(12);
    const { unchecked } = await trackerOf(changes, async () => {
      await new Promise(resolve => setTimeout(resolve, 60));
      return [X];
    }).judge(changes.rows);
    expect(unchecked.length).toBeGreaterThanOrEqual(4);
  });

  it('counts a demotion that could not be written as unchecked', async () => {
    const changes = await page(1);
    const tracker = trackerOf(changes, async () => [], {
      transaction: async () => {
        throw new Error('database down');
      },
    });
    expect((await tracker.judge(changes.rows)).unchecked).toEqual(['1']);
  });
});
