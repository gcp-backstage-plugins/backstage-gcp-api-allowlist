import { projectOfPath, simulatedIacFile } from './simulatedIac';
import { createSimulatedIacProvider } from './simulatedIac';

const REPO = 'https://git.example.com/example/infrastructure';
const request = (path: string) => ({
  repository: REPO,
  targetBranch: 'main',
  branch: 'change',
  actorEmail: 'dev@example.com',
  title: 'change',
  description: 'change',
  commitMessage: 'change',
  mutations: [{ path, apply: () => 'x = []\n' }],
});

describe('the IaC files of a simulated plugin', () => {
  it('are not made up for a patcher the simulator does not know', () => {
    expect(simulatedIacFile('custom', 'activate_apis', [])).toBeUndefined();
  });

  it('are made once, when first asked for: the same file is served afterwards', async () => {
    let made = 0;
    const provider = createSimulatedIacProvider({
      shadowMode: true,
      fileOf: async () => `version = ${++made}\n`,
    });
    const first = await provider.readFile(REPO, 'a.tfvars');
    expect(await provider.readFile(REPO, 'a.tfvars')).toEqual(first);
    expect(made).toBe(1);
  });

  it('are never written to in shadow mode, and are by a live simulator', async () => {
    const open = (shadowMode: boolean) =>
      createSimulatedIacProvider({
        shadowMode,
        fileOf: async () => 'x = ["a"]\n',
      }).openChangeRequest(request('a.tfvars'));
    expect((await open(true)).status).toBe('shadow_skip');
    expect((await open(false)).status).toBe('opened');
  });

  it('have a project by the path template only', () => {
    const projectOf = projectOfPath('p/{projectId}/apis.tfvars', {
      other: 'custom/{projectId}.tfvars',
    });
    expect(projectOf('p/demo/apis.tfvars')).toBe('demo');
    expect(projectOf('custom/other.tfvars')).toBeUndefined();
  });
});
