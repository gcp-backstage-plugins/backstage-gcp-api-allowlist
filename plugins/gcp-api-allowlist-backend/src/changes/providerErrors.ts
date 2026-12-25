import {
  GcpCoreError,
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

/**
 * A refusal of gcp-core's GitOps provider told in plain words, or `undefined` for one that is not known. Only fixed
 * sentences and a path of the repository: the provider's text, which may name a host or quote a token, is not used.
 * The reasons are those of gcp-core at dd90eec (gcp-core-node `gitops/real.ts`, `auth/http.ts`). Two refusals have no
 * typed reason there and are told by their message.
 */
export function explainProviderError(error: unknown): GcpCoreError | undefined {
  const details = (error as { details?: ProviderDetails } | undefined)?.details;
  const { code, message } = safeErrorSummary(error);
  const raw = (error as { message?: unknown } | undefined)?.message;
  const text = typeof raw === 'string' ? raw : message;
  const told = (
    as: 'CONFLICT' | 'UPSTREAM_ERROR' | 'UPSTREAM_UNAVAILABLE',
    reason: string,
    sentence: string,
  ) => new GcpCoreError(as, sentence, { reason });

  if (details?.reason === 'symlink') {
    const paths = Array.isArray(details.paths) ? details.paths : [];
    return told(
      'CONFLICT',
      'iac-file-link',
      naming(
        name =>
          `the IaC file of this project is a link, or is under a linked directory${
            name ? ` (${name})` : ''
          }: name the file it points to in gcpApiAllowlist.gitops.projectFiles; nothing was written`,
        paths[0],
      ),
    );
  }
  if (code === 'UPSTREAM_ERROR' && text.includes('truncated the listing')) {
    return told(
      'CONFLICT',
      'iac-directory-too-large',
      'the directory of the IaC file is too large to list, so it cannot be checked for a link: move the file to a smaller directory; nothing was written',
    );
  }
  if (code === 'INVALID_REQUEST' && text.endsWith(' is not a file')) {
    return told(
      'CONFLICT',
      'iac-path-not-file',
      'the path of the IaC file of this project is not a file (a directory, or a link to one): check gcpApiAllowlist.gitops.projectFiles and filePathTemplate',
    );
  }
  if (code === 'FORBIDDEN') {
    return told(
      'UPSTREAM_ERROR',
      'token-refused',
      'the Git provider refused gcp-core, which lacks a right on the repository: see the rights it needs in HOW_TO_INTEGRATE.md',
    );
  }
  if (code === 'NOT_FOUND') {
    return told(
      'UPSTREAM_ERROR',
      'repository-not-found',
      'the Git provider does not find the repository or the target branch: check gcpApiAllowlist.gitops.targetRepoUrl, targetBranch and the rights of gcp-core',
    );
  }
  if (
    (details?.status === 400 || details?.status === 422) &&
    COMMIT_WRITES.has(details.operation)
  ) {
    return told(
      'UPSTREAM_ERROR',
      'commit-refused',
      'the Git provider refused the commit or its branch: a rule of the repository must allow branch names of this plugin and the Gcp-Core-Request line that ends every commit message',
    );
  }
  if (code === 'UPSTREAM_UNAVAILABLE') {
    return told(
      'UPSTREAM_UNAVAILABLE',
      'forge-unavailable',
      'the Git provider did not answer; try again later',
    );
  }
  return undefined;
}
