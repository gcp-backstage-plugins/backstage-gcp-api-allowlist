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

  /** The dialog of an approval, its Approve button, and the choice about the expiry. */
  async function approving(api = admin()) {
    open(api);
    fireEvent.click(
      within(await row()).getByRole('button', { name: /^Approve/ }),
    );
    const dialog = await screen.findByRole('dialog');
    const send = within(dialog).getByRole('button', { name: 'Approve' });
    const choose = (name: RegExp) =>
      fireEvent.click(within(dialog).getByRole('radio', { name }));
    const segments = () =>
      within(
        within(dialog).getByRole('group', { name: /Last day/ }),
      ).getAllByRole('spinbutton');
    const press = (segment: HTMLElement, key: string) => {
      fireEvent.keyDown(segment, { key });
      fireEvent.keyUp(segment, { key });
    };
    return { api, dialog, send, choose, segments, press };
  }

  it('asks whether the exception expires before anything can be confirmed', async () => {
    const a = await approving();
    expect(a.send).toBeDisabled();
    expect(a.dialog).toHaveTextContent('Choose whether the exception expires.');
    a.choose(/No expiry/);
    fireEvent.click(a.send);
    await waitFor(() =>
      expect(a.api.approveException).toHaveBeenCalledWith('7', {
        expiresAt: null,
      }),
    );
  });

  it('approves until a last day, sent as the end of that day', async () => {
    const a = await approving();
    a.choose(/Ends after a day/);
    // Each segment from empty: the arrow gives today's month, day and year.
    for (const segment of a.segments()) a.press(segment, 'ArrowUp');
    await waitFor(() => expect(a.send).toBeEnabled());
    fireEvent.click(a.send);
    await waitFor(() =>
      expect(a.api.approveException).toHaveBeenCalledWith('7', {
        expiresAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT23:59:59\.000Z$/),
      }),
    );
    await waitFor(() => expect(a.api.listExceptions).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['nothing typed', 0, 'Give the last day.'],
    ['month only', 1, 'The last day is incomplete.'],
    ['month and day', 2, 'The last day is incomplete.'],
  ])(
    'never takes %s for "no expiry": refused, with the reason',
    async (_name, filled, reason) => {
      const a = await approving();
      a.choose(/Ends after a day/);
      for (const segment of a.segments().slice(0, filled)) {
        a.press(segment, 'ArrowUp');
      }
      await waitFor(() => expect(a.dialog).toHaveTextContent(reason));
      expect(a.send).toBeDisabled();
    },
  );

  it('refuses a day that was complete and no longer is, and a day past', async () => {
    const a = await approving();
    a.choose(/Ends after a day/);
    for (const segment of a.segments()) a.press(segment, 'ArrowUp');
    await waitFor(() => expect(a.send).toBeEnabled());
    const [, , year] = a.segments();
    a.press(year, 'ArrowDown');
    await waitFor(() =>
      expect(a.dialog).toHaveTextContent('The last day is in the past.'),
    );
    expect(a.send).toBeDisabled();
    for (let i = 0; i < 4; i++) a.press(year, 'Backspace');
    await waitFor(() =>
      expect(a.dialog).toHaveTextContent('The last day is incomplete.'),
    );
    expect(a.send).toBeDisabled();
  });

  it('says that a merge request is already open before a rejection, with its address', async () => {
    const a = admin({
      listExceptions: jest.fn(async () => ({
        items: [
          asked('7', {
            branch: 'backstage/api-allowlist/proj/exception-7',
            mrId: '1',
            mrUrl: 'https://git.example.com/mr/1',
          }),
        ],
        total: 1,
      })),
    });
    open(a);
    fireEvent.click(
      within(await row()).getByRole('button', { name: /^Reject/ }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/refused while it is open/);
    expect(
      within(dialog).getByRole('link', { name: /merge request/i }),
    ).toHaveAttribute('href', 'https://git.example.com/mr/1');
  });

  it('asks to confirm that a merge request that cannot be found is not open', async () => {
    const a = admin({
      listExceptions: jest.fn(async () => ({
        items: [
          asked('7', { branch: 'backstage/api-allowlist/proj/exception-7' }),
        ],
        total: 1,
      })),
    });
    open(a);
    fireEvent.click(
      within(await row()).getByRole('button', { name: /^Reject/ }),
    );
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Reason/ }), {
      target: { value: 'no' },
    });
    const send = within(dialog).getByRole('button', { name: 'Reject' });
    expect(dialog).toHaveTextContent(
      'backstage/api-allowlist/proj/exception-7',
    );
    expect(send).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(send);
    await waitFor(() =>
      expect(a.rejectException).toHaveBeenCalledWith('7', {
        reason: 'no',
        mergeRequestClosed: true,
      }),
    );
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
