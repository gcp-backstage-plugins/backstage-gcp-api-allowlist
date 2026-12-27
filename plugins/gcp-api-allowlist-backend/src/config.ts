import { SIMULATED_REPO_URL } from './projects/simulatedIac';
import type { Config } from '@backstage/config';
import {
  GCP_API_ALLOWLIST_CONFIG_ROOT,
  GCP_API_ALLOWLIST_PAGE_PATH,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { configBoolean } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { z } from 'zod';
import { repositoryFromUrl } from './catalog/sources';
import { projectFileProblems } from './changes/projectFiles';
import { MAX_BRANCH_PREFIX_LENGTH } from './changes/forgeText';
import type { ChangeSubmitterSettings } from './changes/submitChanges';

// Links are HTTPS only (SUITE.md §5).
const https = z.string().regex(/^https:\/\/\S+$/, 'must be an https:// URL');

// Booleans through gcp-core's configBoolean: a `${ENV_VAR}` string "true"/"false" is read as such, any other value
// fails at start instead of falling back to the default (a safety switch never fails open). No number key here.
const schema = z.strictObject({
  shadowMode: configBoolean(true),
  simulated: configBoolean(false),
  // Where the app mounts the plugin's page: one or more `/segment`, no query, no fragment, no trailing slash.
  pagePath: z
    .string()
    .regex(/^(\/[A-Za-z0-9._~-]+)+$/)
    .default(GCP_API_ALLOWLIST_PAGE_PATH),
  catalog: z
    .strictObject({
      source: z.enum(['git', 'local']).default('git'),
      url: https.optional(),
      branch: z.string().min(1).default('main'),
      filePath: z.string().min(1).optional(),
      syncScheduleCron: z.string().min(1).default('*/30 * * * *'),
    })

    .prefault({} as never),
  gitops: z
    .strictObject({
      targetRepoUrl: https.optional(),
      targetBranch: z.string().min(1).default('main'),
      patcher: z.string().min(1).default('tfvars-list'),
      filePathTemplate: z
        .string()
        .min(1)
        .default('projects/{environment}/{projectId}/apis.auto.tfvars'),
      projectFiles: z
        .record(z.string(), z.string())
        .superRefine((map, ctx) => {
          for (const [projectId, message] of Object.entries(
            projectFileProblems(map),
          )) {
            ctx.addIssue({ code: 'custom', path: [projectId], message });
          }
        })
        .optional(),
      variableName: z.string().min(1).default('activate_apis'),
      autoMergeAllowedTier: configBoolean(false),
      // The branch is `<prefix>/<project id>/<hash>`: bounded so that it stays under the branch limit (forgeText).
      branchPrefix: z
        .string()
        .min(1)
        .max(MAX_BRANCH_PREFIX_LENGTH)
        .default('backstage/api-allowlist'),
    })

    .prefault({} as never),
  itsm: z
    .strictObject({
      recordSelfServiceChanges: configBoolean(true),
      recordExceptionDecisions: configBoolean(true),
    })

    .prefault({} as never),
  driftScan: z
    .strictObject({
      enabled: configBoolean(true),
      scheduleCron: z.string().min(1).default('0 4 * * *'),
      ignoreServices: z.array(z.string()).default([]),
    })

    .prefault({} as never),
});

/** The validated `gcpApiAllowlist` section, defaults applied (config.d.ts). */
export type AllowlistSettings = z.output<typeof schema> & {
  /** False when the section is absent: the plugin serves only its health route. */
  configured: boolean;
};

/**
 * Reads and validates `gcpApiAllowlist`. Throws an error naming each invalid key (never its value) so that a
 * misconfiguration fails at start, not at the first request.
 */
export function readAllowlistConfig(root: Config): AllowlistSettings {
  const section = root.getOptional(GCP_API_ALLOWLIST_CONFIG_ROOT);
  const parsed = schema.safeParse(section ?? {});
  if (!parsed.success) {
    const keys = parsed.error.issues.map(issue =>
      [GCP_API_ALLOWLIST_CONFIG_ROOT, ...issue.path.map(String)].join('.'),
    );
    throw new Error(`Invalid configuration: ${[...new Set(keys)].join(', ')}`);
  }
  return { configured: section !== undefined, ...parsed.data };
}

/**
 * URL of the plugin's page (`pagePath`, default `/gcp-api-allowlist`) under `app.baseUrl`, linked from merge request descriptions; undefined without an
 * `app.baseUrl` that is a plain http(s) URL (no query, no fragment), so that a bad value gives no link rather than a
 * wrong one.
 */
export function requestPageUrl(
  root: Config,
  pagePath: string = GCP_API_ALLOWLIST_PAGE_PATH,
): string | undefined {
  const base = root.getOptionalString('app.baseUrl');
  if (!base) return undefined;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return undefined;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash) {
    return undefined;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}${pagePath}`;
}

/**
 * What the change submitter is given, from the validated section: undefined without `gitops.targetRepoUrl` (the
 * plugin then answers CONFIG_INVALID to a submission). Kept out of the plugin wiring so that each field is tested.
 */
export function changeSubmitterSettings(
  root: Config,
  settings: AllowlistSettings,
  shadowMode: boolean,
): ChangeSubmitterSettings | undefined {
  // A simulated plugin needs no repository of yours: its files are made up.
  const targetRepoUrl =
    settings.gitops.targetRepoUrl ??
    (settings.simulated ? SIMULATED_REPO_URL : undefined);
  if (!targetRepoUrl) return undefined;
  const pageUrl = requestPageUrl(root, settings.pagePath);
  const projectFiles = Object.entries(settings.gitops.projectFiles ?? {});
  return {
    repository: repositoryFromUrl(targetRepoUrl),
    targetBranch: settings.gitops.targetBranch,
    branchPrefix: settings.gitops.branchPrefix,
    shadowMode,
    ...(settings.simulated ? { simulated: true } : {}),
    recordInItsm: settings.itsm.recordSelfServiceChanges,
    ...(pageUrl ? { requestPageUrl: pageUrl } : {}),
    ...(projectFiles.length > 0 ? { projectFiles: new Map(projectFiles) } : {}),
  };
}
