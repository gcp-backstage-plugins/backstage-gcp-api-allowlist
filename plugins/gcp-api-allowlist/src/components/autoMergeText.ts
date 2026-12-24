import type {
  AutoMergeStatus,
  ChangeRequestStatus,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';

// What became of the auto-merge of a request (#34), in plain words. `waiting` while the request is open, `merged`
// once it is: the plugin knows what it asked, not who pressed the button.
const WORDS: Record<AutoMergeStatus, { waiting: string; merged: string }> = {
  enabled: {
    waiting:
      "It was set to merge by itself once the Git provider's own rules are met (pipeline, and approvals where it asks for them); the merge request shows whether it still is.",
    merged:
      'Merged, with merging by itself asked by this plugin: the merge request shows who or what merged it.',
  },
  already_set: {
    waiting:
      'Somebody else had already set it to merge by itself once its checks pass; the merge request shows whether it still is.',
    merged: 'Merged; somebody else had set it to merge by itself.',
  },
  already_merged: {
    waiting: 'Somebody else had merged it before this plugin asked.',
    merged: 'Somebody else had merged it before this plugin asked.',
  },
  unknown: {
    waiting:
      'Whether it merges by itself is not confirmed: check the merge request.',
    merged: 'Merged; the merge request shows whether by itself or by a person.',
  },
  not_confirmed: {
    waiting:
      'Whether it merges by itself is not confirmed: check the merge request.',
    merged: 'Merged; the merge request shows whether by itself or by a person.',
  },
  unsupported_or_blocked: {
    waiting:
      'It could not be set to merge by itself: somebody has to merge it. Check the merge request.',
    merged: 'Merged; this plugin could not set it to merge by itself.',
  },
  not_allowed: {
    waiting:
      'Merging by itself is not allowed for this environment: it waits for a review.',
    merged: 'Merged; this plugin did not set it to merge by itself.',
  },
  not_requested: {
    waiting: 'It does not merge by itself: it waits for a review.',
    merged: 'Merged; this plugin did not set it to merge by itself.',
  },
};

/** Nothing for a request without auto-merge, or one that will never merge. */
export function autoMergeText(request: {
  autoMerge?: AutoMergeStatus;
  status: ChangeRequestStatus;
}): string | undefined {
  const { autoMerge, status } = request;
  if (!autoMerge) return undefined;
  // A value a newer backend adds confirms nothing.
  const words = WORDS[autoMerge] ?? WORDS.not_confirmed;
  if (status === 'MR_OPEN') return words.waiting;
  return status === 'MERGED' || status === 'APPLIED' ? words.merged : undefined;
}
