import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  addsOnlyAllowedApis,
  AutoMergeStatus,
  ChangePreviewResponse,
  diffToggleBatch,
  DryRunReason,
  GCP_API_ALLOWLIST_PLUGIN_ID,
  LoadedCatalog,
  mergeProjectApis,
  RepositoryCheck,
  StagedToggle,
  ToggleBatchDiff,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  GcpApiGitOpsPatcher,
  PatchError,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-node';
import {
  AuditEntry,
  GcpCoreError,
  GitOpsRefusalReason,
  redactText,
  safeErrorSummary,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  AuditLog,
  GcpGitOpsProvider,
  GcpItsmHook,
  shadowWrite,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { createHash } from 'node:crypto';
import type { ChangeRequest, Stores } from '../database/stores';
import {
  addsOnly,
  AutoMergeScope,
  autoMergeStatus,
  scopeRefusal,
} from './autoMerge';
import { UnprocessableError } from './errors';
import {
  FORGE_TITLE_MAX_LENGTH,
  fitList,
  FORGE_DESCRIPTION_MAX_LENGTH,
  inertBlockLengthBound,
  inertLengthBound,
  itsmSummaryMaxLength,
} from './forgeText';
import { resolveProjectFile, SharedProjectFileError } from './projectFiles';
import { explainProviderError } from './providerErrors';
import type { ChangeLedger } from './ledger';
import type { ProjectApiReader, UserScope } from '../projects/projectApis';

export type ChangeStore = Pick<
  Stores['changes'],
  'create' | 'update' | 'listOpen' | 'countBranchAttempts'
>;

/**
 * Branches tried for one submission when the provider says a branch already exists (`CONFLICT` with
 * `details.reason: 'branch_exists'`: a branch left by a request that was closed, or by an attempt whose record was
 * lost). The provider checks the branch before it writes anything, so
 * trying the next name repeats no write.
 */
export const MAX_BRANCH_ATTEMPTS = 3;

export interface ChangeBatch {
  toggles: StagedToggle[];
  reason?: string;
  /** `true` when the sender was told that the change may merge by itself; else it is never asked to. */
  autoMerge?: boolean;
}

/**
 * Runs `fn` while holding a per-project lock, or answers `{ acquired: false }` at once when another submission holds
 * it (a PostgreSQL advisory lock in the plugin, `withAdvisoryLock` of gcp-core).
 */
export type ChangeLock = <T>(
  projectId: string,
  fn: () => Promise<T>,
) => Promise<{ acquired: true; result: T } | { acquired: false }>;

/** Without a lock (tests, single process): runs `fn` directly. */
const noLock: ChangeLock = async (_projectId, fn) => ({
  acquired: true,
  result: await fn(),
});

/**
 * A provider error as a suite error without its text, which may quote a credentialed URL or a token: a known refusal
 * in its own words ({@link explainProviderError}), else only that the provider failed.
 */
export function sanitizeProviderError(
  error: unknown,
  reason: string,
): GcpCoreError {
  const told = explainProviderError(error);
  if (told) return told;
  // gcp-core's safeErrorSummary reads the suite code across package copies; its redacted text is not kept either.
  const code =
    safeErrorSummary(error).code === 'UPSTREAM_UNAVAILABLE'
      ? 'UPSTREAM_UNAVAILABLE'
      : 'UPSTREAM_ERROR';
  return new GcpCoreError(code, 'the GitOps provider failed', { reason });
}

/**
 * The provider failed and a branch stays behind, maybe with its change request: a person has to look. The answer
 * cannot name the branch: gcp-core's error filter replaces a run of 32 characters or more, which `<prefix>/<project
 * id>/<hash>` is, with `<redacted>`. It tells the prefix and the project apart instead; the request row keeps the name.
 */
function branchLeft(
  error: unknown,
  branchPrefix: string,
  projectId: string,
): GcpCoreError {
  // A long prefix is such a run too: its segments are then told apart.
  const prefix =
    redactText(branchPrefix) === branchPrefix
      ? branchPrefix
      : branchPrefix.split('/').join(' / ');
  return new GcpCoreError(
    safeErrorSummary(error).code === 'UPSTREAM_UNAVAILABLE'
      ? 'UPSTREAM_UNAVAILABLE'
      : 'UPSTREAM_ERROR',
    `the GitOps provider failed and left a branch: look for it, and maybe its change request, under the prefix ${prefix} (gitops.branchPrefix) for project ${projectId} before sending again`,
    { reason: 'branch-left', branchPrefix: prefix, projectId },
  );
}

/**
 * A branch as a sentence can carry it: gcp-core's error filter replaces a run of 32 characters or more, so its
 * parts are then told apart.
 */
export function branchInWords(branch: string) {
  return redactText(branch) === branch ? branch : branch.split('/').join(' / ');
}

/** Without a ledger (tests of other modules): the writes run one after the other, with no transaction. */
export function directLedger(
  changes: Pick<ChangeStore, 'create' | 'update'>,
  audit: Pick<AuditLog, 'append'>,
): ChangeLedger {
  return { transaction: fn => fn({ changes, audit }) };
}

/**
 * An audit log that keeps the entries until `flush` writes them through the transaction's audit log. `flush` takes
 * the branch the write ended on: shadowWrite's details are built before the write, and a retry moves to another
 * branch.
 */
function holdAudit() {
  const entries: AuditEntry[] = [];
  const audit = {
    append: async (entry: AuditEntry) => {
      entries.push(entry);
    },
  };
  return {
    ...(audit as unknown as AuditLog),
    append: audit.append,
    /** `why`: added to the entries of a write that failed, whose own `error` is a code only. */
    async flush(
      target: Pick<AuditLog, 'append'>,
      branch: string,
      why?: { reason: unknown; message: string },
    ) {
      for (const entry of entries.splice(0)) {
        await target.append(
          entry.details && 'branch' in entry.details
            ? { ...entry, details: { ...entry.details, branch, ...why } }
            : entry,
        );
      }
    },
  };
}

export interface ChangeSubmitterSettings {
  /** `owner/repo` or `group/project` of `gitops.targetRepoUrl`. */
  repository: string;
  targetBranch: string;
  branchPrefix: string;
  /** `gcpApiAllowlist.shadowMode` OR `gcpCore.shadowMode`. */
  shadowMode: boolean;
  /** Why it is on: kept in the audit log when it is not a switch. */
  dryRunReason?: DryRunReason;
  /** `gcpApiAllowlist.simulated`: the Git provider is the plugin's own simulator. */
  simulated?: boolean;
  /** `itsm.recordSelfServiceChanges`. */
  recordInItsm: boolean;
  /**
   * URL of the plugin's page in Backstage (`app.baseUrl` and the page path), linked from the description so that a
   * reviewer reads the reason there. Without it, the description names the request branch only.
   */
  requestPageUrl?: string;
  /** `gitops.autoMergeAllowedTier` (#34), absent when off. */
  autoMerge?: AutoMergeScope;
  /** `gitops.projectFiles`: the file of the projects the path template does not name (see `resolveProjectFile`). */
  projectFiles?: ReadonlyMap<string, string>;
  /** Longest wait for all the reads of one check of the repository (default {@link FORGE_DEADLINE_MS}). */
  forgeDeadlineMs?: number;
}

/** A dry run holds the project's lock while the repository is read: never for as long as the forge takes. */
export const FORGE_DEADLINE_MS = 30_000;

/**
 * The reasons a preview gives only once the repository answered about this change. The others (unavailable, too many
 * requests, an error, a misconfiguration, a request refused before any read) say nothing about it.
 */
const ANSWERED: ReadonlySet<GitOpsRefusalReason> = new Set([
  'symlink',
  'linked_directory',
  'not_a_file',
  'file_too_large',
  'unreadable',
  'listing_truncated',
  'listing_too_large',
  'file_moved',
  'branch_exists',
  'conflict',
  'mutation_failed',
  'unauthorised',
  'forbidden',
  'not_found',
]);

/** A read of the forge that is given up after `ms`; what it then answers is ignored. */
async function within<T>(ms: number, read: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new GcpCoreError('UPSTREAM_UNAVAILABLE', 'the forge is late', {
            reason: 'unavailable',
          }),
        ),
      ms,
    );
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Why a change is not asked to merge by itself, as the audit log keeps it. */
export type AutoMergeRefusal =
  | 'custom-patcher'
  | 'provider-unchecked'
  | 'environment-unknown'
  | 'environment-not-allowed'
  | 'shared-file'
  | 'open-change'
  | 'not-only-allowed'
  | 'catalog-unconfirmed'
  | 'file-change'
  | 'file-unversioned'
  | 'not-announced';

