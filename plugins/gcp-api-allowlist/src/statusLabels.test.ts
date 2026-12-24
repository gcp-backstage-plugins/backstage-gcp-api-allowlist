import { CHANGE_REQUEST_STATUSES } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { statusLabel } from './statusLabels';

describe('statusLabel', () => {
  it.each([
    ['PENDING_APPROVAL', 'Waiting for approval'],
    ['MR_OPEN', 'Merge request open'],
    ['PIPELINE_RUNNING', 'Pipeline running'],
    ['MERGED', 'Merged, not applied yet'],
    ['APPLIED', 'Applied'],
    ['REJECTED', 'Rejected'],
    ['FAILED', 'Failed'],
    ['UNKNOWN', 'Status unknown'],
    ['DRY_RUN', 'Dry run, nothing sent'],
    ['UNCATALOGED_DRIFT', 'Not in the catalog'],
  ])('says %s in plain words', (status, words) => {
    expect(statusLabel(status)).toBe(words);
  });

  it('has words for every stored status', () => {
    for (const status of CHANGE_REQUEST_STATUSES) {
      expect(statusLabel(status)).not.toBe(status);
    }
  });

  it.each(['SOMETHING_NEW', 'constructor', ''])(
    'shows the unknown status %p as is',
    status => {
      expect(statusLabel(status)).toBe(status);
    },
  );
});
