import { createBuiltInPatcher } from './builtIn';
import { PatchError } from './errors';

// `tfvars-list` with a dotted `variableName` (#60): a list inside an HCL object. The only outcomes are the exact
// edit, or a `PatchError` and no output.

const A = 'a.googleapis.com';
const B = 'b.googleapis.com';
const C = 'c.googleapis.com';

function patch(
  content: string,
  enable: string[] = [B],
  disable: string[] = [],
  variableName = 'project.services',
) {
  return createBuiltInPatcher('tfvars-list', {
    variableName,
    filePathTemplate: 'p/{projectId}.tfvars',
  }).applyPatch({
    projectId: 'PROJECT_A',
    currentFileContent: content,
    apisToEnable: enable,
    apisToDisable: disable,
    actorEmail: 'user@example.com',
  });
}

/** `before` and `after` are the bytes around the list: they must come out unchanged. */
function expectEdit(
  before: string,
  list: string,
  after: string,
  expected: string,
  enable: string[] = [B],
  disable: string[] = [],
  variableName = 'project.services',
) {
  const output = patch(before + list + after, enable, disable, variableName);
  expect(output).toBe(before + expected + after);
  expect(patch(output, enable, disable, variableName)).toBe(output);
}

const lines = (indent: string, ...items: string[]) =>
  `[\n${items.map(i => `${indent}  "${i}",\n`).join('')}${indent}]`;

