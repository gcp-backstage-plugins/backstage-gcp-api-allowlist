# CLAUDE.md

Instructions for coding agents (Claude Code reads this file; other agents read `AGENTS.md`). Product details: [README.md](README.md).

<!-- harness:begin harness -->
## Shared harness: Belayline 0.10.1

This block is managed by `scripts/harness-sync.sh`, which lives in the [Belayline](https://github.com/francoisgn/belayline-agentic-harness) harness repository, not in this repository: do not edit it here (propose changes in the harness). To update: skill `/harness-update`, or, from the root of this repository, clone the harness at the wanted tag next to it (`git clone --depth 1 --branch vX.Y.Z https://github.com/francoisgn/belayline-agentic-harness.git ../belayline`) then run `../belayline/scripts/harness-sync.sh --target .` (`.harness/docs/ADOPTION.md` §Updates).

**Precedence**: the project rules win over the harness. The project records each deviation from the harness, with its reason, in the "Harness overrides" section of its `AGENTS.md`; its settings go in `.harness/config.json`; everything outside this block belongs to the project. Order on a conflict: "Harness overrides" section, then the rest of the project rules (`AGENTS.md`, `CLAUDE.md`), then `.harness/config.json`, then `.harness/docs/`. Report an unresolved conflict in an issue of the project.

@.harness/docs/ESSENTIALS.md

Read as the task requires (not loaded by default): method `.harness/docs/METHODOLOGY.md`, conventions `.harness/docs/CONVENTIONS.md`, lessons `.harness/docs/LESSONS.md` (self-review before every PR), reviews `.harness/docs/REVIEW-ROUNDS.md`, orchestration and model choice `.harness/docs/ORCHESTRATION.md`, branches and releases `.harness/docs/BRANCHING-RELEASE.md`, CI budget and security `.harness/docs/CI-BUDGET.md`, project README `.harness/docs/README-STANDARD.md`, Mac handoff `.harness/docs/MAC-HANDOFF.md`.
Skills: `/intent`, `/lot-start`, `/lot-finish`, `/local-check`, `/review-round`, `/feedback-triage`, `/lessons-check`, `/readme-update`, `/status-report`, `/compliance-review`, `/lesson-propose`, `/harness-update`.
<!-- harness:end harness -->

## The project
Apache-2.0 Backstage plugin for governed, GitOps-driven self-service of Google Cloud APIs (plugin id
`gcp-api-allowlist`, config root `gcpApiAllowlist`, permissions `gcp.apiallowlist.*`). Four packages (ADR 0001, yarn
workspace `plugins/*`, scope `@gcp-backstage`): `plugins/gcp-api-allowlist` (frontend, new frontend system),
`plugins/gcp-api-allowlist-backend` (New Backend System), `plugins/gcp-api-allowlist-common` (contracts and pure
engines) and `plugins/gcp-api-allowlist-node` (patcher contract, extension point, built-in patchers). Depends on
gcp-core (SUITE.md §4). Public contract for adopters: `schemas/`, `templates/`, `HOW_TO_INTEGRATE.md`,
`docs/iam-permissions.md`. Status: pre-alpha, built in lots (`docs/LOTS.md`).

## Build and tests
- `bash scripts/local-check.sh` (`--quick` for changed paths): replays `.github/workflows/ci.yml` locally
  (markdownlint, actionlint, JSON validity, README check, diagrams, genericity guard and its tests, harness docs
  checks, the Node job, `yarn npm audit`). A missing tool gives INCOMPLETE, never green.
- Node `^24.15.0 || ^26.13.0`; from the root:
  `yarn install --immutable && yarn tsc && yarn lint && yarn test --coverage && yarn build && yarn check:generated`.
  `yarn test` runs every package's tests (check the count, 0 tests is not green).
- Store tests need PostgreSQL 16: start a throwaway cluster (`initdb`, `pg_ctl -o "-p <port> -k <dir>"`) and export
  `GCP_API_ALLOWLIST_TEST_PG` (see `plugins/gcp-api-allowlist-backend/README.md`); without it they are skipped and
  the summary says so.
- `yarn schemas:generate` rewrites `schemas/*.schema.json` from the Zod contract; `yarn check:generated` fails when
  they are stale.
- Linux container is enough; nothing here needs a Mac.

## Project conventions
- Genericity (`docs/DECISIONS.md` › `repo.genericity`): no company-specific or hard-coded value.
- "allowlist" everywhere (D6); "whitelist" only as a README/topic search keyword (no catalog alias, #30).
- English everywhere. Schemas: JSON Schema draft 2020-12, backward compatible.
- Backend: read-only access to Google Cloud; every external write through gcp-core `shadowWrite()`; no secret in
  config examples or logs; New Backend System only.
- Adopter CI templates: actions pinned by SHA, least privilege, workload identity federation, no long-lived key.
- A change to a schema, a template or the playbook updates `HOW_TO_INTEGRATE.md` in the same PR.

## Branches and CI
Model B: a single integration and default branch, `master`, protected. Branches `<type>/<short-name>` with type in
lot, fix, feat, chore, docs. CI: `.github/workflows/ci.yml` (project checks, nothing on a draft) and
`.github/workflows/harness.yml` (labels, hygiene, settings, docs, security, flow dashboard).

## Project-specific labels
In `.github/labels.local.json`: `area: frontend`, `area: backend`, `area: engines`, `area: schemas`,
`area: templates`, `area: docs`, `area: ci` (one per issue, by the code touched) and `fork-change`.
