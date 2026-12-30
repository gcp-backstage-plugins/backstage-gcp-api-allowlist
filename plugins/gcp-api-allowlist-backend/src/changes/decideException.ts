import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  ChangeRequestView,
  ExceptionDecisionResponse,
  DryRunReason,
  GCP_API_ALLOWLIST_PLUGIN_ID,
  isBatchApplied,
  LoadedCatalog,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  AuditEntry,
  GcpCoreError,
  safeErrorSummary,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type {
  AuditLog,
  GcpItsmHook,
  NotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Stores } from '../database/stores';
import type { ChangeLedger } from './ledger';
import {
  branchInWords,
  ChangeLock,
  ChangeSubmitter,
  FILE_CHANGED,
} from './submitChanges';

const ACTION = `${GCP_API_ALLOWLIST_PLUGIN_ID}.exception`;

/** The approving or rejecting of exception requests by an administrator (spec §4.3, #21). */
export function createExceptionDecisions(options: {
  changes: Pick<Stores['changes'], 'get' | 'listExceptions'>;
  ledger: ChangeLedger;
  audit: Pick<AuditLog, 'append'>;
  lock: ChangeLock;
  /** Absent when `gitops.targetRepoUrl` is not set: nothing can be approved. */
  submitter?: Pick<ChangeSubmitter, 'openException' | 'exceptionState'>;
  catalog: () => LoadedCatalog | undefined;
  itsm: GcpItsmHook;
  /** `itsm.recordExceptionDecisions`. */
  recordInItsm: boolean;
  notifications: NotificationProvider;
  /** The plugin's page, linked from the message. */
  pageUrl?: string;
  /** Shadow mode, the plugin's or gcp-core's, or sample data: no effect leaves the plugin. */
  dryRun: boolean;
  dryRunReason?: DryRunReason;
  /** The services the project really has (Service Usage), for "applied" (ADR 0007). */
  enabledServices: (projectId: string) => Promise<readonly string[]>;
  logger: LoggerService;
  /** Judges the never judged applied requests of a page, and says which it could not (`HistoryTracker.judge`). */
  judgeApplied?: (
    requests: ChangeRequestView[],
  ) => Promise<{ unchecked: string[] }>;
  now?: () => Date;
}) {
  const now = options.now ?? (() => new Date());

  /** The request of an id, still waiting. Whose it is does not matter: its own requester may decide it. */
  async function pending(id: string) {
    const request = /^\d{1,15}$/.test(id)
      ? await options.changes.get(id)
      : undefined;
    if (!request || request.kind !== 'EXCEPTION') {
      throw new GcpCoreError('NOT_FOUND', 'exception request not found');
    }
    if (request.status !== 'PENDING_APPROVAL') {
      throw new GcpCoreError('CONFLICT', 'the request is already decided', {
        reason: 'already-decided',
      });
    }
    return request;
  }

  /** One decision at a time on a project; the request is read again under the lock. */
  async function decide<T>(
    id: string,
    act: (request: ChangeRequestView) => Promise<T>,
  ): Promise<T> {
    const request = await pending(id);
    const locked = await options.lock(request.projectId, async () =>
      act(await pending(id)),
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

  /** The catalog of now still asks for an exception for this API: else there is nothing left to approve. */
  function assertStillRestricted(request: ChangeRequestView, service: string) {
    const entry = options
      .catalog()
      ?.entries.find(e => e.service.toLowerCase() === service.toLowerCase());
    const environments = entry?.environments;
    if (
      entry?.tier !== 'restricted' ||
      (environments &&
        !(request.environment && environments.includes(request.environment)))
    ) {
      throw new GcpCoreError(
        'CONFLICT',
        'the catalog no longer offers this API by exception on this project: reject the request',
        { reason: 'tier-changed' },
      );
    }
  }

  /** The requester is told, never in shadow mode. The outcome is audited, never an address. */
  async function tell(
    admin: string,
    request: ChangeRequestView,
    subject: string,
    text: string,
  ) {
    let result;
    try {
      if (options.dryRun) {
        // The plugin's switch alone keeps the message here: gcp-core's may be off.
        result = { status: 'skipped' as const, reason: 'shadow' as const };
      } else
        result = await options.notifications.send({
          to: [request.actorEmail],
          subject,
          text,
          ...(options.pageUrl
            ? {
                link: `${options.pageUrl}?project=${encodeURIComponent(
                  request.projectId,
                )}`,
              }
            : {}),
          topic: `${GCP_API_ALLOWLIST_PLUGIN_ID}.exception`,
        });
    } catch (error) {
      result = {
        status: 'failed' as const,
        error: safeErrorSummary(error).code,
      };
    }
    await options.audit.append({
      actor: admin,
      action: `${ACTION}.notify`,
      target: request.projectId,
      dryRun: result.status !== 'sent',
      details: {
        requestId: request.id,
        outcome: result.status,
        ...('reason' in result ? { reason: result.reason } : {}),
      },
    });
  }

  async function ticket(
    admin: string,
    request: ChangeRequestView,
    action: 'api.exception.approve' | 'api.exception.reject',
    mrUrl?: string,
  ) {
    if (!options.recordInItsm || options.dryRun) return {};
    const result = await options.itsm
      .recordEvent({
        plugin: GCP_API_ALLOWLIST_PLUGIN_ID,
        action,
        actorEmail: admin,
        projectId: request.projectId,
        summary: `${
          action === 'api.exception.approve' ? 'Approved' : 'Rejected'
        }: exception for ${request.apisToEnable.join(', ')}`,
        details: { apis: request.apisToEnable },
        externalUrl: mrUrl,
      })
      .catch(() => ({ status: 'failed' as const }));
    if (result.status === 'failed') {
      // The tracker's text may hold a URL or a token: it is not copied.
      options.logger.warn(
        `ITSM record failed for an exception decision on ${request.projectId}; the decision stands`,
      );
      await options.audit.append({
        actor: admin,
        action: `${ACTION}.itsm_failed`,
        target: request.projectId,
        dryRun: false,
        details: { requestId: request.id, itsm: options.itsm.id },
      });
      return {};
    }
    return {
      ...('ticketKey' in result && result.ticketKey
        ? { itsmTicketKey: result.ticketKey }
        : {}),
      ...('ticketUrl' in result && result.ticketUrl
        ? { itsmTicketUrl: result.ticketUrl }
        : {}),
    };
  }

  /**
   * The merge request of an approval. Its address is kept on the waiting request as soon as it exists: when what
   * follows fails, approving again takes this one.
   */
  async function open(
    admin: string,
    request: ChangeRequestView,
    service: string,
    expiresAt: Date | undefined,
    audit: AuditLog,
  ): Promise<Awaited<ReturnType<ChangeSubmitter['openException']>>> {
    // Already opened by an approval that failed afterwards: that one, unless somebody closed it since.
    if (request.mrId && (await stateOf(request)) !== 'closed') {
      return {
        outcome: 'opened',
        mrId: request.mrId,
        mrUrl: request.mrUrl,
      };
    }
    /** Keeps what is known of the merge request on the waiting request. */
    const keep = (update: { branch?: string; mrId?: string; mrUrl?: string }) =>
      options.ledger.transaction(async tx => {
        await tx.changes.update(
          request.id,
          { ...update, now: now() },
          { fromStatus: 'PENDING_APPROVAL' },
        );
      });
    let noted = false;
    let opened: Awaited<ReturnType<ChangeSubmitter['openException']>>;
    try {
      opened = await options.submitter!.openException({
        projectId: request.projectId,
        environment: request.environment,
        requesterEmail: request.actorEmail,
        adminEmail: admin,
        service,
        requestId: request.id,
        expiresAt,
        dryRun: options.dryRun,
        audit,
        onWrite: async branch => {
          noted = !request.branch;
          await keep({ branch });
        },
      });
    } catch (error) {
      // The file had moved: the provider wrote nothing, there is no branch to remember. Else it may have.
      const reason = (error as { details?: { reason?: unknown } })?.details
        ?.reason;
      if (noted && reason === FILE_CHANGED) await keep({ branch: '' });
      throw error;
    }
    if (opened.outcome === 'opened') {
      await keep({
        branch: opened.branch,
        mrId: opened.mrId,
        mrUrl: opened.mrUrl,
      });
    }
    return opened;
  }

  /** What the forge says of the merge request of an earlier approval. */
  async function stateOf(request: ChangeRequestView) {
    try {
      return await options.submitter!.exceptionState({
        ...request,
        mrId: request.mrId!,
      });
    } catch {
      return 'unreadable';
    }
  }

  const refusedFor = (
    reason: string,
    request: ChangeRequestView,
    words: string,
  ) =>
    new GcpCoreError(
      'CONFLICT',
      `${words} (branch ${branchInWords(request.branch ?? '')})`,
      { reason },
    );

  /**
   * Proposed, pending an operator decision: a request is rejected only when no merge request of its approval can
   * still be merged, so that the requester never reads "rejected" while the change may happen.
   */
  async function assertNothingLeftOpen(
    request: ChangeRequestView,
    saidClosed: boolean | undefined,
  ) {
    // Whether the rejection rests on what the administrator says they checked.
    let taken = false;
    if (request.mrId) {
      const state = options.submitter ? await stateOf(request) : 'unreadable';
      if (state === 'merged') {
        throw refusedFor(
          'merge-request-merged',
          request,
          'the merge request of an earlier approval is merged: approve the request to record it',
        );
      }
      if (state === 'open') {
        throw refusedFor(
          'merge-request-open',
          request,
          'the merge request of an earlier approval is open: close it, then reject',
        );
      }
      // Deleted, or the forge is down: the request must not wait for ever.
      taken = state === 'unreadable';
      if (state === 'unreadable' && !saidClosed) {
        throw refusedFor(
          'merge-request-unreadable',
          request,
          'the merge request of an earlier approval cannot be read: check that it is neither open nor merged, then say so',
        );
      }
    } else if (request.branch) {
      if (!saidClosed) {
        throw refusedFor(
          'merge-request-unknown',
          request,
          'an earlier approval may have opened a merge request: check that none of its branch is open or merged, then say so',
        );
      }
      taken = true;
    }
    return taken;
  }

  /** `APPLIED` only when the live state shows the API (ADR 0007); unread, it is merged and no more. */
  async function listed(request: ChangeRequestView) {
    try {
      const enabled = await options.enabledServices(request.projectId);
      return isBatchApplied(request, enabled) ? 'APPLIED' : 'MERGED';
    } catch {
      return 'MERGED';
    }
  }

  /** Writes the decision: the row (only if still pending), the exception of an approval, the audit. */
  async function record(
    request: ChangeRequestView,
    update: Parameters<Stores['changes']['update']>[1],
    write: (
      tx: Parameters<Parameters<ChangeLedger['transaction']>[0]>[0],
    ) => Promise<void>,
  ) {
    await options.ledger.transaction(async tx => {
      const done = await tx.changes.update(request.id, update, {
        fromStatus: 'PENDING_APPROVAL',
      });
      if (!done) {
        throw new GcpCoreError('CONFLICT', 'the request is already decided', {
          reason: 'already-decided',
        });
      }
      await write(tx);
    });
  }

  async function approve(
    admin: string,
    id: string,
    body: { expiresAt: string | null },
  ): Promise<ExceptionDecisionResponse> {
    const expiresAt = body.expiresAt ? new Date(body.expiresAt) : undefined;
    if (expiresAt && expiresAt <= now()) {
      throw new GcpCoreError('INVALID_REQUEST', 'the expiry is in the past', {
        reason: 'expiry-past',
      });
    }
    return decide(id, async request => {
      if (!options.submitter) {
        throw new GcpCoreError(
          'CONFIG_INVALID',
          'gcpApiAllowlist.gitops.targetRepoUrl is not configured',
        );
      }
      const [service] = request.apisToEnable;
      // What is already written is recorded whatever the catalog says by now.
      if (!request.mrId) assertStillRestricted(request, service);
      // A dry run would read as "rejected" while the change of an earlier approval may still be merged.
      if (options.dryRun && (request.mrId || request.branch)) {
        throw refusedFor(
          'merge-request-open',
          request,
          'writes are off and an earlier approval left a merge request: turn them on to record it, or close it and reject',
        );
      }
      const held: AuditEntry[] = [];
      let opened: Awaited<ReturnType<ChangeSubmitter['openException']>>;
      try {
        opened = await open(admin, request, service, expiresAt, {
          append: async (entry: AuditEntry) => {
            held.push(entry);
          },
        } as AuditLog);
      } catch (error) {
        // The request keeps waiting: the cause is fixed, then it is approved again.
        const { code, message } = safeErrorSummary(error);
        await options.audit.append({
          actor: admin,
          action: `${ACTION}.approve_failed`,
          target: request.projectId,
          dryRun: options.dryRun,
          details: {
            requestId: request.id,
            ownRequest: request.actorEmail === admin,
            code,
            message,
          },
        });
        throw error;
      }
      // A dry run is recorded as one, and leaves no exception behind: the request is to be made again once the
      // writes are on.
      const dry = options.dryRun || opened.outcome === 'dry-run';
      let status: 'REJECTED' | 'MR_OPEN' | 'APPLIED' | 'MERGED' = 'MR_OPEN';
      if (dry) status = 'REJECTED';
      else if (opened.outcome === 'already-enabled') {
        status = await listed(request);
      }
      const at = now();
      await record(
        request,
        {
          status,
          shadow: dry,
          approvedBy: admin,
          // Read on real states: a dry run never gets here as applied.
          ...(status === 'APPLIED' ? { appliedFromRealState: true } : {}),
          ...(opened.branch ? { branch: opened.branch } : {}),
          ...(opened.mrId ? { mrId: opened.mrId } : {}),
          ...(opened.mrUrl ? { mrUrl: opened.mrUrl } : {}),
          now: at,
        },
        async tx => {
          if (!dry) {
            await tx.exceptions?.create({
              projectId: request.projectId,
              service,
              approvedBy: admin,
              reason: request.justification ?? '',
              expiresAt,
              changeRequestId: request.id,
              now: at,
            });
          }
          for (const entry of held) await tx.audit.append(entry);
          await tx.audit.append({
            actor: admin,
            action: `${ACTION}.approve`,
            target: request.projectId,
            dryRun: dry,
            details: {
              requestId: request.id,
              service,
              ownRequest: request.actorEmail === admin,
              outcome: dry ? 'dry-run' : opened.outcome,
              ...(options.dryRunReason === 'simulated-states'
                ? { dryRunReason: options.dryRunReason }
                : {}),
              ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
              ...(opened.mrUrl ? { mrUrl: opened.mrUrl } : {}),
            },
          });
        },
      );
      const tracked = await ticket(
        admin,
        request,
        'api.exception.approve',
        opened.mrUrl,
      );
      if (Object.keys(tracked).length > 0) {
        await options.ledger.transaction(tx =>
          tx.changes.update(request.id, { ...tracked, now: now() }),
        );
      }
      await tell(
        admin,
        request,
        `Exception approved: ${service} on ${request.projectId}`,
        `Your exception for ${service} on ${request.projectId} was approved${
          expiresAt
            ? `, until ${expiresAt
                .toISOString()
                .slice(
                  0,
                  10,
                )}. The expiry disables nothing by itself: ask for the API to be disabled when you no longer need it`
            : ''
        }.`,
      );
      return {
        request: (await options.changes.get(request.id))!,
        ...(opened.repositoryCheck
          ? { repositoryCheck: opened.repositoryCheck }
          : {}),
      };
    });
  }

  async function reject(
    admin: string,
    id: string,
    body: { reason: string; mergeRequestClosed?: boolean },
  ): Promise<ExceptionDecisionResponse> {
    return decide(id, async request => {
      const confirmed = await assertNothingLeftOpen(
        request,
        body.mergeRequestClosed,
      );
      await record(
        request,
        { status: 'REJECTED', decisionReason: body.reason, now: now() },
        async tx => {
          await tx.audit.append({
            actor: admin,
            action: `${ACTION}.reject`,
            target: request.projectId,
            reason: body.reason,
            dryRun: false,
            details: {
              requestId: request.id,
              service: request.apisToEnable[0],
              ownRequest: request.actorEmail === admin,
              ...(confirmed ? { mergeRequestClosed: true } : {}),
            },
          });
        },
      );
      const tracked = await ticket(admin, request, 'api.exception.reject');
      if (Object.keys(tracked).length > 0) {
        await options.ledger.transaction(tx =>
          tx.changes.update(request.id, { ...tracked, now: now() }),
        );
      }
      const [service] = request.apisToEnable;
      await tell(
        admin,
        request,
        `Exception rejected: ${service} on ${request.projectId}`,
        `Your request for ${service} on ${request.projectId} was rejected: ${body.reason}`,
      );
      return { request: (await options.changes.get(request.id))! };
    });
  }

  /** The queue. A decided request shown `APPLIED` was checked on real states, or is listed as unchecked. */
  async function list(
    query: Parameters<Stores['changes']['listExceptions']>[0],
  ) {
    const page = await options.changes.listExceptions(query);
    if (
      !options.judgeApplied ||
      !page.items.some(i => i.status === 'APPLIED')
    ) {
      return page;
    }
    const { unchecked } = await options.judgeApplied(page.items);
    const read = await options.changes.listExceptions(query);
    // Another view may have judged one meanwhile: only what still reads as applied is marked.
    const still = unchecked.filter(id =>
      read.items.some(i => i.id === id && i.status === 'APPLIED'),
    );
    return { ...read, ...(still.length > 0 ? { unchecked: still } : {}) };
  }

  return {
    list,
    approve,
    reject,
  };
}

export type ExceptionDecisions = ReturnType<typeof createExceptionDecisions>;
