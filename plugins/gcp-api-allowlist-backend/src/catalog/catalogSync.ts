import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  loadCatalog,
  LoadedCatalog,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { createHash } from 'node:crypto';
import type { CatalogAttempt, Stores } from '../database/stores';
import type { CatalogSource } from './sources';

export type { CatalogSource } from './sources';
export type CatalogStore = Stores['catalog'];

export interface CatalogSnapshot {
  catalog?: LoadedCatalog;
  /** Commit SHA from the source, or `sha256:<12 hex>` of the content when the source gives none. */
  commitSha?: string;
  syncedAt?: Date;
  lastAttempt?: CatalogAttempt;
}

/**
 * Keeps the active catalog (spec §4.1, §4.3 "Catalog Sync Status"): reads the source, validates the text with
 * `loadCatalog`, activates and persists a valid one, keeps the last known good otherwise, and records every attempt.
 */
export function createCatalogSync(options: {
  source: CatalogSource;
  store: CatalogStore;
  logger: LoggerService;
  now?: () => Date;
}) {
  const now = options.now ?? (() => new Date());
  let snapshot: CatalogSnapshot = {};

  async function record(attempt: CatalogAttempt) {
    snapshot = { ...snapshot, lastAttempt: attempt };
    await options.store.recordAttempt(attempt);
    return attempt;
  }

  /** Loads the persisted last known good catalog and the last attempt (after a restart, or from another replica). */
  async function restore() {
    const saved = await options.store.loadActive();
    const lastAttempt = await options.store.lastAttempt();
    if (saved) {
      snapshot = {
        catalog: saved.catalog,
        ...(saved.commitSha ? { commitSha: saved.commitSha } : {}),
        syncedAt: saved.syncedAt,
      };
    }
    snapshot = lastAttempt
      ? { ...snapshot, lastAttempt }
      : { ...snapshot, lastAttempt: undefined };
  }

  const sameTime = (a?: Date, b?: Date) => a?.getTime() === b?.getTime();

  return {
    current: (): CatalogSnapshot => snapshot,

    restore,

    /**
     * The catalogs a change must satisfy to be merged without a review (#34): the active one, and the source as it
     * reads now, so that a tier lowered since the last sync counts at once. Undefined when either cannot be had.
     * Nothing is stored.
     */
    async confirm(): Promise<LoadedCatalog[] | undefined> {
      await this.refresh();
      const active = snapshot.catalog;
      if (!active) return undefined;
      const read = loadCatalog((await options.source.read()).text);
      return read.status === 'ok' ? [active, read.active!] : undefined;
    },

    /**
     * The sync job runs on one replica (global scheduled task, advisory lock): every other replica calls this before
     * serving a request and reloads the catalog when the shared state changed, so that a tier change applies
     * everywhere at once. One primary-key read when nothing changed.
     */
    async refresh() {
      const version = await options.store.version();
      if (
        version.commitSha === snapshot.commitSha &&
        sameTime(version.syncedAt, snapshot.syncedAt) &&
        sameTime(version.attemptAt, snapshot.lastAttempt?.at)
      ) {
        return;
      }
      await restore();
    },

    async syncOnce(): Promise<CatalogAttempt> {
      const at = now();
      let read: { text: string; commitSha?: string };
      try {
        read = await options.source.read();
      } catch {
        // The error text is not logged: it may quote a URL with credentials or a token.
        options.logger.error(
          `gcp-api-allowlist: catalog source unreadable (${options.source.describe()}); the active catalog is kept`,
        );
        return record({ at, status: 'source-error', issues: [], warnings: [] });
      }
      const commitSha =
        read.commitSha ??
        `sha256:${createHash('sha256')
          .update(read.text)
          .digest('hex')
          .slice(0, 12)}`;

      const result = loadCatalog(read.text, snapshot.catalog);
      if (result.status !== 'ok') {
        options.logger.error(
          `gcp-api-allowlist: catalog rejected (${
            result.issues.length
          } issue(s), ${commitSha}); ${
            result.status === 'kept-last-known-good'
              ? 'the last known good catalog stays active'
              : 'no catalog is active'
          }`,
        );
        return record({
          at,
          commitSha,
          status: result.status,
          issues: result.issues,
          warnings: [],
        });
      }
      for (const warning of result.warnings) {
        options.logger.warn(
          `gcp-api-allowlist: catalog ${warning.path}: ${warning.message}`,
        );
      }
      if (snapshot.commitSha !== commitSha || !snapshot.catalog) {
        await options.store.saveActive(result.active!, commitSha, at);
        snapshot = {
          ...snapshot,
          catalog: result.active,
          commitSha,
          syncedAt: at,
        };
      }
      return record({
        at,
        commitSha,
        status: 'ok',
        issues: [],
        warnings: result.warnings,
      });
    },
  };
}

export type CatalogSync = ReturnType<typeof createCatalogSync>;
