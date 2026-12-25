import {
  GcpCoreError,
  redactText,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  createGithubGitOpsProvider,
  replaceFileMutation,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { explainProviderError } from './providerErrors';

// The errors of gcp-core's own providers, the forge faked at the HTTP level: what each is told as.

type Answers = Record<string, [number, unknown]>;

const fakeFetch =
  (answers: Answers) => async (url: string, init: { method: string }) => {
    const { pathname } = new URL(url);
    const [status, json] = answers[
      `${init.method} ${decodeURIComponent(pathname)}`
    ] ?? [404, {}];
    return {
      status,
      ok: status < 300,
      text: async () => JSON.stringify(json),
    };
  };

const FILE = 'envs/apis.tfvars';
const blob = {
  type: 'file',
  encoding: 'base64',
  content: Buffer.from('a = []\n').toString('base64'),
  sha: 'b1',
};
const R = '/repos/infra/gcp';
const GITHUB: Answers = {
  [`GET ${R}/git/ref/heads/main`]: [200, { object: { sha: 'base' } }],
  [`GET ${R}/contents/${FILE}`]: [200, blob],
  [`GET ${R}/git/commits/base`]: [200, { tree: { sha: 't0' } }],
  [`GET ${R}/git/trees/t0`]: [
    200,
    { tree: [{ path: 'envs', mode: '040000', sha: 't1' }] },
  ],
  [`GET ${R}/git/trees/t1`]: [
    200,
    { tree: [{ path: 'apis.tfvars', mode: '100644', sha: 'b1' }] },
  ],
  [`POST ${R}/git/trees`]: [201, { sha: 't2' }],
  [`POST ${R}/git/commits`]: [201, { sha: 'c2' }],
  [`POST ${R}/git/refs`]: [201, {}],
  [`POST ${R}/pulls`]: [201, { number: 1 }],
};

async function refusal(answers: Answers) {
  const provider = createGithubGitOpsProvider({
    apiBaseUrl: 'https://api.github.example.com',
    token: 'test-token',
    shadowMode: false,
    sleep: async () => {},
    fetch: fakeFetch(answers),
  });
  return provider
    .openChangeRequest({
      repository: 'infra/gcp',
      baseBranch: 'main',
      branch: 'bot/change',
      title: 't',
      description: 'd',
      actorEmail: 'dev@example.com',
      mutations: [replaceFileMutation(FILE, 'a = [1]\n')],
    })
    .then(
      () => {
        throw new Error('not refused');
      },
      (error: unknown) => explainProviderError(error),
    );
}

const link = (path: string, name: string) => ({
  [`GET ${R}/git/trees/${path}`]: [
    200,
    { tree: [{ path: name, mode: '120000', sha: 'l' }] },
  ] as [number, unknown],
});

describe('explainProviderError', () => {
  it.each([
    [
      'the file is a link',
      link('t1', 'apis.tfvars'),
      'CONFLICT',
      'iac-file-link',
      'is a link, or is under a linked directory (envs/apis.tfvars): name the file it points to in gcpApiAllowlist.gitops.projectFiles',
    ],
    [
      'a directory on the way is a link',
      link('t0', 'envs'),
      'CONFLICT',
      'iac-file-link',
      'linked directory (envs)',
    ],
    [
      'the listing is truncated',
      { [`GET ${R}/git/trees/t1`]: [200, { tree: [], truncated: true }] },
      'CONFLICT',
      'iac-directory-too-large',
      'too large to list',
    ],
    [
      'the path is not a file',
      { [`GET ${R}/contents/${FILE}`]: [200, []] },
      'CONFLICT',
      'iac-path-not-file',
      'is not a file',
    ],
    [
      'the token is refused',
      { [`GET ${R}/git/ref/heads/main`]: [403, {}] },
      'UPSTREAM_ERROR',
      'token-refused',
      'lacks a right',
    ],
    [
      'the repository or branch is not found',
      { [`GET ${R}/git/ref/heads/main`]: [404, {}] },
      'UPSTREAM_ERROR',
      'repository-not-found',
      'gitops.targetRepoUrl',
    ],
    [
      'a rule of the repository refuses the commit',
      { [`POST ${R}/git/refs`]: [422, {}] },
      'UPSTREAM_ERROR',
      'commit-refused',
      'Gcp-Core-Request',
    ],
    [
      'the forge is down',
      { [`GET ${R}/git/ref/heads/main`]: [503, {}] },
      'UPSTREAM_UNAVAILABLE',
      'forge-unavailable',
      'did not answer',
    ],
  ] as Array<[string, Answers, string, string, string]>)(
    'says that %s',
    async (_name, answers, code, reason, words) => {
      const told = await refusal({ ...GITHUB, ...answers });

      expect(told).toMatchObject({ code, details: { reason } });
      expect(told!.message).toContain(words);
      // What the error filter lets through: nothing replaced, nothing cut.
      expect(redactText(told!.message)).toBe(told!.message);
      expect(told!.message).not.toMatch(/https?:|example\.com|test-token/);
    },
  );

  it('keeps a long linked path readable, or leaves it out', async () => {
    const deep = 'environments/production/payments-platform';
    const told = await refusal({
      ...GITHUB,
      [`GET ${R}/contents/${FILE}`]: [200, blob],
      ...link('t0', 'envs'),
    });
    expect(redactText(told!.message)).toBe(told!.message);
    const long = explainProviderError(
      new GcpCoreError('INVALID_REQUEST', 'x', {
        reason: 'symlink',
        paths: [`${deep}/apis.auto.tfvars`],
      }),
    )!;
    expect(long.message).toContain(
      'environments / production / payments-platform / apis.auto.tfvars',
    );
    const opaque = explainProviderError(
      new GcpCoreError('INVALID_REQUEST', 'x', {
        reason: 'symlink',
        paths: [`envs/${'a'.repeat(40)}`],
      }),
    )!;
    expect(opaque.message).not.toContain('<redacted>');
    expect(redactText(opaque.message)).toBe(opaque.message);
  });

  it('says nothing of an error it does not know', () => {
    expect(explainProviderError(new Error('boom'))).toBeUndefined();
    expect(
      explainProviderError(new GcpCoreError('UPSTREAM_ERROR', 'x')),
    ).toBeUndefined();
  });
});
