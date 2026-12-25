# 0006 — Auto-merge of changes that only add `allowed` APIs, through gcp-core

**Status:** Accepted (operator decision `gitops.auto-merge`, docs/DECISIONS.md). The proposal of 2026-12-06 (read the
key, never apply it) held until gcp-core got the option (gcp-backstage-plugins/backstage-gcp-core#89).

## Context

Spec §6.3 defines `gcpApiAllowlist.gitops.autoMergeAllowedTier` (default `false`). ADR 0002 sends every write through
the gcp-core GitOps provider inside `shadowWrite()`. `openChangeRequest` now takes `autoMerge` and `environment`,
behind the operator's list `gcpCore.gitops.autoMerge.environments`, and answers what the forge did.

## Decision

- The plugin asks only when, at the moment of sending, everything it can check says the change only adds `allowed`
  APIs: the batch and its dependencies against the active catalog and the source read again, one added line per API in
  the project's own file of a built-in patcher, a listed environment, no other request of the project open on the
  forge. Any doubt: not asked.
- What the review announces is computed by the server, by the same checks (`changes/preview`); the plugin asks only
  when the sender says it was told that the change may merge.
- Every request is opened with the version of the file that was read (gcp-core `expectedVersions`,
  gcp-backstage-plugins/backstage-gcp-core#113): a file that moved opens nothing, and a file without a version is not
  asked to merge.
- The answer is kept with the request (`auto_merge`), a missing or unknown one as `not_confirmed`.

## Consequences

- A change can be applied with nobody reading it; the forge's rules are what holds it (HOW_TO_INTEGRATE.md, Auto-merge).
- A tier lowered after the opening does not cancel the request.
- After the opening the forge merges with what was merged since; whether the merged result is tested is its setting.
  A pipeline job that refuses a removal is a second protection (HOW_TO_INTEGRATE.md, Auto-merge).
- Alternative rejected: call the GitLab or GitHub API from this plugin (a second write path, outside `shadowWrite()`).
