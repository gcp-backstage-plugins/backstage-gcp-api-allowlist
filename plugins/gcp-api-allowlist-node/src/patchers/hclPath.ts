import { PatchError } from './errors';

// The strict reader of `tfvars-list` (ADR 0005): the tokens of a `.tfvars` file, and the list at a dotted path
// (`project.services`).
// It reads only what it can read safely and refuses the rest: the file is a sequence of `name = value` lines, each
// object on the path is written as `{ ... }`, its keys are names or plain quoted strings, its items are separated by
// a new line or a comma. Values off the path are skipped by balancing brackets; strings, template sequences,
// heredocs and comments are single tokens, so what they hold never counts.
// https://github.com/hashicorp/hcl/blob/main/hclsyntax/spec.md (lexical elements, collection values, templates)

export type TokenKind =
  | 'string'
  | 'comment'
  | 'newline'
  | 'punct'
  | 'ident'
  | 'other';
export interface Token {
  kind: TokenKind;
  start: number;
  end: number;
  text: string;
}

const HEREDOC_START = /<<-?([\p{ID_Start}_][\p{ID_Continue}-]*)\r?\n/uy;
const IDENT = /[\p{ID_Start}_][\p{ID_Continue}-]*/uy;
const OPERATOR = /==|!=|<=|>=|=>/y;
const OTHER = /[^\s"#=:!<>[\](){},/\uFEFF]+/y;
/** `${` or `%{` that is not the escape `$${` or `%%{`. */
const INTERPOLATION = /(?<!\$)\$\{|(?<!%)%\{/;

const refuse = (message: string) => new PatchError('parse-error', message);

function match(pattern: RegExp, source: string, at: number) {
  pattern.lastIndex = at;
  return pattern.exec(source);
}

/** End offset of the quoted string opening at `start`, template sequences and their nested strings included. */
function stringEnd(source: string, start: number): number {
  // One entry per open construct: `"` for a string, `{` for a brace inside a template sequence.
  const open = ['"'];
  let i = start + 1;
  while (open.length > 0) {
    const c = source[i];
    if (c === undefined || c === '\n') throw refuse('unterminated string');
    if (open[open.length - 1] === '"') {
      if (c === '\\') {
        if (source[i + 1] === '\n') throw refuse('unterminated string');
        i += 2;
      } else if (source.startsWith('$${', i) || source.startsWith('%%{', i)) {
        i += 3;
      } else if (source.startsWith('${', i) || source.startsWith('%{', i)) {
        open.push('{');
        i += 2;
      } else {
        if (c === '"') open.pop();
        i++;
      }
    } else {
      if (c === '"' || c === '{') open.push(c);
      else if (c === '}') open.pop();
      else if (c === '#' || c === '/' || c === '<') {
        throw refuse('a template sequence too complex to read');
      }
      i++;
    }
  }
  return i;
}

function heredocEnd(source: string, start: number): number {
  const open = match(HEREDOC_START, source, start);
  if (!open) throw refuse('unreadable heredoc');
  let lineFrom = start + open[0].length;
  while (lineFrom < source.length) {
    let lineTo = source.indexOf('\n', lineFrom);
    if (lineTo < 0) lineTo = source.length;
    const line = source.slice(lineFrom, lineTo).replace(/\r$/, '');
    if (line.trim() === open[1]) {
      if (line.replace(/^[ \t]+|[ \t]+$/g, '') !== open[1]) {
        throw refuse('a heredoc end with unusual spaces');
      }
      return lineFrom + line.length;
    }
    if (INTERPOLATION.test(line)) {
      throw refuse('a heredoc with a template sequence');
    }
    lineFrom = lineTo + 1;
  }
  throw refuse('unterminated heredoc');
}

export function strictTokens(source: string): Token[] {
  const tokens: Token[] = [];
  let i = source.startsWith('\uFEFF') ? 1 : 0;
  while (i < source.length) {
    const c = source[i];
    const start = i;
    let kind: TokenKind = 'other';
    if (c === ' ' || c === '\t' || source.startsWith('\r\n', i)) {
      i++;
      continue;
    } else if (c === '\n') {
      kind = 'newline';
      i++;
    } else if (c === '#' || source.startsWith('//', i)) {
      kind = 'comment';
      const newline = source.indexOf('\n', i);
      i = newline < 0 ? source.length : newline;
      if (source[i - 1] === '\r') i--;
    } else if (source.startsWith('/*', i)) {
      kind = 'comment';
      const close = source.indexOf('*/', i + 2);
      if (close < 0) throw refuse('unterminated comment');
      i = close + 2;
    } else if (source.startsWith('<<', i)) {
      i = heredocEnd(source, i);
    } else if (c === '"') {
      kind = 'string';
      i = stringEnd(source, i);
    } else if (match(OPERATOR, source, i)) {
      i += 2;
    } else if ('=:[](){},'.includes(c)) {
      kind = 'punct';
      i++;
    } else if (match(IDENT, source, i)) {
      kind = 'ident';
      i = IDENT.lastIndex;
    } else if (match(OTHER, source, i)) {
      i = OTHER.lastIndex;
    } else if ('!<>/'.includes(c)) {
      i++;
    } else {
      throw refuse('unexpected character');
    }
    tokens.push({ kind, start, end: i, text: source.slice(start, i) });
  }
  return tokens;
}

const CLOSER: Record<string, string> = { '[': ']', '(': ')', '{': '}' };

const is = (token: Token | undefined, punct: string) =>
  token?.kind === 'punct' && token.text === punct;

/** A value: the indexes of its first and last tokens, comments left out. */
interface Value {
  first: number;
  last: number;
  /** Index of the bracket that closes the one at `first`, if `first` opens one. */
  close: number;
}
interface Attribute {
  name: string;
  value: Value;
}

/**
 * Reads the `name = value` items from `from` up to `until`: the closing brace of an object, or the end of the file.
 */
function readItems(tokens: Token[], from: number, inObject: boolean) {
  const items: Attribute[] = [];
  let k = from;
  const skip = (newlines: boolean) => {
    while (
      tokens[k]?.kind === 'comment' ||
      (newlines && tokens[k]?.kind === 'newline')
    ) {
      k++;
    }
  };
  for (;;) {
    skip(true);
    if (k >= tokens.length) {
      if (inObject) throw refuse('unterminated object');
      return items;
    }
    if (inObject && is(tokens[k], '}')) return items;

    const key = tokens[k];
    let name: string;
    if (key.kind === 'ident') {
      name = key.text;
    } else if (inObject && key.kind === 'string' && !/[\\$%]/.test(key.text)) {
      name = key.text.slice(1, -1);
    } else if (inObject && /^[0-9]+$/.test(key.text)) {
      name = key.text;
    } else {
      throw refuse('a key that cannot be read');
    }
    k++;
    skip(false);
    if (!is(tokens[k], '=') && !(inObject && is(tokens[k], ':'))) {
      throw refuse('a line that is not a `name = value` item');
    }
    k++;
    skip(false);

    const value: Value = { first: k, last: -1, close: -1 };
    const open: string[] = [];
    let conditional = false;
    for (; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.kind === 'comment') continue;
      if (open.length === 0) {
        if (t.kind === 'newline') break;
        if (inObject && (is(t, ',') || is(t, '}'))) break;
        if (is(t, ',') || is(t, '=') || (is(t, ':') && !conditional)) {
          throw refuse('two items on one line without a separator');
        }
        if (t.text === '?') conditional = true;
      }
      if (t.kind === 'punct' && CLOSER[t.text]) {
        open.push(CLOSER[t.text]);
      } else if (is(t, ']') || is(t, ')') || is(t, '}')) {
        if (open.pop() !== t.text) throw refuse('unbalanced brackets');
        if (open.length === 0 && value.close < 0) value.close = k;
      }
      value.last = k;
    }
    if (open.length > 0) throw refuse('unbalanced brackets');
    if (value.last < 0) throw refuse('a name without a value');
    items.push({ name, value });
    if (inObject && is(tokens[k], ',')) k++;
  }
}

/** The index of the `[` that opens the list at `path`. */
export function findNestedList(
  tokens: Token[],
  path: readonly string[],
): number {
  let items = readItems(tokens, 0, false);
  for (let level = 0; ; level++) {
    const found = items.filter(item => item.name === path[level]);
    const name = path.slice(0, level + 1).join('.');
    if (found.length !== 1) {
      throw new PatchError(
        'invalid-path',
        `${name} is ${
          found.length === 0 ? 'not in the file' : 'there more than once'
        }`,
      );
    }
    const { first, last, close } = found[0].value;
    const leaf = level === path.length - 1;
    const whole = is(tokens[first], leaf ? '[' : '{') && close === last;
    if (!whole) {
      throw new PatchError(
        'not-a-list',
        leaf
          ? `${name} is not a list`
          : `${name} is not an object written as { ... }`,
      );
    }
    if (leaf) return first;
    // `{ for ... }` builds an object: its keys are not in the file.
    let k = first + 1;
    while (['newline', 'comment'].includes(tokens[k]?.kind)) k++;
    if (tokens[k]?.text === 'for') throw refuse(`${name} is a for expression`);
    items = readItems(tokens, first + 1, true);
  }
}
