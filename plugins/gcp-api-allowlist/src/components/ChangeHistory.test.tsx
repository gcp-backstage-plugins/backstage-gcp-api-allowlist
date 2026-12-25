import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { historyItem, mockApi, ID_A } from '../testing/fixtures';
import { ChangeHistory, HISTORY_REFRESH_MS } from './ChangeHistory';

function renderHistory(api = mockApi()) {
  render(
    <TestApiProvider apis={[[gcpApiAllowlistApiRef, api]]}>
      <ChangeHistory projectId={ID_A} />
    </TestApiProvider>,
  );
  return api;
}

describe('ChangeHistory', () => {
  afterEach(() => jest.useRealTimers());

  it('shows date, actor, APIs, GitOps status and the MR, pipeline and ticket links', async () => {
    renderHistory(
      mockApi({
        getHistory: jest.fn(async () => ({
          items: [
            historyItem({
              status: 'APPLIED',
              gitopsStatus: 'APPLIED',
              apisToEnable: ['compute.googleapis.com'],
              apisToDisable: ['dataflow.googleapis.com'],
              mrUrl: 'https://git.example.com/infra/-/merge_requests/7',
              pipelineUrl: 'https://git.example.com/infra/-/pipelines/9',
              itsmTicketKey: 'SIM-1',
              itsmTicketUrl: 'https://itsm.example.com/browse/SIM-1',
            }),
          ],
        })),
      }),
    );
    const row = await screen.findByRole('row', { name: /dev@example.com/ });
    const cells = within(row);
    expect(cells.getByText('2026-12-06 10:00 UTC')).toBeInTheDocument();
    expect(cells.getByText('+compute.googleapis.com')).toBeInTheDocument();
    expect(cells.getByText('-dataflow.googleapis.com')).toBeInTheDocument();
    expect(cells.getByRole('status')).toHaveTextContent('Applied');
    expect(cells.getByRole('link', { name: 'MR/PR' })).toHaveAttribute(
      'href',
      'https://git.example.com/infra/-/merge_requests/7',
    );
    expect(cells.getByRole('link', { name: 'Pipeline' })).toBeInTheDocument();
    expect(cells.getByRole('link', { name: 'SIM-1' })).toHaveAttribute(
      'href',
      'https://itsm.example.com/browse/SIM-1',
    );
  });

  it('shows the reason the merge request does not carry, as plain text', async () => {
    renderHistory(
      mockApi({
        getHistory: jest.fn(async () => ({
          items: [
            historyItem({
              justification: 'Closes #12 <b>for the nightly export</b>',
            }),
          ],
        })),
      }),
    );
    const row = await screen.findByRole('row', { name: /dev@example.com/ });
    expect(
      within(row).getByText('Closes #12 <b>for the nightly export</b>'),
    ).toBeInTheDocument();
    expect(row.querySelector('b')).toBeNull();
  });

  it('hides empty and non-HTTPS links, and shows UNKNOWN as unknown, not failed', async () => {
    renderHistory(
      mockApi({
        getHistory: jest.fn(async () => ({
          items: [
            historyItem({
              gitopsStatus: 'UNKNOWN',
              // eslint-disable-next-line no-script-url -- the guard under test
              mrUrl: 'javascript:alert(1)',
              status: 'MR_OPEN',
            }),
          ],
        })),
      }),
    );
    const row = await screen.findByRole('row', { name: /dev@example.com/ });
    expect(within(row).queryByRole('link')).not.toBeInTheDocument();
    const status = within(row).getByRole('status');
    expect(status).toHaveTextContent('Status unknown');
    expect(status).toHaveAttribute('data-status', 'grey');
  });

  it('labels a request recorded in shadow mode as a dry run', async () => {
    renderHistory(
      mockApi({
        getHistory: jest.fn(async () => ({
          items: [
            historyItem({
              status: 'REJECTED',
              shadow: true,
              gitopsStatus: 'DRY_RUN',
            }),
          ],
        })),
      }),
    );
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Dry run, nothing sent',
    );
  });

  it('refreshes while a request is open and stops once every request is final', async () => {
    jest.useFakeTimers();
    const getHistory = jest
      .fn()
      .mockResolvedValueOnce({
        items: [historyItem({ gitopsStatus: 'MR_OPEN' })],
      })
      .mockResolvedValueOnce({
        items: [historyItem({ gitopsStatus: 'PIPELINE_RUNNING' })],
      })
      .mockResolvedValue({
        items: [historyItem({ status: 'APPLIED', gitopsStatus: 'APPLIED' })],
      });
    renderHistory(mockApi({ getHistory }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Merge request open',
    );

    await act(async () => {
      jest.advanceTimersByTime(HISTORY_REFRESH_MS);
    });
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Pipeline running',
    );
    await act(async () => {
      jest.advanceTimersByTime(HISTORY_REFRESH_MS);
    });
    expect(await screen.findByRole('status')).toHaveTextContent('Applied');
    expect(getHistory).toHaveBeenCalledTimes(3);

    await act(async () => {
      jest.advanceTimersByTime(HISTORY_REFRESH_MS * 3);
    });
    expect(getHistory).toHaveBeenCalledTimes(3);
  });

  it('shows a merged request as merged, apply not observed, and stops refreshing', async () => {
    jest.useFakeTimers();
    const getHistory = jest.fn(async () => ({
      items: [historyItem({ status: 'MERGED', gitopsStatus: 'MERGED' })],
    }));
    renderHistory(mockApi({ getHistory }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Merged, not applied yet',
    );

    await act(async () => {
      jest.advanceTimersByTime(HISTORY_REFRESH_MS * 3);
    });
    expect(getHistory).toHaveBeenCalledTimes(1);
  });

  it('tells the page when a request it showed as moving becomes final, so the switchboard reloads', async () => {
    jest.useFakeTimers();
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
    const onSettled = jest.fn();
    render(
      <TestApiProvider
        apis={[[gcpApiAllowlistApiRef, mockApi({ getHistory })]]}
      >
        <ChangeHistory projectId={ID_A} onSettled={onSettled} />
      </TestApiProvider>,
    );
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Merge request open',
    );
    expect(onSettled).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(HISTORY_REFRESH_MS);
    });
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Merged, not applied yet',
    );
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('shows an empty state without requests, and an error with retry', async () => {
    const getHistory = jest
      .fn()
      .mockRejectedValueOnce(new Error('backend down'))
      .mockResolvedValue({ items: [] });
    renderHistory(mockApi({ getHistory }));
    expect(await screen.findByRole('alert')).toHaveTextContent('backend down');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('note')).toHaveTextContent(
      'No change request yet',
    );
  });
});
