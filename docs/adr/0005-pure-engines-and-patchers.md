# 0005 — Pure engines and deterministic GitOps patchers

**Status:** Accepted — 2026-12-06 (operator, spec §4–§5)

## Context

The decisions that matter (is this API allowed here, is this project compliant, what exactly changes in the IaC
file) must be testable without GCP, Git or a database, and identical on every run: a merge request generated twice
for the same input must be byte for byte the same (spec §5.1, "deterministic updated file content").

## Decision

Pure functions in `-common` (no I/O, no clock unless passed, no Backstage import):

- `parseCatalog` / `loadCatalog`: YAML text → validated catalog or issues; `loadCatalog` keeps the last known good
  catalog when the new text is invalid and returns the issues for the admin alert (spec §4.1).
- `mergeProjectApis`: live enabled services × catalog × active exceptions × pending changes → one row per service
  with tier, state (`ENABLED`, `DISABLED`, `PENDING_ENABLE`, `PENDING_DISABLE`), the switch the UI may offer and the
  drift kind if any.
- `classifyDrift`: enabled services × catalog × exceptions × ignore list → `FORBIDDEN_ENABLED` (critical),
  `UNAPPROVED_RESTRICTED` (warning), `LOCKED_DISABLED` (warning, a `locked` API not enabled where it applies, #29),
  `UNCATALOGED_ENABLED` (info).
- `diffToggleBatch`: staged toggles × current state × catalog → the batch (`+n / -m`), refusals per rule (tier,
  environment, already in that state) and dependency / impact warnings.

Patchers in `-node`, behind the `GcpApiGitOpsPatcher` contract of spec §5.1 and its extension point:

- Every patcher is surgical: only the list's text changes, the rest of the file is kept byte for byte; a disable on
  a list the file does not have changes nothing.
- `tfvars-list`: rewrites one list variable of a `.tfvars` file (an HCL identifier); heredocs are opaque; the list
  is written sorted, de-duplicated, one item per line. The file is read strictly: the change is refused when it
  cannot be read safely, and comments are never merged (#75). A dotted name is a list inside an object (#60): the
  change is refused when the path is missing or ambiguous, nothing is appended, and a change that leaves the set as it
  is leaves the file as it is.
- `yaml-list`: rewrites a sequence at a dotted key path (source ranges from the `yaml` library); kept items keep
  their line, comment lines move with their item.
- `json-list`: rewrites an array at a dotted path, one item per line, indented like the file.
- Each patcher is tested with golden files (input, change, expected output) and an idempotence test.

## Consequences

- The backend composes engines with gcp-core services; its own tests cover wiring, permissions and persistence.
- The spec names the JSON patcher's path a "JSONPath"; only a dotted path of object keys is supported, which is
  the subset the spec's examples need. A full JSONPath is an upstream request if an adopter needs it. Confirmed by
  the operator on 2026-12-06 (#31, `docs/DECISIONS.md` row `patcher.json-path`).
