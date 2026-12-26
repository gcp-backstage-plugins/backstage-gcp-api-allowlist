import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  ChangeRequestView,
  ExceptionDecisionResponse,
  GCP_API_ALLOWLIST_PLUGIN_ID,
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
import type { ChangeLock, ChangeSubmitter } from './submitChanges';

const ACTION = `${GCP_API_ALLOWLIST_PLUGIN_ID}.exception`;

/** The approving or rejecting of exception requests by an administrator (spec §4.3, #21). */
export function createExceptionDecisions(options: {
  changes: Pick<Stores['changes'], 'get' | 'listExceptions'>;
  ledger: ChangeLedger;
  audit: Pick<AuditLog, 'append'>;
  lock: ChangeLock;
  /** Absent when `gitops.targetRepoUrl` is not set: nothing can be approved. */
  submitter?: Pick<ChangeSubmitter, 'openException'>;
  catalog: () => LoadedCatalog | undefined;
  itsm: GcpItsmHook;
  /** `itsm.recordExceptionDecisions`. */
  recordInItsm: boolean;
  notifications: NotificationProvider;
  /** The plugin's page, linked from the message. */
  pageUrl?: string;
  shadowMode: boolean;
  logger: LoggerService;
  now?: () => Date;
}) {
  const now = options.now ?? (() => new Date());

  /** The request of an id, still waiting, and not the administrator's own. */
  async function pending(admin: string, id: string) {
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
    // Proposed, pending an operator decision: somebody else decides.
    if (request.actorEmail === admin) {
      throw new GcpCoreError(
        'FORBIDDEN',
        'another administrator has to decide your own request',
        { reason: 'own-request' },
      );
    }
    return request;
  }

  /** One decision at a time on a project; the request is read again under the lock. */
  async function decide<T>(
    admin: string,
    id: string,
    act: (request: ChangeRequestView) => Promise<T>,
  ): Promise<T> {
    const request = await pending(admin, id);
    const locked = await options.lock(request.projectId, async () =>
      act(await pending(admin, id)),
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
      if (options.shadowMode) {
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
    if (!options.recordInItsm) return {};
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
    body: { expiresAt?: string },
  ): Promise<ExceptionDecisionResponse> {
    const expiresAt = body.expiresAt ? new Date(body.expiresAt) : undefined;
    if (expiresAt && expiresAt <= now()) {
      throw new GcpCoreError('INVALID_REQUEST', 'the expiry is in the past', {
        reason: 'expiry-past',
      });
    }
    return decide(admin, id, async request => {
      if (!options.submitter) {
        throw new GcpCoreError(
          'CONFIG_INVALID',
          'gcpApiAllowlist.gitops.targetRepoUrl is not configured',
        );
      }
      const [service] = request.apisToEnable;
      assertStillRestricted(request, service);
      const held: AuditEntry[] = [];
      let opened: Awaited<ReturnType<ChangeSubmitter['openException']>>;
      try {
        opened = await options.submitter.openException({
          projectId: request.projectId,
          environment: request.environment,
          requesterEmail: request.actorEmail,
          adminEmail: admin,
          service,
          audit: {
            append: async (entry: AuditEntry) => {
              held.push(entry);
            },
          } as AuditLog,
        });
      } catch (error) {
        // The request keeps waiting: the cause is fixed, then it is approved again.
        const { code, message } = safeErrorSummary(error);
        await options.audit.append({
          actor: admin,
          action: `${ACTION}.approve_failed`,
          target: request.projectId,
          dryRun: options.shadowMode,
          details: { requestId: request.id, code, message },
        });
        throw error;
      }
      const statuses = {
        opened: 'MR_OPEN',
        'already-enabled': 'APPLIED',
        // Shown as a dry run: recorded, nothing sent.
        'dry-run': 'REJECTED',
      } as const;
      const at = now();
      await record(
        request,
        {
          status: statuses[opened.outcome],
          shadow: opened.outcome === 'dry-run',
          approvedBy: admin,
          branch: opened.branch,
          mrId: opened.mrId,
          mrUrl: opened.mrUrl,
          now: at,
        },
        async tx => {
          await tx.exceptions?.create({
            projectId: request.projectId,
            service,
            approvedBy: admin,
            reason: request.justification ?? '',
            expiresAt,
            changeRequestId: request.id,
            now: at,
          });
          for (const entry of held) await tx.audit.append(entry);
          await tx.audit.append({
            actor: admin,
            action: `${ACTION}.approve`,
            target: request.projectId,
            dryRun: options.shadowMode,
            details: {
              requestId: request.id,
              service,
              outcome: opened.outcome,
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
        `Your request for ${service} on ${request.projectId} was approved${
          expiresAt ? `, until ${expiresAt.toISOString().slice(0, 10)}` : ''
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
    body: { reason: string },
  ): Promise<ExceptionDecisionResponse> {
    return decide(admin, id, async request => {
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

  return {
    list: options.changes.listExceptions,
    approve,
    reject,
  };
}

export type ExceptionDecisions = ReturnType<typeof createExceptionDecisions>;