describe('tfvars-list, dotted variableName', () => {
  it('edits a list inside an object', () => {
    expectEdit(
      '# head\nproject = {\n  name     = "demo"\n  services = ',
      `[\n    "${A}", # why\n    "${C}"\n  ]`,
      ' # after\n  labels = {}\n}\nother = 1\n',
      `[\n    "${A}", # why\n    "${B}",\n    "${C}",\n  ]`,
    );
  });

  it('goes several levels deep', () => {
    expectEdit(
      'a = {\n  b = {\n    c = {\n      d = ',
      '[]',
      '\n    }\n  }\n}\n',
      lines('      ', B),
      [B],
      [],
      'a.b.c.d',
    );
  });

  it.each([
    ['quoted keys', 'project = {\n  "services" = ', '\n}\n'],
    ['key: value', 'project = {\n  services: ', '\n}\n'],
    ['quoted key: value', 'project = {\n  "services" : ', '\n}\n'],
    ['one-line object', 'project = { name = "x", services = ', ' }\n'],
    ['comma separators', 'project = {\n  n = 1,\n  services = ', ',\n}\n'],
    ['no final newline', 'project = {\n  services = ', '\n}'],
    ['a byte order mark', '\uFEFFproject = {\n  services = ', '\n}\n'],
  ])('handles %s', (_name, before, after) => {
    const output = patch(`${before}["${A}"]${after}`);
    expect(output.startsWith(`${before}[\n`)).toBe(true);
    expect(output.endsWith(`]${after}`)).toBe(true);
    expect(output).toContain(`"${A}",`);
    expect(output).toContain(`"${B}",`);
    expect(patch(output)).toBe(output);
  });

  it('keeps CRLF', () => {
    expectEdit(
      'project = {\r\n  services = ',
      `[\r\n    "${A}",\r\n  ]`,
      '\r\n}\r\n',
      `[\r\n    "${A}",\r\n    "${B}",\r\n  ]`,
    );
  });

  it('keeps CRLF after a comment beside an item', () => {
    expectEdit(
      'project = {\r\n  services = ',
      `[\r\n    "${A}", # why\r\n  ]`,
      '\r\n}\r\n',
      `[\r\n    "${A}", # why\r\n    "${B}",\r\n  ]`,
    );
  });

  it('indents with tabs when the file does', () => {
    expectEdit(
      'project = {\n\tservices = ',
      '[]',
      '\n}\n',
      `[\n\t\t"${B}",\n\t]`,
    );
  });

  it.each([
    ['the same key deeper', '  inner = { services = ["x"] }\n'],
    ['the same key in a list of objects', '  l = [{ services = [] }]\n'],
    ['the name in comments', '  # services = [ {\n  /* } services = [ */\n'],
    ['the name in a // comment', '  // } services = [\n'],
    ['braces and the name in strings', '  s = "} services = [ {"\n'],
    ['escaped quotes', '  s = "\\" } services = [ \\\\"\n'],
    ['a template with nested quotes', '  s = "${"}\\" {"} [ ${"${"{"}"}"\n'],
    ['escaped templates', '  s = "$${ %%{ {"\n'],
    ['a heredoc', '  s = <<-EOT\n    } services = [\n    "\n    EOT\n'],
    ['a function call value', '  f = merge({ a = 1 }, {\n    b = 2\n  })\n'],
    ['a conditional value', '  c = true ? "a" : "b"\n'],
    ['comparison operators', '  c = 1 == 2 || 3 >= 4\n'],
    ['non-ASCII and numeric keys', '  équipe = 1\n  8080 = "x"\n'],
  ])('is not misled by %s', (_name, noise) => {
    expectEdit(
      `project = {\n${noise}  services = `,
      lines('  ', A),
      `\n${noise.replace(/services/g, 'servicez')}}\n`,
      lines('  ', A, B),
    );
  });

  it('ignores a sibling object and a top-level name of the same key', () => {
    expectEdit(
      'services = ["x"]\nother = {\n  services = ["y"]\n}\nproject = {\n  services = ',
      lines('  ', A),
      '\n}\n',
      lines('  ', A, B),
    );
  });

  it('removes the last element', () => {
    expectEdit(
      'project = {\n  services = ',
      lines('  ', A),
      '\n}\n',
      '[]',
      [],
      [A],
    );
  });

  it.each<[string, string[], string[]]>([
    ['an API already there', [A], []],
    ['an API already absent', [], [C]],
  ])('leaves the file alone for %s', (_name, enable, disable) => {
    const source = `project = {\n  services = ["${C.replace(
      'c.',
      'z.',
    )}", "${A}"]\n}\n`;
    expect(patch(source, enable, disable)).toBe(source);
  });

  const ok = `services = ["${A}"]`;
  it.each<[string, string, string]>([
    ['missing object', `other = { ${ok} }\n`, 'invalid-path'],
    ['missing list', 'project = {\n  name = "x"\n}\n', 'invalid-path'],
    ['empty file', '', 'invalid-path'],
    ['key only deeper', `project = { a = { ${ok} } }\n`, 'invalid-path'],
    [
      'duplicate list key',
      `project = {\n  ${ok}\n  ${ok}\n}\n`,
      'invalid-path',
    ],
    [
      'duplicate quoted key',
      `project = { ${ok}, "services" = [] }\n`,
      'invalid-path',
    ],
    [
      'duplicate object',
      `project = { ${ok} }\nproject = { ${ok} }\n`,
      'invalid-path',
    ],
    [
      'a computed key',
      `project = {\n  ${ok}\n  ("serv\${""}ices") = []\n}\n`,
      'parse-error',
    ],
    [
      'an escaped key',
      `project = {\n  ${ok}\n  "s\\u0065rvices" = []\n}\n`,
      'parse-error',
    ],
    [
      'a template key',
      `project = {\n  ${ok}\n  "\${"x"}" = 1\n}\n`,
      'parse-error',
    ],
    ['a for object', `project = { for k in ["a"] : k => k }\n`, 'parse-error'],
    [
      'an object built by a function',
      `project = merge({ ${ok} }, {})\n`,
      'not-a-list',
    ],
    ['an object followed by more', `project = { ${ok} }["a"]\n`, 'not-a-list'],
    ['a string for the object', 'project = "x"\n', 'not-a-list'],
    [
      'a list built by concat',
      `project = { services = concat(["${A}"], []) }\n`,
      'not-a-list',
    ],
    [
      'a list with an index',
      `project = { services = ["${A}"][0] }\n`,
      'not-a-list',
    ],
    [
      'a for list',
      'project = { services = [for s in [] : s] }\n',
      'unsupported-item',
    ],
    [
      'a function call item',
      'project = { services = [lower("A")] }\n',
      'unsupported-item',
    ],
    [
      'a reference item',
      'project = { services = [var.a] }\n',
      'unsupported-item',
    ],
    [
      'a nested list item',
      'project = { services = [["a"]] }\n',
      'unsupported-item',
    ],
    [
      'a heredoc item',
      'project = { services = [<<EOT\na\nEOT\n] }\n',
      'unsupported-item',
    ],
    [
      'a template item',
      `project = { services = ["\${"a"}.googleapis.com"] }\n`,
      'unsupported-item',
    ],
    [
      'an escaped item',
      'project = { services = ["\\u0061.googleapis.com"] }\n',
      'unsupported-item',
    ],
    [
      'items without a comma',
      `project = { services = ["${A}" "${C}"] }\n`,
      'parse-error',
    ],
    [
      'a double comma',
      `project = { services = ["${A}",, "${C}"] }\n`,
      'parse-error',
    ],
    [
      'duplicates whose comments cannot share a line',
      `project = { services = [\n  "${A}", # one\n  "${A}", /* two\n  three */\n] }\n`,
      'parse-error',
    ],
    [
      'items without a separator',
      `project = {\n  a = 1 /*\n  */ ${ok}\n}\n`,
      'parse-error',
    ],
    [
      'an unbalanced bracket',
      `project = {\n  a = (]\n  ${ok}\n}\n`,
      'parse-error',
    ],
    ['an unterminated object', `project = {\n  ${ok}\n`, 'parse-error'],
    [
      'an unterminated string',
      `project = {\n  s = "x\n  ${ok}\n}\n`,
      'parse-error',
    ],
    [
      'an unterminated template',
      `project = {\n  s = "\${"\n  ${ok}\n}\n`,
      'parse-error',
    ],
    ['an unterminated comment', `project = {\n  ${ok}\n} /*\n`, 'parse-error'],
    [
      'an unterminated heredoc',
      `project = {\n  s = <<EOT\n  ${ok}\n}\n`,
      'parse-error',
    ],
    [
      'an interpolating heredoc',
      `project = {\n  s = <<EOT\n\${"\nEOT\n"}\n  ${ok}\n}\n`,
      'parse-error',
    ],
    [
      'a heredoc with a reference',
      'project = {\n  s = <<EOT\n${var.a}\nEOT\n  services = []\n}\n',
      'parse-error',
    ],
    ['a lone carriage return', `project = { # x\r ${ok}\n}\n`, 'invalid-path'],
    [
      'a block, not an attribute',
      `terraform {\n}\nproject = { ${ok} }\n`,
      'parse-error',
    ],
  ])('refuses %s', (_name, source, code) => {
    expect(() => patch(source)).toThrow(PatchError);
    expect(() => patch(source)).toThrow(expect.objectContaining({ code }));
  });

  it('never appends a block, even when only disabling', () => {
    expect(() => patch('a = 1\n', [], [A])).toThrow(
      expect.objectContaining({ code: 'invalid-path' }),
    );
  });

  it.each(['a..b', '.a', 'a.', 'a.b c', 'a.1b'])(
    'refuses the variableName %p at start',
    variableName => {
      expect(() => patch('', [], [], variableName)).toThrow(
        expect.objectContaining({ code: 'invalid-path' }),
      );
    },
  );
});

