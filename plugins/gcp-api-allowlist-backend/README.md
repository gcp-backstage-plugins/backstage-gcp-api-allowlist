# @gcp-backstage/backstage-plugin-gcp-api-allowlist-backend

Backend of the GCP API allowlist plugin (New Backend System). Routes under `/api/gcp-api-allowlist/v1`; integration:
[HOW_TO_INTEGRATE.md](../../HOW_TO_INTEGRATE.md); configuration: [config.d.ts](config.d.ts) and
[templates/app-config.example.yaml](../../templates/app-config.example.yaml).

## Routes

| Route | Permission | Notes |
|---|---|---|
| `GET /v1/health` | none (unauthenticated) | `status` `ok` or `degraded`, `shadowMode`, `modes`, `checks` (codes only) |
| `GET /v1/catalog` | `gcp.apiallowlist.project.read` | active catalog, version, last sync attempt |
| `GET /v1/projects` | `gcp.apiallowlist.project.read` | projects where gcp-core grants `read` or higher, with enabled, drift and open-request counts, and `shadowMode` |
| `GET /v1/projects/:projectId/apis` | `gcp.apiallowlist.project.read` | switchboard rows; toggles need `.project.toggle` and `configure` |
| `POST /v1/projects/:projectId/changes` | `gcp.apiallowlist.project.toggle` | `{ toggles: [{ service, enable }], reason?, autoMerge? }` → 201; the reason is stored and audited, never sent to the Git provider |
| `POST /v1/projects/:projectId/changes/preview` | `gcp.apiallowlist.project.toggle` | same body → `{ autoMerge?: { mayMerge } }`: what sending it would decide now; writes nothing |
| `POST /v1/projects/:projectId/exceptions` | `gcp.apiallowlist.project.toggle` | `{ service, justification }` for a `restricted` API → 201, `PENDING_APPROVAL` |
| `GET /v1/projects/:projectId/history` | `gcp.apiallowlist.project.read` | last 50 change requests, then every older open one, with the GitOps status (MR, pipeline) refreshed from the provider |
| `POST /v1/super/catalog/sync` | `gcp.apiallowlist.admin.manage` | 409 `CONFLICT` while a sync runs |

Errors use gcp-core's envelope `{ "error": { "code", "message", "details"? } }`. A project outside the user's scope
answers 404. An invalid payload answers 400 with issue paths and codes, never the values.

## Layout

- `src/config.ts`: reads and validates `gcpApiAllowlist` (defaults applied, invalid keys named at start).
- `src/database/`: Knex migrations, stores, `runLockedJob` (advisory lock + `api_job_runs`).
- `src/catalog/`: catalog sources (`local`, `git` through gcp-core GitOps) and the sync with last known good.
- `src/projects/`: the live reader (gcp-core access resolver + Service Usage) and the simulated fixture.
- `src/changes/`: "Apply via GitOps" (patcher, `shadowWrite`, GitOps provider, ITSM hook, audit).
- `src/router/`: the REST routes and permission checks.
- `src/health/`: the health report and the outbound call telemetry (`api_call_telemetry`, 10-day purge, SUITE §5).

## Tests on PostgreSQL 16

The store and plugin tests need a PostgreSQL 16 server where the user may create databases; each test file creates
its own database and drops it. In CI it is a service container (`.github/workflows/ci.yml`). Locally, a throwaway
cluster (no Docker needed):

```sh
initdb -D /var/tmp/allowlist-pg -U postgres --auth=trust
pg_ctl -D /var/tmp/allowlist-pg -o "-p 55437 -k /var/tmp/allowlist-pg -h 127.0.0.1" -l /var/tmp/allowlist-pg/log start
export GCP_API_ALLOWLIST_TEST_PG=postgres://postgres@127.0.0.1:55437/postgres
yarn workspace @gcp-backstage/backstage-plugin-gcp-api-allowlist-backend test
```

Without the variable those suites are skipped with a warning, and `scripts/local-check.sh` reports INCOMPLETE.
