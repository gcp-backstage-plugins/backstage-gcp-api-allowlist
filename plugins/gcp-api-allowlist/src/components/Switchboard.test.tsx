import { fireEvent, render, screen, within } from '@testing-library/react';
import { diffToggleBatch } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { rows } from '../testing/fixtures';
import { Switchboard } from './Switchboard';

function renderBoard(props: Partial<Parameters<typeof Switchboard>[0]> = {}) {
  const onStage = jest.fn();
  const onRequestException = jest.fn();
  render(
    <Switchboard
      rows={rows()}
      staged={{}}
      warnings={[]}
      onStage={onStage}
      onRequestException={onRequestException}
      {...props}
    />,
  );
  return { onStage, onRequestException };
}

/** The services of the API rows shown, header rows left out. */
const serviceRows = () =>
  screen
    .getAllByRole('row')
    .filter(r => r.hasAttribute('data-service'))
    .map(r => r.getAttribute('data-service'));

const rowOf = (name: string) =>
  screen
    .getAllByRole('row')
    .find(r => r.querySelector('strong')?.textContent === name) as HTMLElement;

/** Picks an option of one of the filters. */
function choose(label: string, option: string) {
  // test: label is a literal of the test
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  fireEvent.click(screen.getByRole('button', { name: new RegExp(label) }));
  fireEvent.click(screen.getByRole('option', { name: option }));
}

