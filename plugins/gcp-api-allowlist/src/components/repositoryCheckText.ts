import type { RepositoryCheck } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';

// What no read can tell, as gcp-core names it.
const UNTESTED: Record<string, string> = {
  write_access: 'the right to write',
  repository_rules: 'the rules of the repository',
  labels: 'the labels',
  auto_merge: 'whether auto-merge can be set',
};

/** What reading the Git repository said of a change, and what it could not test (#91). */
export function repositoryCheckText(check: RepositoryCheck): string {
  if (check.simulated) {
    return `The Git provider is simulated, nothing was tested: set ${check.simulated.configure}.`;
  }
  if (!check.checked && check.refusal) {
    return `The repository could not be checked: ${check.refusal}`;
  }
  if (!check.checked) {
    return 'The repository was not checked: the GitOps provider offers no read-only preview.';
  }
  if (check.refusal) {
    return `The Git repository would refuse this change: ${check.refusal}`;
  }
  const untested = check.notChecked.map(name => UNTESTED[name] ?? name);
  return `The repository was read: the right to read, the target file, links and the branch name.${
    untested.length ? ` Not tested: ${untested.join(', ')}.` : ''
  }`;
}
