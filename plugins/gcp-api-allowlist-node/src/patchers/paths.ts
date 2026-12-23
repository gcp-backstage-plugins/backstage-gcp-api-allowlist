import { PatchError } from './errors';

// A project id or environment name inserted into a path: no separator, no `..`, nothing outside this set.
const SAFE_SEGMENT = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;

/**
 * Fills `{projectId}` and `{environment}` in a file path template (`gcpApiAllowlist.gitops.filePathTemplate`),
 * refusing any value that could leave the intended folder.
 *
 * @public
 */
export function fillPathTemplate(
  template: string,
  projectId: string,
  environment?: string,
): string {
  const values: Record<string, string | undefined> = { projectId, environment };
  return template.replace(/\{(projectId|environment)\}/g, (_m, key: string) => {
    const value = values[key];
    if (value === undefined || !SAFE_SEGMENT.test(value)) {
      throw new PatchError(
        'invalid-path',
        `cannot fill {${key}} of the file path template`,
      );
    }
    return value;
  });
}
