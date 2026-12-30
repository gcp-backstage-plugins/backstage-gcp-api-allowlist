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
  GcpApiAllowlistClient,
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
import { outcomeUnknown } from './shared';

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

describe('an answer cut after its status', () => {
  const client = (body: string) =>
    new GcpApiAllowlistClient({
      discoveryApi: { getBaseUrl: async () => 'http://b' },
      fetchApi: { fetch: async () => new Response(body, { status: 201 }) },
    });
  const writes: Array<
    [string, (c: GcpApiAllowlistClient) => Promise<unknown>]
  > = [
    [
      'a change',
      c =>
        c.submitChanges(ID_A, {
          toggles: [{ service: 'compute.googleapis.com', enable: true }],
        }),
    ],
    [
      'an exception request',
      c =>
        c.requestException(ID_A, {
          service: 'aiplatform.googleapis.com',
          justification: 'why',
        }),
    ],
    ['an approval', c => c.approveException('7', { expiresAt: null })],
    ['a rejection', c => c.rejectException('7', { reason: 'no' })],
    ['a catalog sync', c => c.syncCatalog()],
  ];

  it.each(writes)(
    'is an unknown outcome, never a success: %s',
    async (_name, write) => {
      for (const body of ['', '{"request":{"id":']) {
        await expect(write(client(body))).rejects.toMatchObject({
          code: 'UNAVAILABLE',
          message: expect.stringContaining('cut off'),
        });
      }
    },
  );

  it('keeps the reason the backend gives with a 401', async () => {
    const noEmail = new GcpApiAllowlistClient({
      discoveryApi: { getBaseUrl: async () => 'http://b' },
      fetchApi: {
        fetch: async () =>
          new Response(
            '{"error":{"code":"UNAUTHENTICATED","message":"your catalog user has no e-mail"}}',
            { status: 401 },
          ),
      },
    });
    await expect(noEmail.listProjects()).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
      message: 'your catalog user has no e-mail',
      status: 401,
    });
  });

  it('tells a session that ended as such, not as a lost answer', async () => {
    const expired = new GcpApiAllowlistClient({
      discoveryApi: { getBaseUrl: async () => 'http://b' },
      fetchApi: {
        fetch: async () =>
          new Response('{"error":{"name":"AuthenticationError"}}', {
            status: 401,
          }),
      },
    });
    await expect(expired.syncCatalog()).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
      message: expect.stringMatching(/session has expired/),
    });
  });
});

const admin = (over: Parameters<typeof mockApi>[0]) =>
  mockApi({
    getMe: jest.fn(async () => ({ admin: true, email: 'admin@example.com' })),
    ...over,
  });
const waiting = (id: string, justification: string) =>
  request({
    id,
    kind: 'EXCEPTION',
    status: 'PENDING_APPROVAL',
    justification,
  });