describe('Switchboard', () => {
  // The secondary colour is under 4.5:1 on a hovered row, in both themes.
  it('keeps the text of the table rows in the primary colour', () => {
    renderBoard();
    const cells = screen
      .getAllByRole('row')
      .filter(r => r.hasAttribute('data-service'));
    expect(cells.length).toBeGreaterThan(0);
    for (const row of cells) {
      expect(row.querySelector('[data-color="secondary"]')).toBeNull();
    }
  });

  // Their columns are narrow: the kit breaks only a long label unless asked to.
  it('lets every status chip wrap, with no style sheet of its own', () => {
    renderBoard();
    const chips = [...document.querySelectorAll('[data-status]')];
    expect(chips.length).toBeGreaterThan(0);
    for (const chip of chips) {
      expect(chip).toHaveStyle({ whiteSpace: 'normal', height: 'auto' });
    }
    // react-aria adds style elements of its own; none of them may be about the chips.
    for (const sheet of document.querySelectorAll('style')) {
      expect(sheet.textContent).not.toContain("[role='status']");
    }
  });

  it('groups the APIs by category, uncataloged APIs last', () => {
    renderBoard();
    expect(
      screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent),
    ).toEqual([
      'AI & Machine Learning',
      'Compute',
      'Core Platform',
      'Data & Analytics',
      'Uncataloged',
    ]);
  });

  it('offers a switch for an allowed API and stages the opposite state', () => {
    const { onStage } = renderBoard();
    const toggle = screen.getByRole('switch', { name: 'BigQuery API' });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(onStage).toHaveBeenCalledWith('bigquery.googleapis.com', false);
    fireEvent.click(screen.getByRole('switch', { name: 'Compute Engine API' }));
    expect(onStage).toHaveBeenCalledWith('compute.googleapis.com', true);
  });

  it('shows a staged toggle in its new position and unstages it when clicked again', () => {
    const { onStage } = renderBoard({
      staged: { 'compute.googleapis.com': true },
    });
    const toggle = screen.getByRole('switch', { name: 'Compute Engine API' });
    expect(toggle).toBeChecked();
    expect(
      within(rowOf('Compute Engine API')).getByText('staged'),
    ).toBeVisible();
    fireEvent.click(toggle);
    expect(onStage).toHaveBeenCalledWith('compute.googleapis.com', undefined);
  });

  it('disables the switch with an explanation when the user has read access only', () => {
    renderBoard({ rows: rows({ canToggle: false }) });
    const toggle = screen.getByRole('switch', { name: 'BigQuery API' });
    expect(toggle).toBeDisabled();
    // The tooltip is on the switch's wrapper: the library's switch takes no title.
    expect(toggle.closest('[title]')).toHaveAttribute(
      'title',
      expect.stringContaining('read access'),
    );
    // A disabled control cannot take the focus: the reason is text on the row, tied to the control.
    expect(toggle).toHaveAccessibleDescription(
      expect.stringContaining('read access'),
    );
    expect(
      within(rowOf('BigQuery API')).getByText(/read access only/),
    ).toBeVisible();
  });

  it('gives every switchboard table its column headers', () => {
    renderBoard();
    const table = screen.getAllByRole('grid')[0];
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map(h => h.textContent),
    ).toEqual(['API', 'Tier', 'State', 'Request', 'Action']);
  });

  it('offers "Request exception" for a restricted API', () => {
    const { onRequestException } = renderBoard();
    fireEvent.click(
      screen.getByRole('button', { name: 'Request exception: Vertex AI API' }),
    );
    expect(onRequestException).toHaveBeenCalledWith(
      expect.objectContaining({ service: 'aiplatform.googleapis.com' }),
    );
    expect(
      screen.queryByRole('switch', { name: 'Vertex AI API' }),
    ).not.toBeInTheDocument();
  });

  it('locks a forbidden API off and a locked API on, with explanations', () => {
    renderBoard();
    expect(rowOf('Dataflow API')).toHaveTextContent(
      /Locked off.*forbidden by the catalog/,
    );
    expect(rowOf('Cloud Resource Manager')).toHaveTextContent(
      /Locked on.*platform baseline/,
    );
    expect(
      screen.queryByRole('switch', { name: 'Dataflow API' }),
    ).not.toBeInTheDocument();
  });

  it('shows the live state of every row as text, with or without a control', () => {
    renderBoard();
    expect(within(rowOf('BigQuery API')).getByText('Enabled')).toBeVisible();
    expect(
      within(rowOf('Compute Engine API')).getByText('Disabled'),
    ).toBeVisible();
    expect(within(rowOf('Dataflow API')).getByText('Disabled')).toBeVisible();
    expect(
      within(rowOf('Cloud Resource Manager')).getByText('Enabled'),
    ).toBeVisible();
    expect(
      within(rowOf('legacy.example.com')).getByText('Enabled'),
    ).toBeVisible();
  });

  it('shows a forbidden API that is enabled as enabled, with its critical drift, never "Locked off"', () => {
    renderBoard({
      rows: rows({
        enabled: [
          'dataflow.googleapis.com',
          'cloudresourcemanager.googleapis.com',
        ],
      }),
    });
    const row = within(rowOf('Dataflow API'));
    expect(row.getByText('Enabled')).toBeVisible();
    expect(
      row.getByText('Drift (critical): forbidden API enabled'),
    ).toBeVisible();
    expect(row.queryByText('Locked off')).not.toBeInTheDocument();
  });

  it('shows a locked API that is disabled as disabled, with its drift, never "Locked on"', () => {
    renderBoard({ rows: rows({ enabled: ['bigquery.googleapis.com'] }) });
    const row = within(rowOf('Cloud Resource Manager'));
    expect(row.getByText('Disabled')).toBeVisible();
    expect(
      row.getByText('Drift (warning): baseline API disabled'),
    ).toBeVisible();
    expect(row.queryByText('Locked on')).not.toBeInTheDocument();
    expect(row.getByText(/ask the platform team/)).toBeVisible();
  });

  it('flags an enabled API absent from the catalog', () => {
    renderBoard();
    expect(
      within(rowOf('legacy.example.com')).getByText('Not in the catalog'),
    ).toBeInTheDocument();
  });

  it('shows the pending request instead of a control', () => {
    renderBoard({
      rows: rows({
        pending: [
          {
            service: 'aiplatform.googleapis.com',
            action: 'enable',
            status: 'PENDING_APPROVAL',
          },
          { service: 'compute.googleapis.com', action: 'enable' },
        ],
      }),
    });
    expect(
      within(rowOf('Vertex AI API')).getByText('Waiting for approval'),
    ).toBeInTheDocument();
    expect(
      within(rowOf('Vertex AI API')).getByRole('button', {
        name: 'Request exception: Vertex AI API',
      }),
    ).toBeDisabled();
    expect(
      within(rowOf('Compute Engine API')).getByText('Merge request open'),
    ).toBeInTheDocument();
  });

  it('filters by instant search on the service and the display name', () => {
    renderBoard();
    fireEvent.change(screen.getByLabelText('Search'), {
      target: { value: 'STORAGE' },
    });
    expect(serviceRows()).toEqual(['bigquerystorage.googleapis.com']);
    fireEvent.change(screen.getByLabelText('Search'), {
      target: { value: 'aiplatform' },
    });
    expect(rowOf('Vertex AI API')).toBeVisible();
  });

  it('gives every category table the same column widths, so that the columns line up', () => {
    renderBoard();
    const widths = screen.getAllByRole('grid').map(table =>
      within(table)
        .getAllByRole('columnheader')
        .map(header => header.style.width),
    );
    expect(widths.length).toBeGreaterThan(1);
    expect(new Set(widths.map(String)).size).toBe(1);
    // Every column but the first has a set width.
    expect(widths[0].slice(1).every(Boolean)).toBe(true);
  });

  it.each([
    ['Tier', 'forbidden', ['dataflow.googleapis.com']],
    ['Tier', 'uncataloged', ['legacy.example.com']],
    [
      'State',
      'Enabled',
      [
        'cloudresourcemanager.googleapis.com',
        'bigquery.googleapis.com',
        'bigquerystorage.googleapis.com',
        'legacy.example.com',
      ],
    ],
    [
      'Cost impact',
      'high',
      ['aiplatform.googleapis.com', 'compute.googleapis.com'],
    ],
  ])('filters by %s = %s', (label, value, expected) => {
    renderBoard();
    choose(label, value);
    expect(serviceRows()).toEqual(expected);
  });

  it('shows every API again when a filter goes back to "All"', () => {
    renderBoard();
    const all = serviceRows();
    choose('Tier', 'forbidden');
    choose('Tier', 'All');
    expect(serviceRows()).toEqual(all);
  });

  it('says so when no API matches the filters', () => {
    renderBoard();
    fireEvent.change(screen.getByLabelText('Search'), {
      target: { value: 'nothing-matches' },
    });
    expect(screen.getByRole('note')).toHaveTextContent('No API matches');
  });

  it('warns on the row before a disable when dependents stay enabled, and on a high-impact enable', () => {
    const board = rows();
    const staged = {
      'bigquery.googleapis.com': false,
      'compute.googleapis.com': true,
    };
    const diff = diffToggleBatch(
      board,
      Object.entries(staged).map(([service, enable]) => ({ service, enable })),
    );
    renderBoard({ rows: board, staged, warnings: diff.warnings });
    expect(within(rowOf('BigQuery API')).getByRole('alert')).toHaveTextContent(
      'Still needed by bigquerystorage.googleapis.com',
    );
    expect(
      within(rowOf('Compute Engine API')).getByRole('alert'),
    ).toHaveTextContent('High cost impact');
  });

  // A tooltip is read with a pointer only: the rule is said in text.
  it.each([
    [
      'Dataflow API',
      'Locked off',
      'This API is forbidden by the catalog: it cannot be enabled.',
    ],
    [
      'Cloud Resource Manager',
      'Locked on',
      'it is always enabled and cannot be disabled here.',
    ],
  ])('says in text why %s is %s', (name, _control, words) => {
    renderBoard({
      rows: rows({ enabled: ['cloudresourcemanager.googleapis.com'] }),
    });
    expect(
      within(rowOf(name)).getByText(words, { exact: false }),
    ).toBeVisible();
  });
});
