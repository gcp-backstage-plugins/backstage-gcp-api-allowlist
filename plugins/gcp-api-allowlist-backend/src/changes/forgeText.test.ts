import { replaceFileMutation } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  capLine,
  fitList,
  FORGE_BRANCH_MAX_LENGTH,
  FORGE_DESCRIPTION_MAX_LENGTH,
  FORGE_TITLE_MAX_LENGTH,
  inertBlockLengthBound,
  inertLengthBound,
  itsmSummaryMaxLength,
  MAX_BRANCH_PREFIX_LENGTH,
} from './forgeText';
import {
  gitlabIssueRecorder,
  gitlabRecorder,
  postedDescriptionBlock,
} from './gitlabRecorder.testUtils';

const services = (n: number) =>
  Array.from({ length: n }, (_, i) => `+service-${i}.googleapis.com`);

describe('fitList', () => {
  it('lists every item when the whole text fits', () => {
    expect(fitList('head', ['+a', '-b'], 255)).toBe('head (+a, -b)');
  });

  it('gives the head alone without items', () => {
    expect(fitList('head', [], 255)).toBe('head');
  });

  it.each([100, 199, 255])(
    'never exceeds %i characters, lists the first items and counts the others',
    max => {
      const items = services(200);
      const text = fitList('API allowlist: p: +200 / -0', items, max);
      expect(text.length).toBeLessThanOrEqual(max);
      const [, list, more] = /\((.*) and (\d+) more\)$/.exec(text) ?? [];
      const names = list.split(', ');
      expect(names).toEqual(items.slice(0, names.length));
      expect(names.length + Number(more)).toBe(items.length);
    },
  );

  it.each([30, 64])(
    'gives the head alone, which holds the counts, when no name fits in %i',
    max => {
      expect(fitList('API allowlist: p: +200 / -0', services(200), max)).toBe(
        'API allowlist: p: +200 / -0',
      );
    },
  );

  it('shows as many names as fit, not fewer', () => {
    const items = services(200);
    const text = fitList('h', items, 255);
    const count = text.split(', ').length;
    const oneMore = `h (${items.slice(0, count + 1).join(', ')} and ${
      items.length - count - 1
    } more)`;
    expect(oneMore.length).toBeGreaterThan(255);
  });

  it('cuts a head longer than the limit and marks the cut', () => {
    expect(fitList('x'.repeat(300), ['+a'], 255)).toBe(`${'x'.repeat(254)}…`);
  });
});

describe('fitList with a measure', () => {
  it('keeps the measured length under the limit', () => {
    const items = services(200);
    const text = fitList('h', items, 255, inertLengthBound);
    expect(inertLengthBound(text)).toBeLessThanOrEqual(255);
    expect(text).toMatch(/ and \d+ more\)$/);
    expect(text.length).toBeLessThan(fitList('h', items, 255).length);
  });
});

