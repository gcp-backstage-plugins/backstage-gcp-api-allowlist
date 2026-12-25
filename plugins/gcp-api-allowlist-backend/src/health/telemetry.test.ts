import {
  createInMemoryTelemetryRecorder,
  createSimulatedGitOpsProvider,
  createSimulatedServiceUsageClient,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { trackGitOps, trackServiceUsage } from './telemetry';

const PROJECT = ['proj', 'tel'].join('-');

describe('call telemetry wrappers', () => {
  it('records each Service Usage call with its origin and outcome, never its arguments', async () => {
    const recorder = createInMemoryTelemetryRecorder();
    const client = trackServiceUsage(
      createSimulatedServiceUsageClient({
        [PROJECT]: ['bigquery.googleapis.com'],
      }),
      recorder,
      'UX',
    );

    expect(await client.listEnabledServices(PROJECT)).toEqual([
      'bigquery.googleapis.com',
    ]);
    expect(recorder.events).toEqual([
      expect.objectContaining({
        target: 'serviceusage',
        operation: 'services.list',
        origin: 'UX',
        outcome: 'ok',
      }),
    ]);
    expect(JSON.stringify(recorder.events)).not.toContain(PROJECT);
  });

  it('records a failed call as error and rethrows it', async () => {
    const recorder = createInMemoryTelemetryRecorder();
    const failing = trackServiceUsage(
      {
        ...createSimulatedServiceUsageClient(),
        listEnabledServices: async () => {
          throw new Error('boom');
        },
      },
      recorder,
      'JOB',
    );
    await expect(failing.listEnabledServices(PROJECT)).rejects.toThrow('boom');
    expect(recorder.events[0]).toMatchObject({
      origin: 'JOB',
      outcome: 'error',
    });
  });

  it('records each GitOps call under the provider id', async () => {
    const recorder = createInMemoryTelemetryRecorder();
    const gitops = trackGitOps(
      createSimulatedGitOpsProvider({
        files: { 'infra/gcp': { 'a.txt': 'x' } },
      }),
      recorder,
      'JOB',
    );
    expect(await gitops.readFile('infra/gcp', 'a.txt')).toBe('x');
    expect(recorder.events).toEqual([
      expect.objectContaining({
        target: 'gitops',
        operation: 'readFile',
        origin: 'JOB',
        outcome: 'ok',
      }),
    ]);
  });

  it('forwards the read-only preview and the flag of the provider, and no preview where there is none', async () => {
    const recorder = createInMemoryTelemetryRecorder();
    const answer = { status: 'ready' as const, files: [], notChecked: [] };
    const provider = {
      ...createSimulatedGitOpsProvider({}),
      honoursExpectedVersions: true,
      previewChangeRequest: jest.fn(async () => answer),
    };
    const gitops = trackGitOps(provider, recorder, 'UX');
    expect(gitops.honoursExpectedVersions).toBe(true);
    await expect(gitops.previewChangeRequest!({} as never)).resolves.toBe(
      answer,
    );
    expect(recorder.events).toEqual([
      expect.objectContaining({ operation: 'previewChangeRequest' }),
    ]);
    const { previewChangeRequest: _, ...without } = provider;
    expect(
      trackGitOps(without, recorder, 'UX').previewChangeRequest,
    ).toBeUndefined();
  });
});
