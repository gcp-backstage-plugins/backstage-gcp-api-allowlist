import { createSimulatedGitOpsProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { GcpGitOpsProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';

/** The repository of a simulated plugin with no `gitops.targetRepoUrl`. */
export const SIMULATED_REPO_URL =
  'https://git.example.com/example/infrastructure';

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The project whose IaC file `path` is by the path template; none for a path of `gitops.projectFiles`. */
export function projectOfPath(
  template: string,
  projectFiles: Record<string, string>,
) {
  const anyEnvironment = (text: string) =>
    escaped(text).replace(/\\\{environment\\\}/g, '[^/]+');
  const listed = Object.entries(projectFiles).map(
    ([project, path]) =>
      new RegExp(
        `^${anyEnvironment(path.replaceAll('{projectId}', project))}$`,
      ),
  );
  const pattern = new RegExp(
    `^${anyEnvironment(template)
      .replace('\\{projectId\\}', '(?<project>[a-z0-9-]+)')
      .replace(/\\\{projectId\\\}/g, '\\k<project>')}$`,
  );
  // A file named in `projectFiles` is one of yours: the simulator does not make it up.
  return (path: string) =>
    listed.some(file => file.test(path))
      ? undefined
      : pattern.exec(path)?.groups?.project;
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
