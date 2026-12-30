<p align="center">
  <img src="docs/assets/banner.png" width="100%" alt="GCP API allowlist, open-source plug-in for Backstage: GitOps self-service of Google Cloud APIs, with allowed, restricted, forbidden and locked tiers">
</p>

<h1 align="center">backstage-gcp-api-allowlist</h1>

<p align="center">
  <strong>A Backstage plugin for governed, GitOps-driven self-service of Google Cloud APIs.</strong><br>
  <sub>allowlist catalog · per-project switchboard · GitOps merge requests · exception requests · drift on the switchboard</sub>
</p>

<p align="center"><sub>license <a href="LICENSE">Apache-2.0</a></sub></p>

<p align="center">
  <a href="https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/actions/workflows/ci.yml/badge.svg"></a>
  <a href="backstage.json"><img alt="Backstage" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fgcp-backstage-plugins%2Fbackstage-gcp-api-allowlist%2Fmaster%2Fbackstage.json&amp;query=%24.version&amp;label=Backstage&amp;color=9BF0E1&amp;logo=backstage&amp;logoColor=black"></a>
  <a href="tsconfig.json"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-plugin_code-3178C6?logo=typescript&amp;logoColor=white"></a>
  <a href="docs/iam-permissions.md"><img alt="Google Cloud" src="https://img.shields.io/badge/Google_Cloud-Service_Usage-1E8E3E?logo=googlecloud&amp;logoColor=white"></a>
  <a href="docs/LOTS.md"><img alt="Status" src="https://img.shields.io/badge/status-pre--alpha-orange"></a>
  <a href="AGENTS.md"><img alt="AGENTS.md" src="https://img.shields.io/badge/AGENTS.md-any_agent-111111"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="CONTRIBUTING.md"><img alt="Contributions welcome" src="https://img.shields.io/badge/contributions-welcome-brightgreen"></a>
  <a href="https://buymeacoffee.com/francoisgn"><img alt="Buy Me a Coffee" src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-francoisgn-FFDD00?logo=buymeacoffee&amp;logoColor=black"></a>
</p>

