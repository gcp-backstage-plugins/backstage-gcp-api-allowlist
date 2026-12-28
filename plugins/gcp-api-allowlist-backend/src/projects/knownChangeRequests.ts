import type { GcpGitOpsProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';

/**
 * gcp-core's simulated provider answers "closed" for a change request it never opened, or forgot when the backend
 * restarted. That is not known: such a request cannot be read. Any other provider is returned as it is.
 */
export function knownChangeRequests(
  provider: GcpGitOpsProvider,
): GcpGitOpsProvider {
  if (provider.id !== 'simulated') return provider;
  // Delegation, not a copy: a copy would not carry what gcp-core leaves non-enumerable.
  return Object.create(provider, {
    getChangeRequestState: {
      value: async (
        ref: Parameters<GcpGitOpsProvider['getChangeRequestState']>[0],
      ) => {
        if ((await provider.getPipelineStatus(ref)).state === 'unknown') {
          throw new Error(
            `the simulator does not know change request ${ref.id}`,
          );
        }
        return provider.getChangeRequestState(ref);
      },
    },
  });
}