export const FILE_CHANGED = 'file-changed';

const fileChanged = () =>
  new GcpCoreError(
    'CONFLICT',
    'the IaC file changed while the request was being prepared; send it again',
    { reason: FILE_CHANGED },
  );

const ACTION = `${GCP_API_ALLOWLIST_PLUGIN_ID}.change`;

/**
 * The merge or pull request description: who asked, the project, the APIs and the request branch, all from the
 * request and the catalog, plus a link to the request in Backstage. The requester's reason never reaches the forge
 * (description, title, commit or branch): it is user text, and a forge acts on text whatever its Markdown context
 * (GitLab runs closing patterns on the raw description, and its administrator can widen them), so it stays in the
 * request row and the audit log, behind Backstage's permissions.
 *
 * Plain text, no Markdown: gcp-core writes the description inside a `text` code fence (gcp-core-node `gitops/real.ts`,
 * `describe`), where backticks would show as they are, and where a project id is kept intact only next to a space or
 * punctuation. The APIs listed are the first ones whose text fits {@link FORGE_DESCRIPTION_MAX_LENGTH} once gcp-core
 * made it inert ({@link inertBlockLengthBound}), then "and n more": gcp-core never cuts it, and the file change of the
 * request holds every API.
 */
export function changeDescription(input: {
  actorEmail: string;
  projectId: string;
  environment?: string;
  apisToEnable: readonly string[];
  apisToDisable: readonly string[];
  branch: string;
  requestPageUrl?: string;
  autoMerge?: boolean;
  /** An approved exception (spec §4.3): who approved it and until when. */
  exception?: { requestId: string; approvedBy: string; expiresAt?: Date };
}) {
  const where = input.requestPageUrl
    ? `${input.requestPageUrl}?project=${encodeURIComponent(input.projectId)}`
    : undefined;
  const total = input.apisToEnable.length + input.apisToDisable.length;
  const build = (shown: number) => {
    let left = shown;
    const section = (label: string, services: readonly string[]) => {
      if (services.length === 0) return '';
      const listed = services.slice(0, Math.max(0, left));
      left -= listed.length;
      const more = services.length - listed.length;
      return [
        `${label}:`,
        '',
        ...listed.map(s => `- ${s}`),
        ...(more > 0
          ? [
              `- and ${more} more (the file change of this request lists every API)`,
            ]
          : []),
      ].join('\n');
    };
    return [
      `Requested by ${input.actorEmail} from Backstage (${GCP_API_ALLOWLIST_PLUGIN_ID}).`,
      input.exception
        ? `Approved exception (request ${
            input.exception.requestId
          }) for a restricted API. Approved by ${input.exception.approvedBy}${
            input.exception.expiresAt
              ? `, until ${input.exception.expiresAt
                  .toISOString()
                  .slice(0, 10)}. The expiry disables nothing by itself`
              : ', with no expiry'
          }.`
        : '',
      `Project: ${input.projectId}${
        // The environment comes from the project resolver (labels, configuration): shown only when it is a plain name.
        input.environment && /^[\w.-]+$/.test(input.environment)
          ? ` (environment ${input.environment})`
          : ''
      }`,
      section('APIs to enable', input.apisToEnable),
      section('APIs to disable', input.apisToDisable),
      input.autoMerge
        ? 'Auto-merge requested: every API this request adds is in the allowed tier of the catalog.'
        : '',
      `Request branch: ${input.branch}`,
      where
        ? `The requester's reason is recorded with the request in Backstage: ${where}`
        : "The requester's reason is recorded with the request in Backstage (history of the project).",
    ]
      .filter(Boolean)
      .join('\n\n');
  };
  for (let shown = total; shown > 0; shown--) {
    const text = build(shown);
    if (inertBlockLengthBound(text) <= FORGE_DESCRIPTION_MAX_LENGTH)
      return text;
  }
  return build(0);
}

/**
 * The ids of gcp-core's built-in ITSM hooks that write the details into a ticket body capped at 8000 characters
 * (gcp-core-node `itsm/real.ts` at commit a09edd3: Jira `jira-dc` and `jira-cloud`, `gitlab-issue`, `github-issue`).
 */
export const CAPPED_ITSM_HOOKS: ReadonlySet<string> = new Set([
  'jira-dc',
  'jira-cloud',
  'gitlab-issue',
  'github-issue',
]);

/**
 * The `details` of the ITSM event. gcp-core writes them after the summary as `Details:` then one `<key>: <JSON>` line
 * per key (gcp-core-node `itsm/real.ts`, `userText`, at commit a09edd3) and keeps at most
 * {@link FORGE_DESCRIPTION_MAX_LENGTH} characters of that text once inert (`inertText` / `inertBlock`, which cut the
 * rest with a `(truncated)` marker). The APIs listed are the first ones whose text fits that bound
 * ({@link inertBlockLengthBound}, the larger of the two), then "and n more" as the last entry of the list: the file
 * change of the request holds every API. Only the built-in hooks that gcp-core caps are fitted ({@link CAPPED_ITSM_HOOKS}); the webhook, the
 * log and simulated hooks, and a custom hook plugged in through gcp-core's `overrides.itsm` (which keeps its own id)
 * get every API, with no marker in the lists.
 */
