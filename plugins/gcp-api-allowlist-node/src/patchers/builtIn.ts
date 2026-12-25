import { PatchError } from './errors';
import { patchJsonList } from './jsonList';
import { fillPathTemplate } from './paths';
import { HCL_IDENTIFIER, patchTfvarsList } from './tfvarsList';
import type { BuiltInPatcherOptions, GcpApiGitOpsPatcher } from './types';
import { patchYamlList } from './yamlList';

/**
 * Ids of the built-in patchers (spec §5.1).
 *
 * @public
 */
export const BUILT_IN_PATCHER_IDS = [
  'tfvars-list',
  'yaml-list',
  'json-list',
] as const;
/** @public */
export type BuiltInPatcherId = (typeof BUILT_IN_PATCHER_IDS)[number];

const PATCH = {
  'tfvars-list': patchTfvarsList,
  'yaml-list': patchYamlList,
  'json-list': patchJsonList,
};

/**
 * Creates a built-in patcher. Throws `PatchError('unknown-patcher')` for another id.
 *
 * @public
 */
export function createBuiltInPatcher(
  id: BuiltInPatcherId,
  options: BuiltInPatcherOptions,
): GcpApiGitOpsPatcher {
  const patch = PATCH[id];
  if (!BUILT_IN_PATCHER_IDS.includes(id) || !patch) {
    throw new PatchError(
      'unknown-patcher',
      `no built-in patcher ${String(id)}`,
    );
  }
  const segments = options.variableName.split('.');
  if (id === 'tfvars-list' && !segments.every(s => HCL_IDENTIFIER.test(s))) {
    throw new PatchError(
      'invalid-path',
      'gitops.variableName must be an HCL identifier, or a dotted path of identifiers, for tfvars-list',
    );
  }
  return {
    id,
    resolveTargetFilePath: (projectId, environment) =>
      fillPathTemplate(options.filePathTemplate, projectId, environment),
    applyPatch: input =>
      patch(
        input.currentFileContent,
        options.variableName,
        input.apisToEnable,
        input.apisToDisable,
      ),
  };
}
