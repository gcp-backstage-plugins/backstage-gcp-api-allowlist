// The journal as the administrator reads it (spec §4.3, #24).
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { fetchApiRef } from '@backstage/core-plugin-api';
import { MemoryRouter } from 'react-router-dom';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { mockApi } from '../testing/fixtures';
import { AllowlistPage } from './AllowlistPage';

jest.setTimeout(20_000);

const ASKED = 'demo-payments-dev';

const entry = {
  id: 3,
  occurredAt: '2026-12-06T10:00:00.000Z',
  actor: 'dev@example.com',
  action: 'gcp-api-allowlist.change.open',
  project: ASKED,
  dryRun: false,
  apis: ['+bigquery.googleapis.com'],
  outcome: 'executed',
  reason: 'Quarterly report',
  mrUrl: 'https://git.example.com/mr/1',
  ticketKey: 'OPS-1',
  ticketUrl: 'http://tickets.example.com/OPS-1',
};

const admin = (over: Parameters<typeof mockApi>[0] = {}) =>
  mockApi({
    getMe: jest.fn(async () => ({ admin: true, email: 'admin@example.com' })),
    listAudit: jest.fn(async () => ({
      items: [entry],
      total: 1,
      actions: ['gcp-api-allowlist.change.open'],
    })),
    ...over,
  });

const fetch = jest.fn(async () => new Response('Date\r\n'));

function open(api: ReturnType<typeof mockApi>) {
  render(
    <TestApiProvider
      apis={[
        [gcpApiAllowlistApiRef, api],
        [fetchApiRef, { fetch }],
      ]}
    >
      <MemoryRouter initialEntries={['/a?view=admin&section=audit']}>
        <AllowlistPage />
      </MemoryRouter>
    </TestApiProvider>,
  );
}

describe('the audit log', () => {
  it('shows who did what to which project, with the merge request and the ticket', async () => {
    open(admin());
    const row = (await screen.findByText('dev@example.com')).closest(
      '[role="row"]',
    ) as HTMLElement;
    expect(row).toHaveTextContent('change.open');
    expect(row).toHaveTextContent(ASKED);
    expect(row).toHaveTextContent('+bigquery.googleapis.com');
    expect(row).toHaveTextContent('Quarterly report');
    expect(screen.getByRole('link', { name: 'MR/PR' })).toHaveAttribute(
      'href',
      'https://git.example.com/mr/1',
    );
    // A link that is not HTTPS is text only.
    expect(row).toHaveTextContent('OPS-1');
    expect(
      screen.queryByRole('link', { name: 'OPS-1' }),
    ).not.toBeInTheDocument();
  });

  it('is one of the sections of the administration', async () => {
    const api = admin();
    open(api);
    fireEvent.click(
      await screen.findByRole('button', { name: 'Exception requests' }),
    );
    await waitFor(() => expect(api.listExceptions).toHaveBeenCalled());
  });

  it('filters on the server, by project, person and day, and exports what is filtered', async () => {
    const api = admin();
    open(api);
    await screen.findByText('dev@example.com');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Project' }), {
      target: { value: ASKED },
    });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Person' }), {
      target: { value: 'dev@example.com' },
    });
    // Each segment from empty: the arrow gives today's month, day and year.
    const from = screen.getByRole('group', { name: 'From (UTC)' });
    for (const segment of within(from).getAllByRole('spinbutton')) {
      fireEvent.keyDown(segment, { key: 'ArrowUp' });
      fireEvent.keyUp(segment, { key: 'ArrowUp' });
    }
    const filter = {
      project: ASKED,
      actor: 'dev@example.com',
      from: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
    };
    await waitFor(() =>
      expect(api.listAudit).toHaveBeenCalledWith({ ...filter, page: 1 }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(api.auditCsvUrl).toHaveBeenCalledWith(filter));
  });

  it('says that nothing matches', async () => {
    open(mockApi({ getMe: jest.fn(async () => ({ admin: true })) }));
    expect(await screen.findByText('No entry')).toBeInTheDocument();
  });
});
