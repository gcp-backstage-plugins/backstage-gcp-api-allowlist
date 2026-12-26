// What reading the Git repository could and could not say of a change (#91), as the page tells it.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { TestApiProvider } from '@backstage/test-utils';
import { MemoryRouter } from 'react-router-dom';
import type { RepositoryCheck } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { apisResponse, ID_A, mockApi, request } from '../testing/fixtures';
import { AllowlistPage } from './AllowlistPage';

// The first render of the page is slow on a loaded machine.
jest.setTimeout(20_000);

const CHECKED = {
  checked: true,
  notChecked: ['write_access', 'repository_rules'],
};
const UNCHECKED = { checked: false, notChecked: [] };

async function review(api: ReturnType<typeof mockApi>) {
  render(
    <TestApiProvider apis={[[gcpApiAllowlistApiRef, api]]}>
      <MemoryRouter initialEntries={[`/gcp-api-allowlist?project=${ID_A}`]}>
        <AllowlistPage />
      </MemoryRouter>
    </TestApiProvider>,
  );
  fireEvent.click(
    await screen.findByRole('switch', { name: 'Compute Engine API' }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
  return screen.findByRole('dialog');
}

async function dryRun(repositoryCheck: RepositoryCheck) {
  await review(
    mockApi({
      submitChanges: jest.fn(async () => ({
        request: request({ status: 'REJECTED', shadow: true }),
        diff: {} as any,
        repositoryCheck,
      })),
    }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Apply via GitOps' }));
  return screen.findByRole('status', { name: 'Last change' });
}

describe('the repository check', () => {
  it('says after a dry run what was read and what was not tested', async () => {
    const last = await dryRun(CHECKED);
    expect(last).toHaveTextContent(
      'The repository was read: the right to read, the target file, links and the branch name. Not tested: the right to write, the rules of the repository.',
    );
  });

  it('says that the repository was not checked without a read-only preview', async () => {
    const last = await dryRun(UNCHECKED);
    expect(last).toHaveTextContent('The repository was not checked');
  });

  it('says after a dry run with a simulated provider that nothing was tested, and what to set (#97)', async () => {
    const last = await dryRun({
      ...UNCHECKED,
      simulated: { configure: 'gcpCore.gitops.provider (gitlab or github)' },
    });
    expect(last).toHaveTextContent(
      'The Git provider is simulated, nothing was tested: set gcpCore.gitops.provider (gitlab or github).',
    );
    expect(last).not.toHaveTextContent('was read');
    expect(last).not.toHaveTextContent('read-only preview');
  });

  it.each([
    [
      'the change would be refused',
      { ...CHECKED, refusal: 'the IaC file of this project is a link' },
      'The Git repository would refuse this change: the IaC file of this project is a link',
    ],
    [
      'the repository cannot be checked',
      UNCHECKED,
      'The repository was not checked',
    ],
    [
      'the forge did not answer',
      { ...UNCHECKED, refusal: 'the Git provider is unavailable' },
      'The repository could not be checked: the Git provider is unavailable',
    ],
  ])('says before sending that %s', async (_name, repositoryCheck, words) => {
    const dialog = await review(
      mockApi({
        getProjectApis: jest.fn(async () => ({
          ...apisResponse(),
          autoMerge: { possible: true },
        })),
        previewChanges: jest.fn(async () => ({
          autoMerge: { mayMerge: false },
          repositoryCheck,
        })),
      }),
    );
    expect(
      await within(dialog).findByText(words, { exact: false }),
    ).toBeInTheDocument();
  });

  // "Waits for a review" promises a request that a refused change never becomes.
  it('does not say a change waits for a review when it would be refused', async () => {
    const dialog = await review(
      mockApi({
        getProjectApis: jest.fn(async () => ({
          ...apisResponse(),
          autoMerge: { possible: true },
        })),
        previewChanges: jest.fn(async () => ({
          autoMerge: { mayMerge: false },
          repositoryCheck: { ...CHECKED, refusal: 'it is a link' },
        })),
      }),
    );
    await within(dialog).findByText(/would refuse this change/);
    expect(within(dialog).queryByText(/waits for a review/)).toBeNull();
  });
});
