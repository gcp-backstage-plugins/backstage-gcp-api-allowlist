import { PatchError } from './errors';
import { findNestedList, strictTokens, type Token } from './hclPath';
import { keyPath, nextList } from './list';

// `tfvars-list` (spec §5.1, ADR 0005): rewrites one list variable of a Terraform variable definitions file
// (`name = [ "a", "b" ]`, https://developer.hashicorp.com/terraform/language/values/variables#variable-definitions-tfvars-files).
// Everything outside the list's brackets is kept byte for byte. Inside, the list is written sorted, one item per
// line with a trailing comma; a comment on its own line above an item moves with the item, a comment after an item
// on the same line stays on that line, comments before the closing bracket stay last. Comments of removed items go.
// The file is read strictly (`hclPath.ts`): the exact edit, or a `PatchError` and nothing written. Items are plain
// double-quoted strings separated by commas. Comments are never joined: a service listed twice is merged only when at
// most one of the two has comments, else the change is refused (unless it removes that service).
// A disable of a variable the file does not have is a no-op (nothing to remove).
// A dotted name (`project.services`) is a list inside an object: nothing is ever appended, and the list is left alone
// when the change does not alter what it holds.

/** An HCL identifier (https://developer.hashicorp.com/terraform/language/syntax/configuration#identifiers), ASCII subset. */
export const HCL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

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
  const tokens = strictTokens(source);
  const significant = (from: number) => {
    let k = from;
    while (['newline', 'comment'].includes(tokens[k]?.kind)) k++;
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
 * Rewrites the list whose `[` is `tokens[open]`. With `nested` (a dotted name), a change that leaves the set of
 * services as it is changes nothing.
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
      if (separated) {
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
      if (/\\|(?<!\$)\$\{|(?<!%)%\{/.test(t.text)) {
        throw new PatchError(
          'unsupported-item',
          `${variableName} holds a string with an escape or a template`,
        );
      }
      if (!separated) {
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
  if (!nested) {
    let k = close + 1;
    while (tokens[k]?.kind === 'comment') k++;
    if (tokens[k] && tokens[k].kind !== 'newline') {
      throw new PatchError('not-a-list', `${variableName} is not a list`);
    }
  }

  const list = nextList(
    items.map(i => i.value),
    apisToEnable,
    apisToDisable,
  );
  const present = new Set(items.map(item => item.value));
  if (
    nested &&
    list.length === present.size &&
    list.every(value => present.has(value))
  ) {
    // Nothing to add, nothing to remove: not even the order changes.
    return source;
  }
  const commented = (item: Item) => item.before.length + item.inline.length > 0;
  const staying = new Set(list);
  const kept = new Map<string, Item>();
  for (const item of items) {
    if (!staying.has(item.value)) continue;
    const known = kept.get(item.value);
    if (!known || !commented(known)) {
      kept.set(item.value, item);
    } else if (commented(item)) {
      throw new PatchError(
        'parse-error',
        'a service listed twice has comments on both: they cannot be merged',
      );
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
