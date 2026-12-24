import type { AutoMergeStatus } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';

/** What gcp-core's `openChangeRequest` may answer when auto-merge was asked (`GitOpsChangeResult.autoMerge`). */
const ANSWERS: ReadonlySet<string> = new Set([
  'enabled',
  'already_set',
  'already_merged',
  'unknown',
  'unsupported_or_blocked',
  'not_allowed',
]);

/** A missing answer, or one a later gcp-core adds, is not a confirmation. */
export function autoMergeStatus(answer: string | undefined): AutoMergeStatus {
  return answer !== undefined && ANSWERS.has(answer)
    ? (answer as AutoMergeStatus)
    : 'not_confirmed';
}

// One list item on its own line: `"name",` (tfvars, JSON) or `- name` (YAML).
const ITEM = /^[ \t]*(?:"([a-z0-9.-]+)",?|- (["']?)([a-z0-9.-]+)\2)\r?$/;
// A comma after the former last item is not a change of the list.
const bare = (line: string) => line.replace(/,(\r?)$/, '$1');

/**
 * Whether `after` is `before` with nothing but one new line for each of `services`: every line of `before` is still
 * there, in order, and each added line is that API alone. A rewrite, a reordering, an appended block or anything
 * else a patcher did is `false`, even when harmless: nobody may read this change before it is merged.
 */
export function addsOnly(
  before: string,
  after: string,
  services: readonly string[],
): boolean {
  const old = before.split('\n');
  const added: string[] = [];
  let kept = 0;
  for (const line of after.split('\n')) {
    if (kept < old.length && bare(line) === bare(old[kept])) {
      kept++;
      continue;
    }
    const item = ITEM.exec(line);
    if (!item) return false;
    added.push(item[1] ?? item[3]);
  }
  return (
    kept === old.length &&
    added.length === services.length &&
    [...added].sort().join() === [...services].sort().join()
  );
}
