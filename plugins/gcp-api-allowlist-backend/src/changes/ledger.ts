import {
  AuditLog,
  createDatabaseAuditLog,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Knex } from 'knex';
import { createStores, Stores } from '../database/stores';
import type { ChangeStore } from './submitChanges';

/** The writes of one state change: the request rows and the audit entries that describe them. */
export interface LedgerTransaction {
  changes: Pick<ChangeStore, 'create' | 'update'>;
  audit: Pick<AuditLog, 'append'>;
  /** Absent from the in-memory twin unless given one. */
  exceptions?: Pick<Stores['exceptions'], 'create'>;
}

/**
 * Writes a state change and its audit entries atomically: both commit or neither (an audit row is never written
 * after the commit of the change it describes, and a change never commits without its audit row).
 */
export interface ChangeLedger {
  transaction<T>(fn: (tx: LedgerTransaction) => Promise<T>): Promise<T>;
}

/** One PostgreSQL transaction: the stores and gcp-core's audit log are bound to it. */
export function createDatabaseLedger(
  knex: Knex,
  auditTable: string,
): ChangeLedger {
  return {
    transaction: fn =>
      knex.transaction(trx =>
        fn({
          changes: createStores(trx).changes,
          exceptions: createStores(trx).exceptions,
          audit: createDatabaseAuditLog({ knex: trx, table: auditTable }),
        }),
      ),
  };
}

/** In-memory twin with the same all-or-nothing rule: on failure the rows and the entries are restored. */
export function createMemoryLedger(
  changes: Pick<ChangeStore, 'create' | 'update'> & { rows: unknown[] },
  audit: Pick<AuditLog, 'append'> & { entries: unknown[] },
): ChangeLedger {
  return {
    async transaction(fn) {
      const rows = structuredClone(changes.rows);
      const entries = audit.entries.length;
      try {
        return await fn({ changes, audit });
      } catch (error) {
        changes.rows.splice(0, changes.rows.length, ...rows);
        audit.entries.splice(entries);
        throw error;
      }
    },
  };
}
