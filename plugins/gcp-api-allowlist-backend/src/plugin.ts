import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import {
  GCP_API_ALLOWLIST_CONFIG_ROOT,
  DryRunReason,
  GCP_API_ALLOWLIST_PLUGIN_ID,
  gcpApiAllowlistPermissions,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  BUILT_IN_PATCHER_IDS,
  BuiltInPatcherId,
  createBuiltInPatcher,
  GcpApiGitOpsPatcher,
  gcpApiGitOpsPatcherExtensionPoint,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-node';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  createDatabaseAuditLog,
  createDatabaseTelemetryRecorder,
  createSimulatedItsmHook,
  createUserIdentityResolver,
  ensureTelemetryTable,
  gcpCoreServiceRef,
  withAdvisoryLock,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Router } from 'express';
import type { Knex } from 'knex';
import { CatalogSnapshot, createCatalogSync } from './catalog/catalogSync';
import {
  CatalogSource,
  createGitCatalogSource,
  createLocalCatalogSource,
  repositoryFromUrl,
} from './catalog/sources';
import { createHistoryTracker } from './changes/history';
import { createDatabaseLedger } from './changes/ledger';
import { createExceptionDecisions } from './changes/decideException';
import { createExceptionRequester } from './changes/requestException';
import { createJournal } from './changes/journal';
import { AutoMergeScope, scopeRefusal } from './changes/autoMerge';
import { hasOwnFile, suspectProjectKeys } from './changes/projectFiles';
import { ChangeLock, createChangeSubmitter } from './changes/submitChanges';
import { changeSubmitterSettings, readAllowlistConfig } from './config';
import { runLockedJob } from './database/jobs';
import { AUDIT_LOG_TABLE, migrateDatabase } from './database/migrations';
import { createStores } from './database/stores';
import {
  AllowlistHealth,
  createHealthState,
  DatabaseCheck,
  healthReport,
} from './health/health';
import {
  TELEMETRY_TABLE,
  trackGitOps,
  trackServiceUsage,
} from './health/telemetry';
import { knownChangeRequests } from './projects/knownChangeRequests';
import { createProjectApiReader } from './projects/projectApis';
import {
  createSimulatedIacProvider,
  projectOfPath,
  simulatedIacFile,
} from './projects/simulatedIac';
import { createSimulatedCatalogServiceUsage } from './projects/simulatedServiceUsage';
import { createApiRouter } from './router/router';

/**
 * Backend plugin of the GCP API allowlist (New Backend System). REST base `/api/gcp-api-allowlist/v1` (SUITE §5).
 * Without a `gcpApiAllowlist` section it serves only `GET /v1/health`.
 *
 * @public
 */
