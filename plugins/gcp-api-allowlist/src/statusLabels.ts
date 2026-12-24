import type { GitOpsTrackingStatus } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';

/** The plain words of every status the screens show. The API keeps its own names. */
const LABELS: Record<GitOpsTrackingStatus | 'UNCATALOGED_DRIFT', string> = {
  PENDING_APPROVAL: 'Waiting for approval',
  MR_OPEN: 'Merge request open',
  PIPELINE_RUNNING: 'Pipeline running',
  MERGED: 'Merged, not applied yet',
  APPLIED: 'Applied',
  REJECTED: 'Rejected',
  FAILED: 'Failed',
  UNKNOWN: 'Status unknown',
  DRY_RUN: 'Dry run, nothing sent',
  // An enabled API that the catalog does not list.
  UNCATALOGED_DRIFT: 'Not in the catalog',
};

/** The words for `status`; a status this version does not know is shown as is. */
export function statusLabel(status: string): string {
  return Object.prototype.hasOwnProperty.call(LABELS, status)
    ? LABELS[status as keyof typeof LABELS]
    : status;
}
