// Auto-merge (#34) as the page tells it: before sending, after, and in the history.
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { MemoryRouter } from 'react-router-dom';
import type { ChangeRequestView } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  AllowlistApiError,
  gcpApiAllowlistApiRef,
} from '../api/AllowlistClient';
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

const apply = () => screen.getByRole('button', { name: 'Apply via GitOps' });

const answer = (mayMerge: boolean) =>
  jest.fn(async () => ({ autoMerge: { mayMerge } }));

async function sent(change: Partial<ChangeRequestView>) {
  renderPage(
    mockApi({
      getProjectApis: project({ possible: true }),
      previewChanges: answer(true),
      submitChanges: jest.fn(async () => ({
        request: request(change),
        diff: {} as any,
      })),
    }),
  );
  const dialog = await review('Compute Engine API');
  await within(dialog).findByText(MAY);
  fireEvent.click(apply());
  return screen.findByRole('status', { name: 'Last change' });
}

describe('auto-merge before sending', () => {
  const submit = () =>
    jest.fn(async () => ({ request: request({}), diff: {} as any }));

  it('announces what the server answers, not what the rows seen earlier suggest, and sends it', async () => {
    const api = mockApi({
      // The rows still show a request that has been merged since: the server knows better.
      getProjectApis: project(
        { possible: true },
        {
          pending: [
            { service: 'bigquery.googleapis.com', action: 'disable' as const },
          ],
        },
      ),
      previewChanges: answer(true),
      submitChanges: submit(),
    });
    renderPage(api);
    const dialog = await review('Compute Engine API');
    expect(await within(dialog).findByText(MAY)).toBeInTheDocument();
    expect(api.previewChanges).toHaveBeenCalledWith(ID_A, {
      toggles: [{ service: 'compute.googleapis.com', enable: true }],
    });
    fireEvent.click(apply());
    await waitFor(() =>
      expect(api.submitChanges).toHaveBeenCalledWith(
        ID_A,
        expect.objectContaining({ autoMerge: true }),
      ),
    );
  });

  it.each([
    ['the server says so', answer(false)],
    [
      'the server cannot be asked',
      jest.fn(async () => {
        throw new Error('down');
      }),
    ],
  ])(
    'announces a review, and sends that, when %s',
    async (_name, previewChanges) => {
      const api = mockApi({
        getProjectApis: project({ possible: true }),
        previewChanges,
        submitChanges: submit(),
      });
      renderPage(api);
      const dialog = await review('Compute Engine API');
      expect(await within(dialog).findByText(WAITS)).toBeInTheDocument();
      fireEvent.click(apply());
      await waitFor(() =>
        expect(api.submitChanges).toHaveBeenCalledWith(
          ID_A,
          expect.objectContaining({ autoMerge: false }),
        ),
      );
    },
  );

  it('sends nothing before the answer is there', async () => {
    const api = mockApi({
      getProjectApis: project({ possible: true }),
      previewChanges: jest.fn(() => new Promise<never>(() => {})),
    });
    renderPage(api);
    const dialog = await review('Compute Engine API');
    expect(dialog).toHaveTextContent('Checking whether');
    expect(apply()).toBeDisabled();
  });

  it('asks again after a sending that failed', async () => {
    const api = mockApi({
      getProjectApis: project({ possible: true }),
      previewChanges: answer(true),
      submitChanges: jest.fn(async () => {
        throw new AllowlistApiError('CONFLICT', 'the file changed', 409);
      }),
    });
    renderPage(api);
    const dialog = await review('Compute Engine API');
    await within(dialog).findByText(MAY);
    fireEvent.click(apply());
    await waitFor(() => expect(api.previewChanges).toHaveBeenCalledTimes(2));
  });

  it('says nothing about it, asks nothing and sends nothing about it when auto-merge is off', async () => {
    const api = mockApi({
      getProjectApis: project(undefined),
      submitChanges: submit(),
    });
    renderPage(api);
    const dialog = await review('Compute Engine API');
    expect(dialog).not.toHaveTextContent(/merge by itself/);
    fireEvent.click(apply());
    await waitFor(() => expect(api.submitChanges).toHaveBeenCalled());
    expect(
      (api.submitChanges as jest.Mock).mock.calls[0][1],
    ).not.toHaveProperty('autoMerge');
    expect(api.previewChanges).not.toHaveBeenCalled();
  });
});

describe('auto-merge after sending', () => {
  it.each([
    [
      'enabled',
      'MR_OPEN',
      "It was set to merge by itself once the Git provider's own rules are met",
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

  it.each(['enabled', 'already_set'])(
    'does not promise a merge that can have been cancelled on the forge (%s)',
    async autoMerge => {
      const told = await sent({ autoMerge: autoMerge as never });
      expect(told).toHaveTextContent(
        'the merge request shows whether it still is',
      );
    },
  );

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
