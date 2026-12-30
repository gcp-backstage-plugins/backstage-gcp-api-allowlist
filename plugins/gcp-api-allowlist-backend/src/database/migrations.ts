import { ensureAuditLogTable } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Knex } from 'knex';

// Schema of spec §6.1 plus the catalog sync state and the job runs (SUITE.md §5 "Jobs"). Migrations are code, not
// files, so that they ship inside the package build; each one is append-only once released (never edited).
// https://knexjs.org/guide/migrations.html#custom-migration-sources
const MIGRATIONS: Record<string, Knex.Migration> = {
  '20261206_001_init': {
    async up(knex) {
      await knex.schema.createTable('api_catalog_cache', t => {
        t.string('service', 253).primary();
        t.string('display_name').notNullable();
        t.string('category').notNullable();
        t.string('tier', 16).notNullable();
        t.text('environments_json').nullable();
        t.string('cost_impact', 16).nullable();
        t.text('metadata_json').notNullable();
        t.string('commit_sha', 64).nullable();
        t.timestamp('synced_at', { useTz: true }).notNullable();
      });
      // One row: the active catalog's header and the result of the last sync attempt.
      await knex.schema.createTable('api_catalog_state', t => {
        t.integer('id').primary();
        t.string('name').nullable();
        t.string('updated_at').nullable();
        t.string('commit_sha', 64).nullable();
        t.timestamp('synced_at', { useTz: true }).nullable();
        t.timestamp('attempt_at', { useTz: true }).nullable();
        t.string('attempt_commit_sha', 64).nullable();
        t.string('attempt_status', 32).nullable();
        t.text('attempt_issues_json').nullable();
        t.text('attempt_warnings_json').nullable();
      });
      await knex.schema.createTable('api_change_requests', t => {
        t.bigIncrements('id').primary();
        t.string('project_id', 64).notNullable();
        t.string('environment').nullable();
        t.string('actor_email').notNullable();
        t.string('kind', 16).notNullable();
        t.text('apis_enable_json').notNullable();
        t.text('apis_disable_json').notNullable();
        t.text('justification').nullable();
        t.string('status', 32).notNullable();
        t.string('approved_by').nullable();
        t.text('decision_reason').nullable();
        t.string('branch').nullable();
        t.text('mr_url').nullable();
        t.text('pipeline_url').nullable();
        t.string('itsm_ticket_key').nullable();
        t.text('itsm_ticket_url').nullable();
        t.boolean('shadow').notNullable().defaultTo(false);
        t.timestamp('created_at', { useTz: true }).notNullable();
        t.timestamp('updated_at', { useTz: true }).notNullable();
        t.index(['project_id', 'created_at']);
        t.index(['status']);
      });
      await knex.schema.createTable('api_exceptions', t => {
        t.bigIncrements('id').primary();
        t.string('project_id', 64).notNullable();
        t.string('service', 253).notNullable();
        t.timestamp('expires_at', { useTz: true }).nullable();
        t.string('approved_by').notNullable();
        t.text('reason').notNullable();
        t.bigInteger('change_request_id').nullable();
        t.timestamp('created_at', { useTz: true }).notNullable();
        t.timestamp('revoked_at', { useTz: true }).nullable();
        t.index(['project_id', 'service']);
      });
      await knex.schema.createTable('api_drift_findings', t => {
        t.bigIncrements('id').primary();
        t.string('project_id', 64).notNullable();
        t.string('service', 253).notNullable();
        t.string('kind', 32).notNullable();
        t.timestamp('detected_at', { useTz: true }).notNullable();
        t.timestamp('resolved_at', { useTz: true }).nullable();
        t.string('resolution', 32).nullable();
        t.index(['project_id']);
      });
      // At most one open finding per project, service and kind.
      await knex.raw(
        'CREATE UNIQUE INDEX api_drift_findings_open ON api_drift_findings (project_id, service, kind) WHERE resolved_at IS NULL',
      );
      await knex.schema.createTable('api_job_runs', t => {
        t.bigIncrements('id').primary();
        t.string('job', 64).notNullable();
        t.timestamp('started_at', { useTz: true }).notNullable();
        t.timestamp('finished_at', { useTz: true }).nullable();
        t.string('outcome', 32).nullable();
        t.text('details_json').nullable();
        t.index(['job', 'started_at']);
      });
    },
    async down(knex) {
      for (const table of [
        'api_job_runs',
        'api_drift_findings',
        'api_exceptions',
        'api_change_requests',
        'api_catalog_state',
        'api_catalog_cache',
      ]) {
        await knex.schema.dropTableIfExists(table);
      }
    },
  },
  // LOT-002: the merge or pull request id at the provider, to follow its state and pipeline (spec §4.2 item 4).
  '20261207_002_change_request_mr_id': {
    async up(knex) {
      await knex.schema.alterTable('api_change_requests', t => {
        t.string('mr_id', 64).nullable();
      });
    },
    async down(knex) {
      await knex.schema.alterTable('api_change_requests', t => {
        t.dropColumn('mr_id');
      });
    },
  },
  // #34: what became of the auto-merge of a request. Nullable: earlier rows and the previous version never set it.
  '20261224_003_change_request_auto_merge': {
    async up(knex) {
      await knex.schema.alterTable('api_change_requests', t => {
        t.string('auto_merge', 32).nullable();
      });
    },
    async down(knex) {
      await knex.schema.alterTable('api_change_requests', t => {
        t.dropColumn('auto_merge');
      });
    },
  },
  // ADR 0007: whether `APPLIED` was seen on real states. Null on earlier rows, which are judged again once.
  '20261230_004_change_request_applied_real': {
    async up(knex) {
      await knex.schema.alterTable('api_change_requests', t => {
        t.boolean('applied_from_real_state').nullable();
      });
    },
    async down(knex) {
      await knex.schema.alterTable('api_change_requests', t => {
        t.dropColumn('applied_from_real_state');
      });
    },
  },
};

const source: Knex.MigrationSource<string> = {
  getMigrations: async () => Object.keys(MIGRATIONS).sort(),
  getMigrationName: name => name,
  getMigration: async name => MIGRATIONS[name],
};

/** The append-only audit log of SUITE.md §5, created by gcp-core's helper. */
export const AUDIT_LOG_TABLE = 'api_audit_log';

/** Runs the pending migrations (idempotent) and ensures the audit log table. */
export async function migrateDatabase(knex: Knex): Promise<void> {
  await knex.migrate.latest({
    migrationSource: source,
    tableName: 'api_allowlist_knex_migrations',
  });
  await ensureAuditLogTable(knex, AUDIT_LOG_TABLE);
}
