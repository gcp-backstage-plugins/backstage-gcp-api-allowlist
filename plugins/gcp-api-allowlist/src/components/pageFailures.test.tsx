// #105: a failed read keeps what was read, a lost answer says that the outcome is unknown, the focus stays on Retry.
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { MemoryRouter } from 'react-router-dom';
import {
  AllowlistApiError,
  gcpApiAllowlistApiRef,
} from '../api/AllowlistClient';
import {
  apisResponse,
  historyItem,
  ID_A,
  ID_B,
  mockApi,
  request,
} from '../testing/fixtures';
import { AllowlistPage } from './AllowlistPage';

jest.setTimeout(20_000);

const down = () =>
  new AllowlistApiError('UNAVAILABLE', 'the backend answered HTTP 502', 502);

function open(api: ReturnType<typeof mockApi>, url = `/a?project=${ID_A}`) {
  render(
    <TestApiProvider apis={[[gcpApiAllowlistApiRef, api]]}>
      <MemoryRouter initialEntries={[url]}>
        <AllowlistPage />
      </MemoryRouter>
    </TestApiProvider>,
  );
  return api;
}

/** Toggles Compute Engine and sends it. */
async function apply() {
  fireEvent.click(
    await screen.findByRole('switch', { name: 'Compute Engine API' }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  fireEvent.click(screen.getByRole('button', { name: 'Apply via GitOps' }));
}

const history = () =>
  jest.fn(async () => ({
    items: [historyItem({ actorEmail: 'dev@example.com' })],
  }));
const applied = () => jest.fn(async () => ({ request: request() } as any));

describe('a read that fails after Apply', () => {
  it('keeps the switchboard and the history, and says that they were read earlier', async () => {
    const getProjectApis = jest
      .fn()
      .mockResolvedValueOnce(apisResponse())
      .mockRejectedValue(down());
    const getHistory = history();
    getHistory.mockResolvedValueOnce({
      items: [historyItem({ actorEmail: 'dev@example.com' })],
    });
    getHistory.mockRejectedValue(down());
    open(mockApi({ getProjectApis, getHistory, submitChanges: applied() }));
    await screen.findByText('dev@example.com');
    await apply();
    await waitFor(() =>
      expect(screen.getAllByText(/shown as read at/)).toHaveLength(2),
    );
    expect(
      screen.getByRole('switch', { name: 'Compute Engine API' }),
    ).toBeInTheDocument();
    expect(screen.getByText('dev@example.com')).toBeInTheDocument();
  });

  it('keeps the switchboard when the project can no longer be read', async () => {
    const getProjectApis = jest
      .fn()
      .mockResolvedValueOnce(apisResponse())
      .mockResolvedValue({
        status: 'unreadable',
        project: (apisResponse() as any).project,
        missingPermission: 'serviceusage.services.list',
      });
    open(mockApi({ getProjectApis, submitChanges: applied() }));
    await apply();
    expect(await screen.findByText(/shown as read at/)).toBeInTheDocument();
    expect(
      screen.getByRole('switch', { name: 'Compute Engine API' }),
    ).toBeInTheDocument();
  });

  it('never shows the history of one project under another', async () => {
    const getHistory = jest.fn(async (id: string) => {
      if (id === ID_B) throw down();
      return { items: [historyItem({ actorEmail: 'dev@example.com' })] };
    });
    open(mockApi({ getHistory }));
    await screen.findByText('dev@example.com');
    fireEvent.click(screen.getByRole('button', { name: /Search/ }));
    expect(
      await screen.findByText('The change history cannot be loaded'),
    ).toBeInTheDocument();
    expect(screen.queryByText('dev@example.com')).not.toBeInTheDocument();
  });
});

describe('an answer that never comes', () => {
  it.each([
    ['the connection drops', () => new TypeError('Failed to fetch')],
    ['a gateway answers instead', down],
  ])(
    'says that the outcome of a change is not known when %s, and reads again',
    async (_name, error) => {
      const api = open(
        mockApi({
          submitChanges: jest.fn(async () => {
            throw error();
          }),
        }),
      );
      await apply();
      expect(
        await screen.findByText(/not known whether your change was recorded/),
      ).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await waitFor(() => expect(api.getProjectApis).toHaveBeenCalledTimes(2));
      expect(api.getHistory).toHaveBeenCalledTimes(2);
    },
  );

  it('says it of an exception request too', async () => {
    const api = open(
      mockApi({
        requestException: jest.fn(async () => {
          throw down();
        }),
      }),
    );
    fireEvent.click(
      await screen.findByRole('button', { name: /^Request exception/ }),
    );
    fireEvent.change(screen.getByRole('textbox', { name: /Justification/ }), {
      target: { value: 'why' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit request' }));
    expect(
      await screen.findByText(/not known whether your request was recorded/),
    ).toBeInTheDocument();
    await waitFor(() => expect(api.getProjectApis).toHaveBeenCalledTimes(2));
  });

  it('says it of a decision, and reads the queue again', async () => {
    const api = open(
      mockApi({
        getMe: jest.fn(async () => ({
          admin: true,
          email: 'admin@example.com',
        })),
        listExceptions: jest.fn(async () => ({
          items: [
            request({
              id: '7',
              kind: 'EXCEPTION',
              status: 'PENDING_APPROVAL',
              justification: 'why',
            }),
          ],
          total: 1,
        })),
        rejectException: jest.fn(async () => {
          throw new TypeError('Failed to fetch');
        }),
      }),
      '/a?view=admin',
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Reject/ }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Reason/ }), {
      target: { value: 'no' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(
      await screen.findByText(/not known whether the decision was recorded/),
    ).toBeInTheDocument();
    await waitFor(() => expect(api.listExceptions).toHaveBeenCalledTimes(2));
  });

  it('keeps a refusal the backend did tell in the dialog', async () => {
    open(
      mockApi({
        submitChanges: jest.fn(async () => {
          throw new AllowlistApiError('CONFLICT', 'refused', 409);
        }),
      }),
    );
    await apply();
    expect(await screen.findByText('refused')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('Retry', () => {
  it.each(['listProjects', 'getProjectApis', 'getHistory'] as const)(
    'keeps the focus when %s fails again',
    async method => {
      const failing = jest.fn(async () => {
        throw down();
      });
      open(mockApi({ [method]: failing }));
      const retry = await screen.findByRole('button', { name: 'Retry' });
      retry.focus();
      fireEvent.click(retry);
      await waitFor(() => expect(failing).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus(),
      );
    },
  );
});
