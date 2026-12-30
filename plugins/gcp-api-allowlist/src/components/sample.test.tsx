// Sample data is said from the start, and a phone shows the action without sideways scrolling.
import { render, screen, within } from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { ID_A, mockApi, PROJECT_A } from '../testing/fixtures';
import { AllowlistPage } from './AllowlistPage';

jest.setTimeout(20_000);

function open(api: ReturnType<typeof mockApi>, url = '/a') {
  render(
    <TestApiProvider apis={[[gcpApiAllowlistApiRef, api]]}>
      <MemoryRouter initialEntries={[url]}>
        <AllowlistPage />
      </MemoryRouter>
    </TestApiProvider>,
  );
}

const projects = (sampleData: boolean) =>
  jest.fn(async () => ({
    items: [PROJECT_A],
    shadowMode: true,
    sampleData,
  }));

describe('sample data', () => {
  it('is said on the page before anything is done', async () => {
    open(mockApi({ listProjects: projects(true) }));
    expect(
      await screen.findByText(/Sample data:.*invented/),
    ).toBeInTheDocument();
  });

  it('is not said of real data', async () => {
    open(mockApi({ listProjects: projects(false) }));
    await screen.findByRole('navigation', { name: 'Projects' });
    expect(screen.queryByText(/Sample data/)).not.toBeInTheDocument();
  });
});

describe('writes on with simulated states', () => {
  it('says that nothing is sent and why, not that shadow mode is on', async () => {
    open(
      mockApi({
        listProjects: jest.fn(async () => ({
          items: [PROJECT_A],
          shadowMode: true,
          sampleData: true,
          dryRunReason: 'simulated-states' as const,
        })),
      }),
    );
    expect(
      await screen.findByText(
        /Dry run: nothing sent, because the states of the APIs are simulated.*gcpCore\.clients\.mode: google/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Shadow mode is on/)).not.toBeInTheDocument();
  });
});

describe('on a narrow screen', () => {
  const matchMedia = window.matchMedia;
  afterEach(() => {
    window.matchMedia = matchMedia;
  });

  it('shows each API and its action in two columns, with tier and state under the name', async () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    open(mockApi(), `/a?project=${ID_A}`);

    const table = (await screen.findAllByRole('grid'))[0];
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map(c => c.textContent),
    ).toEqual(['API', 'Action']);
    const row = within(table).getAllByRole('row')[1];
    expect(row).toHaveTextContent(
      /Tier: (locked|allowed|restricted|forbidden)/,
    );
    expect(row).toHaveTextContent(/State: /);
  });
});
