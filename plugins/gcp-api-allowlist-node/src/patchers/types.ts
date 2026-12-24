/**
 * Input of a GitOps patch: the current content of the project's IaC file and the APIs to add and remove
 * (spec §5.1).
 *
 * @public
 */
export interface ApiChangePatchInput {
  projectId: string;
  environment?: string;
  currentFileContent: string;
  apisToEnable: string[];
  apisToDisable: string[];
  actorEmail: string;
}

/**
 * Changes the project's IaC file in the adopter's GitOps repository (spec §5.1). `applyPatch` is pure and
 * deterministic: the same input gives the same output, byte for byte. It throws a `PatchError` instead of writing
 * anything doubtful.
 *
 * An entry of `gcpApiAllowlist.gitops.projectFiles` wins over `resolveTargetFilePath`: the backend calls it only for a
 * project without an entry.
 *
 * @public
 */
export interface GcpApiGitOpsPatcher {
  readonly id: string;
  resolveTargetFilePath(projectId: string, environment?: string): string;
  applyPatch(input: ApiChangePatchInput): string;
}

/**
 * Options of the built-in patchers, from `gcpApiAllowlist.gitops`.
 *
 * @public
 */
export interface BuiltInPatcherOptions {
  /** `filePathTemplate`, with `{projectId}` and `{environment}`. */
  filePathTemplate: string;
  /** `variableName`: the list's name, or its dotted path (inside an object for `tfvars-list`). */
  variableName: string;
}
