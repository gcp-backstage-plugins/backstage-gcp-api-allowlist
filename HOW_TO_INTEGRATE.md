# How to integrate the GCP API allowlist plugin into your Backstage

This playbook is written for a coding agent (or a human) installing the plugin in an organisation it does not know.
Follow it in order. Every step lists what to **stop and ask** the operator about: never guess a project id, a
service account, a permission, a repository or a ticket project. Never write a credential in a file, a PR or a log.

> Status: pre-alpha. The self-service page and the Administration view (exception requests, audit log, catalog) are
> built; the scheduled drift scan, KPIs and CSV exports of other tables are not ([docs/LOTS.md](docs/LOTS.md)). Shadow
> mode is the default.

## Overview

| Phase | Outcome |
|---|---|
| 0. Prerequisites | You know what you need before you start |
| 1. Inspect | The facts of the target: Backstage, gcp-core, projects, IaC layout, Git, ITSM |
| 2. Write the catalog | A valid allowlist catalog in the organisation's Git repository |
| 3. Configure | `gcpApiAllowlist` in the organisation's app-config, shadow mode on |
| 4. IAM | The backend identity can list enabled services, nothing more |
| 5. Wire | Backend and frontend packages installed |
| 6. Verify | Dry run in shadow mode, then the first real request |
| 7. Report upstream | Every gap found is an upstream issue |

## Phase 0. Prerequisites

- Backstage on the **New Backend System**, release compatible with `backstage.json` of this repository (1.57.4).
- gcp-core installed and configured (its own `HOW_TO_INTEGRATE.md`): project access resolver, GitOps provider and
  ITSM hook. This plugin has no Git or ITSM credentials of its own.
- PostgreSQL as the Backstage database (SQLite is not supported).
- Stop and ask if any is missing: who owns the Backstage instance, and who can approve IAM changes.

## Phase 1. Inspect

1. **Backstage**: read `backstage.json` and `packages/backend/src/index.ts`. Stop and ask if the backend still uses
   the legacy `createRouter` wiring: the plugin does not support it.
2. **gcp-core**: confirm the backend adds `@gcp-backstage/backstage-plugin-gcp-core-backend` or provides the
   `gcpCoreServiceRef`; read its configuration to learn which projects a user can access and at which level
   (`read`, `configure`). Stop and ask which access level maps to "may toggle APIs".
3. **Projects in scope**: the folder or project list the plugin will scan. Stop and ask; never enumerate the
   organisation on your own.
