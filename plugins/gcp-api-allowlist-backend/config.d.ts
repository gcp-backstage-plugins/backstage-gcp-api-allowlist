export interface Config {
  /**
   * Configuration of the GCP API allowlist plugin (spec §6.3, operator decision D6: "allowlist" everywhere). The only
   * configuration root of the plugin. There is no Google credential key: the backend uses the runtime identity
   * (Application Default Credentials or Workload Identity Federation, through gcp-core, ADR 0002). Other secrets
   * (Git and ITSM tokens) are configured in gcp-core, read from environment variables.
   *
   * Without this section the plugin starts, logs one warning and serves only `GET /v1/health`.
   */
  gcpApiAllowlist?: {
    /**
     * Shadow mode (SUITE §5): every external write (MR/PR, ITSM ticket) is logged and audited as `shadow_skip`
     * instead of being sent. `true` in the example configuration; set `false` only once the dry run looks right.
     * @default true
     */
    shadowMode?: boolean;

    /**
     * Serve deterministic simulated data (Service Usage, GitOps, ITSM) instead of calling any external system.
     * @default false
     */
    simulated?: boolean;

    /**
     * Path where the app mounts the plugin's page (the `<Route path>` of the legacy frontend system, or the page
     * extension's path in the new one). Merge request descriptions link `<app.baseUrl><pagePath>?project=<id>`:
     * set it when the page is not at the default path, or the link is dead. One or more `/segment`, no query, no
     * fragment, no trailing slash.
     * @default "/gcp-api-allowlist"
     */
    pagePath?: string;

    /** The GitOps allowlist catalog: a YAML file validated against schemas/api-allowlist-catalog.schema.json. */
    catalog?: {
      /**
       * Where the catalog is read from.
       * @default "git"
       */
      source?: 'git' | 'local';
      /** HTTPS URL of the Git repository holding the catalog (source `git`). */
      url?: string;
      /**
       * Branch of the catalog repository.
       * @default "main"
       */
      branch?: string;
      /** Path of the catalog file in the repository, or on disk for source `local`. */
      filePath?: string;
      /**
       * Cron expression of the periodic catalog sync.
       * @default "*\/30 * * * *"
       */
      syncScheduleCron?: string;
    };

    /** Where and how the plugin proposes changes to the adopter's IaC repository. */
    gitops?: {
      /** HTTPS URL of the IaC repository that receives the merge or pull requests. */
      targetRepoUrl?: string;
      /**
       * Base branch of the merge or pull requests.
       * @default "main"
       */
      targetBranch?: string;
      /**
       * Built-in patcher id (`tfvars-list`, `yaml-list`, `json-list`) or the id of a custom patcher registered through
       * the `gcpApiGitOpsPatcherExtensionPoint`.
       * @default "tfvars-list"
       */
      patcher?: string;
      /**
       * Path of the project's IaC file; `{projectId}` and `{environment}` are replaced.
       * @default "projects/{environment}/{projectId}/apis.auto.tfvars"
       */
      filePathTemplate?: string;
      /**
       * Path of the IaC file of the projects whose file name differs from what `filePathTemplate` gives, by project
       * id; `{projectId}` and `{environment}` are replaced as in the template. An entry wins over the template and
       * over the path of a custom patcher. Each path is relative, without `.`, `..` or empty segment, two entries
       * cannot name one file, and there is no other placeholder: the backend refuses to start otherwise. A key that no
       * project id can be is logged as a warning at start. A change to a project whose file is mapped to another
       * project is refused (`iac-file-shared`).
       */
      projectFiles?: { [projectId: string]: string };
      /**
       * Name of the list: the Terraform variable (`tfvars-list`), the dotted key path (`yaml-list`) or the dotted
       * JSON path (`json-list`). With `tfvars-list` a dotted path (`project.services`) names a list inside an object;
       * a path that is missing or there twice fails the change, and no block is appended.
       * @default "activate_apis"
       */
      variableName?: string;
      /**
       * Ask the Git provider to merge a request that only adds `allowed` APIs, once the provider's own checks pass,
       * possibly without any review (HOW_TO_INTEGRATE.md, Auto-merge). Also needs the project's environment in
       * `gcpCore.gitops.autoMerge.environments`, a built-in patcher and a file of the project's own (a `projectFiles`
       * entry, or `{projectId}` as a whole element of `filePathTemplate`). Not in production yet: see the playbook.
       * @default false
       */
      autoMergeAllowedTier?: boolean;
      /**
       * Prefix of the branches the plugin creates, at most 100 characters: the branch is
       * `<prefix>/<project id>/<hash>` and stays under the 200 characters gcp-core's GitOps provider accepts.
       * @default "backstage/api-allowlist"
       */
      branchPrefix?: string;
    };

    /** ITSM records, through the gcp-core ITSM hook. */
    itsm?: {
      /**
       * Record each self-service change (who, when, project, APIs, MR/PR link).
       * @default true
       */
      recordSelfServiceChanges?: boolean;
      /**
       * Record each exception decision.
       * @default true
       */
      recordExceptionDecisions?: boolean;
    };

    /** Scheduled drift scan of the enabled APIs against the catalog. */
    driftScan?: {
      /**
       * @default true
       */
      enabled?: boolean;
      /**
       * Cron expression of the scan.
       * @default "0 4 * * *"
       */
      scheduleCron?: string;
      /** Services never reported as drift (exact service names, such as `example.googleapis.com`). */
      ignoreServices?: string[];
    };
  };
}