describe('inertLengthBound', () => {
  /** A deterministic mix of plain text and every form gcp-core neutralises. */
  const pieces = [
    'a',
    'Z',
    '7',
    '-',
    ':',
    '/',
    '.',
    ' ',
    '\n',
    '@',
    '#',
    '!',
    '&',
    '$',
    '%',
    '[',
    '~',
    '{',
    '|',
    ']',
    '`',
    '``',
    '```',
    'fixes',
    'Closes',
    'resolved',
    'draft:',
    'fixup!',
    'squash!',
    'skip-checks',
    '[skip ci]',
    'https://x.test',
    'Key: value',
    '/merge',
    'PROJ-123',
    '\uFB03',
    '\u00BD',
    '\u212A',
    '\u202E',
    '\r\n',
    'ſ',
  ];
  const samples = Array.from({ length: 150 }, (_, n) => {
    let seed = n + 1;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    return Array.from(
      { length: 5 + (next() % 80) },
      () => pieces[next() % pieces.length],
    ).join('');
  });

  it('is never shorter than the block gcp-core posts for the same description', async () => {
    for (const description of samples) {
      const { provider, posted } = gitlabRecorder();
      await provider.openChangeRequest({
        repository: 'infra/iac',
        branch: 'probe',
        title: 'probe',
        description,
        actorEmail: 'dev@example.com',
        mutations: [replaceFileMutation('f.txt', 'x')],
      });
      const block = postedDescriptionBlock(posted.mergeRequest!.description);
      expect(block).not.toContain('(truncated)');
      expect(inertBlockLengthBound(description)).toBeGreaterThanOrEqual(
        block.length,
      );
    }
  });

  it('is never shorter than the title gcp-core posts', async () => {
    for (const sample of samples) {
      const title = sample.replace(/\s+/g, ' ').slice(0, 120);
      const { provider, posted } = gitlabRecorder();
      await provider.openChangeRequest({
        repository: 'infra/iac',
        branch: 'probe',
        title,
        description: 'd',
        actorEmail: 'dev@example.com',
        mutations: [replaceFileMutation('f.txt', 'x')],
      });
      expect(inertLengthBound(title)).toBeGreaterThanOrEqual(
        posted.mergeRequest!.title.length,
      );
    }
  });

  /**
   * gcp-core cuts the input to the cap before NFKC and its rules (helpers/inertText.ts `head`), and turns a lone `\r`
   * and U+2028/U+2029 into line breaks, where a line shaped `token: …` or `/…` gets a zero-width space.
   */
  const hostile = [
    'e\u0301'.repeat(200),
    `feat: ${'e\u0301'.repeat(130)}`,
    'Co-authored-by: a@example.com',
    'x\r/merge\rKey: v\u2028/close\u2029feat: y\r'.repeat(6),
    '\r'.repeat(40),
    '\r/'.repeat(60),
    '\u2028/'.repeat(60),
    '\u2029/'.repeat(60),
    // A digit after a letter gets a zero-width space: the digit term of the bound.
    'a1b2c3',
  ];

  it('fits hostile titles only when gcp-core does not cut them', async () => {
    for (const title of hostile.map(text => text.slice(0, 600))) {
      const { provider, posted } = gitlabRecorder();
      await provider.openChangeRequest({
        repository: 'infra/iac',
        branch: 'probe',
        title,
        description: 'd',
        actorEmail: 'dev@example.com',
        mutations: [replaceFileMutation('f.txt', 'x')],
      });
      const sent = posted.mergeRequest!.title;
      const fits = inertLengthBound(title) <= FORGE_TITLE_MAX_LENGTH;
      // A title whose bound fits is never cut by gcp-core.
      expect({ title, cut: fits && sent.endsWith('…') }).toEqual({
        title,
        cut: false,
      });
      expect(inertLengthBound(title)).toBeGreaterThanOrEqual(sent.length);
    }
  });

  it('fits hostile descriptions only when gcp-core does not cut them', async () => {
    for (const piece of hostile) {
      for (const description of [piece, piece.repeat(40)]) {
        const { provider, posted } = gitlabRecorder();
        await provider.openChangeRequest({
          repository: 'infra/iac',
          branch: 'probe',
          title: 'probe',
          description,
          actorEmail: 'dev@example.com',
          mutations: [replaceFileMutation('f.txt', 'x')],
        });
        const block = postedDescriptionBlock(posted.mergeRequest!.description);
        const bound = inertBlockLengthBound(description);
        const fits = bound <= FORGE_DESCRIPTION_MAX_LENGTH;
        // A description whose bound fits is never cut by gcp-core.
        expect({
          description,
          cut: fits && block.includes('(truncated)'),
        }).toEqual({ description, cut: false });
        expect(bound).toBeGreaterThanOrEqual(block.length);
      }
    }
  });
});

