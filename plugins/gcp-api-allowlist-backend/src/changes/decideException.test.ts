// The approval of an exception with shadow mode off (#21): the merge request, never merged by itself.
import { mockServices } from '@backstage/backend-test-utils';
import {
  createInMemoryAuditLog,
  createSimulatedGitOpsProvider,
  createSimulatedItsmHook,
  createSimulatedNotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createBuiltInPatcher } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-node';
import { testCatalog } from '../database/testFixtures';
import { createExceptionDecisions } from './decideException';
import { createMemoryLedger } from './ledger';
import { createMemoryChangeStore } from './memoryChanges';
import { createChangeSubmitter } from './submitChanges';

const REPO = 'infra/gcp';
const ASKED = 'demo-payments-dev';
const FILE = `projects/dev/${ASKED}/apis.auto.tfvars`;
const TFVARS = 'activate_apis = [\n  "locked.googleapis.com",\n]\n';
const SERVICE = 'restricted.googleapis.com';
const ADMIN = 'admin@example.com';

async function setup(
  options: { file?: string; dryRun?: boolean; enabled?: string[] } = {},
) {
  const changes = createMemoryChangeStore();
  const audit = createInMemoryAuditLog();
  const gitops = createSimulatedGitOpsProvider({
    files: { [REPO]: { [FILE]: options.file ?? TFVARS } },
  });
  const notifications = createSimulatedNotificationProvider();
  const itsm = createSimulatedItsmHook();
  const exceptions = { create: jest.fn(async () => {}) };
  const memory = createMemoryLedger(changes, audit);
  const submitter = createChangeSubmitter({
    reader: {} as never,
    changes,
    gitops,
    itsm,
    audit,
    logger: mockServices.logger.mock(),
    patcher: createBuiltInPatcher('tfvars-list', {
      filePathTemplate: 'projects/{environment}/{projectId}/apis.auto.tfvars',
      variableName: 'activate_apis',
    }),
    settings: {
      repository: REPO,
      targetBranch: 'main',
      branchPrefix: 'backstage/api-allowlist',
      shadowMode: false,
      recordInItsm: true,
    },
  });
  const asked = await changes.create({
    projectId: ASKED,
    environment: 'dev',
    actorEmail: 'dev@example.com',
    kind: 'EXCEPTION',
    apisToEnable: [SERVICE],
    apisToDisable: [],
    justification: 'Forecasting',
    status: 'PENDING_APPROVAL',
    now: new Date(),
  });
  let catalog = testCatalog();
  const parts: Parameters<typeof createExceptionDecisions>[0] = {
    changes: {
      get: async id => changes.rows.find(r => r.id === id),
      listExceptions: async () => ({ items: [], total: 0 }),
    },
    ledger: {
      transaction: fn => memory.transaction(tx => fn({ ...tx, exceptions })),
    },
    audit,
    lock: async (_project, fn) => ({ acquired: true, result: await fn() }),
    submitter,
    catalog: () => catalog,
    itsm,
    recordInItsm: true,
    notifications,
    dryRun: options.dryRun ?? false,
    enabledServices: async () => options.enabled ?? [],
    logger: mockServices.logger.mock(),
  };
  const decisions = createExceptionDecisions(parts);
  return {
    again: (over: Partial<typeof parts>) =>
      createExceptionDecisions({ ...parts, ...over }),
    decisions,
    itsm,
    asked,
    changes,
    audit,
    gitops,
    exceptions,
    notifications,
    setCatalog: (next: ReturnType<typeof testCatalog>) => {
      catalog = next;
    },
  };
}

