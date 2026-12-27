import {
  ChangeRequestView,
  HistoryItem,
  mergeProjectApis,
  MergedApiRow,
  parseCatalog,
  PendingChange,
  ProjectApisResponse,
  ProjectListItem,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import type { GcpApiAllowlistApi } from '../api/AllowlistClient';

/** Project ids of the fixtures. */
export const ID_A = 'proj-a';
export const ID_B = 'proj-b';
export const ID_C = 'proj-c';

/** A small catalog: every tier, a dependency, a high-cost API (test support, not exported by the package). */
export const CATALOG_YAML = `apiVersion: gcp-api-allowlist.gcp-backstage-plugins.github.io/v1alpha1
kind: ApiAllowlistCatalog
metadata:
  name: test
apis:
  - service: bigquery.googleapis.com
    displayName: BigQuery API
    category: Data & Analytics
    tier: allowed
    costImpact: medium
  - service: bigquerystorage.googleapis.com
    displayName: BigQuery Storage API
    category: Data & Analytics
    tier: allowed
    dependencies: [bigquery.googleapis.com]
  - service: compute.googleapis.com
    displayName: Compute Engine API
    category: Compute
    tier: allowed
    costImpact: high
  - service: aiplatform.googleapis.com
    displayName: Vertex AI API
    category: AI & Machine Learning
    tier: restricted
    costImpact: high
    approvalGuidance: Specify target models, estimated monthly spend, and data classification.
  - service: dataflow.googleapis.com
    displayName: Dataflow API
    category: Data & Analytics
    tier: forbidden
    description: Not approved for this organisation.
  - service: cloudresourcemanager.googleapis.com
    displayName: Cloud Resource Manager
    category: Core Platform
    tier: locked
`;

export function rows(
  options: {
    enabled?: string[];
    canToggle?: boolean;
    pending?: PendingChange[];
  } = {},
): MergedApiRow[] {
  const parsed = parseCatalog(CATALOG_YAML);
  if (!parsed.ok) throw new Error('invalid test catalog');
  return mergeProjectApis({
    enabledServices: options.enabled ?? [
      'bigquery.googleapis.com',
      'bigquerystorage.googleapis.com',
      'cloudresourcemanager.googleapis.com',
      'legacy.example.com',
    ],
    catalog: parsed.catalog,
    environment: 'dev',
    exceptions: [],
    pending: options.pending ?? [],
    now: new Date('2026-12-06T10:00:00Z'),
    canToggle: options.canToggle ?? true,
  });
}

export const PROJECT_A: ProjectListItem = {
  projectId: ID_A,
  displayName: 'Payments',
  environment: 'dev',
  accessLevel: 'configure',
  summary: { status: 'ok', enabledCount: 4, driftCount: 1, pendingCount: 0 },
};

export const PROJECT_B: ProjectListItem = {
  projectId: ID_B,
  displayName: 'Search',
  environment: 'prod',
  accessLevel: 'read',
  summary: { status: 'ok', enabledCount: 12, driftCount: 0, pendingCount: 1 },
};

export const PROJECT_C: ProjectListItem = {
  projectId: ID_C,
  displayName: 'Platform',
  accessLevel: 'configure',
  summary: { status: 'unreadable' },
};

export function apisResponse(
  options: Parameters<typeof rows>[0] = {},
): ProjectApisResponse {
  return {
    status: 'ok',
    project: {
      projectId: ID_A,
      displayName: 'Payments',
      environment: 'dev',
      accessLevel: 'configure',
    },
    canToggle: options.canToggle ?? true,
    catalogLoaded: true,
    rows: rows(options),
  };
}

export function request(
  overrides: Partial<ChangeRequestView> = {},
): ChangeRequestView {
  return {
    id: '1',
    projectId: ID_A,
    actorEmail: 'dev@example.com',
    kind: 'SELF_SERVICE',
    apisToEnable: ['compute.googleapis.com'],
    apisToDisable: [],
    status: 'MR_OPEN',
    shadow: false,
    createdAt: '2026-12-06T10:00:00.000Z',
    updatedAt: '2026-12-06T10:00:00.000Z',
    ...overrides,
  };
}

export function historyItem(overrides: Partial<HistoryItem> = {}): HistoryItem {
  return { ...request(overrides), gitopsStatus: 'MR_OPEN', ...overrides };
}

/** A mocked API client: every method a jest.fn with a sensible default. */
export function mockApi(
  overrides: Partial<Record<keyof GcpApiAllowlistApi, jest.Mock>> = {},
): jest.Mocked<GcpApiAllowlistApi> {
  return {
    listProjects: jest.fn(async () => ({
      items: [PROJECT_A, PROJECT_B],
      shadowMode: false,
    })),
    getProjectApis: jest.fn(async () => apisResponse()),
    previewChanges: jest.fn(async () => ({})),
    submitChanges: jest.fn(),
    requestException: jest.fn(),
    getHistory: jest.fn(async () => ({ items: [] })),
    getMe: jest.fn(async () => ({ admin: false })),
    listExceptions: jest.fn(async () => ({ items: [], total: 0 })),
    getCatalog: jest.fn(async () => ({
      catalog: null,
      commitSha: null,
      syncedAt: null,
      lastAttempt: null,
    })),
    syncCatalog: jest.fn(async () => ({
      status: 'ran' as const,
      outcome: 'ok',
    })),
    listAudit: jest.fn(async () => ({ items: [], total: 0, actions: [] })),
    auditCsvUrl: jest.fn(async () => 'https://backstage.example.com/a.csv'),
    approveException: jest.fn(),
    rejectException: jest.fn(),
    ...overrides,
  } as unknown as jest.Mocked<GcpApiAllowlistApi>;
}
