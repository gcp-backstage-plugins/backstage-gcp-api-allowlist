/**
 * `gcpApiAllowlist.gitops.projectFiles`: the operator's explicit project-to-file map (docs/DECISIONS.md ›
 * `patcher.project-file-map`), for the projects whose IaC file name differs from what the path template gives. An
 * entry wins over the patcher's `resolveTargetFilePath`, whichever patcher is configured, and no change is written to
 * a file that the map gives to another project.
 */
import {
  fillPathTemplate,
  GcpApiGitOpsPatcher,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-node';
import { posix } from 'node:path';

/** The file a change would patch is mapped to another project. */
export class SharedProjectFileError extends Error {
  readonly name = 'SharedProjectFileError';
  constructor(readonly path: string, readonly otherProjectId: string) {
    super('the IaC file is mapped to another project');
  }
}

/** A relative path in the repository with one spelling only, so that two equal files are two equal strings. */
function isCanonicalPath(file: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f-\u009f]/.test(file)) return false;
  return file
    .split('/')
    .every(part => part !== '' && part !== '.' && part !== '..');
}

// https://docs.cloud.google.com/resource-manager/docs/creating-managing-projects: 6 to 30 lowercase letters, digits
// and hyphens, starting with a letter, not ending with a hyphen; a legacy domain-scoped id starts with `domain:`.
const PROJECT_ID = /^(?:[a-z][a-z0-9.-]*:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** The keys of the map that no Google Cloud project id can be: their entries are likely never used. */
export function suspectProjectKeys(map: Record<string, string>): string[] {
  return Object.keys(map).filter(key => !PROJECT_ID.test(key));
}

/**
 * What is wrong with the configured map, by project id: a path that is not canonical, an unknown placeholder, or two
 * entries naming one file. Empty when the map is valid.
 */
export function projectFileProblems(
  map: Record<string, string>,
): Record<string, string> {
  const problems: Record<string, string> = {};
  const byFile = new Map<string, string[]>();
  for (const [projectId, file] of Object.entries(map)) {
    if (!isCanonicalPath(file)) {
      problems[projectId] = 'not a relative path without . or .. segments';
      continue;
    }
    if (/[{}]/.test(file.replace(/\{(projectId|environment)\}/g, ''))) {
      problems[projectId] =
        'a placeholder other than {projectId} and {environment}';
      continue;
    }
    const filled = file.replaceAll('{projectId}', projectId);
    byFile.set(filled, [...(byFile.get(filled) ?? []), projectId]);
  }
  for (const ids of byFile.values()) {
    if (ids.length < 2) continue;
    for (const id of ids) problems[id] = 'the same file as another entry';
  }
  return problems;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * True when the entry of `projectId` names `path` in some environment. The environment of another project is not
 * known here: its `{environment}` counts as any one (the same one at each place), which refuses rather than shares.
 */
function mayName(file: string, projectId: string, path: string): boolean {
  const [first, ...rest] = file
    .replaceAll('{projectId}', projectId)
    .split('{environment}')
    .map(escape);
  const pattern = rest.reduce(
    (start, part, i) =>
      `${start}${i === 0 ? '([A-Za-z0-9._-]+)' : '\\1'}${part}`,
    first,
  );
  // built from the operator-configured file map, every part escaped
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  return new RegExp(`^${pattern}$`).test(path);
}

/**
 * The IaC file of a project: its entry in the map, else the patcher's path. Throws the patcher's `PatchError` when
 * the path cannot be built, and {@link SharedProjectFileError} when another project's entry names that file.
 */
export function resolveProjectFile(options: {
  patcher: GcpApiGitOpsPatcher;
  projectFiles: ReadonlyMap<string, string>;
  projectId: string;
  environment?: string;
}): string {
  const { patcher, projectFiles, projectId, environment } = options;
  const mapped = projectFiles.get(projectId);
  const path =
    mapped === undefined
      ? patcher.resolveTargetFilePath(projectId, environment)
      : fillPathTemplate(mapped, projectId, environment);
  // A custom patcher may spell a path differently from the configuration.
  const spelled = posix.normalize(path).replace(/^\/+/, '');
  for (const [other, file] of projectFiles) {
    if (other !== projectId && mayName(file, other, spelled)) {
      throw new SharedProjectFileError(path, other);
    }
  }
  return path;
}

/**
 * Whether the file of a project is its own, as the operator's configuration says: the project has its own
 * `projectFiles` entry, or an element of the path template holds `{projectId}` and no `{environment}`. Filled in, such
 * an element differs for two different projects: its fixed text is the same, and no value holds a `/`
 * (`fillPathTemplate`). Next to the environment it would not: `{environment}-{projectId}` gives `a-b-c` both to the
 * project `b-c` of `a` and to `c` of `a-b`. A `.` or `..` element could drop that element from the path. A file several
 * projects may share is never merged without a review (#34).
 */
export function hasOwnFile(
  projectFiles: ReadonlyMap<string, string>,
  filePathTemplate: string,
  projectId: string,
): boolean {
  const elements = filePathTemplate.split('/');
  return (
    projectFiles.has(projectId) ||
    (!elements.some(e => e === '.' || e === '..') &&
      elements.some(
        e => e.includes('{projectId}') && !e.includes('{environment}'),
      ))
  );
}