describe('approving an exception, live', () => {
  it('opens a merge request that waits for a review, records the exception and tells the requester', async () => {
    const a = await setup();

    const { request } = await a.decisions.approve(ADMIN, a.asked.id, {
      expiresAt: null,
    });

    expect(request).toMatchObject({
      status: 'MR_OPEN',
      approvedBy: ADMIN,
      shadow: false,
      mrUrl: expect.stringContaining('https://'),
      itsmTicketKey: expect.any(String),
    });
    expect(a.gitops.requests).toHaveLength(1);
    expect(a.gitops.requests[0].autoMerge).toBeUndefined();
    expect(a.gitops.requests[0].description).toContain('dev@example.com');
    expect(a.exceptions.create).toHaveBeenCalledWith(
      expect.objectContaining({ service: SERVICE, approvedBy: ADMIN }),
    );
    expect(a.notifications.outbox).toMatchObject([
      { to: ['dev@example.com'], subject: expect.stringContaining('approved') },
    ]);
  });

  // ADR 0007: applied only when the project really has the API.
  it.each([
    ['applied when the project has the API', [SERVICE], 'APPLIED'],
    ['merged, not applied, when it does not yet', [], 'MERGED'],
  ])(
    'asks nothing when the file already lists the API: %s',
    async (_name, enabled, status) => {
      const a = await setup({
        file: `activate_apis = [\n  "locked.googleapis.com",\n  "${SERVICE}",\n]\n`,
        enabled,
      });
      const { request } = await a.decisions.approve(ADMIN, a.asked.id, {
        expiresAt: null,
      });
      expect(request.status).toBe(status);
      expect(a.gitops.requests).toEqual([]);
      expect(a.exceptions.create).toHaveBeenCalled();
    },
  );

  it('tells the merge request and the requester that it is an approved exception that disables nothing', async () => {
    const a = await setup();
    await a.decisions.approve(ADMIN, a.asked.id, {
      expiresAt: '2100-01-31T00:00:00.000Z',
    });
    const [opened] = a.gitops.requests;
    expect(opened.title).toContain('approved exception');
    expect(opened.description).toContain(`Approved by ${ADMIN}`);
    expect(opened.description).toContain('2100-01-31');
    expect(opened.description).toMatch(/disables nothing/);
    expect(a.notifications.outbox[0].text).toMatch(/exception.*2100-01-31/);
    expect(a.notifications.outbox[0].text).toMatch(/disables nothing/);
  });

  it('opens no second merge request when the record failed after the first one', async () => {
    const a = await setup();
    a.exceptions.create.mockRejectedValueOnce(new Error('database down'));
    await expect(
      a.decisions.approve(ADMIN, a.asked.id, { expiresAt: null }),
    ).rejects.toThrow();
    const { request } = await a.decisions.approve(ADMIN, a.asked.id, {
      expiresAt: null,
    });
    expect(a.gitops.requests).toHaveLength(1);
    expect(request).toMatchObject({
      status: 'MR_OPEN',
      mrUrl: expect.stringContaining('https://'),
    });
  });

  it('opens no second merge request when even its address could not be saved', async () => {
    const a = await setup();
    const update = a.changes.update.bind(a.changes);
    const spy = jest
      .spyOn(a.changes, 'update')
      .mockImplementationOnce(update)
      .mockRejectedValueOnce(new Error('database down'));
    await expect(
      a.decisions.approve(ADMIN, a.asked.id, { expiresAt: null }),
    ).rejects.toThrow();
    spy.mockImplementation(update);
    await expect(
      a.decisions.approve(ADMIN, a.asked.id, { expiresAt: null }),
    ).rejects.toMatchObject({
      details: { reason: 'merge-request-exists' },
      message: expect.stringContaining(
        `backstage / api-allowlist / demo-payments-dev / exception-${a.asked.id}`,
      ),
    });
    expect(a.gitops.requests).toHaveLength(1);
  });

  it('keeps the request waiting when the file cannot be read, and says so in the audit', async () => {
    const a = await setup();
    a.gitops.readFileVersion = async () => {
      throw new Error('down');
    };
    await expect(
      a.decisions.approve(ADMIN, a.asked.id, { expiresAt: null }),
    ).rejects.toMatchObject({ details: { reason: 'read-failed' } });
    expect(a.changes.rows[0].status).toBe('PENDING_APPROVAL');
    expect(a.exceptions.create).not.toHaveBeenCalled();
    expect(a.audit.entries.map(e => e.action)).toEqual([
      'gcp-api-allowlist.exception.approve_failed',
    ]);
  });

  it('refuses once the catalog no longer offers the API by exception', async () => {
    const a = await setup();
    const catalog = testCatalog();
    a.setCatalog({
      ...catalog,
      entries: catalog.entries.map(e =>
        e.service === SERVICE ? { ...e, tier: 'forbidden' } : e,
      ),
    });
    await expect(
      a.decisions.approve(ADMIN, a.asked.id, { expiresAt: null }),
    ).rejects.toMatchObject({ details: { reason: 'tier-changed' } });
    expect(a.gitops.requests).toEqual([]);
  });
});

