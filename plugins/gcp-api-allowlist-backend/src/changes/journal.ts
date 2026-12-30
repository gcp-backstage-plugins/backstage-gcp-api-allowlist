import {
  AuditFilter,
  GCP_API_ALLOWLIST_PLUGIN_ID,
  JournalEntry,
  JournalResponse,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  AuditEntry,
  toCsvLines,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { ChangeRequest, Stores } from '../database/stores';

const DAY = 24 * 60 * 60 * 1000;

function query(filter: AuditFilter) {
  return {
    ...(filter.actor ? { actor: filter.actor.toLowerCase() } : {}),
    ...(filter.action ? { action: filter.action } : {}),
    ...(filter.project ? { target: filter.project } : {}),
    ...(filter.from ? { from: new Date(`${filter.from}T00:00:00Z`) } : {}),
    // `to` is exclusive in gcp-core's query: the whole last day is asked.
    ...(filter.to
      ? { to: new Date(Date.parse(`${filter.to}T00:00:00Z`) + DAY) }
      : {}),
  };
}

const text = (value: unknown) =>
  typeof value === 'string' && value ? value : undefined;
const list = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : [];

/** The APIs an entry is about, from the fields the plugin writes in its details. */
function apisOf(details: Record<string, unknown>) {
  const apis = [
    ...list(details.apisToEnable).map(a => `+${a}`),
    ...list(details.apisToDisable).map(a => `-${a}`),
  ];
  const one = text(details.service);
  if (apis.length === 0 && one) apis.push(`+${one}`);
  return apis.length ? apis : undefined;
}

/**
 * The append-only journal (spec §4.3, #24): the audit entries, each with the merge request and the ticket of the
 * change request it names, filtered and paged by the server, and its CSV export with every matching row.
 */
export function createJournal(options: {
  audit: AuditLog;
  changes: Pick<Stores['changes'], 'findNamed'>;
  /** The distinct actions the journal holds. */
  actions: () => Promise<string[]>;
}) {
  async function entries(rows: AuditEntry[]): Promise<JournalEntry[]> {
    const details = rows.map(r => (r.details ?? {}) as Record<string, unknown>);
    const named = await options.changes.findNamed(
      [...new Set(rows.map(r => r.target))],
      details.flatMap(d => text(d.requestId) ?? []),
      details.flatMap(d => text(d.branch) ?? []),
    );
    return rows.map((row, i) => {
      const own = details[i];
      const change: ChangeRequest | undefined = named.find(
        c =>
          c.projectId === row.target &&
          (c.id === text(own.requestId) ||
            (c.branch !== undefined && c.branch === text(own.branch))),
      );
      const apis = apisOf(own);
      const outcome = text(own.outcome);
      const mrUrl = text(own.mrUrl) ?? change?.mrUrl;
      const ticketKey = change?.itsmTicketKey ?? row.ticketRef;
      return {
        id: row.id!,
        occurredAt: row.occurredAt!.toISOString(),
        actor: row.actor,
        action: row.action,
        project: row.target,
        dryRun: row.dryRun,
        ...(typeof own.ownRequest === 'boolean'
          ? { ownRequest: own.ownRequest }
          : {}),
        ...(row.reason ? { reason: row.reason } : {}),
        ...(apis ? { apis } : {}),
        ...(outcome ? { outcome } : {}),
        ...(mrUrl ? { mrUrl } : {}),
        ...(ticketKey ? { ticketKey } : {}),
        ...(change?.itsmTicketUrl ? { ticketUrl: change.itsmTicketUrl } : {}),
      };
    });
  }

  async function listPage(
    filter: AuditFilter,
    page: number,
    pageSize: number,
  ): Promise<JournalResponse> {
    const [found, actions] = await Promise.all([
      options.audit.list({
        ...query(filter),
        limit: pageSize,
        offset: (page - 1) * pageSize,
      }),
      options.actions(),
    ]);
    return {
      items: await entries(found.items),
      total: found.total,
      actions,
    };
  }

  /** Every matching row as CSV lines; formulas are neutralised by gcp-core. The export is itself recorded. */
  async function* csv(
    actor: string,
    filter: AuditFilter,
    delimiter: ',' | ';',
  ): AsyncGenerator<string> {
    await options.audit.append({
      actor,
      action: `${GCP_API_ALLOWLIST_PLUGIN_ID}.audit.export`,
      target: filter.project || '*',
      dryRun: false,
      details: { ...filter },
    });
    const rows: AuditEntry[] = [];
    // Read up to now first: the export's own entry and later ones do not move the pages under the reader.
    const before = new Date();
    for await (const row of options.audit.iterate({
      ...query(filter),
      to: query(filter).to ?? before,
    })) {
      rows.push(row);
    }
    const columns = [
      { header: 'Date', key: 'occurredAt' },
      { header: 'Actor', key: 'actor' },
      { header: 'Action', key: 'action' },
      { header: 'Project', key: 'project' },
      {
        header: 'APIs',
        // In words: a cell that starts with `+` or `-` reads as a formula and would be quoted.
        key: (e: JournalEntry) =>
          e.apis
            ?.map(
              a => `${a.startsWith('+') ? 'enable' : 'disable'} ${a.slice(1)}`,
            )
            .join('; '),
      },
      { header: 'Outcome', key: 'outcome' },
      {
        header: 'Dry run',
        key: (e: JournalEntry) => (e.dryRun ? 'yes' : 'no'),
      },
      {
        header: 'Own request',
        key: (e: JournalEntry) => {
          if (e.ownRequest === undefined) return '';
          return e.ownRequest ? 'yes' : 'no';
        },
      },
      { header: 'Reason', key: 'reason' },
      { header: 'Merge request', key: 'mrUrl' },
      { header: 'Ticket', key: 'ticketKey' },
    ];
    let header = true;
    for (let at = 0; at === 0 || at < rows.length; at += 500) {
      let first = true;
      for (const line of toCsvLines(
        await entries(rows.slice(at, at + 500)),
        columns,
        { delimiter },
      )) {
        if (header || !first) yield line;
        first = false;
      }
      header = false;
    }
  }

  return { list: listPage, csv };
}

export type Journal = ReturnType<typeof createJournal>;
