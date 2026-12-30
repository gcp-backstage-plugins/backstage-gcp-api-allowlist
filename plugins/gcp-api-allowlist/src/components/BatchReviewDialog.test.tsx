import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import {
  AllowlistApiError,
  gcpApiAllowlistApiRef,
} from '../api/AllowlistClient';
import {
  pressKey,
  pressWhilePending,
} from '../__testUtils__/pressWhilePending';
import { mockApi, request, rows, ID_A } from '../testing/fixtures';
import { BatchReviewDialog } from './BatchReviewDialog';

const BOARD = rows({
  enabled: ['bigquery.googleapis.com', 'cloudresourcemanager.googleapis.com'],
});
// 2 enables and 1 disable.
const STAGED = {
  'compute.googleapis.com': true,
  'bigquerystorage.googleapis.com': true,
  'bigquery.googleapis.com': false,
};

function renderDialog(
  api = mockApi(),
  props: Partial<Parameters<typeof BatchReviewDialog>[0]> = {},
) {
  const onApplied = jest.fn();
  const onClose = jest.fn();
  render(
    <TestApiProvider apis={[[gcpApiAllowlistApiRef, api]]}>
      <BatchReviewDialog
        projectId={ID_A}
        rows={BOARD}
        staged={STAGED}
        shadowMode={false}
        onApplied={onApplied}
        onClose={onClose}
        onLost={jest.fn()}
        {...props}
      />
    </TestApiProvider>,
  );
  return { api, onApplied, onClose };
}

describe('BatchReviewDialog', () => {
  it('shows the exact diff and the warnings of the batch engine', () => {
    renderDialog();
    const dialog = screen.getByRole('dialog', { name: 'Review changes' });
    expect(dialog).toHaveTextContent('+2 / -1');
    expect(screen.getByRole('list', { name: 'To enable' })).toHaveTextContent(
      'bigquerystorage.googleapis.com',
    );
    expect(screen.getByRole('list', { name: 'To enable' })).toHaveTextContent(
      'compute.googleapis.com',
    );
    expect(screen.getByRole('list', { name: 'To disable' })).toHaveTextContent(
      'bigquery.googleapis.com',
    );
    const warnings = screen.getByRole('list', { name: 'Warnings' });
    expect(warnings).toHaveTextContent(
      'bigquery.googleapis.com: still needed by bigquerystorage.googleapis.com',
    );
    expect(warnings).toHaveTextContent(
      'compute.googleapis.com: high cost impact',
    );
  });

  it('applies through POST /changes with the toggles and the reason', async () => {
    const result = { request: request(), diff: {} as any };
    const api = mockApi({ submitChanges: jest.fn(async () => result) });
    const { onApplied } = renderDialog(api);
    fireEvent.change(screen.getByLabelText('Reason (optional)'), {
      target: { value: 'new feature' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply via GitOps' }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith(result));
    expect(api.submitChanges).toHaveBeenCalledWith(ID_A, {
      toggles: [
        { service: 'compute.googleapis.com', enable: true },
        { service: 'bigquerystorage.googleapis.com', enable: true },
        { service: 'bigquery.googleapis.com', enable: false },
      ],
      reason: 'new feature',
    });
  });

  it('shows the refusals before submit and does not allow applying', () => {
    renderDialog(mockApi(), {
      staged: { 'dataflow.googleapis.com': true },
    });
    expect(screen.getByRole('list', { name: 'Refused' })).toHaveTextContent(
      'dataflow.googleapis.com: forbidden',
    );
    expect(
      screen.getByRole('button', { name: 'Apply via GitOps' }),
    ).toBeDisabled();
  });

  it('keeps the dialog open with the error when the submission fails', async () => {
    const api = mockApi({
      submitChanges: jest.fn(async () => {
        throw new AllowlistApiError(
          'CONFLICT',
          'the same batch is already pending',
          409,
        );
      }),
    });
    const { onApplied, onClose } = renderDialog(api);
    fireEvent.click(screen.getByRole('button', { name: 'Apply via GitOps' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'the same batch is already pending',
    );
    expect(onApplied).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'Apply via GitOps' }),
    ).toBeEnabled();
  });

  it('keeps the focus on the submit button while the call runs: one submit, and Escape closes', async () => {
    const api = mockApi();
    const { onClose } = renderDialog(api);
    await pressWhilePending(
      screen.getByRole('button', { name: 'Apply via GitOps' }),
      api.submitChanges as jest.Mock,
    );
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    pressKey('Escape');
    expect(onClose).toHaveBeenCalled();
  });

  it('says that nothing is sent in shadow mode', () => {
    renderDialog(mockApi(), { shadowMode: true });
    expect(screen.getByText(/Dry run: nothing sent/)).toBeInTheDocument();
  });

  it('closes on Cancel', () => {
    const { onClose } = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
  });
});
