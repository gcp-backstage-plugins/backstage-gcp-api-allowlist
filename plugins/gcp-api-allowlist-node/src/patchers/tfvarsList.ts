import { PatchError } from './errors';
import {
  findNestedList,
  strictTokens,
  type Token,
  type TokenKind,
} from './hclPath';
import { keyPath, nextList } from './list';

// `tfvars-list` (spec §5.1, ADR 0005): rewrites one list variable of a Terraform variable definitions file
// (`name = [ "a", "b" ]`, https://developer.hashicorp.com/terraform/language/values/variables#variable-definitions-tfvars-files).
// Everything outside the list's brackets is kept byte for byte. Inside, the list is written sorted, one item per
// line with a trailing comma; a comment on its own line above an item moves with the item, a comment after an item
// on the same line stays on that line, comments before the closing bracket stay last. Comments of removed items go.
// Supported HCL subset in the list: double-quoted strings and the three comment forms (`#`, `//`, `/* */`).
// Heredocs (`<<EOT` / `<<-EOT` ... a line holding only `EOT`, optionally indented:
// https://developer.hashicorp.com/terraform/language/expressions/strings#heredoc-strings) are read as one opaque token,
// so that text inside one is never taken for the variable. An unterminated heredoc is refused.
// A disable of a variable the file does not have is a no-op (nothing to remove).
// A dotted name (`project.services`) is a list inside an object: `hclPath.ts` finds it, nothing is ever appended,
// and the list is left alone when the change does not alter what it holds.

/** An HCL identifier (https://developer.hashicorp.com/terraform/language/syntax/configuration#identifiers), ASCII subset. */
export const HCL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

const HEREDOC_START = /<<-?([A-Za-z_][A-Za-z0-9_-]*)[ \t]*\r?\n/y;

/** End offset of the heredoc whose opening `<<` is at `start`, or -1 when `<<` does not open one. */
function heredocEnd(source: string, start: number): number {
  HEREDOC_START.lastIndex = start;
  const open = HEREDOC_START.exec(source);
  if (!open) return -1;
  const marker = open[1];
  let lineFrom = HEREDOC_START.lastIndex;
  while (lineFrom < source.length) {
    let lineTo = source.indexOf('\n', lineFrom);
    if (lineTo < 0) lineTo = source.length;
    const line = source.slice(lineFrom, lineTo).replace(/\r$/, '');
    if (line.trim() === marker) return lineFrom + line.length;
    lineFrom = lineTo + 1;
  }
  throw new PatchError('parse-error', 'unterminated heredoc');
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const push = (kind: TokenKind, start: number, end: number) =>
    tokens.push({ kind, start, end, text: source.slice(start, end) });
  while (i < source.length) {
    const c = source[i];
    const start = i;
    if (c === '\n') {
      push('newline', i, ++i);
    } else if (c === ' ' || c === '\t' || c === '\r') {
      i++;
    } else if (c === '#' || (c === '/' && source[i + 1] === '/')) {
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') {
        i++;
      }
      push('comment', start, i);
    } else if (c === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      if (close < 0)
        throw new PatchError('parse-error', 'unterminated comment');
      i = close + 2;
      push('comment', start, i);
    } else if (
      c === '<' &&
      source[i + 1] === '<' &&
      heredocEnd(source, i) > 0
    ) {
      i = heredocEnd(source, i);
      push('other', start, i);
    } else if (c === '"') {
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\n') {
          throw new PatchError('parse-error', 'unterminated string');
        }
        i += source[i] === '\\' ? 2 : 1;
      }
      if (i >= source.length) {
        throw new PatchError('parse-error', 'unterminated string');
      }
      push('string', start, ++i);
    } else if ('=[](){},'.includes(c)) {
      push('punct', i, ++i);
    } else if (/[A-Za-z_]/.test(c)) {
      while (i < source.length && /[A-Za-z0-9_-]/.test(source[i])) i++;
      push('ident', start, i);
    } else {
      while (i < source.length && !/[\s"#=[\](){},]/.test(source[i])) {
        if (source[i] === '/' && '/*'.includes(source[i + 1] ?? '')) break;
        i++;
      }
      if (i === start) i++;
      push('other', start, i);
    }
  }
  return tokens;
}

interface Item {
  value: string;
  before: string[];
  inline: string[];
}

function lineStart(source: string, index: number) {
  return source.lastIndexOf('\n', index - 1) + 1;
}
function indentAt(source: string, index: number) {
  const from = lineStart(source, index);
  return /^[ \t]*/.exec(source.slice(from))![0];
}

