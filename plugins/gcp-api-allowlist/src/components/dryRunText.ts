import type { DryRunReason } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';

/** The first words of every dry-run notice: that nothing is sent, and why. */
export function dryRunText(reason: DryRunReason | undefined) {
  return reason === 'simulated-states'
    ? 'Dry run: nothing sent, because the states of the APIs are simulated while shadow mode is off (to send changes, set gcpCore.clients.mode: google).'
    : 'Dry run: nothing sent. Shadow mode is on.';
}