describe('inertBlockLengthBound', () => {
  /** What gcp-core drops before it sizes its fence: C0 and C1 controls but tab, LF and CR, DEL, bidi controls, BOM. */
  const stripped = [
    '\u0000',
    '\u0001',
    '\u001F',
    '\u007F',
    '\u0080',
    '\u0085',
    '\u009F',
    '\u202A',
    '\u202E',
    '\u2066',
    '\u2069',
    '\u200E',
    '\u200F',
    '\u061C',
    '\uFEFF',
  ];

  it('measures the longest backtick run as gcp-core sees it, once the characters it drops are gone', async () => {
    const descriptions = [
      ...stripped.map(c => `${'`'.repeat(8)}${c}${'`'.repeat(8)}`),
      `${'`'.repeat(10)}${stripped.join('')}${'`'.repeat(10)}`,
      // Runs longer than gcp-core keeps (it breaks them with a zero-width space every 15 backticks).
      '`'.repeat(40),
      `${'`'.repeat(20)}\u0001${'`'.repeat(20)}`,
    ];
    for (const description of descriptions) {
      const { provider, posted } = gitlabRecorder();
      await provider.openChangeRequest({
        repository: 'infra/iac',
        branch: 'probe',
        title: 'probe',
        description,
        actorEmail: 'dev@example.com',
        mutations: [replaceFileMutation('f.txt', 'x')],
      });
      const block = postedDescriptionBlock(posted.mergeRequest!.description);
      expect({
        description,
        short: inertBlockLengthBound(description) < block.length,
      }).toEqual({
        description,
        short: false,
      });
    }
  });

  it('keeps a description that fits from being cut when a dropped character joins two runs', async () => {
    const description = `${'x'.repeat(7957)}${'`'.repeat(8)}\u0001${'`'.repeat(
      8,
    )}`;
    const { provider, posted } = gitlabRecorder();
    await provider.openChangeRequest({
      repository: 'infra/iac',
      branch: 'probe',
      title: 'probe',
      description,
      actorEmail: 'dev@example.com',
      mutations: [replaceFileMutation('f.txt', 'x')],
    });
    const cut = postedDescriptionBlock(
      posted.mergeRequest!.description,
    ).includes('(truncated)');
    expect(cut).toBe(true);
    expect(inertBlockLengthBound(description)).toBeGreaterThan(
      FORGE_DESCRIPTION_MAX_LENGTH,
    );
  });

  /** The block gcp-core's real GitLab provider posts for `description`, and whether it was cut. */
  const postedBlock = async (description: string) => {
    const { provider, posted } = gitlabRecorder();
    await provider.openChangeRequest({
      repository: 'infra/iac',
      branch: 'probe',
      title: 'probe',
      description,
      actorEmail: 'dev@example.com',
      mutations: [replaceFileMutation('f.txt', 'x')],
    });
    const block = postedDescriptionBlock(posted.mergeRequest!.description);
    return { block, cut: block.includes('(truncated)') };
  };

  it('counts the zero-width space gcp-core puts every 15 backticks in every long run, not only the longest', async () => {
    // 468 runs of 16 backticks: 7956 characters, and one zero-width space per run once gcp-core has broken them.
    const description = `${'`'.repeat(16)} `.repeat(468);
    const { cut } = await postedBlock(description);
    const bound = inertBlockLengthBound(description);
    expect({ fits: bound <= FORGE_DESCRIPTION_MAX_LENGTH, cut }).not.toEqual({
      fits: true,
      cut: true,
    });
    expect(bound).toBeGreaterThan(FORGE_DESCRIPTION_MAX_LENGTH);
    // Fewer runs, not cut: the bound covers the block gcp-core posts.
    const short = `${'`'.repeat(16)} `.repeat(40);
    const posted = await postedBlock(short);
    expect(posted.cut).toBe(false);
    expect(inertBlockLengthBound(short)).toBeGreaterThanOrEqual(
      posted.block.length,
    );
  });

  it('is never below the block gcp-core posts for random backtick-heavy descriptions, and never fits a cut one', async () => {
    // Mostly runs and spaces, so the other terms of the bound leave little slack.
    const pieces = [
      'x',
      '\n',
      '\u0001',
      '﻿',
      '\u202E',
      '｀', // fullwidth grave accent: a backtick once NFKC is applied
      '#1',
      '/x',
    ];
    let seed = 7;
    // The high bits of a linear congruential generator (its low bits have short periods).
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor(seed / 65536);
    };
    for (let n = 0; n < 150; n++) {
      // Long texts (up to about 8100 characters) reach gcp-core's cap; short ones are posted whole.
      const target = n % 2 === 0 ? 7000 + (next() % 1100) : 20 + (next() % 600);
      let description = '';
      while (description.length < target) {
        if (next() % 2 === 0) description += '`'.repeat(1 + (next() % 40));
        else if (next() % 5 === 0)
          description += pieces[next() % pieces.length];
        else description += ' ';
      }
      const { block, cut } = await postedBlock(description);
      const bound = inertBlockLengthBound(description);
      expect({
        description: description.length,
        n,
        short: !cut && bound < block.length,
        fitsButCut: cut && bound <= FORGE_DESCRIPTION_MAX_LENGTH,
      }).toEqual({
        description: description.length,
        n,
        short: false,
        fitsButCut: false,
      });
    }
  });
});

