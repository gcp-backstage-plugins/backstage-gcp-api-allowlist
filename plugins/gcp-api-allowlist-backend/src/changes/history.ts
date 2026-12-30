import { isGcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  GCP_API_ALLOWLIST_PLUGIN_ID,
  HistoryItem,
  isBatchApplied,
  trackChangeRequest,
  TrackedPipelineState,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import type { GcpGitOpsProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type {
  ChangeRequest,
  ChangeRequestUpdate,
  Stores,
} from '../database/stores';
import type { ChangeLedger } from './ledger';

const HTTPS = /^https:\/\/\S+$/;
/** Projects whose live state is read at once when a page of requests is judged. */
const JUDGED_AT_ONCE = 4;
const JUDGE_TIMEOUT_MS = 5_000;
/** How long a project that refused its live state is left alone by the queue. */
const REFUSED_FOR_MS = 60 * 60 * 1000;

/**
 * Whether a failed read says something of that project only (refused, missing, not accepted), and nothing of the
 * next one. A time-out, the network, a quota, a server error and a failed sign-in are of everybody.
 */
function ofThisProjectOnly(error: unknown) {
  if (!isGcpCoreError(error)) return false;
  const { status, rateLimited } = (error.details ?? {}) as {
    status?: number;
    rateLimited?: boolean;
  };
  if (rateLimited || status === 401 || status === 429) return false;
  if (['NOT_FOUND', 'FORBIDDEN', 'CONFLICT'].includes(error.code)) return true;
  return (
    error.code === 'UPSTREAM_ERROR' &&
    status !== undefined &&
    status >= 400 &&
    status < 500
  );
}

type LiveState =
  | 'unavailable'
  | {
      changeState: 'open' | 'merged' | 'closed';
      pipeline: TrackedPipelineState;
      pipelineUrl?: string;
    };

/**
 * The change history and pipeline tracker (spec §4.2 item 4): the project's latest requests, then its open requests
 * older than those (an open request blocks its APIs whatever its rank), each `MR_OPEN` one
 * refreshed from gcp-core's GitOps provider (merge request state, then pipeline status). A final state read from
 * the provider is stored, so that the request stops blocking its APIs; a provider failure shows `UNKNOWN` and
 * changes nothing. A `MERGED` request becomes `APPLIED` once the live state of the project shows its batch
 * (`enabledServices`, read at most once per list). An `APPLIED` one stored by an earlier version, which could read
 * invented states, is judged once on real ones. Nothing runs in the background: requests are refreshed when somebody
 * reads the history.
 */
export function createHistoryTracker(options: {
  changes: Pick<
    Stores['changes'],
    'listByProject' | 'listOpen' | 'listUnjudgedApplied' | 'listMergedAfter'
  >;
  /** Each stored status and its audit entry are written in one transaction. */
  ledger: ChangeLedger;
  gitops: Pick<
    GcpGitOpsProvider,
    'getChangeRequestState' | 'getPipelineStatus'
  >;
  /** The IaC repository of the merge requests; without one, open requests are not refreshed. */
  repository?: string;
  /**
   * The services really enabled on a project (Service Usage). Left out while the states are samples: nothing is then
   * judged, `MERGED` stays `MERGED`.
   */
  enabledServices?: (projectId: string) => Promise<readonly string[]>;
  logger: LoggerService;
  /** The longest that judging a page of requests waits for the live states. */
  judgeTimeoutMs?: number;
  now?: () => Date;
}) {
  const now = options.now ?? (() => new Date());
  /** Per replica: the projects that refused, and until when the queue does not ask them again. */
  const refused = new Map<string, number>();

  async function live(request: ChangeRequest): Promise<LiveState> {
    const ref = {
      repository: options.repository!,
      id: request.mrId!,
      url: request.mrUrl ?? '',
      branch: request.branch ?? '',
    };
    try {
      const changeState = await options.gitops.getChangeRequestState(ref);
      const pipeline = await options.gitops.getPipelineStatus(ref);
      return {
        changeState,
        pipeline: pipeline.state,
        ...(pipeline.url && HTTPS.test(pipeline.url)
          ? { pipelineUrl: pipeline.url }
          : {}),
      };
    } catch {
      // The provider's error text may hold a URL or a token: it is not logged.
      options.logger.warn(
        `GitOps status unavailable for change request ${request.id}`,
      );
      return 'unavailable';
    }
  }

  /**
   * Stores what the tracker observed, guarded by the status it read: the row update and, for a new status, an audit
   * entry, in one transaction, only if the row still has that status (another read may have stored a later one
   * since). Answers false when nothing was stored: the row moved on, or the write failed (the next read tries again).
   */
  async function store(
    request: ChangeRequest,
    update: Omit<ChangeRequestUpdate, 'now'>,
  ): Promise<boolean> {
    try {
      return await options.ledger.transaction(async tx => {
        const changed = await tx.changes.update(
          request.id,
          { ...update, now: now() },
          { fromStatus: request.status },
        );
        if (changed && update.status && update.status !== request.status) {
          await tx.audit.append({
            actor: GCP_API_ALLOWLIST_PLUGIN_ID,
            action: `${GCP_API_ALLOWLIST_PLUGIN_ID}.change.tracked`,
            target: request.projectId,
            dryRun: false,
            details: {
              requestId: request.id,
              from: request.status,
              to: update.status,
              // What the plugin asked for; the forge's record says who merged.
              ...(request.autoMerge ? { autoMerge: request.autoMerge } : {}),
            },
          });
        }
        return changed;
      });
    } catch {
      options.logger.warn(
        `The status of change request ${request.id} could not be stored`,
      );
      return false;
    }
  }

  async function track(request: ChangeRequest): Promise<HistoryItem> {
    if (request.status !== 'MR_OPEN' || !request.mrId || !options.repository) {
      return {
        ...request,
        gitopsStatus: trackChangeRequest(request).display,
      };
    }
    const state = await live(request);
    const tracked = trackChangeRequest({ ...request, live: state });
    const pipelineUrl = state !== 'unavailable' ? state.pipelineUrl : undefined;
    const update = {
      ...(tracked.persist ? { status: tracked.persist } : {}),
      ...(tracked.persist === 'REJECTED'
        ? { decisionReason: 'closed-without-merge' }
        : {}),
      ...(pipelineUrl && pipelineUrl !== request.pipelineUrl
        ? { pipelineUrl }
        : {}),
    };
    if (Object.keys(update).length === 0) {
      return { ...request, gitopsStatus: tracked.display };
    }
    const stored = await store(request, update);
    return {
      ...request,
      ...(stored ? update : {}),
      gitopsStatus: tracked.display,
    };
  }

  /**
   * Whether later requests account for every API that no longer shows what `item` asked. Only one that was merged
   * can have changed the project (open, refused, failed, waiting and dry runs cannot), and only towards the other
   * state. Ids are the order of the requests.
   */
  function superseded(
    item: ChangeRequest,
    items: ChangeRequest[],
    enabled: readonly string[],
  ) {
    const later = items.filter(
      other =>
        Number(other.id) > Number(item.id) &&
        (other.status === 'MERGED' || other.status === 'APPLIED'),
    );
    const shows = (apisToEnable: string[], apisToDisable: string[]) =>
      isBatchApplied({ apisToEnable, apisToDisable }, enabled);
    return (
      item.apisToEnable.every(
        api =>
          shows([api], []) || later.some(o => o.apisToDisable.includes(api)),
      ) &&
      item.apisToDisable.every(
        api =>
          shows([], [api]) || later.some(o => o.apisToEnable.includes(api)),
      )
    );
  }

  /**
   * `MERGED` rows whose batch the live state shows become `APPLIED`; `APPLIED` rows never judged on real states are
   * confirmed, or go back to `MERGED` (ADR 0007). The live state is read once.
   */
  async function reconcile(
    projectId: string,
    items: HistoryItem[],
  ): Promise<HistoryItem[]> {
    if (!options.enabledServices) return items;
    const unjudged = new Set(
      await options.changes.listUnjudgedApplied(projectId),
    );
    const open = (item: HistoryItem) =>
      item.status === 'MERGED' || unjudged.has(item.id);
    if (!items.some(open)) return items;
    let enabled: readonly string[];
    try {
      enabled = await options.enabledServices(projectId);
    } catch {
      // The error text may name a credential or a URL: it is not logged.
      options.logger.warn(
        `Live state of ${projectId} unavailable: merged requests stay MERGED`,
      );
      return items;
    }
    const out: HistoryItem[] = [];
    for (const item of items) {
      if (!open(item)) {
        out.push(item);
        continue;
      }
      const shown = isBatchApplied(item, enabled);
      if (item.status === 'APPLIED') {
        if (shown || superseded(item, items, enabled)) {
          await store(item, { appliedFromRealState: true });
          out.push(item);
        } else {
          const stored = await store(item, { status: 'MERGED' });
          out.push(
            stored
              ? { ...item, status: 'MERGED', gitopsStatus: 'MERGED' }
              : item,
          );
        }
        continue;
      }
      const stored =
        shown &&
        (await store(item, {
          status: 'APPLIED',
          appliedFromRealState: true,
        }));
      out.push(
        stored ? { ...item, status: 'APPLIED', gitopsStatus: 'APPLIED' } : item,
      );
    }
    return out;
  }

  async function list(
    projectId: string,
    limit: number,
  ): Promise<HistoryItem[]> {
    const latest = await options.changes.listByProject(projectId, limit);
    const shown = new Set(latest.map(r => r.id));
    const older = (await options.changes.listOpen(projectId)).filter(
      r => !shown.has(r.id),
    );
    const requests = [...latest, ...older];
    // Few open requests per project: refreshed one after the other to stay under the provider's rate limits.
    const items: HistoryItem[] = [];
    for (const request of requests) items.push(await track(request));
    return reconcile(projectId, items);
  }

  /** Confirms an `APPLIED` request on the live state, or takes it back to `MERGED` (ADR 0007). */
  async function judgeApplied(
    item: ChangeRequest,
    later: ChangeRequest[],
    enabled: readonly string[],
  ) {
    const holds =
      isBatchApplied(item, enabled) || superseded(item, later, enabled);
    const stored = await store(
      item,
      holds ? { appliedFromRealState: true } : { status: 'MERGED' },
    );
    return { holds, stored };
  }

  /**
   * Judges the never judged applied requests among `requests`, for a view that shows them outside their project's
   * history (the administration queue). Only the projects that have one are asked, {@link JUDGED_AT_ONCE} at a
   * time; the first failure, or the time limit of the page, ends the asking. `unchecked`: the ids left as they were,
   * not to be shown as checked.
   */
  async function judge(
    requests: ChangeRequest[],
  ): Promise<{ unchecked: string[] }> {
    const applied = new Map<string, ChangeRequest[]>();
    for (const r of requests.filter(q => q.status === 'APPLIED')) {
      applied.set(r.projectId, [...(applied.get(r.projectId) ?? []), r]);
    }
    const todo: Array<[string, ChangeRequest[]]> = [];
    const unchecked: string[] = [];
    const leave = (items: ChangeRequest[]) =>
      unchecked.push(...items.map(i => i.id));
    for (const [projectId, items] of applied) {
      const unjudged = new Set(
        await options.changes.listUnjudgedApplied(projectId),
      );
      const left = items.filter(i => unjudged.has(i.id));
      if (left.length === 0) continue;
      if ((refused.get(projectId) ?? 0) > now().getTime()) leave(left);
      else todo.push([projectId, left]);
    }
    const read = options.enabledServices;
    if (!read) {
      todo.forEach(([, items]) => leave(items));
      return { unchecked };
    }
    const end = Date.now() + (options.judgeTimeoutMs ?? JUDGE_TIMEOUT_MS);
    /** The live state of a project, or a failure once the page's time is over. */
    const within = async (projectId: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('timeout')),
          Math.max(0, end - Date.now()),
        );
      });
      try {
        return await Promise.race([read(projectId), late]);
      } finally {
        clearTimeout(timer);
      }
    };
    let next = 0;
    let stopped = false;
    const worker = async () => {
      while (!stopped && next < todo.length) {
        const [projectId, items] = todo[next++];
        let enabled: readonly string[];
        try {
          enabled = await within(projectId);
        } catch (error) {
          // The error text may name a credential or a URL: it is not logged.
          leave(items);
          if (ofThisProjectOnly(error)) {
            refused.set(projectId, now().getTime() + REFUSED_FOR_MS);
            options.logger.warn(
              `Live state of ${projectId} refused: its applied requests are not checked`,
            );
            continue;
          }
          options.logger.warn(
            `Live state of ${projectId} unavailable: its applied requests are not checked, and no other project is asked`,
          );
          stopped = true;
          return;
        }
        const first = items.reduce((a, b) =>
          Number(a.id) < Number(b.id) ? a : b,
        );
        const later = await options.changes.listMergedAfter(
          projectId,
          first.id,
        );
        for (const item of items) {
          const { holds, stored } = await judgeApplied(item, later, enabled);
          // A demotion that was not written would still read as applied.
          if (!holds && !stored) leave([item]);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(JUDGED_AT_ONCE, todo.length) }, worker),
    );
    todo.slice(next).forEach(([, items]) => leave(items));
    unchecked.sort((a, b) => Number(a) - Number(b));
    return { unchecked };
  }

  return { list, judge };
}

export type HistoryTracker = ReturnType<typeof createHistoryTracker>;
