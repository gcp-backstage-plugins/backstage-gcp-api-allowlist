import { createSimulatedGitOpsProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { GcpGitOpsProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';

/** The repository of a simulated plugin with no `gitops.targetRepoUrl`. */
export const SIMULATED_REPO_URL =
  'https://git.example.com/example/infrastructure';

/** No IaC path of this plugin is longer: the comparison below is bounded by it. */
const MAX_PATH = 1024;
/** Longer than any Google Cloud project id (30 characters). */
const MAX_PROJECT_ID = 63;
const PROJECT_ID_CHARACTERS = 'abcdefghijklmnopqrstuvwxyz0123456789-';

/**
 * Whether `path` is `template`: `{environment}` stands for any run of characters without `/`, `{projectId}` for a
 * project id, the same one wherever it appears. Plain string comparison, no expression built from the configuration.
 * `project`: the id found, or `''` for a template that names none.
 */
function matchPath(template: string, path: string): string | undefined {
  if (path.length > MAX_PATH) return undefined;
  const parts = template
    .split(/(\{projectId\}|\{environment\})/)
    .filter(part => part !== '');
  const failed = new Set<string>();

  const from = (i: number, at: number, project: string): string | undefined => {
    if (i === parts.length) return at === path.length ? project : undefined;
    const part = parts[i];
    const key = `${i} ${at} ${project}`;
    if (failed.has(key)) return undefined;
    const isProject = part === '{projectId}';
    let found: string | undefined;
    if (!(isProject && project === '') && part !== '{environment}') {
      const text = isProject ? project : part;
      if (path.startsWith(text, at)) {
        found = from(i + 1, at + text.length, project);
      }
    } else {
      let end = at;
      while (
        end < path.length &&
        (isProject
          ? end - at < MAX_PROJECT_ID &&
            PROJECT_ID_CHARACTERS.includes(path[end])
          : path[end] !== '/')
      ) {
        end++;
      }
      // Longest first. A fixed text that follows says where this part can end.
      const next = parts[i + 1];
      const fixed = next && !next.startsWith('{') ? next : undefined;
      for (; end > at && found === undefined; end--) {
        if (fixed !== undefined && !path.startsWith(fixed, end)) continue;
        if (next === undefined && end !== path.length) break;
        found = from(i + 1, end, isProject ? path.slice(at, end) : project);
      }
    }
    if (found === undefined) failed.add(key);
    return found;
  };

  return from(0, 0, '');
}

/** The project whose IaC file `path` is by the path template; none for a path of `gitops.projectFiles`. */
export function projectOfPath(
  template: string,
  projectFiles: Record<string, string>,
) {
  const listed = Object.entries(projectFiles).map(([project, file]) =>
    file.replaceAll('{projectId}', project),
  );
  // A file named in `projectFiles` is one of yours: the simulator does not make it up.
  return (path: string) =>
    listed.some(file => matchPath(file, path) !== undefined)
      ? undefined
      : matchPath(template, path) || undefined;
}

/** An IaC file that lists `services` at `variableName`, in the format of a built-in patcher. */
export function simulatedIacFile(
  patcher: string,
  variableName: string,
  services: readonly string[],
): string | undefined {
  const names = variableName.split('.');
  const items = services.map(s => JSON.stringify(s));
  if (patcher === 'json-list') {
    const value = names.reduceRight<unknown>(
      (inner, name) => ({ [name]: inner }),
      services,
    );
    return `${JSON.stringify(value, null, 2)}\n`;
  }
  const indent = (depth: number) => '  '.repeat(depth);
  if (patcher === 'yaml-list') {
    return `${[
      ...names.map((name, depth) => `${indent(depth)}${name}:`),
      ...services.map(s => `${indent(names.length)}- ${s}`),
    ].join('\n')}\n`;
  }
  if (patcher !== 'tfvars-list') return undefined;
  const last = names.length - 1;
  return `${[
    ...names.map(
      (name, depth) =>
        `${indent(depth)}${name} = ${depth === last ? '[' : '{'}`,
    ),
    ...items.map(item => `${indent(names.length)}${item},`),
    ...names.map((_name, i) => `${indent(last - i)}${i === 0 ? ']' : '}'}`),
  ].join('\n')}\n`;
}

/**
 * gcp-core's simulated GitOps provider, holding for each project the IaC file its simulated services describe, made
 * when it is first asked for: without it nothing could be sent in a simulated plugin. A simulated plugin is always
 * in shadow mode, so no file ever changes.
 */
export function createSimulatedIacProvider(options: {
  shadowMode: boolean;
  fileOf: (path: string) => Promise<string | undefined>;
}): GcpGitOpsProvider {
  const files: Record<string, Record<string, string>> = {};
  const make = () =>
    createSimulatedGitOpsProvider({
      shadowMode: options.shadowMode,
      files,
    });
  let inner = make();
  const seed = async (repository: string, paths: readonly string[]) => {
    for (const path of paths) {
      if (files[repository]?.[path] !== undefined) continue;
      const content = await options.fileOf(path);
      if (content === undefined) continue;
      (files[repository] ??= {})[path] = content;
      inner = make();
    }
  };
  return {
    id: inner.id,
    readFile: async (repository, path, ref) => {
      await seed(repository, [path]);
      return inner.readFile(repository, path, ref);
    },
    readFileVersion: async (repository, path, ref) => {
      await seed(repository, [path]);
      return inner.readFileVersion(repository, path, ref);
    },
    previewChangeRequest: async input => {
      await seed(
        input.repository,
        input.mutations.map(m => m.path),
      );
      return inner.previewChangeRequest!(input);
    },
    openChangeRequest: async input => {
      await seed(
        input.repository,
        input.mutations.map(m => m.path),
      );
      return inner.openChangeRequest(input);
    },
    getChangeRequestState: ref => inner.getChangeRequestState(ref),
    getPipelineStatus: ref => inner.getPipelineStatus(ref),
  };
}
