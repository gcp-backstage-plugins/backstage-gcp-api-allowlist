// The administrator's view (spec §4.3, #21): the queue of exception requests and their decisions.
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { historyItem, ID_A, mockApi, request } from '../testing/fixtures';
import { AllowlistPage } from './AllowlistPage';

jest.setTimeout(20_000);

const asked = (id: string, over: Parameters<typeof request>[0] = {}) =>
  request({
    id,
    kind: 'EXCEPTION',
    status: 'PENDING_APPROVAL',
    apisToEnable: ['aiplatform.googleapis.com'],
    justification: 'Forecasting model',
    actorEmail: 'dev@example.com',
    ...over,
  });

const admin = (over: Parameters<typeof mockApi>[0] = {}) =>
  mockApi({
    getMe: jest.fn(async () => ({ admin: true, email: 'admin@example.com' })),
    listExceptions: jest.fn(async () => ({ items: [asked('7')], total: 1 })),
    approveException: jest.fn(async () => ({
      request: asked('7', { status: 'MR_OPEN' }),
    })),
    rejectException: jest.fn(async () => ({
      request: asked('7', { status: 'REJECTED' }),
    })),
    ...over,
  });

function open(api: ReturnType<typeof mockApi>, url = '/a?view=admin') {
  render(
    <TestApiProvider apis={[[gcpApiAllowlistApiRef, api]]}>
      <MemoryRouter initialEntries={[url]}>
        <AllowlistPage />
      </MemoryRouter>
    </TestApiProvider>,
  );
}

const row = async () =>
  (await screen.findByText('Forecasting model')).closest(
    '[role="row"]',
  ) as HTMLElement;

describe('the administration view', () => {
  it('is offered to an administrator only', async () => {
    const api = mockApi();
    open(api);
    await screen.findByRole('navigation', { name: 'Projects' });
    expect(
      screen.queryByRole('button', { name: 'Administration' }),
    ).not.toBeInTheDocument();
    expect(api.listExceptions).not.toHaveBeenCalled();
  });

  it('is reached from the page, with the queue of pending requests', async () => {
    const api = admin();
    open(api, '/a');
    fireEvent.click(
      await screen.findByRole('button', { name: 'Administration' }),
    );
    const found = await row();
    expect(found).toHaveTextContent('dev@example.com');
    expect(found).toHaveTextContent('aiplatform.googleapis.com');
    expect(api.listExceptions).toHaveBeenCalledWith({
      status: 'pending',
      page: 1,
    });
  });

  it('approves with an optional last day, sent as the end of that day', async () => {
    const api = admin();
    open(api);
    fireEvent.click(
      within(await row()).getByRole('button', { name: /^Approve/ }),
    );
    const dialog = await screen.findByRole('dialog');
    const date = within(dialog).getByRole('group', { name: /Last day/ });
    // Each segment from empty: the arrow gives today's month, day and year.
    for (const segment of within(date).getAllByRole('spinbutton')) {
      fireEvent.keyDown(segment, { key: 'ArrowUp' });
      fireEvent.keyUp(segment, { key: 'ArrowUp' });
    }
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(api.approveException).toHaveBeenCalledWith('7', {
        expiresAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT23:59:59\.000Z$/),
      }),
    );
    await waitFor(() => expect(api.listExceptions).toHaveBeenCalledTimes(2));
  });

  it.each([
    [false, /A merge request that enables the API is opened/],
    [true, /recorded as a dry run.*no exception becomes active.*ask again/],
  ])(
    'says what an approval will do (dry run: %s) and repeats the justification',
    async (dryRun, words) => {
      open(
        admin({
          getMe: jest.fn(async () => ({
            admin: true,
            email: 'admin@example.com',
            dryRun,
          })),
        }),
      );
      fireEvent.click(
        within(await row()).getByRole('button', { name: /^Approve/ }),
      );
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent(words);
      expect(dialog).toHaveTextContent('Forecasting model');
      expect(dialog).toHaveTextContent(/disables nothing/);
    },
  );

  it('asks for a reason before rejecting', async () => {
    const api = admin();
    open(api);
    fireEvent.click(
      within(await row()).getByRole('button', { name: /^Reject/ }),
    );
    const dialog = await screen.findByRole('dialog');
    const send = within(dialog).getByRole('button', { name: 'Reject' });
    expect(send).toBeDisabled();
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Reason/ }), {
      target: { value: 'Use the shared project' },
    });
    fireEvent.click(send);
    await waitFor(() =>
      expect(api.rejectException).toHaveBeenCalledWith('7', {
        reason: 'Use the shared project',
      }),
    );
  });

  it('offers no decision on one’s own request, and says why', async () => {
    open(
      admin({
        listExceptions: jest.fn(async () => ({
          items: [asked('7', { actorEmail: 'admin@example.com' })],
          total: 1,
        })),
      }),
    );
    const found = await row();
    expect(within(found).queryByRole('button')).not.toBeInTheDocument();
    expect(found).toHaveTextContent('Your own request');
  });

  it('pages, filters by project and shows the decided requests', async () => {
    const api = admin({
      listExceptions: jest.fn(async () => ({
        items: [asked('7')],
        total: 45,
      })),
    });
    open(api);
    await row();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() =>
      expect(api.listExceptions).toHaveBeenCalledWith({
        status: 'pending',
        page: 2,
      }),
    );
    fireEvent.change(screen.getByRole('searchbox', { name: 'Project' }), {
      target: { value: 'proj' },
    });
    await waitFor(() =>
      expect(api.listExceptions).toHaveBeenCalledWith({
        status: 'pending',
        project: 'proj',
        page: 1,
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: /Requests/ }));
    fireEvent.click(screen.getByRole('option', { name: 'Decided' }));
    await waitFor(() =>
      expect(api.listExceptions).toHaveBeenCalledWith({
        status: 'decided',
        project: 'proj',
        page: 1,
      }),
    );
  });

  it('says that nothing waits', async () => {
    open(
      admin({
        listExceptions: jest.fn(async () => ({ items: [], total: 0 })),
      }),
    );
    expect(
      await screen.findByText('No exception request is waiting'),
    ).toBeInTheDocument();
  });

  it('shows the requester why the request was rejected', async () => {
    open(
      mockApi({
        getHistory: jest.fn(async () => ({
          items: [
            historyItem({
              kind: 'EXCEPTION',
              status: 'REJECTED',
              gitopsStatus: 'REJECTED',
              decisionReason: 'Use the shared project',
            }),
          ],
        })),
      }),
      `/a?project=${ID_A}`,
    );
    expect(
      await screen.findByText('Rejected: Use the shared project'),
    ).toBeInTheDocument();
  });
});