describe('a decision as a dry run (shadow mode or sample data)', () => {
  const approved = async () => {
    const a = await setup({ dryRun: true });
    const answer = await a.decisions.approve(ADMIN, a.asked.id, {
      expiresAt: null,
    });
    return { a, answer };
  };
  const rejected = async () => {
    const a = await setup({ dryRun: true });
    await a.decisions.reject(ADMIN, a.asked.id, { reason: 'no' });
    return a;
  };

  it('opens no merge request', async () => {
    const { a, answer } = await approved();
    expect(a.gitops.requests).toEqual([]);
    expect(answer.request).toMatchObject({ status: 'REJECTED', shadow: true });
  });

  it('records no active exception', async () => {
    const { a } = await approved();
    expect(a.exceptions.create).not.toHaveBeenCalled();
  });

  it('creates no ticket on an approval', async () => {
    const { a } = await approved();
    expect(a.itsm.events).toEqual([]);
  });

  it('creates no ticket on a rejection', async () => {
    expect((await rejected()).itsm.events).toEqual([]);
  });

  it('sends no message on an approval', async () => {
    const { a } = await approved();
    expect(a.notifications.outbox).toEqual([]);
  });

  it('sends no message on a rejection', async () => {
    expect((await rejected()).notifications.outbox).toEqual([]);
  });
});

// The requester never reads "rejected" while the change may still be merged.
describe('rejecting a request whose approval failed half way', () => {
  /** The merge request is open, its record failed: the request still waits. */
  async function halfApproved(savedAddress = true) {
    const a = await setup();
    if (savedAddress) {
      a.exceptions.create.mockRejectedValueOnce(new Error('database down'));
    } else {
      const update = a.changes.update.bind(a.changes);
      jest
        .spyOn(a.changes, 'update')
        .mockImplementationOnce(update)
        .mockRejectedValueOnce(new Error('database down'));
    }
    await expect(
      a.decisions.approve(ADMIN, a.asked.id, { expiresAt: null }),
    ).rejects.toThrow();
    const ref = () => ({
      repository: REPO,
      id: '1',
      url: '',
      branch: '',
    });
    return { ...a, ref };
  }
  const reject = (
    a: Awaited<ReturnType<typeof halfApproved>>,
    more: { mergeRequestClosed?: boolean } = {},
  ) => a.decisions.reject(ADMIN, a.asked.id, { reason: 'no', ...more });

  it.each([
    ['open', 'merge-request-open'],
    ['merged', 'merge-request-merged'],
  ])(
    'is refused while the merge request is %s, naming its branch',
    async (state, reason) => {
      const a = await halfApproved();
      if (state === 'merged') a.gitops.merge(a.ref());
      if (state === 'unreadable') {
        a.gitops.getChangeRequestState = async () => {
          throw new Error('down');
        };
      }
      await expect(
        reject(a, { mergeRequestClosed: true }),
      ).rejects.toMatchObject({
        details: { reason },
        message: expect.stringContaining(`exception-${a.asked.id}`),
      });
      expect(a.changes.rows[0].status).toBe('PENDING_APPROVAL');
      expect(a.notifications.outbox).toEqual([]);
      expect(a.itsm.events).toEqual([]);
    },
  );

  // Somebody may have deleted it: the request must not wait for ever.
  it('that cannot be read says so, not "open", and goes through once the administrator has checked', async () => {
    const a = await halfApproved();
    a.gitops.getChangeRequestState = async () => {
      throw new Error('404');
    };
    await expect(reject(a)).rejects.toMatchObject({
      details: { reason: 'merge-request-unreadable' },
      message: expect.stringMatching(/cannot be read.*exception-/),
    });
    const { request } = await reject(a, { mergeRequestClosed: true });
    expect(request.status).toBe('REJECTED');
    expect(
      a.audit.entries.find(e => e.action.endsWith('.reject'))?.details,
    ).toMatchObject({ mergeRequestClosed: true });
  });

  it('goes through once the merge request is closed', async () => {
    const a = await halfApproved();
    a.gitops.close(a.ref());
    const { request } = await reject(a);
    expect(request.status).toBe('REJECTED');
  });

  it('with its address lost, asks the administrator to say that they checked the branch', async () => {
    const a = await halfApproved(false);
    await expect(reject(a)).rejects.toMatchObject({
      details: { reason: 'merge-request-unknown' },
      message: expect.stringContaining(`exception-${a.asked.id}`),
    });
    const { request } = await reject(a, { mergeRequestClosed: true });
    expect(request.status).toBe('REJECTED');
    expect(
      a.audit.entries.find(e => e.action.endsWith('.reject'))?.details,
    ).toMatchObject({ mergeRequestClosed: true });
  });

  it('is not turned into a dry run that reads as rejected once writes are off', async () => {
    const a = await halfApproved();
    const off = a.again({ dryRun: true });
    await expect(
      off.approve(ADMIN, a.asked.id, { expiresAt: null }),
    ).rejects.toMatchObject({
      details: { reason: 'merge-request-open' },
    });
  });

  it('can still be recorded once merged, whatever the catalog says by then', async () => {
    const a = await halfApproved();
    a.gitops.merge(a.ref());
    a.setCatalog({ ...testCatalog(), entries: [] });
    const { request } = await a.decisions.approve(ADMIN, a.asked.id, {
      expiresAt: null,
    });
    expect(request.status).toBe('MR_OPEN');
    expect(a.gitops.requests).toHaveLength(1);
  });

  it('leaves no branch on the request when the provider refused before writing', async () => {
    const a = await setup();
    a.gitops.openChangeRequest = async () => {
      throw new GcpCoreError('CONFLICT', 'moved', { reason: 'file_moved' });
    };
    await expect(
      a.decisions.approve(ADMIN, a.asked.id, { expiresAt: null }),
    ).rejects.toThrow();
    const { request } = await a.decisions.reject(ADMIN, a.asked.id, {
      reason: 'no',
    });
    expect(request.status).toBe('REJECTED');
  });
});

