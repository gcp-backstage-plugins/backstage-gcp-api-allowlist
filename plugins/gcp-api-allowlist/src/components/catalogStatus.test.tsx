// The catalog as the administrator checks it (spec §4.3, #23).
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { MemoryRouter } from 'react-router-dom';
import type { CatalogResponse } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { AllowlistApiError } from '../api/AllowlistClient';
import { mockApi } from '../testing/fixtures';
import { AllowlistPage } from './AllowlistPage';

jest.setTimeout(20_000);

const healthy: CatalogResponse = {
  catalog: {
    name: 'Standard catalog',
    entries: [],
    countsByTier: { locked: 3, allowed: 12, restricted: 4, forbidden: 2 },
  },
  commitSha: 'abc123def456',
  syncedAt: '2026-12-06T10:00:00.000Z',
  lastAttempt: {
    at: '2026-12-07T08:00:00.000Z',
    commitSha: 'abc123def456',
    status: 'ok',
    issues: [],
    warnings: [],
  },
};

const admin = (over: Parameters<typeof mockApi>[0] = {}) =>
  mockApi({
    getMe: jest.fn(async () => ({ admin: true, email: 'admin@example.com' })),
    getCatalog: jest.fn(async () => healthy),
    ...over,
  });

function open(api: ReturnType<typeof mockApi>) {
  render(
    <TestApiProvider apis={[[gcpApiAllowlistApiRef, api]]}>
      <MemoryRouter initialEntries={['/a?view=admin&section=catalog']}>
        <AllowlistPage />
      </MemoryRouter>
    </TestApiProvider>,
  );
}

describe('the catalog status', () => {
  it('says which catalog is active, since when, and counts each tier', async () => {
    open(admin());
    expect(await screen.findByText('Standard catalog')).toBeInTheDocument();
    expect(screen.getByText('abc123def456')).toBeInTheDocument();
    expect(screen.getByText('2026-12-06 10:00 UTC')).toBeInTheDocument();
    expect(screen.getByText('2026-12-07 08:00 UTC')).toBeInTheDocument();
    expect(screen.getByText('The last check succeeded')).toBeInTheDocument();
    for (const [tier, count] of [
      ['Locked', '3'],
      ['Allowed', '12'],
      ['Restricted', '4'],
      ['Forbidden', '2'],
    ]) {
      expect(screen.getByRole('region', { name: tier })).toHaveTextContent(
        count,
      );
    }
  });

  it('lists what is wrong with a rejected catalog and which one stays', async () => {
    open(
      admin({
        getCatalog: jest.fn(async () => ({
          ...healthy,
          lastAttempt: {
            ...healthy.lastAttempt!,
            commitSha: 'bad999',
            status: 'kept-last-known-good' as const,
            issues: [
              {
                code: 'duplicate-service' as const,
                path: '/entries/3',
                message: 'the service is listed twice',
                line: 14,
              },
            ],
          },
        })),
      }),
    );
    expect(
      await screen.findByText(/The catalog read last is invalid/),
    ).toHaveTextContent('the previous one stays active');
    expect(screen.getByText(/listed twice/)).toHaveTextContent('line 14');
  });

  it('shows the commit that was refused, beside the active one', async () => {
    open(
      admin({
        getCatalog: jest.fn(async () => ({
          ...healthy,
          lastAttempt: {
            ...healthy.lastAttempt!,
            commitSha: 'bad999',
            status: 'kept-last-known-good' as const,
          },
        })),
      }),
    );
    expect(await screen.findByText('Refused commit')).toBeInTheDocument();
    expect(screen.getByText('bad999')).toBeInTheDocument();
    expect(screen.getByText('abc123def456')).toBeInTheDocument();
  });

  it.each([
    ['the commit of a catalog that was taken', 'ok' as const, 'other999'],
    [
      'the active commit, read again and refused',
      'kept-last-known-good' as const,
      'abc123def456',
    ],
  ])('does not call "refused" %s', async (_name, status, commitSha) => {
    open(
      admin({
        getCatalog: jest.fn(async () => ({
          ...healthy,
          lastAttempt: { ...healthy.lastAttempt!, status, commitSha },
        })),
      }),
    );
    await screen.findByText('Standard catalog');
    expect(screen.queryByText('Refused commit')).not.toBeInTheDocument();
  });

  it('lists the warnings of a catalog that was taken', async () => {
    open(
      admin({
        getCatalog: jest.fn(async () => ({
          ...healthy,
          lastAttempt: {
            ...healthy.lastAttempt!,
            warnings: [
              {
                code: 'schema' as const,
                path: '/entries/1',
                message: 'the description is long',
              },
            ],
          },
        })),
      }),
    );
    expect(await screen.findByText('Warnings (1)')).toBeInTheDocument();
    expect(screen.getByText(/description is long/)).toBeInTheDocument();
    expect(screen.queryByText('Refused commit')).not.toBeInTheDocument();
  });

  it.each([
    ['source-error', 'The source could not be read.'],
    ['something-new', 'something-new'],
  ])('says the outcome %s of a sync in words', async (outcome, words) => {
    open(
      admin({
        syncCatalog: jest.fn(async () => ({
          status: 'ran' as const,
          outcome,
        })),
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Sync now' }));
    expect(await screen.findByText(words)).toHaveAttribute('role', 'status');
  });

  it('says that the source cannot be read, and that nothing is active', async () => {
    open(
      admin({
        getCatalog: jest.fn(async () => ({
          catalog: null,
          commitSha: null,
          syncedAt: null,
          lastAttempt: {
            at: '2026-12-07T08:00:00.000Z',
            status: 'source-error' as const,
            issues: [],
            warnings: [],
          },
        })),
      }),
    );
    expect(
      await screen.findByText(/The source of the catalog cannot be read/),
    ).toBeInTheDocument();
    expect(screen.getByText('No catalog is active')).toBeInTheDocument();
  });

  it('syncs now, reads the status again and says the outcome', async () => {
    const api = admin();
    open(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Sync now' }));
    expect(
      await screen.findByText('The catalog was read: it is up to date.'),
    ).toHaveAttribute('role', 'status');
    expect(api.getCatalog).toHaveBeenCalledTimes(2);
  });

  it('says why a sync could not start', async () => {
    const api = admin({
      syncCatalog: jest.fn(async () => {
        throw new AllowlistApiError(
          'CONFLICT',
          'a catalog sync is already running',
          409,
        );
      }),
    });
    open(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Sync now' }));
    await waitFor(() =>
      expect(
        screen.getByText(/a catalog sync is already running/),
      ).toBeInTheDocument(),
    );
  });
});