describe('a lost catalog sync', () => {
  it('is an unknown outcome, not "not synced"', async () => {
    const api = open(
      admin({
        syncCatalog: jest.fn(async () => {
          throw new TypeError('Failed to fetch');
        }),
      }),
      '/a?view=admin&section=catalog',
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Sync now' }));
    expect(
      await screen.findByText(/not known whether the catalog was synced/),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('The catalog was not synced'),
    ).not.toBeInTheDocument();
    expect(api.getCatalog).toHaveBeenCalledTimes(2);
  });
});

describe('what was read is of its own project and view', () => {
  it('never shows the switchboard of one project under another', async () => {
    const getProjectApis = jest.fn(async (id: string) => {
      if (id === ID_B) throw down();
      return apisResponse();
    });
    open(mockApi({ getProjectApis }));
    await screen.findByRole('switch', { name: 'Compute Engine API' });
    fireEvent.click(screen.getByRole('button', { name: /Search/ }));
    expect(
      await screen.findByText('The APIs of this project cannot be loaded'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('does not show the former project while the next one is read', async () => {
    const getProjectApis = jest.fn(async (id: string) => {
      if (id === ID_B) return new Promise<never>(() => {});
      return apisResponse();
    });
    open(mockApi({ getProjectApis }));
    await screen.findByRole('switch', { name: 'Compute Engine API' });
    fireEvent.click(screen.getByRole('button', { name: /Search/ }));
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('never shows the queue of one view under another', async () => {
    const listExceptions = jest
      .fn()
      .mockResolvedValueOnce({ items: [waiting('7', 'why')], total: 1 })
      .mockRejectedValue(down());
    open(admin({ listExceptions }), '/a?view=admin');
    await screen.findByText('why');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Project' }), {
      target: { value: 'other' },
    });
    expect(
      await screen.findByText('The exception requests cannot be loaded'),
    ).toBeInTheDocument();
    expect(screen.queryByText('why')).not.toBeInTheDocument();
  });

  it('drops the lost-answer notice on another project', async () => {
    open(
      mockApi({
        submitChanges: jest.fn(async () => {
          throw new TypeError('Failed to fetch');
        }),
      }),
    );
    await apply();
    await screen.findByText(/not known whether your change/);
    fireEvent.click(screen.getByRole('button', { name: /Search/ }));
    await waitFor(() =>
      expect(
        screen.queryByText(/not known whether your change/),
      ).not.toBeInTheDocument(),
    );
  });
});

describe('the focus after a Retry that succeeds', () => {
  it.each(['listProjects', 'getProjectApis', 'getHistory'] as const)(
    'goes to the content, not to the top of the page: %s',
    async method => {
      const api = mockApi();
      const answer = api[method] as jest.Mock;
      // One failure, then the usual answer.
      answer.mockImplementationOnce(async () => {
        throw down();
      });
      open(api);
      const retry = await screen.findByRole('button', { name: 'Retry' });
      retry.focus();
      fireEvent.click(retry);
      await waitFor(() =>
        expect(
          screen.queryByRole('button', { name: 'Retry' }),
        ).not.toBeInTheDocument(),
      );
      await waitFor(() =>
        expect(document.activeElement).not.toBe(document.body),
      );
      expect(document.activeElement).toContainElement(
        screen.getByRole('heading', { name: 'APIs' }),
      );
    },
  );
});

// The browser could not renew the session: Backstage fails the call before anything leaves.
describe('a call the browser stops for want of a session', () => {
  const named = (name: string, message = 'x') =>
    Object.assign(new Error(message), { name });
  // What Backstage's ResponseError carries: the answer it was made from, with its address.
  const answered = (url?: string) =>
    Object.assign(named('ResponseError'), url ? { response: { url } } : {});
  const client = (error: Error) =>
    new GcpApiAllowlistClient({
      discoveryApi: { getBaseUrl: async id => `http://b/api/${id}` },
      fetchApi: {
        fetch: async () => {
          throw error;
        },
      },
    });

  it.each([
    [
      'the sign-in of a proxy refused',
      answered('http://b/api/auth/guest/refresh'),
    ],
    ['the sign-in window blocked', named('PopupRejectedError')],
    ['the sign-in window closed', named('PopupClosedError')],
    ['the sign-in request refused', named('RejectedError')],
    ['the sign-in service unreachable', named('AuthConnectionError')],
    [
      'the refresh refused',
      new Error('Auth refresh request failed, Unauthorized'),
    ],
    [
      'no session left',
      new Error('No session available. Try reloading your browser page.'),
    ],
  ])('is an ended session, not a lost answer: %s', async (_name, error) => {
    const told = await client(error)
      .submitChanges(ID_A, {
        toggles: [{ service: 'compute.googleapis.com', enable: true }],
      })
      .catch(e => e);
    expect(told).toMatchObject({
      code: 'UNAUTHENTICATED',
      message: expect.stringMatching(
        /session could not be renewed.*nothing was sent/,
      ),
    });
    expect(outcomeUnknown(told)).toBe(false);
  });

  it.each([
    ['the connection dropped', new TypeError('Failed to fetch')],
    ['the call was cut short', named('AbortError')],
    ['something else failed', new Error('boom')],
    // Another answer than the sign-in's: what was sent may have arrived.
    [
      'an error answer of another address comes back',
      answered('http://b/api/gcp-api-allowlist/v1/projects'),
    ],
    ['an address only looks alike', answered('http://b/api/authz/refresh')],
    ['an error answer says no address', answered()],
  ])('stays a lost answer when %s', async (_name, error) => {
    const told = await client(error)
      .syncCatalog()
      .catch(e => e);
    expect(told).toBe(error);
    expect(outcomeUnknown(told)).toBe(true);
  });
});

describe('the title over an answer that could not be read', () => {
  it.each([
    [200, 'The projects cannot be loaded'],
    [502, 'The GCP API allowlist backend cannot be reached'],
  ])('with HTTP %s', async (status, title) => {
    open(
      mockApi({
        listProjects: jest.fn(async () => {
          throw new AllowlistApiError('UNAVAILABLE', 'why', status);
        }),
      }),
      '/a',
    );
    expect(await screen.findByText(title)).toBeInTheDocument();
  });
});
