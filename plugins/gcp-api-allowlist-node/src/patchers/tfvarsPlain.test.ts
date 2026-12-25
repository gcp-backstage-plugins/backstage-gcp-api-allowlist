import { createBuiltInPatcher } from './builtIn';
import { PatchError } from './errors';

// `tfvars-list` with a plain `variableName` (#75): the exact edit, or a `PatchError` and no output.

const A = 'a.googleapis.com';
const B = 'b.googleapis.com';
const C = 'c.googleapis.com';

function patch(content: string, enable = [B], disable: string[] = []) {
  return createBuiltInPatcher('tfvars-list', {
    variableName: 'activate_apis',
    filePathTemplate: 'p/{projectId}.tfvars',
  }).applyPatch({
    projectId: 'PROJECT_A',
    currentFileContent: content,
    apisToEnable: enable,
    apisToDisable: disable,
    actorEmail: 'user@example.com',
  });
}

const list = (...lines: string[]) =>
  `activate_apis = [\n${lines.map(l => `  ${l}\n`).join('')}]\n`;

describe('tfvars-list, plain variableName, duplicated items', () => {
  it.each([
    ['two line comments', [`"${A}", # one`, `"${A}", # two`]],
    ['a line and a block comment', [`"${A}", # one`, `"${A}", /* two`, `*/`]],
    ['two comments above', ['# one', `"${A}",`, '# two', `"${A}",`]],
    ['one above and one beside', ['# one', `"${A}",`, `"${A}", // two`]],
  ])('refuses to merge %s', (_name, lines) => {
    expect(() => patch(list(...lines))).toThrow(
      expect.objectContaining({ code: 'parse-error' }),
    );
  });

  it('keeps the comments of the only commented occurrence with the item', () => {
    expect(patch(list(`"${A}",`, '# why', `"${A}", # kept`, `"${C}",`))).toBe(
      list('# why', `"${A}", # kept`, `"${B}",`, `"${C}",`),
    );
  });

  it('removes a service listed twice with comments', () => {
    expect(
      patch(list(`"${A}", # one`, `"${A}", # two`, `"${C}",`), [], [A]),
    ).toBe(list(`"${C}",`));
  });
});

describe('tfvars-list, plain variableName, read strictly', () => {
  it.each<[string, string, string]>([
    [
      'an escaped item',
      'activate_apis = ["\\u0061.googleapis.com"]\n',
      'unsupported-item',
    ],
    [
      'a template item',
      `activate_apis = ["\${"a"}.googleapis.com"]\n`,
      'unsupported-item',
    ],
    [
      'items without a comma',
      `activate_apis = ["${A}" "${C}"]\n`,
      'parse-error',
    ],
    ['a double comma', `activate_apis = ["${A}",, "${C}"]\n`, 'parse-error'],
    [
      'a list that is only part of the value',
      `activate_apis = ["${A}"] == [] ? [] : ["${C}"]\n`,
      'not-a-list',
    ],
    ['a list with an index', `activate_apis = ["${A}"][0]\n`, 'not-a-list'],
    [
      'a lone carriage return',
      `activate_apis = [\n  "${A}", # x\n]\r`,
      'parse-error',
    ],
    [
      'an interpolating heredoc',
      `s = <<EOT\n\${"\nEOT\n"}\n${list(`"${A}",`)}`,
      'parse-error',
    ],
    [
      'a doubtful heredoc end',
      `s = <<EOT\n\u00a0EOT\nEOT\n${list(`"${A}",`)}`,
      'parse-error',
    ],
  ])('refuses %s', (_name, source, code) => {
    expect(() => patch(source)).toThrow(PatchError);
    expect(() => patch(source)).toThrow(expect.objectContaining({ code }));
  });

  it('finds the list behind a comment between the name and the sign', () => {
    const output = patch(`activate_apis /* apis */ = ["${A}"]\n`);
    expect(output).toBe(
      `activate_apis /* apis */ = [\n  "${A}",\n  "${B}",\n]\n`,
    );
  });

  it.each([
    ['a comment marker in a template', `s = "\${"/*"}"\n`],
    ['brackets in a template', `s = "\${"["}"\n`],
  ])('is not misled by %s', (_name, noise) => {
    expect(patch(`${noise}${list(`"${A}",`)}`)).toBe(
      `${noise}${list(`"${A}",`, `"${B}",`)}`,
    );
  });

  it('accepts a comment after the list', () => {
    expect(patch(`activate_apis = ["${A}"] # end\n`)).toBe(
      `${list(`"${A}",`, `"${B}",`).trimEnd()} # end\n`,
    );
  });
});
