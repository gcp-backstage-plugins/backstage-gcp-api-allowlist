import { mockServices } from '@backstage/backend-test-utils';
import { TEST_CATALOG_YAML } from '../database/testFixtures';
import { createCatalogSync, CatalogSource, CatalogStore } from './catalogSync';

function memoryStore(): CatalogStore & { saved: number; versionReads: number } {
  let active: Awaited<ReturnType<CatalogStore['loadActive']>>;
  let attempt: any;
  return {
    saved: 0,
    versionReads: 0,
    async version() {
      this.versionReads += 1;
      return {
        ...(active?.commitSha ? { commitSha: active.commitSha } : {}),
        ...(active ? { syncedAt: active.syncedAt } : {}),
        ...(attempt ? { attemptAt: attempt.at } : {}),
      };
    },
    async saveActive(catalog, commitSha, now) {
      this.saved += 1;
      active = { catalog, syncedAt: now, ...(commitSha ? { commitSha } : {}) };
    },
    async loadActive() {
      return active;
    },
    async recordAttempt(a) {
      attempt = a;
    },
    async lastAttempt() {
      return attempt;
    },
  };
}

const source = (texts: Array<string | Error>): CatalogSource => {
  let i = 0;
  return {
    describe: () => 'test source',
    async read() {
      const next = texts[Math.min(i++, texts.length - 1)];
      if (next instanceof Error) throw next;
      return { text: next };
    },
  };
};
const now = () => new Date('2026-12-06T10:00:00Z');

describe('catalog sync', () => {
  it('activates a valid catalog, persists it and records the attempt with a content digest', async () => {
    const store = memoryStore();
    const sync = createCatalogSync({
      source: source([TEST_CATALOG_YAML]),
      store,
      logger: mockServices.logger.mock(),
      now,
    });

    const attempt = await sync.syncOnce();

    expect(attempt.status).toBe('ok');
    expect(attempt.commitSha).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(sync.current().catalog?.entries).toHaveLength(4);
    expect(store.saved).toBe(1);
    expect((await store.lastAttempt())?.status).toBe('ok');
  });

  it('confirms against what another replica activated, not against what it has in memory', async () => {
    const store = memoryStore();
    const one = createCatalogSync({
      source: source([TEST_CATALOG_YAML]),
      store,
      logger: mockServices.logger.mock(),
      now,
    });
    await one.syncOnce();
    const lowered = TEST_CATALOG_YAML.replace(
      'tier: allowed',
      'tier: forbidden',
    );
    expect(lowered).not.toBe(TEST_CATALOG_YAML);
    await createCatalogSync({
      source: source([lowered]),
      store,
      logger: mockServices.logger.mock(),
      now: () => new Date('2026-12-06T11:00:00Z'),
    }).syncOnce();

    const confirmed = await one.confirm();

    // The active catalog first: it forbids the API although this replica's source still allows it.
    expect(confirmed![0].entries).toContainEqual(
      expect.objectContaining({ tier: 'forbidden' }),
    );
    expect(confirmed![0]).toEqual((await store.loadActive())!.catalog);
  });

  it('confirms nothing while no catalog is active', async () => {
    const sync = createCatalogSync({
      source: source([TEST_CATALOG_YAML]),
      store: memoryStore(),
      logger: mockServices.logger.mock(),
      now,
    });

    await expect(sync.confirm()).resolves.toBeUndefined();
  });

  it('keeps the last known good catalog on an invalid text and alerts with the issues', async () => {
    const logger = mockServices.logger.mock();
    const store = memoryStore();
    const sync = createCatalogSync({
      source: source([TEST_CATALOG_YAML, 'apis: [']),
      store,
      logger,
      now,
    });
    await sync.syncOnce();

    const attempt = await sync.syncOnce();

    expect(attempt.status).toBe('kept-last-known-good');
    expect(attempt.issues.length).toBeGreaterThan(0);
    expect(sync.current().catalog?.entries).toHaveLength(4);
    expect(store.saved).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('catalog rejected'),
    );
  });

  it('keeps the active catalog when the source cannot be read', async () => {
    const logger = mockServices.logger.mock();
    const sync = createCatalogSync({
      source: source([TEST_CATALOG_YAML, new Error('ECONNRESET token=abc')]),
      store: memoryStore(),
      logger,
      now,
    });
    await sync.syncOnce();

    const attempt = await sync.syncOnce();

    expect(attempt.status).toBe('source-error');
    expect(sync.current().catalog?.entries).toHaveLength(4);
    // The error text is not logged: it may carry a token or a URL with credentials.
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('token=abc');
  });

  it('restores the persisted catalog at start', async () => {
    const store = memoryStore();
    const first = createCatalogSync({
      source: source([TEST_CATALOG_YAML]),
      store,
      logger: mockServices.logger.mock(),
      now,
    });
    await first.syncOnce();

    const second = createCatalogSync({
      source: source([new Error('down')]),
      store,
      logger: mockServices.logger.mock(),
      now,
    });
    await second.restore();

    expect(second.current().catalog?.entries).toHaveLength(4);
    expect(second.current().syncedAt?.toISOString()).toBe(
      '2026-12-06T10:00:00.000Z',
    );
  });

  it('does not save again when the content did not change', async () => {
    const store = memoryStore();
    const sync = createCatalogSync({
      source: source([TEST_CATALOG_YAML]),
      store,
      logger: mockServices.logger.mock(),
      now,
    });
    await sync.syncOnce();
    await sync.syncOnce();

    expect(store.saved).toBe(1);
  });

  it('reloads, on refresh, a catalog another instance activated in the shared store', async () => {
    const store = memoryStore();
    const forbiddenNow = TEST_CATALOG_YAML.replace(
      'tier: allowed',
      'tier: forbidden',
    );
    let clock = new Date('2026-12-06T10:00:00Z');
    const a = createCatalogSync({
      source: source([TEST_CATALOG_YAML, forbiddenNow]),
      store,
      logger: mockServices.logger.mock(),
      now: () => clock,
    });
    const b = createCatalogSync({
      source: source([new Error('b never syncs')]),
      store,
      logger: mockServices.logger.mock(),
    });
    await a.syncOnce();
    await b.restore();
    expect(
      b
        .current()
        .catalog?.entries.find(e => e.service === 'allowed.googleapis.com')
        ?.tier,
    ).toBe('allowed');

    clock = new Date('2026-12-06T10:30:00Z');
    await a.syncOnce();
    await b.refresh();
    expect(
      b
        .current()
        .catalog?.entries.find(e => e.service === 'allowed.googleapis.com')
        ?.tier,
    ).toBe('forbidden');
    expect(b.current().lastAttempt?.at).toEqual(clock);
  });

  it('does not reload when the shared store did not change (one cheap version read)', async () => {
    const store = memoryStore();
    const sync = createCatalogSync({
      source: source([TEST_CATALOG_YAML]),
      store,
      logger: mockServices.logger.mock(),
      now,
    });
    await sync.syncOnce();
    const loadActive = jest.spyOn(store, 'loadActive');
    await sync.refresh();
    await sync.refresh();
    expect(loadActive).not.toHaveBeenCalled();
    expect(store.versionReads).toBe(2);
  });
});
