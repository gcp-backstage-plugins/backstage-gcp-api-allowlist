// Auto-merge (#34) as the page tells it: before sending, after, and in the history.
import { fireEvent, render, screen } from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { MemoryRouter } from 'react-router-dom';
import type { ChangeRequestView } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import {
  apisResponse,
  historyItem,
  ID_A,
  mockApi,
  request,
} from '../testing/fixtures';
import { AllowlistPage } from './AllowlistPage';

// The first render of the page is slow on a loaded machine.
jest.setTimeout(20_000);

const MAY = /may merge by itself .* possibly without anybody reviewing it/;
const WAITS = /does not merge by itself: it waits for a review/;

function renderPage(api: ReturnType<typeof mockApi>) {
  render(
    <TestApiProvider apis={[[gcpApiAllowlistApiRef, api]]}>
      <MemoryRouter initialEntries={[`/gcp-api-allowlist?project=${ID_A}`]}>
        <AllowlistPage />
      </MemoryRouter>
    </TestApiProvider>,
  );
}

const project = (
  autoMerge: { possible: boolean } | undefined,
  options: Parameters<typeof apisResponse>[0] = {},
) =>
  jest.fn(async () => ({
    ...apisResponse(options),
    ...(autoMerge ? { autoMerge } : {}),
  }));

async function review(service: string) {
  fireEvent.click(await screen.findByRole('switch', { name: service }));
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  return screen.findByRole('dialog');
}

async function sent(change: Partial<ChangeRequestView>) {
  renderPage(
    mockApi({
      getProjectApis: project({ possible: true }),
      submitChanges: jest.fn(async () => ({
        request: request(change),
        diff: {} as any,
      })),
    }),
  );
  await review('Compute Engine API');
  fireEvent.click(screen.getByRole('button', { name: 'Apply via GitOps' }));
  return screen.findByRole('status', { name: 'Last change' });
}

describe('auto-merge before sending', () => {
  it('says that a change that only adds allowed APIs may merge unread', async () => {
    renderPage(mockApi({ getProjectApis: project({ possible: true }) }));
    expect(await review('Compute Engine API')).toHaveTextContent(MAY);
  });

  it.each([
    ['a removal', 'BigQuery API', { possible: true }, {}],
    [
      'an environment that does not allow it',
      'Compute Engine API',
      { possible: false },
      {},
    ],
    [
      'another change request open',
      'Compute Engine API',
      { possible: true },
      {
        pending: [
          { service: 'bigquery.googleapis.com', action: 'disable' as const },
        ],
      },
    ],
  ])(
    'says that it waits for a review with %s',
    async (_name, api, flag, options) => {
      renderPage(mockApi({ getProjectApis: project(flag, options) }));
      expect(await review(api)).toHaveTextContent(WAITS);
    },
  );

  it('says nothing about it when auto-merge is off', async () => {
    renderPage(mockApi({ getProjectApis: project(undefined) }));
    const dialog = await review('Compute Engine API');
    expect(dialog).not.toHaveTextContent(/merge by itself/);
  });
});

describe('auto-merge after sending', () => {
  it.each([
    [
      'enabled',
      'MR_OPEN',
      "It merges by itself once the Git provider's own rules are met",
    ],
    [
      'already_set',
      'MR_OPEN',
      'Somebody else had already set it to merge by itself',
    ],
    [
      'already_merged',
      'MERGED',
      'Somebody else had merged it before this plugin asked',
    ],
    ['unknown', 'MR_OPEN', 'Whether it merges by itself is not confirmed'],
    [
      'not_confirmed',
      'MR_OPEN',
      'Whether it merges by itself is not confirmed',
    ],
    [
      'a_value_of_tomorrow',
      'MR_OPEN',
      'Whether it merges by itself is not confirmed',
    ],
    [
      'unsupported_or_blocked',
      'MR_OPEN',
      'could not be set to merge by itself',
    ],
    ['not_allowed', 'MR_OPEN', 'not allowed for this environment'],
    [
      'not_requested',
      'MR_OPEN',
      'does not merge by itself: it waits for a review',
    ],
  ])('tells %s (%s) in plain words', async (autoMerge, status, words) => {
    const told = await sent({
      autoMerge: autoMerge as never,
      status: status as never,
    });
    expect(told).toHaveTextContent(words);
  });

  it('does not show a request the forge already merged as waiting', async () => {
    const told = await sent({ autoMerge: 'already_merged', status: 'MERGED' });
    expect(told).toHaveTextContent('Merge request opened and already merged');
  });
});

describe('auto-merge in the history', () => {
  it('says what merged a request, as far as the plugin knows', async () => {
    renderPage(
      mockApi({
        getHistory: jest.fn(async () => ({
          items: [
            historyItem({
              status: 'APPLIED',
              gitopsStatus: 'APPLIED',
              autoMerge: 'enabled',
            }),
          ],
        })),
      }),
    );
    expect(
      await screen.findByText(
        /Merged, with merging by itself asked by this plugin/,
      ),
    ).toBeInTheDocument();
  });
});
