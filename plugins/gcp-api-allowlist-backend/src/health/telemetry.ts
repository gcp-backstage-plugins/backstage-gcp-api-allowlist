import type { TelemetryOrigin } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type {
  GcpGitOpsProvider,
  ServiceUsageClient,
  TelemetryRecorder,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';

/** The plugin's outbound call telemetry table (SUITE §5: `<prefix>_call_telemetry`, 10-day retention). */
export const TELEMETRY_TABLE = 'api_call_telemetry';

/**
 * Service Usage calls timed into the telemetry (SUITE §5): target and operation names only, never a project id or
 * a payload. Operation names follow the REST methods
 * (https://docs.cloud.google.com/service-usage/docs/reference/rest/v1/services).
 */
export function trackServiceUsage(
  client: ServiceUsageClient,
  recorder: TelemetryRecorder,
  origin: TelemetryOrigin,
): ServiceUsageClient {
  const call = <T>(operation: string, fn: () => Promise<T>) =>
    recorder.track({ target: 'serviceusage', operation, origin }, fn);
  return {
    listEnabledServices: projectId =>
      call('services.list', () => client.listEnabledServices(projectId)),
    getServiceState: (projectId, service) =>
      call('services.get', () => client.getServiceState(projectId, service)),
    enableService: (projectId, service) =>
      call('services.enable', () => client.enableService(projectId, service)),
    disableService: (projectId, service, options) =>
      call('services.disable', () =>
        client.disableService(projectId, service, options),
      ),
  };
}

/** GitOps provider calls timed into the telemetry, under the target `gitops` and the method name. */
export function trackGitOps(
  provider: GcpGitOpsProvider,
  recorder: TelemetryRecorder,
  origin: TelemetryOrigin,
): GcpGitOpsProvider {
  const call = <T>(operation: string, fn: () => Promise<T>) =>
    recorder.track({ target: 'gitops', operation, origin }, fn);
  const preview = provider.previewChangeRequest?.bind(provider);
  return {
    id: provider.id,
    // Absent stays absent: it says that the repository cannot be checked.
    ...(preview
      ? {
          previewChangeRequest: input =>
            call('previewChangeRequest', () => preview(input)),
        }
      : {}),
    // Read at each access, as gcp-core gives it (a getter that a spread would not copy).
    get honoursExpectedVersions() {
      return provider.honoursExpectedVersions;
    },
    readFile: (repository, path, ref) =>
      call('readFile', () => provider.readFile(repository, path, ref)),
    readFileVersion: (repository, path, ref) =>
      call('readFileVersion', () =>
        provider.readFileVersion(repository, path, ref),
      ),
    openChangeRequest: input =>
      call('openChangeRequest', () => provider.openChangeRequest(input)),
    getChangeRequestState: ref =>
      call('getChangeRequestState', () => provider.getChangeRequestState(ref)),
    getPipelineStatus: ref =>
      call('getPipelineStatus', () => provider.getPipelineStatus(ref)),
  };
}
