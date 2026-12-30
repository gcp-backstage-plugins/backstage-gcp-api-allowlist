import { createSimulatedGitOpsProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { knownChangeRequests } from './knownChangeRequests';

const REPO = 'https://git.example.com/example/infrastructure';
const ref = (id: string) => ({ repository: REPO, id, url: '', branch: '' });

async function simulator() {
  const inner = createSimulatedGitOpsProvider({
    files: { [REPO]: { 'a.tf': 'a\n' } },
  });
  const { changeRequest } = await inner.openChangeRequest({
    repository: REPO,
    branch: 'change',
    title: 'change',
    description: 'change',
    commitMessage: 'change',
    actorEmail: 'dev@example.com',
    mutations: [{ path: 'a.tf', apply: () => 'b\n' }],
  });
  return {
    inner,
    provider: knownChangeRequests(inner),
    opened: changeRequest!,
  };
}

describe('a merge request the simulator does not know', () => {
  // The simulator answers "closed" for any id it never opened, or forgot when the backend restarted.
  it('cannot be read: it is never "closed"', async () => {
    const a = await simulator();
    await expect(a.provider.getChangeRequestState(ref('999'))).rejects.toThrow(
      /does not know/,
    );
  });

  it('leaves the ones it knows, and everything else of the provider, as they are', async () => {
    const a = await simulator();
    expect(await a.provider.getChangeRequestState(a.opened)).toBe('open');
    a.inner.close(a.opened);
    expect(await a.provider.getChangeRequestState(a.opened)).toBe('closed');
    expect(a.provider.id).toBe('simulated');
    expect(a.provider.previewChangeRequest).toBeDefined();
  });

  it('is left to any other provider', async () => {
    const real = {
      id: 'gitlab',
      getChangeRequestState: async () => 'closed' as const,
    };
    expect(
      await knownChangeRequests(real as never).getChangeRequestState(ref('1')),
    ).toBe('closed');
  });
});
