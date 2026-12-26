// The approval of an exception with shadow mode off (#21): the merge request, never merged by itself.
import { mockServices } from '@backstage/backend-test-utils';
import {
  createInMemoryAuditLog,
  createSimulatedGitOpsProvider,
  createSimulatedItsmHook,
  createSimulatedNotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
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

async function setup(options: { file?: string } = {}) {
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
  const decisions = createExceptionDecisions({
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
    shadowMode: false,
    logger: mockServices.logger.mock(),
  });
  return {
    decisions,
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

    const { request } = await a.decisions.approve(ADMIN, a.asked.id, {});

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

  it('asks nothing when the file already enables the API', async () => {
    const a = await setup({
      file: `activate_apis = [\n  "locked.googleapis.com",\n  "${SERVICE}",\n]\n`,
    });
    const { request } = await a.decisions.approve(ADMIN, a.asked.id, {});
    expect(request.status).toBe('APPLIED');
    expect(a.gitops.requests).toEqual([]);
    expect(a.exceptions.create).toHaveBeenCalled();
  });

  it('keeps the request waiting when the file cannot be read, and says so in the audit', async () => {
    const a = await setup();
    a.gitops.readFileVersion = async () => {
      throw new Error('down');
    };
    await expect(
      a.decisions.approve(ADMIN, a.asked.id, {}),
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
      a.decisions.approve(ADMIN, a.asked.id, {}),
    ).rejects.toMatchObject({ details: { reason: 'tier-changed' } });
    expect(a.gitops.requests).toEqual([]);
  });
});
