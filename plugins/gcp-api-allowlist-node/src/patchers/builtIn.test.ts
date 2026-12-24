import { createBuiltInPatcher } from './builtIn';

describe('createBuiltInPatcher', () => {
  it.each(['gcp..apis', 'activate apis', '1apis', 'apis]', ''])(
    'refuses a tfvars-list variableName that is not an HCL identifier (%p)',
    variableName => {
      expect(() =>
        createBuiltInPatcher('tfvars-list', {
          variableName,
          filePathTemplate: 'p/{projectId}.tfvars',
        }),
      ).toThrow(expect.objectContaining({ code: 'invalid-path' }));
    },
  );

  it.each(['activate_apis', 'apis-v2', '_x', 'project.services'])(
    'accepts the HCL identifier %p',
    variableName => {
      expect(
        createBuiltInPatcher('tfvars-list', {
          variableName,
          filePathTemplate: 'p/{projectId}.tfvars',
        }).id,
      ).toBe('tfvars-list');
    },
  );
});
