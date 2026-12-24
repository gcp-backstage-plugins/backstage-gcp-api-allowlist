import { fireEvent, render, screen, within } from '@testing-library/react';
import {
  ID_A,
  ID_B,
  PROJECT_A,
  PROJECT_B,
  PROJECT_C,
} from '../testing/fixtures';
import { ProjectSelector } from './ProjectSelector';

describe('ProjectSelector', () => {
  it('shows one entry per project with its environment, enabled APIs and drift warning', () => {
    render(
      <ProjectSelector
        projects={[PROJECT_A, PROJECT_B, PROJECT_C]}
        onSelect={jest.fn()}
      />,
    );
    const entries = screen.getAllByRole('button');
    expect(entries).toHaveLength(3);
    const a = within(entries[0]);
    expect(a.getByText('Payments')).toBeInTheDocument();
    expect(a.getByText(ID_A)).toBeInTheDocument();
    expect(a.getByText('dev')).toBeInTheDocument();
    expect(a.getByText('4 APIs enabled')).toBeInTheDocument();
    expect(a.getByRole('status')).toHaveTextContent('1 drift');
    const b = within(entries[1]);
    expect(b.getByText('prod')).toBeInTheDocument();
    expect(b.getByText('12 APIs enabled')).toBeInTheDocument();
    expect(b.getByText('1 open request')).toBeInTheDocument();
    expect(b.getByText('read only')).toBeInTheDocument();
    expect(b.getByRole('status')).toHaveTextContent('No drift');
    expect(within(entries[2]).getByRole('status')).toHaveTextContent(
      'Not readable',
    );
  });

  it('lays the projects out in a list that holds only list items', () => {
    render(
      <ProjectSelector
        projects={[PROJECT_A, PROJECT_B]}
        onSelect={jest.fn()}
      />,
    );
    const list = screen.getByRole('list');
    expect(Array.from(list.children).map(c => c.tagName)).toEqual(['LI', 'LI']);
  });

  it('marks the selected project and reports a new selection', () => {
    const onSelect = jest.fn();
    render(
      <ProjectSelector
        projects={[PROJECT_A, PROJECT_B]}
        value={ID_B}
        onSelect={onSelect}
      />,
    );
    expect(screen.getByRole('button', { name: /Search/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: /Payments/ }));
    expect(onSelect).toHaveBeenCalledWith(ID_A);
  });

  it('explains whom to ask when the user has no project', () => {
    render(<ProjectSelector projects={[]} onSelect={jest.fn()} />);
    expect(screen.getByRole('note')).toHaveTextContent('No GCP project');
    expect(screen.getByRole('note')).toHaveTextContent(
      'Ask the owner of a project',
    );
  });
});