export function itsmDetails(
  hookId: string,
  summary: string,
  apisToEnable: readonly string[],
  apisToDisable: readonly string[],
): { apisToEnable: string[]; apisToDisable: string[] } {
  const all = {
    apisToEnable: [...apisToEnable],
    apisToDisable: [...apisToDisable],
  };
  if (!CAPPED_ITSM_HOOKS.has(hookId)) return all;
  const build = (shown: number) => {
    let left = shown;
    const section = (services: readonly string[]) => {
      const listed = services.slice(0, Math.max(0, left));
      left -= listed.length;
      const more = services.length - listed.length;
      return more > 0 ? [...listed, `and ${more} more`] : listed;
    };
    const enable = section(apisToEnable);
    return { apisToEnable: enable, apisToDisable: section(apisToDisable) };
  };
  // The same text as gcp-core's `userText`.
  const fits = (details: ReturnType<typeof build>) =>
    inertBlockLengthBound(
      [
        summary,
        '',
        'Details:',
        ...Object.entries(details).map(
          ([k, v]) => `${k}: ${JSON.stringify(v)}`,
        ),
      ].join('\n'),
    ) <= FORGE_DESCRIPTION_MAX_LENGTH;
  const total = apisToEnable.length + apisToDisable.length;
  if (fits(all)) return all;
  // The longest list that fits: a text only grows with the APIs it lists, so a bisection finds it.
  let low = 0;
  let high = total - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(build(mid))) low = mid;
    else high = mid - 1;
  }
  return build(low);
}

/** Longest diff, in characters, that a shadow-mode audit entry keeps. */
export const MAX_AUDIT_DIFF_LENGTH = 4000;

/**
 * What a shadow-mode audit entry keeps of the file it would have written: a SHA-256 of each version and the changed
 * lines (removed `-`, then added `+`, compared as multisets of lines: a list patcher moves no line), capped at
 * {@link MAX_AUDIT_DIFF_LENGTH}. The audit log is append-only: the whole file twice per click would grow it fast.
 */
export function fileChangeSummary(before: string, after: string) {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const lines = (text: string) => text.split('\n').filter(l => l !== '');
  const remaining = new Map<string, number>();
  for (const line of lines(before)) {
    remaining.set(line, (remaining.get(line) ?? 0) + 1);
  }
  const added: string[] = [];
  for (const line of lines(after)) {
    const left = remaining.get(line) ?? 0;
    if (left > 0) remaining.set(line, left - 1);
    else added.push(line);
  }
  const removed = lines(before).filter(line => {
    const left = remaining.get(line) ?? 0;
    if (left === 0) return false;
    remaining.set(line, left - 1);
    return true;
  });
  const full = [...removed.map(l => `-${l}`), ...added.map(l => `+${l}`)].join(
    '\n',
  );
  return {
    beforeSha256: sha(before),
    afterSha256: sha(after),
    diff: full.slice(0, MAX_AUDIT_DIFF_LENGTH),
    truncated: full.length > MAX_AUDIT_DIFF_LENGTH,
  };
}

/**
 * `<branchPrefix>/<projectId>/<12 hex>`: the same batch on the same project and the same base file always gives the
 * same branch. The base file is part of the key so that the same batch can be submitted again once the file changed.
 */
export function changeBranchName(
  prefix: string,
  projectId: string,
  apisToEnable: readonly string[],
  apisToDisable: readonly string[],
  baseContent: string,
): string {
  const key = JSON.stringify([
    projectId,
    [...apisToEnable].sort(),
    [...apisToDisable].sort(),
    createHash('sha256').update(baseContent).digest('hex'),
  ]);
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 12);
  return `${prefix}/${projectId}/${hash}`;
}

const lower = (s: string) => s.toLowerCase();
const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length &&
  [...a].map(lower).sort().join() === [...b].map(lower).sort().join();

/**
 * "Apply via GitOps" (spec §4.2 item 3): runs the batch diff again on the server, patches the project's IaC file,
 * opens one merge or pull request through gcp-core's GitOps provider inside `shadowWrite()`, records the change in the
 * ITSM tool, and keeps the request row and the audit log in step. The MR is the source of truth: an ITSM failure
 * after it leaves the request `MR_OPEN` with a warning.
 */