describe('a decision', () => {
  it('records whose request it decided, approved or failed', async () => {
    const a = await setup();
    a.gitops.readFileVersion = async () => {
      throw new Error('down');
    };
    await expect(
      a.decisions.approve('dev@example.com', a.asked.id, { expiresAt: null }),
    ).rejects.toThrow();
    await expect(
      a.decisions.approve(ADMIN, a.asked.id, { expiresAt: null }),
    ).rejects.toThrow();
    expect(a.audit.entries.map(e => e.details)).toMatchObject([
      { ownRequest: true },
      { ownRequest: false },
    ]);
  });

  it('says on an approval that it was somebody else’s request', async () => {
    const a = await setup();
    await a.decisions.approve(ADMIN, a.asked.id, { expiresAt: null });
    expect(
      a.audit.entries.find(e => e.action.endsWith('.approve'))?.details,
    ).toMatchObject({ ownRequest: false });
  });

  it('reads the request again once it has the project: decided meanwhile, it is refused', async () => {
    const a = await setup();
    const late = a.again({
      lock: async (_project, fn) => {
        a.changes.rows[0].status = 'REJECTED';
        return { acquired: true, result: await fn() };
      },
    });
    await expect(
      late.approve(ADMIN, a.asked.id, { expiresAt: null }),
    ).rejects.toMatchObject({ details: { reason: 'already-decided' } });
    expect(a.gitops.requests).toEqual([]);
  });

  it('waits its turn: refused while another change of the project is being submitted', async () => {
    const a = await setup();
    const busy = a.again({ lock: async () => ({ acquired: false }) });
    await expect(
      busy.approve(ADMIN, a.asked.id, { expiresAt: null }),
    ).rejects.toMatchObject({
      details: { reason: 'busy' },
    });
  });

  it('opens no ticket when exception decisions are not recorded in the tracker', async () => {
    const a = await setup();
    await a
      .again({ recordInItsm: false })
      .approve(ADMIN, a.asked.id, { expiresAt: null });
    expect(a.itsm.events).toEqual([]);
  });
});

describe('the queue while two administrators read it', () => {
  it('does not mark a request unchecked once it was taken back to MERGED', async () => {
    const a = await setup();
    a.changes.rows[0].status = 'APPLIED';
    const view = a.again({
      changes: {
        get: async id => a.changes.rows.find(r => r.id === id),
        listExceptions: async () => ({
          items: a.changes.rows.map(r => ({ ...r })),
          total: 1,
        }),
      },
      // The other view wrote the demotion first: this one finds the row moved on.
      judgeApplied: async requests => {
        a.changes.rows[0].status = 'MERGED';
        return { unchecked: [requests[0].id] };
      },
    });
    const page = await view.list({ decided: true, limit: 20, offset: 0 });
    expect(page.items[0].status).toBe('MERGED');
    expect(page).not.toHaveProperty('unchecked');
  });
});
