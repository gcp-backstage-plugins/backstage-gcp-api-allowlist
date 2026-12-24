import type { StagedToggle } from './batch';
import type { MergedApiRow } from './merge';

/**
 * Whether every API a batch adds to a project, and every API those bring with them, is of the `allowed` tier (#34):
 * the batch only enables; each API is a disabled `allowed` one the user may switch on; and each of its dependencies,
 * however deep, is already enabled or is itself `allowed` in this environment. Anything it cannot tell is `false`.
 * The server decides on the catalog at the moment of sending; the page only announces. Pure.
 *
 * @public
 */
export function addsOnlyAllowedApis(
  rows: readonly MergedApiRow[],
  toggles: readonly StagedToggle[],
): boolean {
  const rowOf = new Map(rows.map(r => [r.service.toLowerCase(), r]));
  const added = (toggle: StagedToggle) => {
    const row = rowOf.get(toggle.service.toLowerCase());
    return (
      toggle.enable &&
      row?.tier === 'allowed' &&
      row.action === 'toggle' &&
      row.state === 'DISABLED'
    );
  };
  if (toggles.length === 0 || !toggles.every(added)) return false;
  const pending = toggles.flatMap(
    t => rowOf.get(t.service.toLowerCase())!.dependencies,
  );
  const seen = new Set<string>();
  while (pending.length > 0) {
    const key = pending.pop()!.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const row = rowOf.get(key);
    if (!row) return false;
    // Already there: the change does not bring it, nor what it needs.
    if (row.state === 'ENABLED') continue;
    if (row.tier !== 'allowed' || row.reason === 'environment-not-allowed') {
      return false;
    }
    pending.push(...row.dependencies);
  }
  return true;
}