4. **IaC layout**: in the IaC repository, find the file that lists each project's enabled APIs. Record the path
   pattern (with `{projectId}` and `{environment}`), the format (Terraform `.tfvars`, YAML, JSON) and the list's
   name. If no built-in patcher fits (`tfvars-list`, `yaml-list`, `json-list`), stop: a custom patcher is a backend
   module (`templates/backend-wiring.ts`), and the gap is reported upstream first (Phase 7).

   If some file names differ from what the path pattern gives (a random suffix on a folder, for instance), list those
   projects in `gitops.projectFiles`, project id to file path; every other project keeps `filePathTemplate`. Stop and
   ask the owner of the IaC repository for each entry: never derive a file name from a project id. The rules:

   - an entry wins over the template, and over the path of a custom patcher; `{projectId}` and `{environment}` are
     replaced as in the template;
   - each path is relative to the repository, without `.`, `..`, empty segment, backslash or control character, holds no
     other placeholder, and two entries cannot name one file: the backend refuses to start, naming the keys;
   - an entry means that this file belongs to this project only: auto-merge trusts it
     ([Auto-merge](#auto-merge-optional)), so never list a file that other projects use;
   - a change to a project whose file is mapped to another project is refused (`iac-file-shared`), nothing is written,
     and the backend log names both projects. The `{environment}` of another project's entry counts as any environment;
   - a mapped file that is missing or empty fails the change (`iac-file-missing`, `iac-file-empty`; with a simulated
     Git provider `provider-simulated`, since nothing was looked at);
   - **name the file itself, never a symbolic link to it**, here or through `filePathTemplate`: the built-in providers
     of gcp-core change neither a link nor a file under a linked directory, and the change fails (`iac-file-link`).
     Name the file it points to **only if no other project uses that file**: an entry makes the file the project's own,
     which auto-merge trusts. A dry run tells it ([Token rights](#token-rights-of-the-git-provider)), and so does the
     review of a batch before anything is sent when auto-merge is on. On GitLab a link may read as a file that cannot
     be patched;
   - an entry whose project id matches no project has no effect: check the spelling of each id. The backend warns at
     start about a key that no project id can be, but cannot tell that a well-formed id matches no project.
5. **Git and pipeline**: which branch receives requests, whether the pipeline applies on merge, whether a change that
   only adds `allowed` APIs may be merged without a review (off by default; read [Auto-merge](#auto-merge-optional),
   then stop and ask before switching it on). The identity gcp-core's GitOps provider uses opens branches and requests
   only: unless auto-merge is on, it must not be allowed to merge into the target branch, and it never approves.
   The requester's reason never reaches the Git provider: it stays in the request record and
   the audit log, behind Backstage's permissions, because a provider acts on text whatever its Markdown context
   (GitLab closes the issues a closing pattern names in a description, fenced or not). The merge or pull request
   description carries the requester, the project, the APIs, the request branch and a link to the plugin's page under
   `app.baseUrl` (`<app.baseUrl><pagePath>?project=<projectId>`, `gcpApiAllowlist.pagePath` defaulting to
   `/gcp-api-allowlist`; no link without an http(s) `app.baseUrl`). If the app mounts the page at another path, set
   `pagePath` to it, or the link is dead.
   Reviewers who must read the reason open that link. The title and the commit subject are capped at 255 characters
   (GitLab's title limit), counted after gcp-core made them inert: a large batch shows the counts, the first APIs and
   "and n more". The description is plain text (gcp-core writes it in a code fence and keeps at most 8000 characters):
   it lists the APIs that fit there, then "and n more"; the file change of the request always holds every API.
   `gitops.branchPrefix` is at most 100 characters, so that every branch stays under 200.
6. **ITSM**: whether changes are recorded (Jira Data Center or Cloud, issues, webhook) and in which project.
   A Jira or issue ticket keeps at most 8000 characters of the request's text (gcp-core's limit, which covers the summary and the details; the facts and the link come after it): for a large batch its details list the
   APIs that fit, then "and n more" as the last item of each list; the file change of the request always holds every
   API. A webhook or a custom hook receives every API.

## Phase 2. Write the catalog

1. Create the catalog file in the organisation's catalog repository (not in this one), for example
   `apis/allowlist.yaml`, following `schemas/api-allowlist-catalog.schema.json` and the examples in
   `schemas/examples/valid/`. Its header is `apiVersion: gcp-api-allowlist.gcp-backstage-plugins.github.io/v1alpha1`
   and `kind: ApiAllowlistCatalog`; any other value (the spec draft's whitelist names or the earlier
   `gcp-api-allowlist.backstage.io/v1` included) fails validation with a message that names the expected value,
   and the plugin keeps its last valid catalog.
2. Tiers: `allowed` (self-service switch), `restricted` (exception request and approval), `forbidden` (locked off),
   `locked` (enabled by the platform baseline, never toggled here; a `locked` API that is not enabled where it
   applies is reported as drift `LOCKED_DISABLED`). The content is the platform and security
   teams' decision: stop and ask for it; propose a starting list only from the APIs already enabled.
3. Add the validation job of `templates/ci/github/` or `templates/ci/gitlab/` to the catalog repository.

## Phase 3. Configure

Copy `templates/app-config.example.yaml` into the organisation's app-config and replace every placeholder. Keep
`shadowMode: true`. Git and ITSM credentials live in gcp-core's configuration as `${VAR}` references.

**A list inside an object.** `gitops.variableName` is the list's name, or with `tfvars-list` its dotted path. For

```hcl
project = {
  name     = "demo"
  services = [
    "compute.googleapis.com", # kept with its item
  ]
}
```

set `variableName: project.services`. Only the list's text changes, and nothing at all when the change adds and
removes nothing. The change fails, and nothing is written, when:

- the path is not in the file, or a key on it is there twice (no block is ever appended for a dotted path);
- an object on the path is not written as `{ ... }`, or the list not as `[ ... ]`;
- the list holds anything but plain quoted strings (a reference, a function call, a `for` expression, an escape);
- the file is more than `name = value` lines, or holds something the patcher cannot read safely: a key written as an
  expression, or a heredoc or a string with a `${...}` too complex to follow.

With a plain name, a variable the file does not have is still appended. The file is read as strictly as with a
dotted path, so a plain name also fails the change, and writes nothing, when:

- the variable is not exactly a `[ ... ]` list (an index, a comparison or a condition follows it);
- the list holds anything but plain quoted strings separated by commas;
- the file holds something the patcher cannot read safely.

With either kind of name, comments are never merged. Duplicate items with comments are kept as they are, or the
change is refused: a service listed twice with comments on both can only be removed; remove one of the two lines
in the repository to change anything else.

When a built-in patcher refuses a file, the page says why (the message holds no file content), next to the reason
code. A custom patcher's message is not shown.

## Phase 4. IAM

Apply `templates/terraform/main.tf` (or the equivalent in the organisation's IaC) for the backend identity, on the
folder or projects of Phase 1. The only Google permission is `serviceusage.services.list`
([docs/iam-permissions.md](docs/iam-permissions.md)). Stop and ask who applies it; never grant it yourself with a
personal account.

### Token rights of the Git provider

The token of gcp-core's GitOps provider (`gcpCore.gitops`) needs more than reading files: planning a change reads the
head of the target branch, the files and the listing of their directories.

- **GitLab**: the scope `read_api`; `read_repository` is not enough
  ([access token scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/)).
- **GitHub**: the repository permissions **Contents: read** and **Metadata: read**
  ([fine-grained tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)).

To open change requests: GitLab `api`; GitHub **Contents** and **Pull requests**: write. Same list in gcp-core's
`HOW_TO_INTEGRATE.md`.

**What a dry run tests.** In shadow mode, whichever of the two switches is on, the plugin asks gcp-core's read-only
preview (`previewChangeRequest`) what the request would meet. It never opens a request, and the preview only reads.

- **Tested:** the right to read (`token-refused`, `repository-not-found`), the target file, a linked file or directory
  (`iac-file-link`) and the branch name. A refusal fails the dry run as it would fail a real send.
- **Not tested** (`notChecked`): the right to write, and the rules of the repository (protected branches, push rules,
  rulesets on branch names or commit messages). Those show at the first real send.

The answer and the page say both. A GitOps provider of your own without `previewChangeRequest` cannot be checked: they
then say that the repository was not checked, and `openChangeRequest` is not asked instead. A provider of your own that
has the method answers for what it reads: gcp-core cannot prove that it writes nothing. With a simulated Git provider
(no `gcpCore.gitops.provider`, or `gcpApiAllowlist.simulated: true`) nothing is tested: the answer, the page and the
audit say "the Git provider is simulated, nothing was tested", with the key to set (`repositoryCheck.simulated`). Where
the simulator holds no file (gcp-core's own, and `projectFiles` entries with the plugin's), the request fails with
`409` `details.reason: provider-simulated` and
`details.simulated.configure`, in the answer and the audit. `details.reason` is an open list: an API client treats a
value it does not know as a refusal. A dry run gives all its reads
of the repository 30 seconds together, then fails with `forge-unavailable`: the project is locked no longer.

`checked` is `true` only when the repository answered about this change: it would be written, or it would be refused
(a link, a missing file or right, a taken branch). With a provider that is unavailable, limits requests, answers with
an error, is misconfigured or throws, `checked` is `false` and the page says that the repository could not be
checked.

## Phase 5. Wire

Add the packages to the backend and the app (`templates/backend-wiring.ts`, `templates/frontend-wiring.tsx`), then
grant the permissions `gcp.apiallowlist.project.read`, `gcp.apiallowlist.project.toggle` and
`gcp.apiallowlist.admin.manage` in the organisation's permission policy. Stop and ask who is an admin.

**Screens.** The frontend is built on [`@backstage/ui`](https://ui.backstage.io), a peer dependency (`^0.20.0`, the
version of Backstage 1.57.4): the app provides the one copy. An app created with `@backstage/create-app` for that
release already has the two lines below; an older or hand-made app adds them, otherwise the screens render without
colours or spacing:

```jsonc
// packages/app/package.json
"dependencies": { "@backstage/ui": "^0.20.0" }
```

```ts
// packages/app/src/index.tsx: the design tokens and base styles, once, for the whole app
import '@backstage/ui/css/styles.css';
```

The app's theme sets light or dark. `--gcp-suite-accent-gcp-api-allowlist` changes the border of the selected
project.

The backend needs:

- **PostgreSQL** as the Backstage database: the jobs take PostgreSQL advisory locks (gcp-core `withAdvisoryLock`),
  so SQLite is not supported. The plugin creates its tables at start (`api_*`, `api_allowlist_knex_migrations`).
- **The software catalog backend**: the signed-in user's e-mail and groups come from the `User` and `Group`
  entities (`spec.profile.email`), through gcp-core's identity resolver. Each `User` entity needs its own address:
  gcp-core refuses ambiguous user resolution (`UNAUTHENTICATED`) when more than one `User` entity carries the signed-in
  user's e-mail.
- **A registered patcher**: `gitops.patcher` names a built-in patcher or one added by a backend module (above); an
  unknown id stops the backend at start with the key to fix. Without `gitops.targetRepoUrl`, "Apply via GitOps"
  answers `CONFIG_INVALID`.

### Install from GitHub

The packages are not on npm yet: your application takes them from this repository, pinned to a commit (SUITE.md §2,
[how gcp-core does it](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/master/docs/adr/0004-distribution-as-git-dependency.md)).
Yarn clones the repository, installs it and builds each package, once per commit.

**Inputs**: an application on **Yarn 4** (what `@backstage/create-app` makes) and **Node `^24.15.0 || ^26.13.0`**;
`git`, and access to `github.com` from the machines that install; `<sha>`, the full commit of this repository you
install: the one of [README › Install](README.md#install), or the one of the pull request you were asked to try.

**Before you install**, in the adopter's application:

- **Backstage release.** `npx @backstage/create-app@0.9.5` (Backstage 1.58) makes an application that builds as it is.
  On Backstage 1.57, new (`create-app@0.9.4`) or existing, add one line to the root `resolutions`:

  ```json
      "@backstage/cli": "0.37.0",
  ```

  Without it, `yarn build:all` or `yarn start` can stop, with or without this plugin, with `TypeError: Cannot read
  properties of undefined (reading 'join')` at `cmd.path.join` in `CliInitializer`: the application resolved
  `@backstage/cli-module-*` releases that the 0.36 CLI cannot load. Remove the line when you move to 1.58.
- **`git`** is needed wherever `yarn install` runs, the image build included: in `packages/backend/Dockerfile` of a new
  application, add `git ca-certificates` to the `apt-get install` line, else the image build stops (`spawn git ENOENT`).
- **First install.** Yarn builds each package from its repository and prints nothing meanwhile: allow several minutes.
- **PostgreSQL** as the database (a new 1.57 application comes with SQLite, which the plugin does not support; a new
  1.58 one with `embedded-postgres`). In `app-config.yaml`, for your own server:

  ```yaml
  backend:
    database:
      client: pg
      connection:
        host: ${POSTGRES_HOST}
        port: ${POSTGRES_PORT}
        user: ${POSTGRES_USER}
        password: ${POSTGRES_PASSWORD}
  ```

1. In the **root** `package.json`, add these lines to `resolutions` (keep yours). The packages refer to each other by
   version numbers that no registry has; without these lines `yarn install` fails on the first missing one. The
   gcp-core commit must be the one of the root `package.json` of this repository at `<sha>`. With several plugins of
   the suite whose commits pin different gcp-core commits, use the newest of those gcp-core commits on every gcp-core
   line:

This page describes `master`; the commit the README recommends is older and does not have the Administration view yet,
and its gcp-core is `dd90eec`, not the `a09edd3` below.

```json
  "resolutions": {
    "@gcp-backstage/backstage-plugin-gcp-core-common": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-common&commit=a09edd3227109f207fcc7e72d24ff2f1cf2a8817",
    "@gcp-backstage/backstage-plugin-gcp-core-node": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-node&commit=a09edd3227109f207fcc7e72d24ff2f1cf2a8817",
    "@gcp-backstage/backstage-plugin-gcp-core-react": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-react&commit=a09edd3227109f207fcc7e72d24ff2f1cf2a8817",
    "@gcp-backstage/backstage-plugin-gcp-core-backend": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-backend&commit=a09edd3227109f207fcc7e72d24ff2f1cf2a8817",
    "@gcp-backstage/backstage-plugin-gcp-api-allowlist": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist.git#workspace=@gcp-backstage/backstage-plugin-gcp-api-allowlist&commit=<sha>",
    "@gcp-backstage/backstage-plugin-gcp-api-allowlist-backend": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist.git#workspace=@gcp-backstage/backstage-plugin-gcp-api-allowlist-backend&commit=<sha>",
    "@gcp-backstage/backstage-plugin-gcp-api-allowlist-common": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist.git#workspace=@gcp-backstage/backstage-plugin-gcp-api-allowlist-common&commit=<sha>",
    "@gcp-backstage/backstage-plugin-gcp-api-allowlist-node": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist.git#workspace=@gcp-backstage/backstage-plugin-gcp-api-allowlist-node&commit=<sha>"
  }
```

2. In `packages/backend/package.json`, add to `dependencies`:

```json
    "@gcp-backstage/backstage-plugin-gcp-core-backend": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-backend&commit=a09edd3227109f207fcc7e72d24ff2f1cf2a8817",
    "@gcp-backstage/backstage-plugin-gcp-api-allowlist-backend": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist.git#workspace=@gcp-backstage/backstage-plugin-gcp-api-allowlist-backend&commit=<sha>"
```

3. In `packages/app/package.json`, add to `dependencies`:

```json
    "@gcp-backstage/backstage-plugin-gcp-api-allowlist": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist.git#workspace=@gcp-backstage/backstage-plugin-gcp-api-allowlist&commit=<sha>"
```

4. Wire the backend, in `packages/backend/src/index.ts` (a dependency alone loads nothing there):

   ```ts
   backend.add(import('@gcp-backstage/backstage-plugin-gcp-core-backend'));
   backend.add(import('@gcp-backstage/backstage-plugin-gcp-api-allowlist-backend'));
   // gcp-core-backend: once, also when another plugin of the suite already asked for it
   ```

   The frontend needs no code when `app.packages` is `all`, else see
   [`templates/frontend-wiring.tsx`](templates/frontend-wiring.tsx).
5. From the root: `yarn install`, then `yarn tsc`, `yarn build:all` and `yarn start`. Commit the `package.json` files
   and `yarn.lock`; a CI that runs `yarn install --immutable` then installs the same commit.

**To go back to an older commit**: a version older than the database does not start (`The migration directory is
corrupt`). Stop every replica, back the database up, then, in the database of this plugin (by default Backstage's
`backstage_plugin_gcp-api-allowlist`), run the block of each migration the older version does not have, newest first.
The history then loses what that column held. Run them with
`psql -v ON_ERROR_STOP=1`: each block is one transaction, so if a statement is refused (the role must own the table),
nothing of the block is done. Fix the cause and run it again, or restore the backup you just took.

```sql
-- 20261230_004_change_request_applied_real
BEGIN;
ALTER TABLE api_change_requests DROP COLUMN applied_from_real_state;
DELETE FROM api_allowlist_knex_migrations WHERE name = '20261230_004_change_request_applied_real';
COMMIT;
```

```sql
-- 20261224_003_change_request_auto_merge (auto-merge, #34)
BEGIN;
ALTER TABLE api_change_requests DROP COLUMN auto_merge;
DELETE FROM api_allowlist_knex_migrations WHERE name = '20261224_003_change_request_auto_merge';
COMMIT;
```

```sql
-- 20261207_002_change_request_mr_id
BEGIN;
ALTER TABLE api_change_requests DROP COLUMN mr_id;
DELETE FROM api_allowlist_knex_migrations WHERE name = '20261207_002_change_request_mr_id';
COMMIT;
```

**To move to a newer commit**: replace `<sha>` in every line above, copy the gcp-core lines of this repository's root
`package.json` at the new commit (and give `gcp-core-backend` the same one), run `yarn install`; database migrations run when the backend starts.
Read _To do when you upgrade_ in [CHANGELOG.md](CHANGELOG.md) for every date you pass.

| What you see | What to do |
| --- | --- |
| `yarn install`: a `@gcp-backstage/…` package is not found on the registry (`404`) | A line of step 1 is missing: add the one for the package the message names |
| `yarn install`: `Packing … failed`, and in the log file Yarn names, `Node … does not satisfy …` | Install and build with a Node of the range above |
| `yarn install`: `Packing … failed`, and in that log, `prepack-git: the build of … failed` | The errors are above that line; check the commit you pinned passed CI |

**To try it without cloud access**: configure PostgreSQL (above), copy `schemas/examples/valid/catalog.spec-example.yaml` of this repository to
`examples/apis/allowlist.yaml` in your application, and configure:

```yaml
gcpApiAllowlist:
  shadowMode: true
  simulated: true
  catalog:
    source: local
    filePath: ../../examples/apis/allowlist.yaml # relative to packages/backend
# Everybody reads the simulated projects: your address here may also change them (and nothing is sent).
gcpCore:
  accessResolver:
    simulated:
      adminPrincipals: [<your-e-mail>]
```

The page is at `/gcp-api-allowlist` and lists simulated projects once the signed-in user's `User` entity has
`spec.profile.email`; with guest sign-in, also set `auth.providers.guest.userEntityRef` to that entity (the guest of a
new application is `user:default/guest` in `examples/org.yaml`, with no e-mail). The health route says `degraded`
(`catalog: missing`) until the first catalog sync (Phase 6). No Git repository is needed: a change is recorded as a
dry run against an IaC file made up from the simulated services, and the page says that nothing was tested.

**Outputs**: `yarn.lock` pins the commit. **Stop and ask the operator if**: the build machines cannot reach
`github.com`, or company policy forbids dependencies built at install time.

## The navigation entry: rename, move, hide

An app that discovers plugins (new frontend system) lists the page as **API allowlist** as soon as you upgrade, for
every user (the page itself shows only what their permissions allow).

```yaml
# app-config.yaml: rename it, or serve the page at another path
app:
  extensions:
    - page:gcp-api-allowlist:
        config:
          title: Cloud APIs
          path: /cloud-apis
```

To place it elsewhere in the sidebar or hide the entry while keeping the page, take it in your app's navigation
(`packages/app/src/modules/nav/Sidebar.tsx` in a new application): `nav.take('page:gcp-api-allowlist')` where you want
it shown, or alone, without rendering it, to hide it. `- page:gcp-api-allowlist: false` under `app.extensions` removes
the page itself.

With `gcpApiAllowlist.simulated: true`, or gcp-core's `clients.mode: simulated` (its default), the states of the APIs
and the drift are **invented**, whatever the projects: the page, the API (`sampleData: true`) and the start log say so.

**While the states are invented, nothing is sent, even with shadow mode off**: every change and every approval is a dry
run, and the page, the response (`dryRunReason: "simulated-states"`), the audit log and the start log say why. If your
merge requests stopped after an upgrade, `gcpCore.clients.mode` is unset or `simulated`: set
`gcpCore.clients.mode: google` (the backend then reads the real states: give its identity the read access of
`docs/iam-permissions.md`), restart, and check that the page no longer says "Sample data".

Invented states decide nothing that is kept: a merged request stays `MERGED` until real states show it. A request
stored `APPLIED` by an earlier version may have been judged on invented ones: once the states are real, each is judged
again the first time its history is read, and one the project does not show goes back to `MERGED` (audited, `from:
APPLIED`), unless a later request that was merged (`MERGED` or `APPLIED`) asked the opposite for every API that
differs. So does one that somebody has since undone by hand.

"Later" is the order in which the requests were **made**, not merged: a request made earlier and merged later does not
explain anything, and the older one then shows as `MERGED`. The administration queue judges the same way, for the
requests it shows only: a few projects at a time, up to 5 seconds for the page. A project that refuses or is not found
(403, 404, 409) is skipped, and the queue does not ask it again for an hour (on each replica, until a restart); a general
failure (time limit, network, 429, 5xx, sign-in) ends the asking. What it could not check is marked "Applied, not checked on the project" (`unchecked` in the response);
the project's own history judges it when somebody reads it.
## Administration: exception requests

A developer asks for a `restricted` API from their project; a holder of `gcp.apiallowlist.admin.manage` decides, from
the **Administration** view of the same page (`?view=admin`). Nobody else sees the view, and the administrator needs no
access to the project in gcp-core. Give the permission to the administrators only, in your permission policy.

- **Approve**, choosing "no expiry" or a last day (a day left unfinished is never read as "no expiry"; over the API,
  `expiresAt` is required, `null` for none): the plugin opens the merge request that enables the API (titled "approved
  exception", naming the approver and the expiry, never merged by itself), records the exception and the ITSM event
  (`itsm.recordExceptionDecisions`). **The expiry disables nothing**: after it, the API shows as drift if it is still
  enabled.
- In **shadow mode** (the plugin's or gcp-core's) or with **sample data**, an approval is recorded as a dry run: no
  merge request, ticket or message, and **no exception becomes active**. It does not come back when you turn writes on:
  the requester asks again.
- If an approval fails after the merge request was opened, approve again: the same merge request is kept. If its
  address could not be saved, the approval is refused (`merge-request-exists`, with the branch): merge or close the
  request of that branch (`<branchPrefix>/<project>/exception-<request id>`), delete the branch, and approve again.
- Such a request is **not rejected while its merge request can still be merged** (proposed, `docs/DECISIONS.md`
  `exceptions.reject-open-merge-request`): close the merge request first; once merged, approve to record it. With its
  address lost, or when it cannot be read (deleted, or the forge unreachable), the administrator confirms that none of
  the branch is open or merged. The plugin closes nothing itself.
- **Reject** needs a reason, which the requester reads in the history of the project.
- The requester is told through gcp-core's notification provider (`gcpCore.notifications`); nothing is sent in shadow
  mode.
- A holder of the permission **may decide their own request**. It is never automatic: it waits for the same explicit
  decision, the dialog says that it is their own, the audit log records `ownRequest: true` (CSV column "Own request"),
  and the decided requests and the project history say "Approved by its requester". If a second person has to approve
  in your organisation, do not give both rights to the same people.

The **Audit log** section of the same view lists the journal, newest first and paged by the server: who did what to
which project, the APIs, the outcome, the reason, the merge request and the ticket of the change it names. It filters
by project, person and action (matched whole) and by day (UTC). **Export CSV** gives every matching line, safe to open
in a spreadsheet, and is itself recorded (`gcp-api-allowlist.audit.export`). The filters travel in the request body, never in the URL, so that no address reaches
an access log: keep request bodies out of the logs of a proxy in front of Backstage. The journal is append-only and holds
addresses and reasons: keep the permission to those who may read them.

The **Catalog** section of the same view says which catalog is active (name, commit, since when), when its source was
last read and with what result, the number of APIs per tier and what is wrong with a refused catalog. **Sync now** reads
the source at once, without waiting for the schedule.

## Phase 6. Verify

1. `GET /api/gcp-api-allowlist/v1/health` answers `"status": "ok"`, with `shadowMode`, the `modes` in use and one code
   per check. `degraded` names the cause in `checks`: `database: unreachable` (at start; fix it and restart the
   backend), `catalog: missing` (no catalog synced yet) or `stale` (the last sync was invalid or failed, the last
   known good one is served), `resolver: failing` (the last gcp-core project access call failed).
2. An admin runs `POST /api/gcp-api-allowlist/v1/super/catalog/sync` (or waits for `catalog.syncScheduleCron`); then
   `GET /api/gcp-api-allowlist/v1/catalog` shows the entries, the version (the commit SHA that last changed the catalog
   file for `source: git`, a content digest `sha256:…` for `source: local`) and the last attempt, with no validation issue.
3. Open `/gcp-api-allowlist` as a user with `configure` on a test project: the project appears with its environment,
   enabled API count and drift warning; selecting it puts `?project=<project-id>` in the URL and shows the
   switchboard by category. A user with `read` only sees disabled switches with the reason.
4. In shadow mode, stage a toggle on a test project and apply: the audit log shows `shadow_skip` with the exact diff
   that would have been committed. Review the diff with the IaC owner.
5. Only then set `shadowMode: false` (an operator decision) and repeat with one real request. Have
   `gcpCore.clients.mode: google`: with its default, `simulated`, nothing is sent whatever the shadow switches. Set
   `gcpCore.shadowMode: false` at the same time: it is `true` by default, even without a `gcpCore` block, and the plugin
   stays in shadow mode while either switch is on. **Upgrade note** (gcp-core 0.2.0): gcp-core's switch now also covers
   the writes of its Google clients. This plugin only reads through them, so its behaviour does not change; another
   plugin or module of the same backend that writes through them needs `gcpCore.shadowMode: false` to go live (see
   gcp-core's `HOW_TO_INTEGRATE.md`). The backend refuses to
   start with shadow mode off while a writer is simulated (`gcpApiAllowlist.simulated`, a simulated gcp-core GitOps
   provider, or a simulated gcp-core ITSM when changes are recorded): configure the real providers first.

## Auto-merge (optional)

Off by default. When on, a change request that only adds `allowed` APIs is set to merge by itself once the Git
provider's own rules are met: **it may then be merged and applied without anybody reading it**.

The request is opened on the file the plugin read and decided on: gcp-core is given its version, and writes nothing if
the file moved since (the user sends again). A GitOps provider of your own must give that `version` and honour
`expectedVersions` and declare it (`honoursExpectedVersions: true`; else gcp-core never asks it to merge, so nothing
is announced, the description of the request says nothing of it and the backend warns at start), and answer a branch that already exists with `CONFLICT` and
`details.reason: 'branch_exists'` (the only answer on which the plugin tries another branch name); a file without a
version is never merged by itself. Once the request is open, the Git provider merges it with what was merged since:
see gcp-core's `HOW_TO_INTEGRATE.md` (What a later merge does) for what each provider then tests.

### Second protection: a job that refuses a removal

Recommended in every case. The job compares one request with where it branched off. It does not replace testing the
merged result: when requests can be merged close together, use merged results pipelines or merge trains (GitLab), or
up-to-date branches (GitHub).

Stop and ask the owner of the IaC repository to add it, and check that it fails on a request that removes an API.

1. Copy [`templates/ci/refuse-api-removal.sh`](templates/ci/refuse-api-removal.sh) to `ci/` of the IaC repository.
2. **GitLab**: include
   [`templates/ci/gitlab/refuse-api-removal.gitlab-ci.yml`](templates/ci/gitlab/refuse-api-removal.gitlab-ci.yml) and
   turn on **Pipelines must succeed**. **GitHub**: copy
   [`templates/ci/github/refuse-api-removal.yml`](templates/ci/github/refuse-api-removal.yml) to
   `.github/workflows/` and make the check `refuse-api-removal` required in the target branch's ruleset.
3. If `gitops.branchPrefix` is not `backstage/api-allowlist`, change it in the job.
4. **GitLab, not verified on a real instance**: the job runs in a merge request pipeline. It must be the same pipeline
   as the one that runs your plan: with a plan that runs in branch pipelines only, GitLab may wait for that one and not
   for this job. On a test request, check that both jobs are listed in one pipeline, and that a failing
   `refuse-api-removal` blocks the merge, also once auto-merge is set.

The job fails when a file of a request of the plugin loses, changes or reorders a line it had where the request
branched off, or gains a line that is not a list item (one quoted service name; `- name` in a `.yaml` or `.yml` file).
The comma added to the former last item of a list is not a change. So it also stops the requests that disable an API,
and those that rewrite a line (a list written on one line, an empty list): a person reads such a request, adds the
label `api-removal-approved` and runs the pipeline again (GitLab: a new pipeline, a retried job keeps the old labels).

**Who may set that label passes the job**, and so does whoever can push a change of the script or of the job to the
request. Check on your provider who that is, and keep it to the people who review the IaC repository; the identity of
gcp-core's GitOps provider must not be one that sets it. The job does not check which APIs are added, and does not run
on other branches.

### Switch it on

Three settings, all needed. Stop and ask the operator for each.

```yaml
gcpCore:
  gitops:
    autoMerge:
      environments: [<env-name>]   # the project environments where a plugin may ask; empty (default): nowhere
gcpApiAllowlist:
  gitops:
    autoMergeAllowedTier: true
```

and, in the Git provider, the right for gcp-core's identity to merge into the target branch (GitLab: **Allowed to
merge** on the protected branch; GitHub: write access). That identity can then merge any request of that repository
that the provider's rules let through: those rules are what holds it. It never approves.

### What else the Git provider needs

- **GitLab** (17.11 or later): **Pipelines must succeed**, and merge request pipelines (without a pipeline
  nothing is ever merged automatically). With no required approval, nobody has to read the request. Keep approval
  rules or code owners on every path that must be reviewed. Do not list an environment whose project uses merge trains
  on a version before 19.1.
- **GitHub**: **Allow auto-merge**, and a ruleset on the target branch that requires at least one approval and
  dismisses stale approvals: a request there still waits for that approval.
- **Recommended on both**: the job above, and a job that checks each added API against the catalog. It holds on the provider what the
  plugin can only check when it sends.

gcp-core's `HOW_TO_INTEGRATE.md` (GitOps auto-merge) gives the provider details.

### What is asked, and when

When the review of a batch is opened, the server says whether the change may merge by itself, from the state of that
moment (`POST /api/gcp-api-allowlist/v1/projects/<project-id>/changes/preview`, which writes nothing). It decides
again when the request is sent, and asks only when the review announced it (`autoMerge: true` in the request; an API
client that does not send it never gets auto-merge) and all of this holds. Before announcing, the server also asks
gcp-core's read-only preview: no merge is announced for a change the Git provider would refuse, and the answer says why
(`repositoryCheck`). Any doubt leaves the request open for a person:

- every API of the batch is an addition of an `allowed` API, and so is every dependency it brings that is not already
  enabled; no removal, nothing `restricted`, `forbidden`, `locked` or uncatalogued;
- the catalog, read again from its source at that moment, still says so (the active one too);
- the project has an environment, listed in `gcpCore.gitops.autoMerge.environments`; the environment sent is the one
  gcp-core knows for the project;
- the patcher is a built-in one, and the file is the project's own: the project has its own `projectFiles` entry, or
  an element of `filePathTemplate` holds `{projectId}` and no `{environment}` (`projects/{projectId}/apis.tfvars` or
  `tfvars/{projectId}.tfvars`, not `tfvars/{environment}-{projectId}.tfvars`, which two projects can share), with no
  `.` or `..` element;
- the file change is one new line per API and nothing else. A list on one line, an unsorted list, an empty list or a
  variable that is not there yet is rewritten by the patcher: such a request waits for a review;
- no other change request of this project is open on the provider;
- the patcher accepts the file: what it refuses (a service listed twice with a comment on both lines, for instance)
  stays refused, and nothing is sent;
- the GitOps provider says it honours `expectedVersions` (the built-in ones do);
- shadow mode is off (in shadow mode nothing is asked).

The environment check is this plugin's word: gcp-core does not compare it with the files. With or without auto-merge,
if the file changes between the plugin's reading and the opening, nothing is opened and the user is told to send it
again (`file-changed`). A provider that gives no version of the file is never asked to merge.

The page says before sending whether the change may merge by itself, and afterwards what happened: set to merge,
already set or already merged by somebody else, not confirmed (check the request), could not be set, not allowed for
the environment. The history keeps it, and the audit log keeps `gcp-api-allowlist.change.auto_merge` (who asked, the
outcome, why not asked). Neither says who pressed merge, nor whether somebody cancelled it since: the merge request
does.

### What the reviewer no longer sees

For such a request: the file diff, the pipeline's plan and the requester's reason may never be read before the apply.
An apply applies the whole file: anything else waiting in it (a change merged but not applied, drift between the file
and the project) is applied with it.

### Cases

- **A change request already open for the project**: the next one is not asked to merge by itself, whoever sends it.
  Two users sending at once: one is answered `busy` and sends again; the same batch twice is refused.
- **A tier lowered between the opening and the merge**: nothing cancels the request. The provider still merges it.
  To stop it, cancel auto-merge or close the request on the provider; a pipeline job that reads the catalog (above)
  stops it by itself.
- **A change merged while the request is being prepared**: nothing is opened (`file-changed`).
- **A change merged after the request is opened** (by a request this plugin did not open, say): the provider merges both
  or reports a conflict, which stops the merge. Two clean changes can still be wrong together: test the merged result.
- **The Git provider fails and leaves a branch** (`branch-left`): nothing is tried again. The message gives the
  `gitops.branchPrefix` and the project, not the branch name (the error filter of gcp-core would replace it): on the
  provider, look at the branches `<prefix>/<project id>/…`, and at their change requests if there are any (the plugin
  keeps no link to them), before sending again. Sending again first may open a second request for the same APIs.
- **A request whose record could not be saved** (`not-recorded`) may still merge; the plugin does not know it is open.

### Try it, and switch it off

On a test repository and a test project whose environment is the only one listed: with both shadow modes off, add one
`allowed` API and check the request, its pipeline, the merge and the history. Then add an API that brings a
non-`allowed` dependency, or remove one, and check that the request stays open (the removal also fails the job).

To switch it off, set `gcpApiAllowlist.gitops.autoMergeAllowedTier: false` (or empty
`gcpCore.gitops.autoMerge.environments`) and take the merge right back. Requests already set to merge stay set:
cancel auto-merge on the provider.

## Phase 7. Report upstream

**Upstream first** (SUITE.md §7): every problem, missing hook or hard-coded value found while integrating is reported
in this repository (Fork change, bug or feature form) **before** any local patch, without any organisation-specific
detail. A local patch without an upstream issue is a defect of the integration. See [AGENTS.md](AGENTS.md) ›
Working in a fork.
