import { createInMemoryAuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { ChangeRequest } from '../database/stores';
import { createJournal } from './journal';

const SEEDED = 'demo-payments-dev';
const entry = (over: object = {}) => ({
  actor: 'dev@example.com',
  action: 'gcp-api-allowlist.change.open',
  target: SEEDED,
  dryRun: false,
  details: {},
  // In the past: the export reads what was written before it began.
  occurredAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

function setup(changes: ChangeRequest[] = []) {
  const audit = createInMemoryAuditLog();
  const journal = createJournal({
    audit,
    changes: { findNamed: async () => changes },
    actions: async () => [],
  });
  const csv = async (filter: object = {}) => {
    let text = '';
    for await (const line of journal.csv('admin@example.com', filter, ',')) {
      text += line;
    }
    return text.trim().split('\r\n');
  };
  return { audit, journal, csv };
}

describe('the journal', () => {
  it('finds the merge request and ticket of an entry that names its branch only', async () => {
    const change = {
      id: '4',
      projectId: SEEDED,
      branch: 'change/one',
      mrUrl: 'https://git.example.com/mr/4',
      itsmTicketKey: 'OPS-4',
    } as ChangeRequest;
    const a = setup([change]);
    await a.audit.append(entry({ details: { branch: 'change/one' } }));
    await a.audit.append(entry({ details: { branch: 'change/other' } }));
    const { items } = await a.journal.list({}, 1, 10);
    expect(items.map(i => [i.mrUrl, i.ticketKey])).toEqual([
      [undefined, undefined],
      [change.mrUrl, 'OPS-4'],
    ]);
  });

  it('never gives an entry the merge request of another project', async () => {
    const other = {
      id: '4',
      projectId: `${SEEDED}-2`,
      branch: 'change/one',
      mrUrl: 'https://git.example.com/mr/4',
    } as ChangeRequest;
    const a = setup([other]);
    await a.audit.append(
      entry({ details: { requestId: '4', branch: 'change/one' } }),
    );
    const { items } = await a.journal.list({}, 1, 10);
    expect(items[0].mrUrl).toBeUndefined();
  });

  it('exports what was written before it began, and no later', async () => {
    const a = setup();
    await a.audit.append(entry());
    await a.audit.append(entry({ occurredAt: new Date(Date.now() + 60_000) }));
    expect(
      await a.csv({ action: 'gcp-api-allowlist.change.open' }),
    ).toHaveLength(2);
  });

  it('exports up to the last day asked, not up to now', async () => {
    const a = setup();
    await a.audit.append(entry());
    expect(await a.csv({ to: '2001-01-01' })).toHaveLength(1);
    expect((await a.csv()).length).toBeGreaterThan(1);
  });

  it('writes the header once, however many pieces the export is read in', async () => {
    const a = setup();
    for (let i = 0; i < 1001; i++) await a.audit.append(entry());
    const lines = await a.csv({ action: 'gcp-api-allowlist.change.open' });
    expect(lines).toHaveLength(1002);
    expect(lines.filter(line => line.startsWith('Date,'))).toHaveLength(1);
  });
});