export const gcpApiAllowlistPlugin = createBackendPlugin({
  pluginId: GCP_API_ALLOWLIST_PLUGIN_ID,
  register(env) {
    const customPatchers = new Map<string, GcpApiGitOpsPatcher>();
    env.registerExtensionPoint(gcpApiGitOpsPatcherExtensionPoint, {
      addPatcher(patcher) {
        if (customPatchers.has(patcher.id)) {
          throw new Error(`GitOps patcher ${patcher.id} is already registered`);
        }
        customPatchers.set(patcher.id, patcher);
      },
    });

    env.registerInit({
      deps: {
        httpRouter: coreServices.httpRouter,
        config: coreServices.rootConfig,
        logger: coreServices.logger,
        database: coreServices.database,
        scheduler: coreServices.scheduler,
        permissions: coreServices.permissions,
        permissionsRegistry: coreServices.permissionsRegistry,
        httpAuth: coreServices.httpAuth,
        userInfo: coreServices.userInfo,
        auth: coreServices.auth,
        catalog: catalogServiceRef,
        gcpCore: gcpCoreServiceRef,
      },
      async init(deps) {
        const { httpRouter, config, logger } = deps;
        // The health route answers from the first moment, whatever fails later (issue #10, #11).
        let report = async (): Promise<AllowlistHealth> => ({
          status: 'ok',
          shadowMode: deps.gcpCore.settings.shadowMode,
          modes: { plugin: 'unconfigured' },
          checks: {},
        });
        const health = Router();
        health.get('/v1/health', (_req, res, next) => {
          report().then(body => res.json(body), next);
        });
        httpRouter.use(health);
        httpRouter.addAuthPolicy({
          path: '/v1/health',
          allow: 'unauthenticated',
        });

        const settings = readAllowlistConfig(config);
        if (!settings.configured) {
          logger.warn(
            `${GCP_API_ALLOWLIST_CONFIG_ROOT} is not configured: the plugin starts and does nothing until the section exists`,
          );
          return;
        }

        const suspects = suspectProjectKeys(settings.gitops.projectFiles ?? {});
        if (suspects.length > 0) {
          logger.warn(
            `${GCP_API_ALLOWLIST_CONFIG_ROOT}.gitops.projectFiles: not a project id, so the entry is likely never used: ${suspects
              .map(key => JSON.stringify(key))
              .join(', ')}`,
          );
        }

        const shadowSwitch =
          settings.shadowMode || deps.gcpCore.settings.shadowMode;
        // With shadow mode off, a simulated writer would pretend to open merge requests or tickets: refuse to start.
        const simulatedWriters = [
          ...(settings.simulated
            ? [`${GCP_API_ALLOWLIST_CONFIG_ROOT}.simulated`]
            : []),
          ...(!settings.simulated &&
          deps.gcpCore.settings.gitopsProvider === 'simulated'
            ? ['gcpCore.gitops (simulated provider)']
            : []),
          ...(!settings.simulated &&
          settings.itsm.recordSelfServiceChanges &&
          deps.gcpCore.settings.itsmMode === 'simulated'
            ? ['gcpCore.itsm (simulated mode)']
            : []),
        ];
        if (!shadowSwitch && simulatedWriters.length > 0) {
          throw new Error(
            `Invalid configuration: shadowMode is false but the writes are simulated (${simulatedWriters.join(
              ', ',
            )}); turn shadow mode back on or configure the real providers`,
          );
        }
        // The live states and the drift come from a simulator: this plugin's, or gcp-core's clients (its default).
        const sampleData =
          settings.simulated ||
          deps.gcpCore.settings.clientsMode === 'simulated';
        if (sampleData) {
          logger.warn(
            `${GCP_API_ALLOWLIST_PLUGIN_ID}: sample data: the API states and the drift are invented, whatever the projects, because of ${
              settings.simulated
                ? `${GCP_API_ALLOWLIST_CONFIG_ROOT}.simulated: true`
                : 'gcpCore.clients.mode: simulated (its default)'
            }`,
          );
        }
        // Writes on over made-up states would change real files from what nobody has seen: nothing is sent.
        let dryRunReason: DryRunReason | undefined;
        if (shadowSwitch) dryRunReason = 'shadow-mode';
        else if (sampleData) dryRunReason = 'simulated-states';
        const shadowMode = dryRunReason !== undefined;
        if (dryRunReason === 'simulated-states') {
          logger.warn(
            `${GCP_API_ALLOWLIST_PLUGIN_ID}: nothing is sent although shadow mode is off, because the states of the APIs are simulated; set gcpCore.clients.mode: google to send changes`,
          );
        }
        const modes: Record<string, string> = {
          projects: deps.gcpCore.projects.id,
          serviceUsage: settings.simulated ? 'simulated' : 'gcp-core',
          gitops: settings.simulated ? 'simulated' : deps.gcpCore.gitops.id,
          catalog: settings.catalog.source,
        };
        const healthState = createHealthState();
        let database: DatabaseCheck = 'ok';
        let snapshot: () => Promise<CatalogSnapshot | undefined> = async () =>
          undefined;
        report = async () =>
          healthReport({
            database,
            catalog: await snapshot(),
            resolver: healthState.resolver(),
            shadowMode,
            modes,
          });

        let knex: Knex;
        try {
          knex = await deps.database.getClient();
          await migrateDatabase(knex);
          await ensureTelemetryTable(knex, TELEMETRY_TABLE);
        } catch {
          // No error text: it may carry a host or a user name. The plugin stays up so that the health route says why.
          database = 'unreachable';
          logger.error(
            `${GCP_API_ALLOWLIST_PLUGIN_ID}: the database is unreachable at start; only GET /v1/health is served (degraded) until the backend restarts`,
          );
          return;
        }

        deps.permissionsRegistry.addPermissions(gcpApiAllowlistPermissions);
        const stores = createStores(knex);
        const audit = createDatabaseAuditLog({ knex, table: AUDIT_LOG_TABLE });
        const telemetry = createDatabaseTelemetryRecorder({
          knex,
          table: TELEMETRY_TABLE,
        });
        // The catalog sync below needs the provider, and the simulated services need its catalog.
        const loaded: { sync?: ReturnType<typeof createCatalogSync> } = {};
        const simulatedServices = createSimulatedCatalogServiceUsage(
          () => loaded.sync?.current().catalog,
        );
        const projectOf = projectOfPath(
          settings.gitops.filePathTemplate,
          settings.gitops.projectFiles ?? {},
        );
        const provider = settings.simulated
          ? createSimulatedIacProvider({
              shadowMode,
              fileOf: async path => {
                const projectId = projectOf(path);
                if (!projectId) return undefined;
                return simulatedIacFile(
                  settings.gitops.patcher,
                  settings.gitops.variableName,
                  await simulatedServices.listEnabledServices(projectId),
                );
              },
            })
          : deps.gcpCore.gitops;
        const gitops = trackGitOps(
          knownChangeRequests(provider),
          telemetry,
          'UX',
        );
        const itsm = settings.simulated
          ? createSimulatedItsmHook()
          : deps.gcpCore.itsm;

        const source = catalogSource(
          settings,
          trackGitOps(provider, telemetry, 'JOB'),
        );
        const catalogSync = createCatalogSync({
          source,
          store: stores.catalog,
          logger,
        });
        loaded.sync = catalogSync;
        await catalogSync.restore();
        // Another replica may have synced: read the shared version first (one primary-key read). A failed read is
        // reported as what is in memory.
        snapshot = async () => {
          await catalogSync.refresh().catch(() => undefined);
          return catalogSync.current();
        };
        const syncCatalog = () =>
          runLockedJob({
            knex,
            jobs: stores.jobs,
            job: 'catalog-sync',
            run: async () => {
              const attempt = await catalogSync.syncOnce();
              return {
                outcome: attempt.status,
                details: { issues: attempt.issues.length },
              };
            },
          });
        await deps.scheduler.scheduleTask({
          id: `${GCP_API_ALLOWLIST_PLUGIN_ID}-catalog-sync`,
          frequency: { cron: settings.catalog.syncScheduleCron },
          timeout: { minutes: 5 },
          initialDelay: { seconds: 5 },
          fn: async () => {
            await syncCatalog();
          },
        });

        await deps.scheduler.scheduleTask({
          id: `${GCP_API_ALLOWLIST_PLUGIN_ID}-telemetry-purge`,
          frequency: { hours: 24 },
          timeout: { minutes: 5 },
          initialDelay: { minutes: 1 },
          fn: async () => {
            await telemetry.purge();
          },
        });

        const serviceUsage = trackServiceUsage(
          settings.simulated
            ? simulatedServices
            : deps.gcpCore.clients.serviceUsage,
          telemetry,
          'UX',
        );
        const reader = createProjectApiReader({
          projects: healthState.trackResolver(deps.gcpCore.projects),
          serviceUsage,
          catalog: () => catalogSync.current().catalog,
          openChanges: id => stores.changes.listOpen(id),
          activeExceptions: (id, now) => stores.exceptions.listActive(id, now),
          ignoreServices: settings.driftScan.ignoreServices,
        });

        const patcherId = settings.gitops.patcher;
        const patcher =
          customPatchers.get(patcherId) ??
          ((BUILT_IN_PATCHER_IDS as readonly string[]).includes(patcherId)
            ? createBuiltInPatcher(
                patcherId as BuiltInPatcherId,
                settings.gitops,
              )
            : undefined);
        if (!patcher) {
          throw new Error(
            `Invalid configuration: ${GCP_API_ALLOWLIST_CONFIG_ROOT}.gitops.patcher names no registered patcher`,
          );
        }
        // One submission at a time per project, across replicas (duplicate check and write are atomic).
        const lock: ChangeLock = (projectId, fn) =>
          withAdvisoryLock(
            knex,
            `${GCP_API_ALLOWLIST_PLUGIN_ID}:changes:${projectId}`,
            fn,
          );
        // Request rows and their audit entries commit together.
        const ledger = createDatabaseLedger(knex, AUDIT_LOG_TABLE);
        const targetRepoUrl = settings.gitops.targetRepoUrl;
        const submitterSettings = changeSubmitterSettings(
          config,
          settings,
          shadowMode,
        );
        // #34: this plugin's switch, then gcp-core's per environment (`gcpCore.gitops.autoMerge.environments`).
        const autoMergeOn = settings.gitops.autoMergeAllowedTier && !shadowMode;
        const builtInPatcher = !customPatchers.has(patcherId);
        const autoMergeEnvironments =
          deps.gcpCore.settings.gitopsAutoMergeEnvironments ?? [];
        const projectFiles = new Map(
          Object.entries(settings.gitops.projectFiles ?? {}),
        );
        const autoMergeScope: AutoMergeScope = {
          builtInPatcher,
          checkedProvider: () => gitops.honoursExpectedVersions === true,
          environments: autoMergeEnvironments,
          ownFile: projectId =>
            hasOwnFile(
              projectFiles,
              settings.gitops.filePathTemplate,
              projectId,
            ),
        };
        if (autoMergeOn) {
          if (!builtInPatcher) {
            logger.warn(
              `${GCP_API_ALLOWLIST_CONFIG_ROOT}.gitops.autoMergeAllowedTier has no effect: it needs a built-in patcher`,
            );
          } else if (!autoMergeScope.checkedProvider()) {
            logger.warn(
              `${GCP_API_ALLOWLIST_CONFIG_ROOT}.gitops.autoMergeAllowedTier has no effect: the GitOps provider does not say it honours expectedVersions`,
            );
          } else if (autoMergeEnvironments.length === 0) {
            logger.warn(
              `${GCP_API_ALLOWLIST_CONFIG_ROOT}.gitops.autoMergeAllowedTier has no effect: gcpCore.gitops.autoMerge.environments is empty`,
            );
          }
        }
        const submitter = submitterSettings
          ? createChangeSubmitter({
              reader,
              changes: stores.changes,
              gitops,
              itsm,
              audit,
              logger,
              patcher,
              // A custom patcher's message may quote the file: only a built-in one is passed to the user.
              patchMessageIsSafe: !customPatchers.has(patcherId),
              lock,
              ledger,
              confirmCatalogs: () => catalogSync.confirm(),
              settings: {
                ...submitterSettings,
                ...(dryRunReason ? { dryRunReason } : {}),
                ...(settings.gitops.autoMergeAllowedTier
                  ? { autoMerge: autoMergeScope }
                  : {}),
              },
            })
          : {
              submit: async () => {
                throw new GcpCoreError(
                  'CONFIG_INVALID',
                  `${GCP_API_ALLOWLIST_CONFIG_ROOT}.gitops.targetRepoUrl is not configured`,
                );
              },
              // Nothing can be sent: nothing to announce.
              preview: async () => ({}),
            };

        httpRouter.use(
          createApiRouter({
            httpAuth: deps.httpAuth,
            permissions: deps.permissions,
            identity: createUserIdentityResolver({
              userInfo: deps.userInfo,
              catalog: deps.catalog,
              auth: deps.auth,
              logger,
            }),
            reader,
            submitter,
            journal: createJournal({
              audit,
              changes: stores.changes,
              actions: async () =>
                (
                  await knex(AUDIT_LOG_TABLE)
                    .distinct('action')
                    .orderBy('action')
                ).map(row => row.action as string),
            }),
            decisions: createExceptionDecisions({
              changes: stores.changes,
              ledger,
              audit,
              lock,
              ...('openException' in submitter ? { submitter } : {}),
              catalog: () => catalogSync.current().catalog,
              itsm,
              recordInItsm: settings.itsm.recordExceptionDecisions,
              notifications: deps.gcpCore.notifications,
              enabledServices: projectId =>
                serviceUsage.listEnabledServices(projectId),
              ...(submitterSettings?.requestPageUrl
                ? { pageUrl: submitterSettings.requestPageUrl }
                : {}),
              dryRun: shadowMode,
              ...(dryRunReason ? { dryRunReason } : {}),
              logger,
            }),
            exceptions: createExceptionRequester({
              reader,
              changes: stores.changes,
              audit,
              lock,
              ledger,
            }),
            history: createHistoryTracker({
              changes: stores.changes,
              ledger,
              gitops,
              repository: targetRepoUrl
                ? repositoryFromUrl(targetRepoUrl)
                : undefined,
              // Nothing kept is judged on invented states (ADR 0007).
              ...(sampleData
                ? {}
                : {
                    enabledServices: (projectId: string) =>
                      serviceUsage.listEnabledServices(projectId),
                  }),
              logger,
            }).list,
            shadowMode,
            ...(dryRunReason ? { dryRunReason } : {}),
            ...(dryRunReason ? { dryRunReason } : {}),
            ...(autoMergeOn
              ? {
                  autoMergePossible: (
                    projectId: string,
                    environment: string | undefined,
                  ) => !scopeRefusal(autoMergeScope, projectId, environment),
                }
              : {}),
            catalog: () => catalogSync.current(),
            sampleData,
            ...(dryRunReason ? { dryRunReason } : {}),
            syncCatalog,
            recordSync: (actor, outcome) =>
              audit.append({
                actor,
                action: `${GCP_API_ALLOWLIST_PLUGIN_ID}.catalog.sync`,
                target: '*',
                dryRun: false,
                details: { outcome },
              }),
            refreshCatalog: () => catalogSync.refresh(),
            logger,
          }),
        );
        logger.info(
          `${GCP_API_ALLOWLIST_PLUGIN_ID} started (shadow mode ${
            shadowSwitch ? 'on' : 'off'
          }${
            dryRunReason === 'simulated-states'
              ? ', dry run while the states are simulated'
              : ''
          }, catalog from ${source.describe()}, patcher ${patcher.id})`,
        );
      },
    });
  },
});

function catalogSource(
  settings: ReturnType<typeof readAllowlistConfig>,
  gitops: Parameters<typeof createGitCatalogSource>[0]['gitops'],
): CatalogSource {
  const { catalog } = settings;
  if (!catalog.filePath) {
    throw new Error(
      `Invalid configuration: ${GCP_API_ALLOWLIST_CONFIG_ROOT}.catalog.filePath is required`,
    );
  }
  if (catalog.source === 'local') {
    return createLocalCatalogSource(catalog.filePath);
  }
  if (!catalog.url) {
    throw new Error(
      `Invalid configuration: ${GCP_API_ALLOWLIST_CONFIG_ROOT}.catalog.url is required when catalog.source is git`,
    );
  }
  return createGitCatalogSource({
    gitops,
    url: catalog.url,
    branch: catalog.branch,
    filePath: catalog.filePath,
  });
}
