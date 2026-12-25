import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AllowlistApiError } from '../api/AllowlistClient';
import { ACCENT, Dialog, errorText } from './shared';

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      {open && (
        <Dialog
          title="Review"
          onClose={() => setOpen(false)}
          actions={
            <button type="button" onClick={() => setOpen(false)}>
              Last
            </button>
          }
        >
          <button type="button">First</button>
        </Dialog>
      )}
    </>
  );
}

describe('Dialog', () => {
  it('keeps Tab and Shift+Tab inside the dialog', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    // The library's close button comes first, in the header.
    const first = screen.getByRole('button', { name: 'Close' });
    const last = screen.getByRole('button', { name: 'Last' });

    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(first).toHaveFocus();

    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
  });

  it('gives the focus back to the control that opened it when it closes', async () => {
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open' });
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: 'Review' })).toHaveFocus(),
    );

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('stays open on a click outside, and closes with its close button', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    const outside = document.querySelector('.bui-DialogOverlay')!;
    fireEvent.pointerDown(outside, { button: 0 });
    fireEvent.pointerUp(outside, { button: 0 });
    fireEvent.click(outside);
    expect(screen.getByRole('dialog', { name: 'Review' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('accent', () => {
  it('reads the override an adopter sets, named once', () => {
    expect(ACCENT).toBe('var(--gcp-suite-accent-gcp-api-allowlist, #1E8E3E)');
  });
});

describe('errorText', () => {
  const refused = (details?: unknown) =>
    new AllowlistApiError(
      'CONFLICT',
      'the IaC file cannot be patched',
      409,
      details as never,
    );

  it('adds why the backend says the file cannot be patched', () => {
    expect(errorText(refused({ message: 'activate_apis is not a list' }))).toBe(
      'the IaC file cannot be patched: activate_apis is not a list',
    );
  });

  it.each([undefined, {}, { message: 7 }, { message: '' }, null])(
    'keeps the message alone with details %j',
    details => {
      expect(errorText(refused(details))).toBe(
        'the IaC file cannot be patched',
      );
    },
  );
});