/** Applies the change to the `variableName` list of a `.tfvars` file. Pure. */
export function patchTfvarsList(
  source: string,
  variableName: string,
  apisToEnable: readonly string[],
  apisToDisable: readonly string[],
): string {
  if (variableName.includes('.')) {
    const tokens = strictTokens(source);
    const open = findNestedList(tokens, keyPath(variableName));
    return editList(
      source,
      tokens,
      open,
      variableName,
      apisToEnable,
      apisToDisable,
      true,
    );
  }

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const tokens = tokenize(source);
  const significant = (from: number) => {
    let k = from;
    while (k < tokens.length && tokens[k].kind === 'newline') k++;
    return k;
  };

  // The assignment at the top level of the file.
  let depth = 0;
  let open = -1;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.kind === 'punct' && '[({'.includes(t.text)) depth++;
    else if (t.kind === 'punct' && '])}'.includes(t.text)) depth--;
    else if (depth === 0 && t.kind === 'ident' && t.text === variableName) {
      const eq = significant(k + 1);
      if (tokens[eq]?.text !== '=') continue;
      const value = significant(eq + 1);
      if (tokens[value]?.kind !== 'punct' || tokens[value].text !== '[') {
        throw new PatchError('not-a-list', `${variableName} is not a list`);
      }
      open = value;
      break;
    }
  }

  if (open < 0) {
    const list = nextList([], apisToEnable, apisToDisable);
    if (apisToEnable.length === 0) return source;
    const block = render(
      list.map(value => ({ value, before: [], inline: [] })),
      [],
      '',
      '  ',
      eol,
    );
    let prefix = '';
    if (source.length > 0) prefix = source.endsWith('\n') ? eol : eol + eol;
    return `${source}${prefix}${variableName} = ${block}${eol}`;
  }

  return editList(
    source,
    tokens,
    open,
    variableName,
    apisToEnable,
    apisToDisable,
    false,
  );
}

/**
 * Rewrites the list whose `[` is `tokens[open]`. `nested` is the stricter reading of a dotted name: items are plain
 * strings separated by commas, and a change that leaves the set of services as it is changes nothing.
 */
function editList(
  source: string,
  tokens: Token[],
  open: number,
  variableName: string,
  apisToEnable: readonly string[],
  apisToDisable: readonly string[],
  nested: boolean,
): string {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  // Items, their comments, up to the matching bracket.
  const items: Item[] = [];
  let pending: string[] = [];
  let last: Item | undefined;
  let sameLine = false;
  let close = -1;
  let firstContent = -1;
  let separated = true;
  for (let k = open + 1; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.kind === 'newline') {
      sameLine = false;
      continue;
    }
    if (firstContent < 0 && t.text !== ']') firstContent = k;
    if (t.kind === 'punct' && t.text === ']') {
      close = k;
      break;
    }
    if (t.kind === 'punct' && t.text === ',') {
      if (nested && separated) {
        throw new PatchError('parse-error', 'a comma without an item');
      }
      separated = true;
      continue;
    }
    if (t.kind === 'comment') {
      if (last && sameLine) last.inline.push(t.text);
      else pending.push(t.text);
      continue;
    }
    if (t.kind === 'string') {
      if (nested && /\\|(?<!\$)\$\{|(?<!%)%\{/.test(t.text)) {
        throw new PatchError(
          'unsupported-item',
          `${variableName} holds a string with an escape or a template`,
        );
      }
      if (nested && !separated) {
        throw new PatchError('parse-error', 'two items without a comma');
      }
      separated = false;
      last = { value: t.text.slice(1, -1), before: pending, inline: [] };
      items.push(last);
      pending = [];
      sameLine = true;
      continue;
    }
    throw new PatchError(
      'unsupported-item',
      `${variableName} holds an item that is not a quoted string`,
    );
  }
  if (close < 0) throw new PatchError('parse-error', 'unterminated list');

  const list = nextList(
    items.map(i => i.value),
    apisToEnable,
    apisToDisable,
  );
  const kept = new Map<string, Item>();
  for (const item of items) {
    const known = kept.get(item.value);
    if (known) {
      known.before.push(...item.before);
      known.inline.push(...item.inline);
    } else kept.set(item.value, item);
  }
  if (nested) {
    // Nothing to add, nothing to remove: not even the order changes.
    const same =
      list.length === kept.size && list.every(value => kept.has(value));
    if (same) return source;
    // A line comment would swallow what duplicates put after it on the same line, and leak a multi-line one.
    for (const { inline } of kept.values()) {
      if (inline.slice(0, -1).some(c => !c.startsWith('/*'))) {
        throw new PatchError(
          'parse-error',
          'the comments of a duplicated service cannot share a line',
        );
      }
    }
  }
  const ordered = list.map(
    value => kept.get(value) ?? { value, before: [], inline: [] },
  );

  const openToken = tokens[open];
  const baseIndent = indentAt(source, openToken.start);
  const multiline =
    firstContent >= 0 &&
    lineStart(source, tokens[firstContent].start) >
      lineStart(source, openToken.start);
  const itemIndent = multiline
    ? indentAt(source, tokens[firstContent].start)
    : `${baseIndent}${nested && baseIndent.includes('\t') ? '\t' : '  '}`;
  const block = render(ordered, pending, baseIndent, itemIndent, eol);
  return (
    source.slice(0, openToken.start) + block + source.slice(tokens[close].end)
  );
}

function render(
  items: Item[],
  trailing: string[],
  baseIndent: string,
  itemIndent: string,
  eol: string,
): string {
  if (items.length === 0 && trailing.length === 0) return '[]';
  const lines: string[] = [];
  for (const item of items) {
    item.before.forEach(c => lines.push(itemIndent + c));
    const inline = item.inline.length > 0 ? ` ${item.inline.join(' ')}` : '';
    lines.push(`${itemIndent}"${item.value}",${inline}`);
  }
  trailing.forEach(c => lines.push(itemIndent + c));
  return `[${eol}${lines.join(eol)}${eol}${baseIndent}]`;
}
