# Changelog

For adopters. There is no release yet: you install a commit of `master` (README › Install), so changes are listed by
the date they reached `master` (UTC). Pending entries are in [changelog.d/](changelog.d/README.md).

## Next

Not at the recommended commit yet; the detail is in [changelog.d/](changelog.d/README.md).

### What to check when you upgrade

- **With `gcpCore.clients.mode` unset or `simulated`, real sending stops**: every change is then a dry run. Set
  `gcpCore.clients.mode: google` (#21).
- **Somebody may approve their own exception request**: whoever holds `gcp.apiallowlist.admin.manage`, and the audit
  log records it. If two people must be involved, do not give one person both sides (#21).
- **An exception asked during the trial stays in the queue**, even for an invented project, and approving it once
  writes are on is real: reject them before you switch writes on (#21).
- **Holders of `gcp.apiallowlist.admin.manage` now read addresses** in the audit log, and can export it (#24).
- **Migrations**: one adds a column, `20261230_004_change_request_applied_real`; to go back, follow
  [Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github) (#21).
- The `gcp-core` lines of your `resolutions` move to `ccdc6f6` with the plugin's (#91).

## 2026-12-25

### Added

- Auto-merge of change requests that only add `allowed` APIs, off by default, with a preview that says beforehand
  whether a change may merge by itself, and CI jobs for the IaC repository that refuse a removal (#80).

### Changed

- A change is opened on the file the plugin read: if it moved meanwhile, nothing is opened and the user sends again
  (#80).
- A `branch-left` error gives the branch prefix and the project; `details` is `{ reason, branchPrefix, projectId }`
  (#82).
- Shared foundation `gcp-core` moved to commit `7f3f283` (#80).
- With a GitOps provider of your own that does not declare `honoursExpectedVersions`, auto-merge is no longer
  announced nor named in the change request; the backend warns at start (#89).
- A refusal of the Git provider says what to look at (a linked file, the token's rights, a repository rule), in the
  answer, the log and the audit. For API clients: a linked file answers `409`, and `details.reason` has new values, such
  as `iac-file-link` and `token-refused` (#89).
- Shared foundation `gcp-core` moved to commit `dd90eec`: its built-in providers never write through a symbolic link
  (#89).

### Fixed

- The removal job no longer refuses a YAML item added before an indented comment (#82).

### To do when you upgrade

- Move the `gcp-core` lines of your `resolutions` with the plugin's, `gcp-core-backend` included (#80).
- A migration adds a column to `api_change_requests`. To go back to an older commit, follow
  [Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github) (#80).
- If you had `gitops.autoMergeAllowedTier: true`, it now takes effect (shadow mode off, a built-in patcher) for the
  environments listed in `gcpCore.gitops.autoMerge.environments`: read [Auto-merge](HOW_TO_INTEGRATE.md#auto-merge-optional) first (#80).
- A GitOps provider of your own gives the file `version`, honours `expectedVersions` and declares it, else nothing is
  merged by itself; it answers an existing branch with `CONFLICT` and `details.reason: 'branch_exists'` (#80).
- Check the Git provider's token before you switch shadow mode off: planning a change needs GitLab `read_api`, or
  GitHub **Contents: read** and **Metadata: read**
  ([Token rights of the Git provider](HOW_TO_INTEGRATE.md#token-rights-of-the-git-provider)) (#89).
- Shadow mode reads the target file, so it tests the right to do that and not the other rights of the token, nor a link,
  nor a rule on commit messages: a dry run stops before the provider plans or writes. Check them by hand: the file is
  not a link, and the rules allow the `Gcp-Core-Request: <id>` line (#89).
- Move the plugins of the suite you installed together: they pin gcp-core `dd90eec`, on every `gcp-core` line (#89). `gcp-core-backend` too.

## 2026-12-24

### Added

- `gitops.projectFiles`: the IaC file of the projects whose file name differs from the template (#68).
- `tfvars-list` edits a list inside an HCL object, with a dotted `gitops.variableName` (#76).
- Install from GitHub, pinned to a commit (#69).

### Changed

- Screens drawn with Backstage UI (#65); aligned columns and plain-word statuses (#77).
- A refused patch of a built-in patcher says why on the page (#79).

### Fixed

- `tfvars-list` with a plain name makes the exact edit or refuses the change (#78).

### To do when you upgrade

- Load `@backstage/ui/css/styles.css` once in `packages/app` ([Wire](HOW_TO_INTEGRATE.md#phase-5-wire)) (#65).
- Some files a plain `gitops.variableName` accepted are now refused: check them against
  [Phase 3](HOW_TO_INTEGRATE.md#phase-3-configure) (#78).
- A `projectFiles` path with a placeholder other than `{projectId}` and `{environment}`, or a literal brace, stops
  the start (#79).
- `gcp-core` moved to `1c2392f`, which brings `ldapts`: a Yarn age gate may need it pre-approved
  ([Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github)) (#65).

## 2026-12-22

### To do when you upgrade

- `gcp-core` 0.2.0: `gcpCore.shadowMode` now also covers the writes of its Google clients. This plugin only reads
  through them and already needed `gcpCore.shadowMode: false` to go live; another plugin of the same backend that
  writes through them needs it too (#59).
- An e-mail carried by more than one catalog `User` entity is now refused (#59).

## 2026-12-11

### Fixed

- A large batch no longer has its ITSM ticket cut in the middle of the API list (#46).
- A user refused because of the format of their catalog e-mail now leaves a line in the backend log (#45).

## 2026-12-09

### Added

- First version of the plugin: catalog contract and schema, switchboard page, batch changes as merge or pull
  requests, exception requests, drift, shadow mode (#35).
