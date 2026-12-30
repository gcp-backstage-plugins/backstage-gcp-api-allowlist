// The rollback HOW_TO_INTEGRATE.md gives, run as written there: an older version of the backend refuses to start on a
// database that holds a migration it does not know.
import fs from 'node:fs';
import path from 'node:path';
import { migrateDatabase } from './migrations';
import { createTestDatabase, describeWithPostgres } from './testDatabase';

const PLAYBOOK = path.resolve(__dirname, '../../../../HOW_TO_INTEGRATE.md');

const FIRST = ['20261206_001_init'];
const SECOND = [...FIRST, '20261207_002_change_request_mr_id'];
const THIRD = [...SECOND, '20261224_003_change_request_auto_merge'];

describeWithPostgres('rolling the backend back', () => {
  it.each([
    ['before states were recorded', THIRD],
    ['before auto-merge', SECOND],
    ['before the merge request id', FIRST],
  ])('lets a version from %s start again', async (_name, known) => {
    const { knex, drop } = await createTestDatabase();
    try {
      await migrateDatabase(knex);
      // What knex does when that version starts: its own list of migrations against the database.
      const olderStarts = () =>
        knex.migrate.latest({
          tableName: 'api_allowlist_knex_migrations',
          migrationSource: {
            getMigrations: async () => known,
            getMigrationName: (name: string) => name,
            getMigration: async () => ({
              up: async () => {},
              down: async () => {},
            }),
          },
        });
      await expect(olderStarts()).rejects.toThrow(/corrupt/);

      const blocks = [
        ...fs.readFileSync(PLAYBOOK, 'utf8').matchAll(/```sql\n([\s\S]*?)```/g),
      ].map(m => m[1]);
      expect(blocks).toHaveLength(3);
      // Newest first, down to the last migration the older version knows.
      for (const block of blocks.slice(0, 4 - known.length)) {
        await knex.raw(block);
      }

      await expect(olderStarts()).resolves.toBeDefined();
      // Upgrading again applies them again.
      await migrateDatabase(knex);
      expect(
        await knex.schema.hasColumn('api_change_requests', 'auto_merge'),
      ).toBe(true);
    } finally {
      await drop();
    }
  });
});
