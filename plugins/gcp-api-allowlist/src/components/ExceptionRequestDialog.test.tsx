import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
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
import { ExceptionRequestDialog } from './ExceptionRequestDialog';

const VERTEX = rows().find(r => r.service === 'aiplatform.googleapis.com')!;

function renderDialog(api = mockApi()) {
  const onRequested = jest.fn();
  const onClose = jest.fn();
  render(
    <TestApiProvider apis={[[gcpApiAllowlistApiRef, api]]}>
      <ExceptionRequestDialog
        projectId={ID_A}
        row={VERTEX}
        onRequested={onRequested}
        onClose={onClose}
        onLost={jest.fn()}
      />
    </TestApiProvider>,
  );
  return { api, onRequested, onClose };
}

describe('ExceptionRequestDialog', () => {
  it('shows the approval guidance of the catalog', () => {
    renderDialog();
    expect(
      screen.getByRole('dialog', { name: 'Request exception: Vertex AI API' }),
    ).toHaveTextContent(
      'Specify target models, estimated monthly spend, and data classification.',
    );
  });

  it('refuses an empty or blank justification client side', () => {
    const { api } = renderDialog();
    const submit = screen.getByRole('button', { name: 'Submit request' });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Justification' }), {
      target: { value: '   ' },
    });
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(api.requestException).not.toHaveBeenCalled();
  });

  it('submits the justification through POST /exceptions', async () => {
    const created = {
      request: request({ kind: 'EXCEPTION', status: 'PENDING_APPROVAL' }),
    };
    const api = mockApi({ requestException: jest.fn(async () => created) });
    const { onRequested } = renderDialog(api);
    fireEvent.change(screen.getByRole('textbox', { name: 'Justification' }), {
      target: { value: 'Gemini models, 200/month, internal data' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit request' }));
    await waitFor(() => expect(onRequested).toHaveBeenCalledWith(created));
    expect(api.requestException).toHaveBeenCalledWith(ID_A, {
      service: 'aiplatform.googleapis.com',
      justification: 'Gemini models, 200/month, internal data',
    });
  });

  it('shows the error of a refused request and stays open', async () => {
    const api = mockApi({
      requestException: jest.fn(async () => {
        throw new AllowlistApiError(
          'CONFLICT',
          'a request for this API is already open',
          409,
        );
      }),
    });
    const { onRequested } = renderDialog(api);
    fireEvent.change(screen.getByRole('textbox', { name: 'Justification' }), {
      target: { value: 'why' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'a request for this API is already open',
    );
    expect(onRequested).not.toHaveBeenCalled();
  });
});

describe('ExceptionRequestDialog keyboard', () => {
  it('keeps the focus in the justification while typing, and closes on Escape', () => {
    const { onClose } = renderDialog();
    const field = screen.getByRole('textbox', { name: 'Justification' });
    act(() => field.focus());
    fireEvent.change(field, { target: { value: 'a' } });
    expect(field).toHaveFocus();
    pressKey('Escape');
    expect(onClose).toHaveBeenCalled();
  });

  it('keeps the focus on the submit button while the call runs: one submit, and Escape closes', async () => {
    const api = mockApi();
    const { onClose } = renderDialog(api);
    fireEvent.change(screen.getByRole('textbox', { name: 'Justification' }), {
      target: { value: 'why' },
    });
    await pressWhilePending(
      screen.getByRole('button', { name: 'Submit request' }),
      api.requestException as jest.Mock,
    );
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    pressKey('Escape');
    expect(onClose).toHaveBeenCalled();
  });
});
