# Architecture decisions (ADR)

One file per decision: `NNNN-short-title.md`, format of the harness template
([`.harness/docs/adr/TEMPLATE.md`](../../.harness/docs/adr/TEMPLATE.md)): Context → Options → Decision →
Consequences. Status: Proposed · Accepted · Superseded by NNNN. A decision that is not in an ADR is not a decision.
An accepted ADR is never rewritten: it is superseded, or amended with a dated note at the end of the file.

Every external fact cites an official source read on the date given in the ADR. What could not be verified is
listed under "Open questions" of the ADR, never stated as a fact. The suite contract
([SUITE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/suite/SUITE.md)) wins over these
ADRs; a deviation from the spec ([docs/spec/](../spec/gcp-api-allowlist-spec.md)) is an ADR plus a `proposed` row in
[docs/DECISIONS.md](../DECISIONS.md).

| ADR | Title | Status |
|---|---|---|
| [0001](0001-architecture-and-package-layout.md) | Architecture and package layout: four packages on gcp-core, New Backend System only | Accepted |
| [0002](0002-gcp-data-access-and-gitops-writes.md) | Data access: Service Usage read-only, every change through a GitOps request behind `shadowWrite()` | Accepted |
| [0003](0003-configuration-as-code-and-genericity.md) | Configuration as code and genericity: nothing company-specific in the repository | Accepted |
| [0004](0004-catalog-contract.md) | The allowlist catalog contract: apiVersion, the `locked` tier, JSON Schema, no alias | Accepted |
| [0005](0005-pure-engines-and-patchers.md) | Pure engines and deterministic GitOps patchers | Accepted |
| [0006](0006-auto-merge-not-yet-supported.md) | Auto-merge of changes that only add `allowed` APIs, through gcp-core | Accepted |
| [0007](0007-merged-change-request-status.md) | A merged request is stored `MERGED`; `APPLIED` means the live state shows the batch | Accepted |

The lot plan that implements these decisions is [`docs/LOTS.md`](../LOTS.md).
