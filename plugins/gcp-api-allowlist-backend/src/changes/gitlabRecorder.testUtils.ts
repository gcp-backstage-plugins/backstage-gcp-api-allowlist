import {
  createGitlabGitOpsProvider,
  createGitlabIssueItsmHook,
  FetchLike,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';

/**
 * Test helper: gcp-core's real GitLab provider (not its simulator, which keeps the input as it is) on a fake GitLab, so
 * a test reads the title, description and commit message gcp-core actually posts, after its inert-text rules and caps.
 * `files` maps a repository file path to its content on the base branch.
 */
export function gitlabRecorder(files: Record<string, string> = {}) {
  const posted: {
    commit?: { commit_message: string };
    mergeRequest?: { title: string; description: string };
  } = {};
  const fetch: FetchLike = async (u, init) => {
    const url = new URL(u);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const reply = (status: number, json?: unknown) => ({
      status,
      ok: status < 300,
      text: async () => (json === undefined ? '' : JSON.stringify(json)),
    });
    const file = /\/repository\/files\/([^/]+)$/.exec(url.pathname);
    if (init.method === 'GET' && file) {
      const content = files[decodeURIComponent(file[1])];
      return content === undefined
        ? reply(404)
        : reply(200, {
            content: Buffer.from(content).toString('base64'),
            encoding: 'base64',
            last_commit_id: 'c0ffee',
            blob_id: 'b10b',
          });
    }
    // The head of the target branch, which gcp-core reads the files at.
    if (
      init.method === 'GET' &&
      url.pathname.endsWith('/repository/branches/main')
    ) {
      return reply(200, { commit: { id: 'head' } });
    }
    if (
      init.method === 'POST' &&
      url.pathname.endsWith('/repository/commits')
    ) {
      posted.commit = body;
      return reply(201, { id: 'abc' });
    }
    if (init.method === 'POST' && url.pathname.endsWith('/merge_requests')) {
      posted.mergeRequest = body;
      return reply(201, {
        iid: 1,
        web_url: 'https://gitlab.example.com/infra/-/merge_requests/1',
      });
    }
    // Branches that do not exist yet, and anything else.
    return reply(404);
  };
  const provider = createGitlabGitOpsProvider({
    baseUrl: 'https://gitlab.example.com',
    token: 'test-token',
    defaultBranch: 'main',
    shadowMode: false,
    fetch,
  });
  return { provider, posted };
}

/** The fenced block gcp-core posts for the plugin's description, without the `Requested by:` line it appends. */
export function postedDescriptionBlock(description: string): string {
  return description.slice(0, description.lastIndexOf('\n\nRequested by: '));
}

/**
 * Test helper: gcp-core's real GitLab issue ITSM hook on a fake GitLab, so a test reads the ticket title gcp-core
 * actually posts (`[<plugin>] <project id>: <summary>`, after its trusted-value breaks, inert-text rules and cap).
 * `referencePrefixes` is gcp-core's `gcpCore.referencePrefixes` setting.
 */
export function gitlabIssueRecorder(referencePrefixes: string[] = []) {
  const posted: { issue?: { title: string; description: string } } = {};
  const fetch: FetchLike = async (u, init) => {
    const ok =
      init.method === 'POST' && new URL(u).pathname.endsWith('/issues');
    if (ok) posted.issue = init.body ? JSON.parse(init.body) : undefined;
    return {
      status: ok ? 201 : 404,
      ok,
      text: async () =>
        ok
          ? JSON.stringify({
              iid: 1,
              web_url: 'https://gitlab.example.com/ops/tickets/-/issues/1',
            })
          : '',
    };
  };
  const hook = createGitlabIssueItsmHook({
    baseUrl: 'https://gitlab.example.com',
    project: 'ops/tickets',
    token: 'test-token',
    referencePrefixes,
    fetch,
  });
  return { hook, posted };
}