> [!IMPORTANT]
> Pre-alpha. See [Progress](#progress).

**TL;DR**: letting developers enable any Google Cloud API is a security and cost risk; asking the platform team for
each one is slow. This plugin sits in between: a declarative **allowlist catalog** (allowed, restricted, forbidden,
locked), a **switchboard** per project scoped by gcp-core, **batch changes applied as GitLab merge requests or
GitHub pull requests** to your Terraform, YAML or JSON, an **exception request** for restricted APIs and the
**drift** of each project on its switchboard. Administrators decide the exception requests (their own included, and the
audit log says so), read and export the audit log and check the catalog. Planned, not built yet: a scheduled drift
scan across projects (#22), KPIs and trend charts (#25), and CSV exports of the other tables (#26). Read-only on Google
Cloud, shadow mode by default. Also known as an API whitelist or whitelisting tool; this project says allowlist.
Status: **pre-alpha** (see [Progress](#progress)).

## Install

**Needs** Backstage 1.58 (1.57 with one more line), PostgreSQL, Yarn 4 and Node `^24.15.0 || ^26.13.0`. The packages
come from GitHub (nothing is on npm yet), pinned to this commit, the one recommended today:

```text
d958bd79f397cf795fb1beb5f515340de5210191
```

This page describes `master`; the recommended commit is older and does not have the Administration view (exception
decisions, audit log, catalog status) yet, and its gcp-core is `dd90eec`.

It is the `<sha>` of [Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github); the whole playbook is
[HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md). The plugin starts in **shadow mode**: it opens no change request until you switch it
off.

The suite plugins and gcp-core move together: GCA license manager, Looker core admin and API allowlist at their
recommended commits pin gcp-core `dd90eec`, and an application holds one gcp-core.

## What's new

- **2026-12-25**: a refusal of the Git provider says what to look at, and auto-merge is announced only when the provider
  honours file versions; check your token before you leave shadow mode ([#89](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/89)).
- **2026-12-25**: a change request that only adds `allowed` APIs can merge by itself, off by default
  ([#80](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/80), [#82](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/82)).
- **2026-12-24**: stricter and wider `tfvars-list` edits, including a list inside an object
  ([#76](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/76), [#78](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/78)).
- **2026-12-24**: the IaC file of a project can be named explicitly (`gitops.projectFiles`)
  ([#68](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/68), [#79](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/79)).
- **2026-12-24**: redrawn screens with plain-word statuses, and install from GitHub
  ([#65](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/65), [#77](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/77), [#69](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/69)).

All changes and what to do when you upgrade: [CHANGELOG.md](CHANGELOG.md).

## What it changes, concretely

| Without it | With it |
|---|---|
| Developers open a ticket for every API, or hold `serviceusage.services.enable` and enable anything | A **switchboard** offers only the APIs the catalog allows, per project and environment |
| Which APIs are approved lives in a wiki page nobody reads | A **catalog in Git** (`kind: ApiAllowlistCatalog`, `schemas/api-allowlist-catalog.schema.json`), validated in CI, reviewed like code |
| API changes are ClickOps, invisible to the IaC | Each change is a **merge or pull request** that patches only the list in your IaC file |
| Restricted APIs (AI, GPU, data egress) need e-mails and spreadsheets | An **exception request** with a justification, which an administrator approves, with an optional expiry, or rejects with a reason; every decision is audited |
| Nobody knows which projects run forbidden or uncataloged APIs | **Drift** on the switchboard, computed each time a project is read: forbidden enabled, restricted without exception, locked disabled, uncataloged; a scheduled scan across projects is planned (#22) |
| Compliance and adoption are guessed | The **audit log** is filtered and exported as CSV. Planned: **KPIs** (compliance rate, top APIs, lead time to apply) and exports of the other tables (LOT-004) |

**Change history statuses.** *Merge request open* (or *Pipeline running*) while the merge or pull request is open;
*Rejected* when it was closed without merge; *Merged, not applied yet* once merged, while the project's live state does
not show the batch yet; *Applied* when the live Service Usage state of the project shows every API of the batch
(observed, never inferred from a pipeline: the pipeline the forge reports is the one before the merge). A merged
request no longer blocks its APIs. Statuses are refreshed only when somebody opens the project's change history (every
30 s while it is open and a request is still moving): no background job refreshes them yet
([ADR 0007](docs/adr/0007-merged-change-request-status.md)).

## Screens

The page of a developer, with sample data (the plugin's simulated projects, shadow mode on):

![The page: the projects of the user with their drift, then the APIs of one project by category, each with its tier, its state and what can be done](docs/screenshots/self-service.png)

The administrator's queue of exception requests (sample data):

![The Administration view: the waiting exception requests with their project, API, requester and justification, each with Approve and Reject](docs/screenshots/exception-queue.png)

The audit log, filtered and exported as CSV (sample data):

![The Audit log section of the Administration view: filters by project, person, action and day, then who did what to which project](docs/screenshots/audit-log.png)

The catalog status, with "Sync now" (sample data):

![The Catalog section of the Administration view: the active catalog, its commit, the last check and the number of APIs per tier](docs/screenshots/catalog-status.png)

## How it works

### An API change, step by step

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/functional-dark.svg">
  <img src="docs/diagrams/functional.svg" width="100%" alt="Path of an API change: a developer signed in to Backstage picks a project, sees each API on the switchboard with its catalog tier, live state and drift, reviews a batch of allowed APIs and applies it; the server checks it or refuses it, patches the project's IaC file, then either records the diff only (shadow mode, the default) or opens a merge or pull request; once the adopter's pipeline has applied it, the change history shows it as applied. A restricted API becomes an exception request, which an administrator approves or rejects">
</picture>

1. **Pick a project.** The list holds only the projects gcp-core lets you read.
2. **Switchboard.** Each API shows its catalog tier (the catalog file is read from Git on a schedule), its live state
   (read from the Google Cloud project) and its drift. Only `allowed` APIs have a switch; `forbidden` and `locked`
   ones have none.
3. **Restricted API.** You send an exception request with a justification. A holder of
   `gcp.apiallowlist.admin.manage` approves it in the **Administration** view (the same patch, then a merge or pull
   request, or a dry run) or rejects it with a reason you read in the history. They may decide their own request; the
   audit log records that it was theirs.
4. **Review the batch**, then **Apply via GitOps**, with an optional reason.
5. **Checks on the server**: permission, `configure` access to the project, catalog rules, no identical request
   already open. A failed check refuses the batch and sends nothing.
6. **Patch.** The backend edits only the API list in the project's IaC file. In **shadow mode, the default**, it stops
   there: the diff goes to the audit log, the history shows a dry run, and nothing is sent.
7. **Merge or pull request**, with shadow mode off, in your IaC repository. Your team reviews and merges it, and your
   own pipeline applies it: the plugin never enables an API itself.
8. **Change history** follows the request: *Merged, not applied yet*, then *Applied* once the project really shows the
   change.

### What it is made of

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/architecture-dark.svg">
  <img src="docs/diagrams/architecture.svg" width="100%" alt="Parts of the repository: the adopter kit helps your Backstage app install the packages of plugins/; the frontend calls the backend over REST; the backend uses the node and common packages and PostgreSQL; the common package generates schemas/. The packages use the gcp-core packages of a sibling repository, which reach GitLab or GitHub, the Service Usage API (read only) and an optional ITSM tool. Workflows and scripts check the repository">
</picture>

| Part | What it does | Where |
|---|---|---|
| Frontend | the page: project selector, switchboard, batch review, exception request, change history, and the Administration view (exception requests, audit log, catalog); calls the backend over REST | `plugins/gcp-api-allowlist` |
| Backend | REST routes, scheduled catalog sync, live state of the projects, change requests, health route | `plugins/gcp-api-allowlist-backend` |
| Node library | the patcher contract and the built-in patchers: tfvars, YAML and JSON lists | `plugins/gcp-api-allowlist-node` |
| Common library | contracts, permissions and pure engines, used by the other three packages | `plugins/gcp-api-allowlist-common` |
| Catalog schema | the public JSON Schema of the catalog, generated from the common package | `schemas/` |
| Adopter kit | example configuration, wiring, read-only IAM in Terraform, catalog validation in CI | `templates/`, `HOW_TO_INTEGRATE.md` |
| Checks | documentation, genericity, types, lint, tests, build, generated files | `.github/workflows/`, `scripts/` |
| PostgreSQL | the synced catalog, the requests, the audit log and the job runs | your Backstage database |
| gcp-core packages | project access, Google clients, GitOps, ITSM and UI kit; every call below goes through them | [backstage-gcp-core](https://github.com/gcp-backstage-plugins/backstage-gcp-core) |
| GitLab or GitHub | holds the catalog and the IaC files, receives the merge or pull requests | yours |
| Service Usage API | lists the enabled APIs of a project, read only | Google Cloud |
| ITSM tool, optional | receives a ticket for each change request opened | yours |

Both diagrams are generated from code: [docs/diagrams/README.md](docs/diagrams/README.md).

## Progress

<!-- Kept up to date by `/readme-update` at the end of each lot: one line per lot, state re-read from the issues. -->
<!-- harness:begin progress -->
| Lot | State | Done | Lots | Issue / PR |
|---|---|---|---|---|
| LOT-001 — M1 Backend core | 🟢 shipped | 10/10 | LOT-001 | [#1](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/issues/1) · [#35](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/35) |
| LOT-002 — M2 End-user self-service UI | 🟢 shipped | 6/6 | LOT-002 | [#2](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/issues/2) · [#101](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/101) |
| LOT-003 — M3 Admin governance UI | 🔴 blocked | 3/4 | LOT-003 | [#3](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/issues/3) · [#102](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/102) · [#103](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/103) · [#104](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/104) · [#108](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/pull/108) |
| LOT-004 — M4 BI, KPIs, exports and release readiness | 🔴 blocked | 0/4 | LOT-004 | [#4](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist/issues/4) |
<!-- harness:end progress -->

States: ⚪ to do · 🔵 in progress · 🟠 in review · 🔴 blocked · 🟢 shipped.

## Source map

What is in the repository today (the plan is [docs/LOTS.md](docs/LOTS.md)).

<!-- readme:begin sitemap -->
```text
README.md           — this page
AGENTS.md           — rules for coding agents, including those integrating the plugin
HOW_TO_INTEGRATE.md — the adopter playbook, for humans and agents: inspect, configure, wire, verify, report upstream
CLAUDE.md           — entry point for Claude Code: imports AGENTS.md and the Belayline essentials
CONTRIBUTING.md     — how to contribute: issue, branch, checks, draft PR, review
CODE_OF_CONDUCT.md  — participation rules
SECURITY.md         — how to report a vulnerability privately
docs/               — spec, ADRs, operator decisions, lot plan, IAM permissions, diagrams
plugins/            — the four packages: gcp-api-allowlist (frontend), -backend, -common (contracts, pure engines), -node (patcher contract, built-in patchers)
schemas/            — public JSON Schema of the catalog, with valid and invalid examples
templates/          — adopter kit: app-config example, wiring, Terraform IAM, GitLab and GitHub CI
LICENSE             — Apache-2.0
NOTICE              — attribution notice
backstage.json      — the Backstage release the workspace is pinned to
package.json        — yarn workspace root and its scripts
tsconfig.json       — shared TypeScript configuration
yarn.lock           — pinned dependency tree
scripts/            — local-check.sh (the CI replay), genericity guard, generated-file and import-boundary checks
.github/            — CI and harness workflows, issue and PR templates, labels, repository settings
.harness/           — vendored Belayline harness (do not edit)
.claude/            — agents and skills of the harness for Claude Code
```
<!-- readme:end sitemap -->

## Part of the suite

This plugin belongs to the GCP plugin suite for Backstage (Belayline is only the agent harness); the shared
conventions are in the suite contract,
[SUITE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/suite/SUITE.md).
Repositories, all under the [`gcp-backstage-plugins`](https://github.com/gcp-backstage-plugins) organization (former
names under `francoisgn/` redirect):

| Repository | What it is |
|---|---|
| [backstage-gcp-core](https://github.com/gcp-backstage-plugins/backstage-gcp-core) | gcp-core: shared foundation (auth, clients, project access, GitOps, ITSM, UI kit) |
| [backstage-gca-license-manager](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager) | Gemini Code Assist license manager |
| [backstage-looker-core-admin](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin) | Looker (Google Cloud core) admin |
| [backstage-gcp-spend-protection](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection) | Spend protection: budgets, alerts, reversible caps |
| [backstage-gcp-api-allowlist](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist) | This plugin: GCP API allowlist |
| [backstage-apigeeX-explorer](https://github.com/gcp-backstage-plugins/backstage-apigeeX-explorer) | Apigee X explorer |

## For coding agents

If you are an agent in **your company's** Backstage repository, read [AGENTS.md](AGENTS.md) and follow
[HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md); report every gap upstream before any local patch. If you work **in this
repository**, [CONTRIBUTING.md](CONTRIBUTING.md) and the lots of [docs/LOTS.md](docs/LOTS.md) apply, with the
[Belayline](https://github.com/francoisgn/belayline-agentic-harness) method vendored in `.harness/`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md): an issue first, upstream first for forks, a branch,
`bash scripts/local-check.sh`, a draft PR and a review by a model or person other than the author. Architecture
decisions: [docs/adr/README.md](docs/adr/README.md); operator decisions: [docs/DECISIONS.md](docs/DECISIONS.md).
Security flaws go through [SECURITY.md](SECURITY.md), never a public issue.
Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE); see [NOTICE](NOTICE). The vendored harness in `.harness/` keeps its own MIT licence
([.harness/LICENSE](.harness/LICENSE)).
