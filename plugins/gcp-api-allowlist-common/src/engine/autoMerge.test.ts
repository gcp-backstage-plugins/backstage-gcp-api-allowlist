import { addsOnlyAllowedApis } from './autoMerge';
import type { MergedApiRow } from './merge';

const row = (name: string, over: Partial<MergedApiRow> = {}): MergedApiRow => ({
  service: `${name}.googleapis.com`,
  displayName: name,
  category: 'Examples',
  tier: 'allowed',
  state: 'DISABLED',
  action: 'toggle',
  dependencies: [],
  ...over,
});
const on = (...names: string[]) =>
  names.map(n => ({ service: `${n}.googleapis.com`, enable: true }));
const dep = (name: string) => [`${name}.googleapis.com`];

describe('addsOnlyAllowedApis', () => {
  it('accepts a disabled allowed API the user may switch on', () => {
    expect(addsOnlyAllowedApis([row('a')], on('a'))).toBe(true);
  });

  it('refuses an empty batch', () => {
    expect(addsOnlyAllowedApis([row('a')], [])).toBe(false);
  });

  // One thing wrong at a time: each condition alone refuses.
  it.each<[string, Partial<MergedApiRow>]>([
    ['restricted', { tier: 'restricted' }],
    ['not offered as a switch', { action: 'none', reason: 'read-only' }],
    ['already enabled', { state: 'ENABLED' }],
    ['pending', { state: 'PENDING_ENABLE' }],
  ])('refuses an API that is %s', (_name, over) => {
    expect(addsOnlyAllowedApis([row('a', over)], on('a'))).toBe(false);
  });

  it('refuses a removal', () => {
    expect(
      addsOnlyAllowedApis(
        [row('a')],
        [{ service: 'a.googleapis.com', enable: false }],
      ),
    ).toBe(false);
  });

  it('refuses a dependency the catalog does not describe', () => {
    expect(
      addsOnlyAllowedApis([row('a', { dependencies: dep('gone') })], on('a')),
    ).toBe(false);
  });

  it('does not judge a dependency that is already enabled, nor what it needs', () => {
    const rows = [
      row('a', { dependencies: dep('b') }),
      row('b', {
        tier: 'restricted',
        state: 'ENABLED',
        dependencies: dep('gone'),
      }),
    ];
    expect(addsOnlyAllowedApis(rows, on('a'))).toBe(true);
  });

  it('ends on a cycle of dependencies', () => {
    const rows = [
      row('a', { dependencies: dep('b') }),
      row('b', { dependencies: dep('a') }),
    ];
    expect(addsOnlyAllowedApis(rows, on('a'))).toBe(true);
  });
});