export function createChangeSubmitter(options: {
  reader: ProjectApiReader;
  changes: ChangeStore;
  gitops: GcpGitOpsProvider;
  itsm: GcpItsmHook;
  audit: AuditLog;
  logger: LoggerService;
  patcher: GcpApiGitOpsPatcher;
  /** The patcher's `PatchError` messages hold no file content: return them to the user. */
  patchMessageIsSafe?: boolean;
  settings: ChangeSubmitterSettings;
  now?: () => Date;
  lock?: ChangeLock;
  /** Row and audit writes in one transaction (the plugin passes the database ledger). */
  ledger?: ChangeLedger;
  /** The catalogs of this moment (`catalogSync.confirm`); without it nothing merges by itself. */
  confirmCatalogs?: () => Promise<LoadedCatalog[] | undefined>;
}) {
  const now = options.now ?? (() => new Date());
  const lock = options.lock ?? noLock;
  const ledger = options.ledger ?? directLedger(options.changes, options.audit);
  const { settings } = options;
  type OpenInput = Parameters<GcpGitOpsProvider['openChangeRequest']>[0];
  /**
   * Opens the request on the first free branch from `firstAttempt`, at most {@link MAX_BRANCH_ATTEMPTS} names. Any
   * error other than an existing branch, and the last existing branch, end the submission.
   */
  const openOnFreeBranch = async <T>(
    projectId: string,
    firstAttempt: number,
    input: (attempt: number) => OpenInput,
    send: (request: OpenInput) => Promise<T>,
  ): Promise<T> => {
    for (let i = 0; ; i++) {
      const request = input(firstAttempt + i);
      try {
        return await send(request);
      } catch (error) {
        const details = (
          error as { details?: { reason?: unknown; branchLeft?: unknown } }
        )?.details;
        // gcp-core could not undo what it wrote: never another attempt. Its text is not repeated; the branch is ours.
        if (details?.branchLeft !== undefined) {
          throw branchLeft(error, settings.branchPrefix, projectId);
        }
        // Nothing was written: gcp-core found the file moved since it was read (`file_moved`), or ours, thrown while
        // gcp-core planned the change.
        const reason = details?.reason;
        if (reason === 'file_moved' || reason === FILE_CHANGED) {
          throw fileChanged();
        }
        // Only a taken branch is worth another name: any other conflict would be met again, or is not about the name.
        if (
          safeErrorSummary(error).code !== 'CONFLICT' ||
          reason !== 'branch_exists'
        ) {
          throw sanitizeProviderError(error, 'open-failed');
        }
        if (i + 1 >= MAX_BRANCH_ATTEMPTS) {
          throw new GcpCoreError(
            'CONFLICT',
            'the change branches of this batch already exist; delete them or change the batch',
            { reason: 'branch-exists' },
          );
        }
      }
    }
  };

  /** One limit for all the reads of one check, from now: each read gets what is left of it. */
  const deadline = () => {
    const end = Date.now() + (settings.forgeDeadlineMs ?? FORGE_DEADLINE_MS);
    return <T>(answer: Promise<T>) =>
      within(Math.max(0, end - Date.now()), answer);
  };
  type Read = ReturnType<typeof deadline>;

  /** Set when the Git provider is a simulator (gcp-core's default, or ours): nothing of a repository is read (#97). */
  const simulatedGit = () => {
    if (options.gitops.id !== 'simulated') return undefined;
    const real = 'gcpCore.gitops.provider (gitlab or github)';
    return {
      configure: settings.simulated
        ? `gcpApiAllowlist.simulated: false, and ${real}`
        : real,
    };
  };
  const nothingTested = (simulated: { configure: string }) =>
    `the Git provider is simulated, nothing was tested: set ${simulated.configure}`;

  /**
   * What gcp-core's read-only preview says of the request `openChangeRequest` would be given: it writes nothing,
   * whatever the shadow switches say and however the service was composed. A provider without it leaves the
   * repository unchecked: `openChangeRequest` is never asked instead. `error`: the refusal, told as a real one.
   */
  async function checkRepository(
    read: Read,
    projectId: string,
    firstAttempt: number,
    input: (attempt: number) => OpenInput,
  ): Promise<{ check: RepositoryCheck; error?: GcpCoreError }> {
    const { gitops } = options;
    const simulated = simulatedGit();
    if (simulated) {
      // A simulator answers for a repository nobody has read.
      return { check: { checked: false, notChecked: [], simulated } };
    }
    if (!gitops.previewChangeRequest) {
      return { check: { checked: false, notChecked: [] } };
    }
    let notChecked: string[] = [];
    // Whether the repository answered for this change: `false` until it did, for the branch name asked last.
    let checked = false;
    try {
      await openOnFreeBranch(projectId, firstAttempt, input, async request => {
        checked = false;
        const answer = await read(gitops.previewChangeRequest!(request));
        notChecked = answer.notChecked;
        checked = !answer.refusal || ANSWERED.has(answer.refusal.reason);
        if (!answer.refusal) return;
        const { code, message, reason, paths, cause } = answer.refusal;
        throw new GcpCoreError(code, message, {
          // Our own mutation says that the file is no longer the one read.
          reason: cause?.reason === FILE_CHANGED ? FILE_CHANGED : reason,
          paths,
        });
      });
      return { check: { checked, notChecked } };
    } catch (error) {
      const refused = error as GcpCoreError;
      return {
        check: { checked, notChecked, refusal: refused.message },
        error: refused,
      };
    }
  }

  /** The request given to the forge, or to its preview, for one branch name. */
  function changeInput(input: {
    projectId: string;
    actorEmail: string;
    environment: string | undefined;
    diff: ToggleBatchDiff;
    path: string;
    before: string;
    after: string;
    version: string | undefined;
    branch: string;
    autoMerge: boolean;
    exception?: Parameters<typeof changeDescription>[0]['exception'];
  }): OpenInput {
    const { projectId, environment, diff, path, before, after, branch } = input;
    const changed = [
      ...diff.apisToEnable.map(s => `+${s}`),
      ...diff.apisToDisable.map(s => `-${s}`),
    ];
    // Title, commit subject and ITSM summary are capped (forgeText) at their length once gcp-core made them inert;
    // the description lists what fits there, and the file change holds every API.
    const title = fitList(
      `API allowlist: ${projectId}: ${
        input.exception ? 'approved exception ' : ''
      }${diff.summary}`,
      changed,
      FORGE_TITLE_MAX_LENGTH,
      inertLengthBound,
    );
    return {
      repository: settings.repository,
      baseBranch: settings.targetBranch,
      branch,
      title,
      description: changeDescription({
        actorEmail: input.actorEmail,
        projectId,
        environment,
        apisToEnable: diff.apisToEnable,
        apisToDisable: diff.apisToDisable,
        branch,
        autoMerge: input.autoMerge,
        ...(input.exception ? { exception: input.exception } : {}),
        ...(settings.requestPageUrl
          ? { requestPageUrl: settings.requestPageUrl }
          : {}),
      }),
      commitMessage: title,
      mutations: [
        {
          path,
          apply: (current: string | undefined) => {
            if (current === before) return after;
            throw fileChanged();
          },
        },
      ],
      // gcp-core writes nothing if the file is not the version read (`expectedVersions`). The content is compared
      // too, for a provider of the adopter that gives no version or does not check it.
      ...(input.version ? { expectedVersions: { [path]: input.version } } : {}),
      ...(input.autoMerge ? { autoMerge: true, environment } : {}),
      actorEmail: input.actorEmail,
      // Checked by gcp-core, then kept intact in the title and description.
      projectId,
    };
  }

  /** In the audit of a dry run that no switch asked for. */
  const simulatedStates = () =>
    settings.dryRunReason === 'simulated-states'
      ? { dryRunReason: settings.dryRunReason }
      : {};

  /** The branch names of this batch: the first one free in the request records, then the next ones. */
  async function branchNames(
    projectId: string,
    diff: ToggleBatchDiff,
    before: string,
  ) {
    const base = changeBranchName(
      settings.branchPrefix,
      projectId,
      diff.apisToEnable,
      diff.apisToDisable,
      before,
    );
    // A closed request leaves its branch behind: each new attempt of the same batch takes the next name.
    const firstAttempt =
      (await options.changes.countBranchAttempts(projectId, base)) + 1;
    return {
      firstAttempt,
      branchFor: (attempt: number) =>
        attempt === 1 ? base : `${base}-${attempt}`,
    };
  }

  /**
   * No other change request of the project waits on the forge. One that does may merge while this one is being
   * written, and gcp-core writes the whole file: what it added would be taken out again, unread. Asked of the
   * forge, since the stored status is only as fresh as the last history read; before the file is read.
   */
  async function noOpenChange(open: readonly ChangeRequest[]) {
    const read = deadline();
    for (const change of open.filter(c => c.status === 'MR_OPEN')) {
      if (!change.mrId) return false;
      try {
        const state = await read(
          options.gitops.getChangeRequestState({
            repository: settings.repository,
            id: change.mrId,
            url: change.mrUrl ?? '',
            branch: change.branch ?? '',
          }),
        );
        if (state !== 'merged' && state !== 'closed') return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /** The catalog rule (#34), on the catalogs as they are now; the live state is the one just read. */
  async function catalogRefusal(
    rows: Parameters<typeof addsOnlyAllowedApis>[0],
    environment: string,
    toggles: readonly StagedToggle[],
  ): Promise<AutoMergeRefusal | undefined> {
    let catalogs: LoadedCatalog[] | undefined;
    try {
      catalogs = await options.confirmCatalogs?.();
    } catch {
      catalogs = undefined;
    }
    if (!catalogs) return 'catalog-unconfirmed';
    const enabledServices = rows
      .filter(r => r.state === 'ENABLED')
      .map(r => r.service);
    const allowed = catalogs.every(catalog =>
      addsOnlyAllowedApis(
        mergeProjectApis({
          enabledServices,
          catalog,
          environment,
          exceptions: [],
          pending: [],
          now: now(),
          canToggle: true,
        }),
        toggles,
      ),
    );
    return allowed ? undefined : 'not-only-allowed';
  }

  /**
   * Whether this change may merge by itself, on the state of this moment (#34): the same checks for the preview and
   * for the sending. The first doubt is the answer. `noneOpen` is read by the caller before the file.
   */
  async function autoMergeRefusal(input: {
    projectId: string;
    environment: string | undefined;
    rows: Parameters<typeof addsOnlyAllowedApis>[0];
    toggles: readonly StagedToggle[];
    before: string;
    after: string;
    apisToEnable: readonly string[];
    noneOpen: boolean;
    versioned: boolean;
  }): Promise<AutoMergeRefusal | undefined> {
    const scope = scopeRefusal(
      settings.autoMerge!,
      input.projectId,
      input.environment,
    );
    // An environment gcp-core does not list is told last: the outcome `not_allowed` means nothing else was wrong.
    if (scope && scope !== 'environment-not-allowed') return scope;
    if (!input.noneOpen) return 'open-change';
    if (!input.versioned) return 'file-unversioned';
    if (!addsOnly(input.before, input.after, input.apisToEnable)) {
      return 'file-change';
    }
    return (
      (await catalogRefusal(input.rows, input.environment!, input.toggles)) ??
      scope
    );
  }

  /** The live state of a project the user may change, checked as for a write. */
  async function changeableProject(
    user: UserScope,
    projectId: string,
    permissions: { mayToggle: boolean },
  ) {
    const live = await options.reader.getProjectApis(
      user,
      projectId,
      permissions,
    );
    if (live.status !== 'ok') {
      throw new GcpCoreError('CONFLICT', 'the project state cannot be read', {
        reason: 'project-unreadable',
      });
    }
    if (!live.canToggle) {
      throw new GcpCoreError('FORBIDDEN', 'not allowed to change this project');
    }
    // Server side, on every write, with an explicit level: the list above may come from a cache or a wider scope.
    await options.reader.requireAccess(user, projectId, 'configure');
    return live;
  }

  const projectFile = (projectId: string, environment: string | undefined) =>
    resolveProjectFile({
      patcher: options.patcher,
      projectFiles: settings.projectFiles ?? new Map(),
      projectId,
      environment,
    });

  /**
   * What the sending of this batch would decide now about merging by itself, for the page to announce. Nothing is
   * written; anything that cannot be read or checked announces a review.
   */
  async function preview(
    user: UserScope,
    projectId: string,
    batch: ChangeBatch,
    permissions: { mayToggle: boolean },
  ): Promise<ChangePreviewResponse> {
    const live = await changeableProject(user, projectId, permissions);
    if (!settings.autoMerge || settings.shadowMode) return {};
    const review = { autoMerge: { mayMerge: false } };
    const diff = diffToggleBatch(live.rows, batch.toggles);
    if (!diff.ok) return review;
    const { environment } = live.project;
    try {
      const path = projectFile(projectId, environment);
      const noneOpen = await noOpenChange(
        await options.changes.listOpen(projectId),
      );
      const read = deadline();
      const file = await read(
        options.gitops.readFileVersion(
          settings.repository,
          path,
          settings.targetBranch,
        ),
      );
      const before = file?.content ?? '';
      if (before.trim() === '') return review;
      const after = options.patcher.applyPatch({
        projectId,
        environment,
        currentFileContent: before,
        apisToEnable: diff.apisToEnable,
        apisToDisable: diff.apisToDisable,
        actorEmail: user.email,
      });
      const refusal = await autoMergeRefusal({
        projectId,
        environment,
        rows: live.rows,
        toggles: batch.toggles,
        before,
        after,
        apisToEnable: diff.apisToEnable,
        noneOpen,
        versioned: Boolean(file?.version),
      });
      const { firstAttempt, branchFor } = await branchNames(
        projectId,
        diff,
        before,
      );
      // A file that cannot be written is told before anything is sent: no merge is announced for it.
      const { check } = await checkRepository(
        read,
        projectId,
        firstAttempt,
        attempt =>
          changeInput({
            projectId,
            actorEmail: user.email,
            environment,
            diff,
            path,
            before,
            after,
            version: file?.version,
            branch: branchFor(attempt),
            autoMerge: !refusal,
          }),
      );
      return {
        autoMerge: { mayMerge: !refusal && !check.refusal },
        repositoryCheck: check,
      };
    } catch {
      // The sending reports the error; the announcement only never promises.
      return review;
    }
  }

  /** The duplicate check and the write run under the project lock: two identical posts give one MR and one 409. */
  async function submit(
    user: UserScope,
    projectId: string,
    batch: ChangeBatch,
    permissions: { mayToggle: boolean },
  ): Promise<{
    request: ChangeRequest;
    diff: ToggleBatchDiff;
    repositoryCheck?: RepositoryCheck;
  }> {
    const locked = await lock(projectId, () =>
      submitLocked(user, projectId, batch, permissions),
    );
    if (!locked.acquired) {
      throw new GcpCoreError(
        'CONFLICT',
        'another change is being submitted on this project',
        { reason: 'busy' },
      );
    }
    return locked.result;
  }

  async function submitLocked(
    user: UserScope,
    projectId: string,
    batch: ChangeBatch,
    permissions: { mayToggle: boolean },
  ): Promise<{
    request: ChangeRequest;
    diff: ToggleBatchDiff;
    repositoryCheck?: RepositoryCheck;
  }> {
    const live = await changeableProject(user, projectId, permissions);

    // Compared with the toggles as sent: once pending, the switchboard rows no longer offer them.
    const wantEnable = batch.toggles.filter(t => t.enable).map(t => t.service);
    const wantDisable = batch.toggles
      .filter(t => !t.enable)
      .map(t => t.service);
    const open = await options.changes.listOpen(projectId);
    if (
      open.some(
        change =>
          sameSet(change.apisToEnable, wantEnable) &&
          sameSet(change.apisToDisable, wantDisable),
      )
    ) {
      throw new GcpCoreError('CONFLICT', 'the same batch is already pending', {
        reason: 'duplicate-pending',
      });
    }
    const diff = diffToggleBatch(live.rows, batch.toggles);
    if (!diff.ok) {
      throw new GcpCoreError('INVALID_REQUEST', 'the batch is refused', {
        ...(diff.error ? { error: diff.error } : {}),
        refusals: diff.refusals,
      });
    }

    const { project } = live;
    const base = {
      projectId,
      environment: project.environment,
      actorEmail: user.email,
      kind: 'SELF_SERVICE' as const,
      apisToEnable: diff.apisToEnable,
      apisToDisable: diff.apisToDisable,
      justification: batch.reason,
    };
    /** Before the merge request: a FAILED row and an audit entry with a reason code, then the error. */
    const fail = async (
      error: Error,
      reason: string,
      details: Record<string, unknown> = {},
    ): Promise<never> => {
      await ledger.transaction(async tx => {
        await tx.changes.create({ ...base, status: 'FAILED', now: now() });
        await tx.audit.append({
          actor: user.email,
          action: `${ACTION}.failed`,
          target: projectId,
          reason: batch.reason,
          dryRun: settings.shadowMode,
          details: { reason, ...details },
        });
      });
      throw error;
    };

    let path: string;
    try {
      path = projectFile(projectId, project.environment);
    } catch (error) {
      if (error instanceof SharedProjectFileError) {
        // The other project is named to the operator only, not to the requester.
        options.logger.warn(
          `${GCP_API_ALLOWLIST_PLUGIN_ID}: the IaC file of project ${projectId} is mapped to project ${error.otherProjectId} (gitops.projectFiles): nothing written`,
        );
        return fail(
          new UnprocessableError(
            'the IaC file of the project is mapped to another project',
            { reason: 'iac-file-shared' },
          ),
          'iac-file-shared',
          { file: error.path },
        );
      }
      if (error instanceof PatchError && project.environment === undefined) {
        return fail(
          new UnprocessableError(
            'the project has no environment and the IaC file path needs one',
            { reason: 'environment-missing' },
          ),
          'environment-missing',
        );
      }
      if (error instanceof PatchError) {
        return fail(
          new UnprocessableError('the IaC file path cannot be built', {
            reason: error.code,
          }),
          error.code,
        );
      }
      throw error;
    }

    // Before the file is read, so that a request found merged is in it.
    const autoMergeOn = settings.autoMerge && !settings.shadowMode;
    const noneOpen = autoMergeOn ? await noOpenChange(open) : false;

    // The patch base: content and the commit that last changed it (gcp-core readFileVersion), recorded in the audit
    // so that a reviewer sees which version of the file the diff applies to.
    let before: string;
    let baseCommitSha: string | undefined;
    let version: Awaited<ReturnType<GcpGitOpsProvider['readFileVersion']>>;
    const read = deadline();
    try {
      version = await read(
        options.gitops.readFileVersion(
          settings.repository,
          path,
          settings.targetBranch,
        ),
      );
      before = version?.content ?? '';
      baseCommitSha = version?.commitSha;
    } catch (error) {
      const told = sanitizeProviderError(error, 'read-failed');
      options.logger.warn(
        `${GCP_API_ALLOWLIST_PLUGIN_ID}: the IaC file of project ${projectId} was not read: ${told.message}`,
      );
      return fail(told, String(told.details?.reason), { file: path });
    }
    // Never plan a patch from an empty base: a missing file, or an empty answer (a provider that could not return
    // the content), would write a list holding only this batch and drop every API the file enables today.
    if (before.trim() === '') {
      const simulated = simulatedGit();
      // A simulator holds no file of yours: nobody looked for it, so it is not said missing, nor empty.
      let reason = 'provider-simulated';
      if (!simulated) {
        reason = version === undefined ? 'iac-file-missing' : 'iac-file-empty';
      }
      return fail(
        new GcpCoreError(
          'CONFLICT',
          simulated
            ? nothingTested(simulated)
            : 'the IaC file of the project cannot be patched',
          {
            reason,
            file: path,
            ...(simulated ? { simulated } : {}),
          },
        ),
        reason,
        {
          file: path,
          ...(simulated
            ? {
                repositoryCheck: {
                  checked: false,
                  notChecked: [],
                  simulated,
                },
              }
            : {}),
        },
      );
    }

    let after: string;
    try {
      after = options.patcher.applyPatch({
        projectId,
        environment: project.environment,
        currentFileContent: before,
        apisToEnable: diff.apisToEnable,
        apisToDisable: diff.apisToDisable,
        actorEmail: user.email,
      });
    } catch (error) {
      if (error instanceof PatchError) {
        return fail(
          new GcpCoreError('CONFLICT', 'the IaC file cannot be patched', {
            reason: error.code,
            file: path,
            ...(options.patchMessageIsSafe ? { message: error.message } : {}),
          }),
          error.code,
          { file: path },
        );
      }
      return fail(
        new GcpCoreError('INTERNAL', 'patch failed'),
        'patch-failed',
        {
          file: path,
        },
      );
    }

    const { firstAttempt, branchFor } = await branchNames(
      projectId,
      diff,
      before,
    );
    let branch = branchFor(firstAttempt);
    const changed = [
      ...diff.apisToEnable.map(s => `+${s}`),
      ...diff.apisToDisable.map(s => `-${s}`),
    ];
    const summary = fitList(
      diff.summary,
      changed,
      itsmSummaryMaxLength(projectId),
      inertLengthBound,
    );
    // Decided here again, just before sending; asked only if the sender was also told it may merge.
    let refusal: AutoMergeRefusal | undefined;
    if (autoMergeOn) {
      refusal =
        (await autoMergeRefusal({
          projectId,
          environment: project.environment,
          rows: live.rows,
          toggles: batch.toggles,
          before,
          after,
          apisToEnable: diff.apisToEnable,
          noneOpen,
          versioned: Boolean(version?.version),
        })) ?? (batch.autoMerge === true ? undefined : 'not-announced');
    }
    const askAutoMerge = Boolean(autoMergeOn && !refusal);
    const openInput = (attempt: number): OpenInput => {
      branch = branchFor(attempt);
      return changeInput({
        projectId,
        actorEmail: user.email,
        environment: project.environment,
        diff,
        path,
        before,
        after,
        version: version?.version,
        branch,
        autoMerge: askAutoMerge,
      });
    };

    // A dry run reads the repository through the preview alone: nothing below opens anything in shadow mode.
    let repositoryCheck: RepositoryCheck | undefined;
    if (settings.shadowMode) {
      const { check, error } = await checkRepository(
        read,
        projectId,
        firstAttempt,
        openInput,
      );
      if (error) {
        const reason = String(error.details?.reason);
        options.logger.warn(
          `${GCP_API_ALLOWLIST_PLUGIN_ID}: the dry run of project ${projectId} was refused: ${error.message}`,
        );
        return fail(error, reason, {
          file: path,
          message: error.message,
          repositoryCheck: {
            checked: check.checked,
            notChecked: check.notChecked,
          },
        });
      }
      repositoryCheck = check;
    }

    // shadowWrite's audit entry is held back and written in the transaction of the row it describes.
    const held = holdAudit();
    let written;
    try {
      written = await shadowWrite({
        shadowMode: settings.shadowMode,
        logger: options.logger,
        action: `${ACTION}.open`,
        target: projectId,
        actor: user.email,
        audit: held,
        reason: batch.reason,
        details: {
          branch,
          file: path,
          ...(baseCommitSha ? { baseCommitSha } : {}),
          apisToEnable: diff.apisToEnable,
          apisToDisable: diff.apisToDisable,
          ...(settings.shadowMode
            ? {
                fileChange: fileChangeSummary(before, after),
                repositoryCheck,
                ...simulatedStates(),
              }
            : {}),
        },
        // The provider's error text never reaches shadowWrite's audit entry or the client.
        // Never called in shadow mode.
        write: () =>
          openOnFreeBranch(projectId, firstAttempt, openInput, request =>
            options.gitops.openChangeRequest(request),
          ),
      });
    } catch (error) {
      const why = {
        reason: (error as { details?: { reason?: unknown } })?.details?.reason,
        message: safeErrorSummary(error).message,
      };
      // Our own sentences and reason codes only: no text of the provider reaches the log.
      options.logger.warn(
        `${GCP_API_ALLOWLIST_PLUGIN_ID}: the change of project ${projectId} was not opened: ${why.message}`,
      );
      await ledger.transaction(async tx => {
        const failed = await tx.changes.create({
          ...base,
          status: 'FAILED',
          now: now(),
        });
        await tx.changes.update(failed.id, { branch, now: now() });
        await held.flush(tx.audit, branch, why);
      });
      throw error;
    }

    if (!written.executed || written.result.status !== 'opened') {
      // Shadow mode (ours, gcp-core's or the provider's) or nothing to change: recorded, never pending.
      const shadow =
        !written.executed || written.result.status === 'shadow_skip';
      const decisionReason = shadow ? 'shadow_skip' : 'no_change';
      const row = await ledger.transaction(async tx => {
        const created = await tx.changes.create({
          ...base,
          status: 'REJECTED',
          shadow,
          now: now(),
        });
        await tx.changes.update(created.id, {
          branch,
          decisionReason,
          now: now(),
        });
        await held.flush(tx.audit, branch);
        return created;
      });
      return {
        request: { ...row, branch, decisionReason },
        diff,
        ...(repositoryCheck ? { repositoryCheck } : {}),
      };
    }

    // gcp-core gives '' when the provider's link is not an https URL it keeps (safeLink): no link then.
    const mrUrl = written.result.changeRequest?.url || undefined;
    const mrId = written.result.changeRequest?.id;
    let autoMerge: AutoMergeStatus | undefined;
    if (autoMergeOn) {
      if (askAutoMerge) {
        autoMerge = autoMergeStatus(written.result.autoMerge);
      } else {
        autoMerge =
          refusal === 'environment-not-allowed'
            ? 'not_allowed'
            : 'not_requested';
      }
    }
    // The forge's answer is a snapshot: a request it has merged is not shown as waiting.
    let merged = autoMerge === 'already_merged';
    if (askAutoMerge && !merged && written.result.changeRequest) {
      try {
        merged =
          (await options.gitops.getChangeRequestState(
            written.result.changeRequest,
          )) === 'merged';
      } catch {
        // Unread: the history asks again.
      }
    }
    const status = merged ? 'MERGED' : 'MR_OPEN';
    let row: ChangeRequest;
    try {
      row = await ledger.transaction(async tx => {
        const created = await tx.changes.create({
          ...base,
          status,
          now: now(),
        });
        await tx.changes.update(created.id, {
          branch,
          mrId,
          mrUrl,
          autoMerge,
          now: now(),
        });
        await held.flush(tx.audit, branch);
        if (autoMerge) {
          await tx.audit.append({
            actor: user.email,
            action: `${ACTION}.auto_merge`,
            target: projectId,
            dryRun: false,
            details: {
              requestId: created.id,
              asked: askAutoMerge,
              ...(refusal ? { reason: refusal } : {}),
              outcome: autoMerge,
              merged,
              environment: project.environment,
              mrUrl,
              ...(written.result.warnings?.length
                ? { warnings: written.result.warnings }
                : {}),
            },
          });
        }
        return created;
      });
    } catch {
      // The write succeeded: never report it as failed. The merge request is open; only its record is missing.
      options.logger.error(
        `gcp-api-allowlist: a merge request was opened on ${projectId} but its request row could not be recorded`,
      );
      throw new GcpCoreError(
        'INTERNAL',
        'the merge request is open but its record could not be saved',
        { reason: 'not-recorded', ...(mrUrl ? { mrUrl } : {}) },
      );
    }
    let ticket: { itsmTicketKey?: string; itsmTicketUrl?: string } = {};
    if (settings.recordInItsm) {
      ticket = await recordInItsm(
        user,
        projectId,
        row.id,
        summary,
        diff,
        mrUrl,
      );
    }
    return {
      request: {
        ...row,
        branch,
        mrId,
        mrUrl,
        ...(autoMerge ? { autoMerge } : {}),
        ...ticket,
      },
      diff,
    };
  }

  /** After the MR row: the ticket fields, or the warning audit entry, each in one transaction. */
  async function recordInItsm(
    user: UserScope,
    projectId: string,
    requestId: string,
    summary: string,
    diff: ToggleBatchDiff,
    mrUrl: string | undefined,
  ): Promise<{ itsmTicketKey?: string; itsmTicketUrl?: string }> {
    let result;
    try {
      result = await options.itsm.recordEvent({
        plugin: GCP_API_ALLOWLIST_PLUGIN_ID,
        action: 'api.toggle',
        actorEmail: user.email,
        projectId,
        summary,
        details: itsmDetails(
          options.itsm.id,
          summary,
          diff.apisToEnable,
          diff.apisToDisable,
        ),
        externalUrl: mrUrl,
      });
    } catch {
      result = { status: 'failed' as const };
    }
    if (result.status === 'failed') {
      // The error text of a tracker may hold a URL or a token: it is not copied.
      await ledger.transaction(tx =>
        tx.audit.append({
          actor: user.email,
          action: `${ACTION}.itsm_failed`,
          target: projectId,
          dryRun: false,
          details: { itsm: options.itsm.id, mrUrl, requestId },
        }),
      );
      options.logger.warn(
        `ITSM record failed for a change on ${projectId}; the merge request stays open`,
      );
      return {};
    }
    const ticket = {
      ...(result.ticketKey ? { itsmTicketKey: result.ticketKey } : {}),
      ...(result.ticketUrl ? { itsmTicketUrl: result.ticketUrl } : {}),
    };
    if (Object.keys(ticket).length > 0) {
      await ledger.transaction(tx =>
        tx.changes.update(requestId, { ...ticket, now: now() }),
      );
    }
    return ticket;
  }

  /**
   * The change request of an approved exception (spec §4.3): the same file, patcher, check and shadow boundary as a
   * self-service change, one API added, never merged by itself. The caller holds the project's lock and records the
   * decision: nothing here writes a request row. `audit` takes what shadowWrite records.
   */
  async function openException(input: {
    projectId: string;
    environment: string | undefined;
    requesterEmail: string;
    adminEmail: string;
    service: string;
    requestId: string;
    expiresAt?: Date;
    /** Shadow mode or sample data: the repository is read, nothing is opened. */
    dryRun: boolean;
    audit: AuditLog;
    /** Called with the branch just before anything is written on it, so that it is never lost. */
    onWrite: (branch: string) => Promise<void>;
  }): Promise<{
    outcome: 'opened' | 'dry-run' | 'already-enabled';
    branch?: string;
    mrId?: string;
    mrUrl?: string;
    repositoryCheck?: RepositoryCheck;
  }> {
    const { projectId, environment, service } = input;
    const path = projectFile(projectId, environment);
    const read = deadline();
    let file: Awaited<ReturnType<GcpGitOpsProvider['readFileVersion']>>;
    try {
      file = await read(
        options.gitops.readFileVersion(
          settings.repository,
          path,
          settings.targetBranch,
        ),
      );
    } catch (error) {
      throw sanitizeProviderError(error, 'read-failed');
    }
    const before = file?.content ?? '';
    if (before.trim() === '') {
      throw new GcpCoreError(
        'CONFLICT',
        'the IaC file of the project cannot be patched',
        { reason: file === undefined ? 'iac-file-missing' : 'iac-file-empty' },
      );
    }
    let after: string;
    try {
      after = options.patcher.applyPatch({
        projectId,
        environment,
        currentFileContent: before,
        apisToEnable: [service],
        apisToDisable: [],
        actorEmail: input.requesterEmail,
      });
    } catch (error) {
      if (error instanceof PatchError) {
        throw new GcpCoreError('CONFLICT', 'the IaC file cannot be patched', {
          reason: error.code,
          ...(options.patchMessageIsSafe ? { message: error.message } : {}),
        });
      }
      throw new GcpCoreError('INTERNAL', 'patch failed');
    }
    if (after === before) return { outcome: 'already-enabled' };

    const diff: ToggleBatchDiff = {
      ok: true,
      apisToEnable: [service],
      apisToDisable: [],
      summary: '+1 / -0',
      refusals: [],
      noOps: [],
      warnings: [],
    };
    // One branch per request, whatever the file holds: approving again cannot open a second merge request.
    // One branch per request, whatever the file holds.
    const branch = `${settings.branchPrefix}/${projectId}/exception-${input.requestId}`;
    const openInput = (): OpenInput =>
      changeInput({
        projectId,
        actorEmail: input.requesterEmail,
        environment,
        diff,
        path,
        before,
        after,
        version: file?.version,
        branch,
        autoMerge: false,
        exception: {
          requestId: input.requestId,
          approvedBy: input.adminEmail,
          expiresAt: input.expiresAt,
        },
      });
    const shadow = settings.shadowMode || input.dryRun;
    let repositoryCheck: RepositoryCheck | undefined;
    if (shadow) {
      const { check, error } = await checkRepository(
        read,
        projectId,
        1,
        openInput,
      );
      if (error) throw error;
      repositoryCheck = check;
    }
    /** The provider's own refusals, told as for a change; a taken branch is this request's earlier attempt. */
    const open = async () => {
      await input.onWrite(branch);
      try {
        return await options.gitops.openChangeRequest(openInput());
      } catch (error) {
        const details = (
          error as { details?: { reason?: unknown; branchLeft?: unknown } }
        )?.details;
        if (details?.branchLeft !== undefined) {
          throw branchLeft(error, settings.branchPrefix, projectId);
        }
        if (details?.reason === 'branch_exists') {
          throw new GcpCoreError(
            'CONFLICT',
            `an earlier approval left the branch ${branchInWords(
              branch,
            )}: merge or close its merge request and delete the branch, then approve again`,
            { reason: 'merge-request-exists' },
          );
        }
        if (
          details?.reason === 'file_moved' ||
          details?.reason === FILE_CHANGED
        ) {
          throw fileChanged();
        }
        throw sanitizeProviderError(error, 'open-failed');
      }
    };
    const written = await shadowWrite({
      shadowMode: shadow,
      logger: options.logger,
      action: `${ACTION}.open`,
      target: projectId,
      actor: input.adminEmail,
      audit: input.audit,
      details: {
        branch,
        file: path,
        apisToEnable: [service],
        apisToDisable: [],
        ...(shadow
          ? {
              fileChange: fileChangeSummary(before, after),
              repositoryCheck,
              ...simulatedStates(),
            }
          : {}),
      },
      write: open,
    });
    if (!written.executed || written.result.status === 'shadow_skip') {
      return { outcome: 'dry-run', branch, repositoryCheck };
    }
    if (written.result.status !== 'opened') {
      return { outcome: 'already-enabled' };
    }
    return {
      outcome: 'opened',
      branch,
      mrId: written.result.changeRequest?.id,
      mrUrl: written.result.changeRequest?.url || undefined,
    };
  }

  /** What the forge says of the change request opened for an exception. */
  function exceptionState(request: {
    mrId: string;
    mrUrl?: string;
    branch?: string;
  }) {
    return options.gitops.getChangeRequestState({
      repository: settings.repository,
      id: request.mrId,
      url: request.mrUrl ?? '',
      branch: request.branch ?? '',
    });
  }

  return { submit, preview, openException, exceptionState };
}

export type ChangeSubmitter = ReturnType<typeof createChangeSubmitter>;
