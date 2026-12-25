import { GCP_API_ALLOWLIST_PLUGIN_ID } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';

/**
 * Length limits of the texts this plugin sends to a provider, and the one helper that keeps a text under them. A
 * text over a provider's limit is refused after the branch was pushed: a FAILED request and an orphan branch.
 */

/**
 * Merge or pull request title. GitLab: `TITLE_LENGTH_MAX = 255`, `validates :title, ... length: { maximum:
 * TITLE_LENGTH_MAX }` (gitlab-org/gitlab, `app/models/concerns/issuable.rb:35,83` at commit b7333595e8f1). GitHub's
 * limit could not be read from its documentation when this was written: the same cap is kept for both.
 */
export const FORGE_TITLE_MAX_LENGTH = 255;

/** Branch name: gcp-core's `branchName` accepts `[A-Za-z0-9._/-]{1,200}` (gcp-core-node `gitops/real.ts`). */
export const FORGE_BRANCH_MAX_LENGTH = 200;

/**
 * Longest `gitops.branchPrefix`: the branch is `<prefix>/<project id>/<12 hex>[-<attempt>]`, and a project id has at
 * most 30 characters (the route's pattern), so the branch stays under {@link FORGE_BRANCH_MAX_LENGTH}.
 */
export const MAX_BRANCH_PREFIX_LENGTH = 100;

/**
 * Merge or pull request description: gcp-core fences the description and keeps at most 8000 characters of the fenced
 * block, cutting the rest with a `(truncated)` marker (gcp-core-node `gitops/real.ts:55`, `describe`, at commit
 * a09edd3 pinned here).
 */
export const FORGE_DESCRIPTION_MAX_LENGTH = 8000;

/**
 * ITSM summary: gcp-core keeps the first 250 characters of `[<plugin>] <project id>: <summary>` (gcp-core-node
 * `itsm/real.ts`, `title`, at commit a09edd3 pinned here). It writes the project id with `writtenValue`
 * (`helpers/trustedFields.ts`): a zero-width space after a sigil before a word character, and before a digit that
 * follows a `gh-`/`gl-` word, a prefix of the operator's `gcpCore.referencePrefixes`, or any `-` when that setting holds
 * `*`. A project id holds no sigil (`[a-z0-9-]`, the route's pattern), and a zero-width space goes at most once before
 * each digit, so the id takes at most its length plus its digit count, whatever the setting: the summary gets what is
 * left after the plugin id and that.
 */
export function itsmSummaryMaxLength(projectId: string): number {
  const digits = projectId.match(/\d/g)?.length ?? 0;
  return (
    250 -
    `[${GCP_API_ALLOWLIST_PLUGIN_ID}] `.length -
    (projectId.length + digits) -
    ': '.length
  );
}

/**
 * An upper bound of the length of `text` once gcp-core has made it inert (gcp-core-node `helpers/inertText.ts` at
 * commit a09edd3, `inertLine` for titles, `inertBlock` for descriptions). gcp-core first cuts the input to the cap
 * (`head`, before any rule), so the bound is never below the length of the text as given: NFKC can shrink a text
 * (`e` and a combining acute accent become `é`), and a text whose NFKC form fits could still be cut. Then gcp-core
 * brings the text to NFKC, turns CRLF, a lone CR and U+2028/U+2029 into line breaks, and inserts zero-width spaces: at
 * most one before a digit, one at the start of a line (a quick action `/…`, or a git trailer shape `token: …`, the
 * first line included, since gcp-core sets `trailers: true` on titles, descriptions and commit messages), one inside
 * a word (closing keyword, draft marker, `skip-checks`), one next to `@ # ! & $ % { | :`, three next to `[`. Counting
 * every place where a rule could fire, fired or not, gives the bound: a text whose bound fits a limit is never cut by
 * gcp-core.
 */
export function inertLengthBound(text: string): number {
  const plain = text.normalize('NFKC');
  const count = (pattern: RegExp) => plain.match(pattern)?.length ?? 0;
  const inert =
    plain.length +
    count(/\d/g) +
    count(/\r\n?|[\n\u2028\u2029]/g) +
    1 +
    count(/\w+/g) +
    count(/[@#!&$%{|:]/g) +
    3 * count(/\[/g);
  return Math.max(text.length, inert);
}

/**
 * What gcp-core drops from a text before it fences it (gcp-core-node `helpers/inertText.ts`, `stripControls`, at
 * commit a09edd3): C0 controls but tab, LF and CR, DEL, C1 controls (NEL included), the bidirectional controls and
 * U+FEFF. Two backtick runs around such a character become one run.
 */
/* eslint-disable no-control-regex -- the control characters are the point of this pattern. */
const DROPPED_BEFORE_FENCE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\uFEFF]/g;
/* eslint-enable no-control-regex */

/**
 * {@link inertLengthBound} of a description, plus what gcp-core's `inertBlock` adds (gcp-core-node
 * `helpers/inertText.ts:203-211` at commit a09edd3): a zero-width space after every 15 backticks followed by another,
 * in every run (line 206, `/`{15}(?=`)/g`), then on each side a fence of one backtick more than the longest run left,
 * at least three, then `text` and two newlines. Runs are measured as gcp-core sees them, once NFKC is applied and the
 * characters it drops are gone (two runs around a dropped character become one). The zero-width spaces are counted
 * over all the runs of that text; the rules gcp-core applies before (`neutralise`) only insert characters, which can
 * split a run, never join two, so they never add a break. Once broken, no run is longer than 15, so the fence counted
 * here, the longest run (at most 15) plus one, is never shorter than gcp-core's.
 */
export function inertBlockLengthBound(text: string): number {
  const seen = text.normalize('NFKC').replace(DROPPED_BEFORE_FENCE, '');
  const ticks = seen.match(/`+/g) ?? [];
  const longest = Math.max(0, ...ticks.map(run => run.length));
  const breaks = seen.match(/`{15}(?=`)/g)?.length ?? 0;
  return (
    inertLengthBound(text) +
    breaks +
    2 * Math.max(3, Math.min(longest, 15) + 1) +
    'text'.length +
    2
  );
}

/** `text` if it fits in `max` characters, else its start and an ellipsis, `max` characters in all. */
export function capLine(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * `<head> (<item>, <item>)` whose `measure` (default: its length; {@link inertLengthBound} for a text gcp-core makes
 * inert) is at most `max`: every item when they fit, else the first ones and "and n more", else the head alone (it
 * carries the counts), else the head cut by {@link capLine}. The longer lists go in the merge request description
 * (also fitted, {@link FORGE_DESCRIPTION_MAX_LENGTH}) and the ITSM details.
 */
export function fitList(
  head: string,
  items: readonly string[],
  max: number,
  measure: (text: string) => number = text => text.length,
): string {
  const all = items.length > 0 ? `${head} (${items.join(', ')})` : head;
  if (measure(all) <= max) return all;
  for (let shown = items.length - 1; shown > 0; shown--) {
    const text = `${head} (${items.slice(0, shown).join(', ')} and ${
      items.length - shown
    } more)`;
    if (measure(text) <= max) return text;
  }
  if (measure(head) <= max) return head;
  let cut = Math.min(head.length, max);
  while (cut > 1 && measure(capLine(head, cut)) > max) cut--;
  return capLine(head, cut);
}
