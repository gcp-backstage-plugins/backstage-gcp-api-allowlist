import { createBuiltInPatcher } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-node';
import {
  projectFileProblems,
  resolveProjectFile,
  SharedProjectFileError,
  suspectProjectKeys,
} from './projectFiles';

const patcher = createBuiltInPatcher('tfvars-list', {
  filePathTemplate: 'projects/{environment}/{projectId}/apis.auto.tfvars',
  variableName: 'activate_apis',
});
const OTHER = 'proj-b';
const resolve = (
  map: Record<string, string>,
  projectId: string,
  environment: string | undefined = 'dev',
) =>
  resolveProjectFile({
    patcher,
    projectFiles: new Map(Object.entries(map)),
    projectId,
    environment,
  });

describe('resolveProjectFile', () => {
  it('takes the mapped file over the template, filling its placeholders', () => {
    const map = { 'proj-a': 'teams/{environment}/{projectId}-x1.tfvars' };
    expect(resolve(map, 'proj-a')).toBe('teams/dev/proj-a-x1.tfvars');
  });

  it('keeps the template for a project without an entry', () => {
    expect(resolve({ 'proj-a': 'a.tfvars' }, 'proj-b')).toBe(
      'projects/dev/proj-b/apis.auto.tfvars',
    );
  });

  it('needs an environment only when the mapped file does', () => {
    const map = { 'proj-a': 'a.tfvars', 'proj-b': '{environment}/b.tfvars' };
    const without = (projectId: string) =>
      resolveProjectFile({
        patcher,
        projectFiles: new Map(Object.entries(map)),
        projectId,
      });
    expect(without('proj-a')).toBe('a.tfvars');
    expect(() => without('proj-b')).toThrow(/\{environment\}/);
  });

  it('does not read an inherited property as an entry', () => {
    expect(resolve({}, 'constructor')).toBe(
      'projects/dev/constructor/apis.auto.tfvars',
    );
  });

  it.each([
    ['literally', 'projects/dev/proj-b/apis.auto.tfvars'],
    ['through {environment}', 'projects/{environment}/proj-b/apis.auto.tfvars'],
  ])(
    'refuses a project whose template path is mapped to another one, %s',
    (_name, file) => {
      expect(() => resolve({ 'proj-a': file }, 'proj-b')).toThrow(
        SharedProjectFileError,
      );
    },
  );

  it('refuses a mapped file that another entry reaches in this environment', () => {
    const map = {
      'proj-a': 'envs/{environment}/shared.tfvars',
      'proj-b': 'envs/dev/shared.tfvars',
    };
    expect(() => resolve(map, 'proj-b')).toThrow(SharedProjectFileError);
    expect(() => resolve(map, 'proj-a')).toThrow(SharedProjectFileError);
  });

  it('takes two {environment} of one entry as the same environment', () => {
    const map = { 'proj-a': '{environment}/{environment}.tfvars' };
    expect(() => resolve({ ...map, b: 'dev/dev.tfvars' }, 'b')).toThrow(
      SharedProjectFileError,
    );
    expect(resolve({ ...map, b: 'dev/prod.tfvars' }, 'b')).toBe(
      'dev/prod.tfvars',
    );
  });

  it.each([
    './projects/x/a.tfvars',
    '/projects/x/a.tfvars',
    'projects//x/a.tfvars',
    'projects/x/y/../a.tfvars',
  ])(
    'sees through the spelling of a custom patcher that returns %s',
    spelled => {
      expect(() =>
        resolveProjectFile({
          patcher: { ...patcher, resolveTargetFilePath: () => spelled },
          projectFiles: new Map([['proj-a', 'projects/x/a.tfvars']]),
          projectId: OTHER,
          environment: 'dev',
        }),
      ).toThrow(SharedProjectFileError);
    },
  );
});

describe('projectFileProblems', () => {
  const problems = (map: Record<string, string>) =>
    Object.keys(projectFileProblems(map));

  it('accepts relative paths, with placeholders', () => {
    expect(
      problems({
        a: 'a.tfvars',
        b: 'teams/{environment}/{projectId}-x1/apis.auto.tfvars',
        c: 'teams/{environment}/{projectId}-x1/other.tfvars',
      }),
    ).toEqual([]);
  });

  it.each([
    '',
    '/abs.tfvars',
    '../a.tfvars',
    'a/../b.tfvars',
    './a.tfvars',
    'a/./b.tfvars',
    'a//b.tfvars',
    'a/',
    'a\\b.tfvars',
    'a\nb.tfvars',
    'a\u0000.tfvars',
    'a\u007f.tfvars',
  ])('refuses %j', file => {
    expect(problems({ a: file })).toEqual(['a']);
  });

  it('refuses two entries on one file, naming both', () => {
    expect(problems({ a: 'x.tfvars', b: 'y.tfvars', c: 'x.tfvars' })).toEqual([
      'a',
      'c',
    ]);
  });

  it('compares the files once {projectId} is filled', () => {
    expect(problems({ a: '{projectId}.tfvars', b: 'a.tfvars' })).toEqual([
      'a',
      'b',
    ]);
    expect(
      problems({ a: '{projectId}.tfvars', b: '{projectId}.tfvars' }),
    ).toEqual([]);
  });
});

describe('the files the map protects (#73)', () => {
  const at = (path: string, map: Record<string, string>) => () =>
    resolveProjectFile({
      patcher: { ...patcher, resolveTargetFilePath: () => path },
      projectFiles: new Map(Object.entries(map)),
      projectId: OTHER,
      environment: 'dev',
    });

  it('protects a file that another entry spells with {projectId}', () => {
    expect(
      at('teams/proj-a.tfvars', { 'proj-a': 'teams/{projectId}.tfvars' }),
    ).toThrow(SharedProjectFileError);
  });

  it.each([
    'teams/aXtfvars',
    'teams/a.tfvars.bak',
    'old/teams/a.tfvars',
    'teams/a.tfvar',
  ])('takes %s for another file than teams/a.tfvars', path => {
    expect(at(path, { 'proj-a': 'teams/a.tfvars' })()).toBe(path);
  });

  it.each(['{env}/a.tfvars', 'a/{project}.tfvars', 'a/{.tfvars', 'a}.tfvars'])(
    'refuses the unknown placeholder of %s',
    file => {
      expect(projectFileProblems({ 'proj-a': file })).toEqual({
        'proj-a': 'a placeholder other than {projectId} and {environment}',
      });
    },
  );
});

describe('suspectProjectKeys', () => {
  it('names the keys that no project id can be', () => {
    const map = {
      'proj-a': 'a',
      'example.com:my-project': 'b',
      'Proj-A': 'c',
      'proj-b ': 'd',
      short: 'e',
      'ends-with-': 'f',
      [`p${'x'.repeat(30)}`]: 'g',
    };
    expect(suspectProjectKeys(map)).toEqual([
      'Proj-A',
      'proj-b ',
      'short',
      'ends-with-',
      `p${'x'.repeat(30)}`,
    ]);
  });
});
