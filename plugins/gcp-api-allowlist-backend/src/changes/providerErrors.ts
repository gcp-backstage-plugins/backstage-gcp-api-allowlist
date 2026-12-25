import {
  GcpCoreError,
  GitOpsRefusalReason,
  redactText,
  safeErrorSummary,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';

interface ProviderDetails {
  reason?: unknown;
  paths?: unknown;
  status?: unknown;
  operation?: unknown;
}

/** The writes a rule of the forge on commit messages or branch names refuses, built-in providers of gcp-core. */
const COMMIT_WRITES: ReadonlySet<unknown> = new Set([
  'commits.create',
  'git.commits.create',
  'git.refs.create',
]);

/**
 * `sentence(name)` when gcp-core's error filter lets it through whole, its segments told apart if that is what it
 * takes, else `sentence()` without the name: never a `<redacted>` in place of it, never a cut sentence.
 */
function naming(sentence: (name?: string) => string, name: unknown) {
  if (typeof name === 'string') {
    for (const shown of [name, name.split('/').join(' / ')]) {
      const text = sentence(shown);
      if (redactText(text) === text) return text;
    }
  }
  return sentence();
}

type Told = 'CONFLICT' | 'UPSTREAM_ERROR' | 'UPSTREAM_UNAVAILABLE';
type Sentence = [Told, string, (paths: unknown[]) => string];

const fixed =
  (text: string): Sentence[2] =>
  () =>
    text;

const link: Sentence = [
  'CONFLICT',
  'iac-file-link',
  paths =>
    naming(
      name =>
        `the IaC file of this project is a link, or is under a linked directory${
          name ? ` (${name})` : ''
        }: name the file it points to in gcpApiAllowlist.gitops.projectFiles, only if no other project uses that file (an entry makes it eligible for auto-merge)`,
      paths[0],
    ),
];
const tooLargeToList: Sentence = [
  'CONFLICT',
  'iac-directory-too-large',
  fixed(
    'the directory of the IaC file is too large to list, so it cannot be checked for a link: move the file to a smaller directory; nothing was written',
  ),
];
const noContent: Sentence = [
  'CONFLICT',
  'iac-file-unreadable',
  fixed(
    'the Git provider gives no readable content for the IaC file of this project (too large, or not text it can return); nothing was written',
  ),
];
const refusedAccess: Sentence = [
  'UPSTREAM_ERROR',
  'token-refused',
  fixed(
    'the Git provider refused gcp-core: an expired, invalid or limited access token, or one that lacks a right (see the rights needed in HOW_TO_INTEGRATE.md)',
  ),
];
const commitRefused: Sentence = [
  'UPSTREAM_ERROR',
  'commit-refused',
  fixed(
    'the Git provider refused the commit or its branch, often a rule of the repository: look first at rules on commit messages (each ends with a Gcp-Core-Request line), then on branch names',
  ),
];

/** One sentence for every reason gcp-core types (`GitOpsRefusalReason`): a new one does not compile without it. */
const SENTENCES: Record<
  Exclude<GitOpsRefusalReason, 'unexpected'>,
  Sentence
> = {
  symlink: link,
  linked_directory: link,
  not_a_file: [
    'CONFLICT',
    'iac-path-not-file',
    fixed(
      'the path of the IaC file of this project is not a file (a directory or a submodule, for instance): check gcpApiAllowlist.gitops.projectFiles and filePathTemplate',
    ),
  ],
  file_too_large: noContent,
  unreadable: noContent,
  listing_truncated: tooLargeToList,
  listing_too_large: tooLargeToList,
  file_moved: [
    'CONFLICT',
    'file-changed',
    fixed(
      'the IaC file changed while the request was being prepared; send it again',
    ),
  ],
  branch_exists: [
    'CONFLICT',
    'branch-exists',
    fixed(
      'the change branches of this batch already exist; delete them or change the batch',
    ),
  ],
  conflict: [
    'CONFLICT',
    'change-conflict',
    fixed('the Git provider reports a conflict; send the change again'),
  ],
  mutation_failed: [
    'CONFLICT',
    'patch-failed',
    fixed('the change could not be applied to the IaC file of this project'),
  ],
  invalid_request: [
    'UPSTREAM_ERROR',
    'request-refused',
    fixed(
      'a path or a branch name of the request is refused: check gcpApiAllowlist.gitops.filePathTemplate, projectFiles and branchPrefix',
    ),
  ],
  unauthorised: refusedAccess,
  forbidden: refusedAccess,
  rate_limited: [
    'UPSTREAM_UNAVAILABLE',
    'rate-limited',
    fixed(
      'the Git provider limits the number of requests for now; try again later',
    ),
  ],
  not_found: [
    'UPSTREAM_ERROR',
    'repository-not-found',
    fixed(
      'the Git provider answered not found: check first gcpApiAllowlist.gitops.targetRepoUrl and targetBranch, then the access of gcp-core to the repository',
    ),
  ],
  unavailable: [
    'UPSTREAM_UNAVAILABLE',
    'forge-unavailable',
    fixed(
      'the Git provider is unavailable (no answer, an error on its side or too many requests); try again later',
    ),
  ],
  upstream_error: [
    'UPSTREAM_ERROR',
    'forge-error',
    fixed(
      'the Git provider answered with an error; try again, then check the repository on the provider',
    ),
  ],
  misconfigured: [
    'UPSTREAM_ERROR',
    'provider-misconfigured',
    fixed("gcp-core's GitOps provider is misconfigured: check gcpCore.gitops"),
  ],
};

/** The reason of an error of a provider of the adopter that types none, from its suite code. */
const BY_CODE: Partial<Record<string, keyof typeof SENTENCES>> = {
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not_found',
  UPSTREAM_UNAVAILABLE: 'unavailable',
};

/**
 * A refusal of gcp-core's GitOps provider told in plain words, or `undefined` for one that is not known. Only fixed
 * sentences and a path of the repository: the provider's text, which may name a host or quote a token, is never used
 * nor read. The reason is the one gcp-core types (`GitOpsRefusalReason`, a09edd3).
 */
export function explainProviderError(error: unknown): GcpCoreError | undefined {
  const details = (error as { details?: ProviderDetails } | undefined)?.details;
  const { code } = safeErrorSummary(error);
  const typed = details?.reason;
  const reason =
    typeof typed === 'string' &&
    Object.prototype.hasOwnProperty.call(SENTENCES, typed)
      ? (typed as keyof typeof SENTENCES)
      : BY_CODE[code];
  // A rule of the repository has no reason of its own: it is a write of a commit or a branch that is refused.
  const rule =
    (details?.status === 400 || details?.status === 422) &&
    COMMIT_WRITES.has(details.operation);
  const found = rule ? commitRefused : reason && SENTENCES[reason];
  if (!found) return undefined;
  const [as, told, sentence] = found;
  const paths = Array.isArray(details?.paths) ? details.paths : [];
  return new GcpCoreError(as, sentence(paths), { reason: told });
}