// Generated files: whatever surrounds the list comes out byte for byte, and the list holds exactly the new set.
describe('tfvars-list, dotted variableName, generated files', () => {
  function generator(seed: number) {
    let state = seed;
    const next = (n: number) => {
      state = (state * 48271) % 2147483647;
      return state % n;
    };
    const pick = <T>(values: readonly T[]) => values[next(values.length)];
    return { next, pick };
  }

  const VALUES = [
    '"plain"',
    '"} services = [ {"',
    '"\\" ] \\\\"',
    '"${"}{"}"',
    '"$${x} {"',
    '1',
    'true ? "a" : "b"',
    '["x", "y"]',
    '{ services = ["deeper"] }',
    'merge({ a = 1 }, { services = [] })',
    '<<EOT\n } services = [ "\n EOTX\nEOT',
  ] as const;
  const COMMENTS = [
    '',
    '# } services = [',
    '// { "',
    '/* services = [ } */',
  ] as const;
  const ITEMS = ['a', 'b', 'c', 'd', 'e'].map(n => `${n}.googleapis.com`);

  it.each(Array.from({ length: 300 }, (_v, i) => i + 1))('seed %i', seed => {
    const { next, pick } = generator(seed * 7919);
    const depth = 1 + next(3);
    const path = ['p', 'q', 'r'].slice(0, depth).concat('services');
    const unit = pick(['  ', '    ', '\t']);
    const crlf = next(4) === 0;
    const filler = (indent: string) => {
      let text = '';
      for (let n = next(4); n > 0; n--) {
        const comment = pick(COMMENTS);
        if (comment) text += `${indent}${comment}\n`;
        const value = pick(VALUES);
        text += `${indent}k${next(1e6)} ${pick(['=', ':'])} ${value}\n`;
      }
      return text;
    };
    const key = (name: string) => (next(3) === 0 ? `"${name}"` : name);

    let before = `x = ${pick(VALUES)}\n${path[0]} = {\n`;
    let after = '';
    for (let level = 1; level < path.length; level++) {
      const indent = unit.repeat(level);
      before += filler(indent);
      if (level < path.length - 1) {
        before += `${indent}${key(path[level])} = {\n`;
      } else {
        before += `${indent}${key(path[level])} ${pick(['=', ':'])} `;
      }
    }
    after += pick(['\n', ` ${pick(COMMENTS)}\n`, ',\n']);
    for (let level = path.length - 1; level >= 1; level--) {
      after += `${filler(unit.repeat(level))}${unit.repeat(level - 1)}}\n`;
    }
    after += next(3) === 0 ? 'z = 1' : '';

    const current = ITEMS.filter(() => next(2) === 0);
    const oneLine = next(2) === 0;
    const list = oneLine
      ? `[${current.map(v => `"${v}"`).join(', ')}]`
      : `[\n${current.map(v => `${unit}"${v}",\n`).join('')}]`;
    const eol = (text: string) => (crlf ? text.replace(/\n/g, '\r\n') : text);
    before = eol(before);
    after = eol(after);

    const enable = ITEMS.filter(() => next(4) === 0);
    const disable = ITEMS.filter(v => !enable.includes(v) && next(4) === 0);
    const source = before + eol(list) + after;
    const output = patch(source, enable, disable, path.join('.'));

    expect(output.startsWith(before)).toBe(true);
    expect(output.endsWith(after)).toBe(true);
    const edited = output.slice(before.length, output.length - after.length);
    expect(edited.startsWith('[')).toBe(true);
    expect(edited.endsWith(']')).toBe(true);
    const expected = [...new Set([...current, ...enable])]
      .filter(v => !disable.includes(v))
      .sort();
    expect(
      (edited.match(/"[^"]*"/g) ?? []).map(s => s.slice(1, -1)).sort(),
    ).toEqual(expected);
    expect(patch(output, enable, disable, path.join('.'))).toBe(output);
  });
});
