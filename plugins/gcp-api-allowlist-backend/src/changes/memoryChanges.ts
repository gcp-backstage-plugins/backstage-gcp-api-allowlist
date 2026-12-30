import type {
  ChangeRequest,
  ChangeRequestUpdate,
  NewChangeRequest,
  Stores,
} from '../database/stores';
import { isBranchAttempt, OPEN_STATUSES } from '../database/stores';
import type { ChangeStore } from './submitChanges';

/** In-memory twin of the change-request store, for tests and the local simulator. */
export function createMemoryChangeStore(): ChangeStore &
  Pick<
    Stores['changes'],
    'listByProject' | 'listUnjudgedApplied' | 'listMergedAfter'
  > & {
    rows: ChangeRequest[];
  } {
  const judged = new Set<string>();
  const rows: ChangeRequest[] = [];
  return {
    rows,
    async create(input: NewChangeRequest) {
      const at = input.now.toISOString();
      const row: ChangeRequest = {
        id: String(rows.length + 1),
        projectId: input.projectId,
        environment: input.environment,
        actorEmail: input.actorEmail,
        kind: input.kind,
        apisToEnable: [...input.apisToEnable],
        apisToDisable: [...input.apisToDisable],
        justification: input.justification,
        status: input.status,
        shadow: input.shadow ?? false,
        createdAt: at,
        updatedAt: at,
      };
      rows.push(row);
      return { ...row };
    },
    async listUnjudgedApplied(projectId: string) {
      return rows
        .filter(
          r =>
            r.projectId === projectId &&
            r.status === 'APPLIED' &&
            !judged.has(r.id),
        )
        .map(r => r.id);
    },

    async listMergedAfter(projectId: string, id: string) {
      return rows
        .filter(
          r =>
            r.projectId === projectId &&
            (r.status === 'MERGED' || r.status === 'APPLIED') &&
            Number(r.id) > Number(id),
        )
        .map(r => ({ ...r }));
    },

    async update(
      id: string,
      update: ChangeRequestUpdate,
      guard: { fromStatus?: ChangeRequest['status'] } = {},
    ) {
      const row = rows.find(r => r.id === id);
      if (!row) return false;
      if (guard.fromStatus && row.status !== guard.fromStatus) return false;
      const { now, appliedFromRealState, ...rest } = update;
      if (appliedFromRealState) judged.add(row.id);
      for (const [key, value] of Object.entries(rest)) {
        if (value !== undefined) (row as any)[key] = value;
      }
      row.updatedAt = now.toISOString();
      return true;
    },
    async listByProject(projectId: string, limit = 50) {
      return rows
        .filter(r => r.projectId === projectId)
        .reverse()
        .slice(0, limit)
        .map(r => ({ ...r }));
    },
    async countBranchAttempts(projectId: string, branch: string) {
      return rows.filter(
        r =>
          r.projectId === projectId &&
          r.branch !== undefined &&
          isBranchAttempt(r.branch, branch),
      ).length;
    },
    async listOpen(projectId: string) {
      return rows
        .filter(r => r.projectId === projectId)
        .filter(r => OPEN_STATUSES.includes(r.status))
        .map(r => ({ ...r }));
    },
  };
}