describe('ITSM summary limit', () => {
  /** Valid project ids (route pattern) that gcp-core may write with zero-width spaces, by its reference setting. */
  const ids = [
    'proj-a',
    'name-123456',
    'gh-1-gh-2-gh-3-gh-4-gh-5-gh-67',
    'a-1-2-3-4-5-6-7-8-9-0-1-2-3-45',
    'a1-a1-a1-a1-a1-a1-a1-a1-a1-a12',
    'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5',
  ];
  const settings = [[], ['*'], ['A', 'a1', 'gh-', 'name']];

  it.each(settings.map(prefixes => [JSON.stringify(prefixes), prefixes]))(
    'leaves a summary that fits never cut by gcp-core (reference prefixes %s)',
    async (_label, prefixes) => {
      for (const id of ids) {
        const max = itsmSummaryMaxLength(id);
        // Plain text, and digit-heavy text fitted by its inert length bound, as the submitter does.
        const summaries = [
          'x'.repeat(max),
          fitList(
            '+40 / -0',
            Array.from({ length: 40 }, (_, i) => `+a1b2c3-${i}.googleapis.com`),
            max,
            inertLengthBound,
          ),
        ];
        for (const summary of summaries) {
          const { hook, posted } = gitlabIssueRecorder(prefixes as string[]);
          await hook.recordEvent({
            plugin: 'gcp-api-allowlist',
            action: 'api.toggle',
            actorEmail: 'dev@example.com',
            projectId: id,
            summary,
            details: {},
          });
          const title = posted.issue!.title;
          expect({ id, summary, cut: title.endsWith('…') }).toEqual({
            id,
            summary,
            cut: false,
          });
          expect(title.replace(/\u200B/g, '')).toBe(
            `[gcp-api-allowlist] ${id}: ${summary}`,
          );
        }
      }
    },
  );
});

describe('capLine', () => {
  it('keeps a short line and cuts a long one to the limit, marked', () => {
    expect(capLine('abc', 3)).toBe('abc');
    expect(capLine('abcd', 3)).toBe('ab…');
  });
});

describe('limits', () => {
  it('are those of the forges and of gcp-core', () => {
    expect(FORGE_TITLE_MAX_LENGTH).toBe(255);
    expect(FORGE_BRANCH_MAX_LENGTH).toBe(200);
    expect(FORGE_DESCRIPTION_MAX_LENGTH).toBe(8000);
    // gcp-core keeps 250 characters of `[gcp-api-allowlist] <project id, a zero-width space at most per digit>: <summary>`.
    expect(itsmSummaryMaxLength('proj-a')).toBe(
      250 - '[gcp-api-allowlist] '.length - 6 - 2,
    );
    expect(itsmSummaryMaxLength('name-123456')).toBe(
      250 - '[gcp-api-allowlist] '.length - 11 - 6 - 2,
    );
    // `<prefix>/<project id, at most 30>/<12 hex>-<attempt>` stays under the branch limit up to attempt 10^50.
    expect(
      MAX_BRANCH_PREFIX_LENGTH + 1 + 30 + 1 + 12 + 1 + 50,
    ).toBeLessThanOrEqual(FORGE_BRANCH_MAX_LENGTH);
  });
});
