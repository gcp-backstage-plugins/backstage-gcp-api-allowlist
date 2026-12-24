# IAM permissions

Every Google Cloud permission the plugin needs, why, and on which resource (public contract, SUITE.md §6). The plugin
is **read-only** on Google Cloud (ADR 0002): it never enables or disables a service; changes go through merge or pull
requests to your IaC repository, applied by your own pipeline with its own identity.

| Permission | Why | Resource | Granted by |
|---|---|---|---|
| `serviceusage.services.list` | List the services enabled on a project: `services.list` with `filter=state:ENABLED` ([reference](https://docs.cloud.google.com/service-usage/docs/reference/rest/v1/services/list)) | Each project in scope (inherited from a folder or the organization) | `roles/serviceusage.serviceUsageViewer` ([roles](https://docs.cloud.google.com/iam/docs/roles-permissions/serviceusage)), or the custom role of `templates/terraform/main.tf` |

`roles/serviceusage.serviceUsageViewer` also contains `serviceusage.services.get`, `serviceusage.operations.get`,
`serviceusage.quotas.get` and other read permissions; none of them enables, disables or changes a service. Choose
the custom role (`use_custom_role = true`) for the single permission.

The project access check (who may see or toggle which project) is done by gcp-core's project access resolver, with
the permissions its own `docs/iam-permissions.md` lists; this plugin adds none.

Outside Google Cloud, the plugin acts through gcp-core with the credentials you configure there:

| System | Access | Why |
|---|---|---|
| Git provider (GitLab or GitHub), catalog repository | Read | Sync the catalog file |
| Git provider, IaC repository | Create branches, commits and merge or pull requests; read pipeline status. **Not** merge into or approve on the target branch | Propose each change; every request keeps its human review |
| Git provider, IaC repository, **only with auto-merge on** (off by default, [HOW_TO_INTEGRATE.md](../HOW_TO_INTEGRATE.md#auto-merge-optional)) | Also merge into the target branch (never approve) | Set a request that only adds `allowed` APIs to merge by itself once the provider's rules are met |
| ITSM (Jira Data Center or Cloud, issues, webhook) | Create and update tickets | Record who, when, project, APIs, MR/PR link |
