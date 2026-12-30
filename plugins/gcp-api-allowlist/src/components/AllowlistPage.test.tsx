import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { MemoryRouter, useLocation } from 'react-router-dom';
import {
  AllowlistApiError,
  gcpApiAllowlistApiRef,
} from '../api/AllowlistClient';
import {
  apisResponse,
  mockApi,
  PROJECT_A,
  PROJECT_B,
  request,
  ID_A,
  ID_B,
  historyItem,
} from '../testing/fixtures';
import { AllowlistPage } from './AllowlistPage';
import { HISTORY_REFRESH_MS } from './ChangeHistory';

function Location() {
  const location = useLocation();
  return <output aria-label="location">{location.search}</output>;
}

function renderPage(api = mockApi(), url = '/gcp-api-allowlist') {
  render(
    <TestApiProvider apis={[[gcpApiAllowlistApiRef, api]]}>
      <MemoryRouter initialEntries={[url]}>
        <AllowlistPage />
        <Location />
      </MemoryRouter>
    </TestApiProvider>,
  );
  return api;
}

const location = () => screen.getByLabelText('location').textContent;

describe('AllowlistPage', () => {
  it('lists the projects and keeps the selection in the URL', async () => {
    const api = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Search/ }));
    expect(location()).toBe(`?project=${ID_B}`);
    await waitFor(() => expect(api.getProjectApis).toHaveBeenCalledWith(ID_B));
  });

  it('adds no main landmark of its own: the Backstage app shell has one', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Search/ });
    expect(screen.queryByRole('main')).not.toBeInTheDocument();
  });

  it('opens the project named in the URL', async () => {
    const api = renderPage(mockApi(), `/gcp-api-allowlist?project=${ID_A}`);
    expect(
      await screen.findByRole('switch', { name: 'BigQuery API' }),
    ).toBeInTheDocument();
    expect(api.getProjectApis).toHaveBeenCalledWith(ID_A);
    expect(api.getHistory).toHaveBeenCalledWith(ID_A);
  });

  it('shows an error panel with retry when the backend is unreachable', async () => {
    const listProjects = jest
      .fn()
      .mockRejectedValueOnce(
        new AllowlistApiError('UNAVAILABLE', 'HTTP 404', 404),
      )
      .mockResolvedValue({ items: [PROJECT_A], shadowMode: false });
    renderPage(mockApi({ listProjects }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The GCP API allowlist backend cannot be reached',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByRole('button', { name: /Payments/ }),
    ).toBeInTheDocument();
  });

  it('explains whom to ask when no project is in scope', async () => {
    renderPage(
      mockApi({
        listProjects: jest.fn(async () => ({ items: [], shadowMode: false })),
      }),
    );
    expect(await screen.findByRole('note')).toHaveTextContent('No GCP project');
  });

  it('shows a dry-run banner in shadow mode', async () => {
    renderPage(
      mockApi({
        listProjects: jest.fn(async () => ({
          items: [PROJECT_A],
          shadowMode: true,
        })),
      }),
    );
    expect(
      await screen.findByText(/Dry run: nothing sent/),
    ).toBeInTheDocument();
  });

  it('tells which permission to grant when the project cannot be read', async () => {
    renderPage(
      mockApi({
        getProjectApis: jest.fn(async () => ({
          status: 'unreadable' as const,
          project: PROJECT_A,
          canToggle: false as const,
          missingPermission: 'serviceusage.services.list',
        })),
      }),
      `/gcp-api-allowlist?project=${ID_A}`,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'serviceusage.services.list',
    );
  });

  it('stages toggles, applies them via GitOps, then reloads the switchboard and clears the batch', async () => {
    const submitChanges = jest.fn(async () => ({
      request: request({
        mrUrl: 'https://git.example.com/infra/-/merge_requests/1',
      }),
      diff: {} as any,
    }));
    const api = renderPage(
      mockApi({ submitChanges }),
      `/gcp-api-allowlist?project=${ID_A}`,
    );
    fireEvent.click(
      await screen.findByRole('switch', { name: 'Compute Engine API' }),
    );
    fireEvent.click(screen.getByRole('switch', { name: 'BigQuery API' }));
    expect(
      screen.getByRole('region', { name: 'Staged changes' }),
    ).toHaveTextContent('+1 to enable, -1 to disable');
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply via GitOps' }));
    expect(
      await screen.findByRole('status', { name: 'Last change' }),
    ).toHaveTextContent('Merge request opened');
    expect(
      screen.queryByRole('region', { name: 'Staged changes' }),
    ).not.toBeInTheDocument();
    expect(api.getProjectApis).toHaveBeenCalledTimes(2);
    expect(api.getHistory).toHaveBeenCalledTimes(2);
  });

  it('reloads the switchboard when a request of the history becomes final', async () => {
    jest.useFakeTimers();
    try {
      const getHistory = jest
        .fn()
        .mockResolvedValueOnce({
          items: [historyItem({ id: '1', gitopsStatus: 'MR_OPEN' })],
        })
        .mockResolvedValue({
          items: [
            historyItem({ id: '1', status: 'MERGED', gitopsStatus: 'MERGED' }),
          ],
        });
      const api = renderPage(
        mockApi({ getHistory }),
        `/gcp-api-allowlist?project=${ID_A}`,
      );
      await screen.findByRole('switch', { name: 'Compute Engine API' });
      await waitFor(() => expect(getHistory).toHaveBeenCalledTimes(1));
      expect(api.getProjectApis).toHaveBeenCalledTimes(1);

      await act(async () => {
        jest.advanceTimersByTime(HISTORY_REFRESH_MS);
      });

      await waitFor(() => expect(api.getProjectApis).toHaveBeenCalledTimes(2));
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the staged toggles when the submission fails', async () => {
    const submitChanges = jest.fn(async () => {
      throw new AllowlistApiError(
        'UPSTREAM_ERROR',
        'GitOps provider error',
        502,
      );
    });
    renderPage(
      mockApi({ submitChanges }),
      `/gcp-api-allowlist?project=${ID_A}`,
    );
    fireEvent.click(
      await screen.findByRole('switch', { name: 'Compute Engine API' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply via GitOps' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'GitOps provider error',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(
      screen.getByRole('region', { name: 'Staged changes' }),
    ).toHaveTextContent('+1 to enable, -0 to disable');
    expect(
      screen.getByRole('switch', { name: 'Compute Engine API' }),
    ).toBeChecked();
  });

  it('reports a dry run when shadow mode skipped the merge request', async () => {
    const submitChanges = jest.fn(async () => ({
      request: request({
        status: 'REJECTED',
        shadow: true,
        decisionReason: 'shadow_skip',
      }),
      diff: {} as any,
    }));
    renderPage(
      mockApi({ submitChanges }),
      `/gcp-api-allowlist?project=${ID_A}`,
    );
    fireEvent.click(
      await screen.findByRole('switch', { name: 'Compute Engine API' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply via GitOps' }));
    expect(
      await screen.findByRole('status', { name: 'Last change' }),
    ).toHaveTextContent('Dry run: nothing sent');
  });

  it('requests an exception and shows the row as waiting for approval', async () => {
    const getProjectApis = jest
      .fn()
      .mockResolvedValueOnce(apisResponse())
      .mockResolvedValue(
        apisResponse({
          pending: [
            {
              service: 'aiplatform.googleapis.com',
              action: 'enable',
              status: 'PENDING_APPROVAL',
            },
          ],
        }),
      );
    const requestException = jest.fn(async () => ({
      request: request({ kind: 'EXCEPTION', status: 'PENDING_APPROVAL' }),
    }));
    renderPage(
      mockApi({ getProjectApis, requestException }),
      `/gcp-api-allowlist?project=${ID_A}`,
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Request exception: Vertex AI API',
      }),
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'Justification' }), {
      target: { value: 'models, spend, data class' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit request' }));
    const pending = await screen.findByText('Waiting for approval');
    expect(pending.closest('tr')).toHaveTextContent('Vertex AI API');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('drops the staged toggles when another project is selected', async () => {
    renderPage(mockApi(), `/gcp-api-allowlist?project=${ID_A}`);
    fireEvent.click(
      await screen.findByRole('switch', { name: 'Compute Engine API' }),
    );
    expect(
      screen.getByRole('region', { name: 'Staged changes' }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole('button', { name: new RegExp(PROJECT_B.displayName) }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('region', { name: 'Staged changes' }),
      ).not.toBeInTheDocument(),
    );
  });

  it('says in the review why a change will be a dry run', async () => {
    renderPage(
      mockApi({
        listProjects: jest.fn(async () => ({
          items: [PROJECT_A],
          shadowMode: true,
          dryRunReason: 'simulated-states' as const,
        })),
      }),
      `/gcp-api-allowlist?project=${ID_A}`,
    );
    fireEvent.click(
      await screen.findByRole('switch', { name: 'Compute Engine API' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'because the states of the APIs are simulated',
    );
  });
});
