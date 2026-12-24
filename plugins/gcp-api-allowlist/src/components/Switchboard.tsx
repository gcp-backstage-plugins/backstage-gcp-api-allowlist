import { useId, useMemo, useState } from 'react';
import {
  ApiActionReason,
  ApiState,
  BatchWarning,
  DRIFT_SEVERITY,
  DriftKind,
  MergedApiRow,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  Box,
  Button,
  Cell,
  Column,
  Flex,
  Link,
  Row,
  SearchField,
  Select as BuiSelect,
  Switch,
  TableBody,
  TableHeader,
  TableRoot,
  Text,
} from '@backstage/ui';
import {
  EmptyState,
  StatusChip,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { statusLabel } from '../statusLabels';
import { httpsUrl, WRAPPED } from './shared';

/** Staged toggles: service → wanted state. A service absent from the map is unchanged. */
export type StagedToggles = Record<string, boolean>;

const UNCATALOGED = 'Uncataloged';

/** Why a control is disabled, as a tooltip (spec §4.2 item 2). */
const REASON_TEXT: Record<ApiActionReason, string> = {
  'read-only':
    'You have read access only on this project: changes need configure access and the toggle permission.',
  pending: 'A request for this API is already open.',
  'environment-not-allowed':
    'The catalog does not allow this API in the environment of this project.',
  restricted: 'Restricted: request an exception.',
  forbidden: 'This API is forbidden by the catalog: it cannot be enabled.',
  locked:
    'This API is part of the platform baseline: it is always enabled and cannot be disabled here.',
  uncataloged: 'This API is not in the catalog.',
  'unknown-tier':
    'The catalog gives this API a tier this version does not know: no change is offered.',
};

/** The live state of a row, as text (spec §4.2: live view of enabled vs. cataloged APIs). */
const STATE_TEXT: Record<ApiState, string> = {
  ENABLED: 'Enabled',
  DISABLED: 'Disabled',
  PENDING_ENABLE: 'Enabling (request open)',
  PENDING_DISABLE: 'Disabling (request open)',
};

/** The drift finding of a row (spec §4.3), as text. */
const DRIFT_TEXT: Record<DriftKind, string> = {
  FORBIDDEN_ENABLED: 'forbidden API enabled',
  UNAPPROVED_RESTRICTED: 'restricted API enabled without an approved exception',
  LOCKED_DISABLED: 'baseline API disabled',
  UNCATALOGED_ENABLED: 'enabled API not in the catalog',
};

/** `Drift (critical): forbidden API enabled`. */
export function driftText(kind: DriftKind): string {
  return `Drift (${DRIFT_SEVERITY[kind]}): ${DRIFT_TEXT[kind]}`;
}

/** One line per warning of the batch engine, as the row and the review dialog show it. */
export function warningText(warning: BatchWarning): string {
  switch (warning.code) {
    case 'dependents-enabled':
      return `Still needed by ${(warning.services ?? []).join(', ')}`;
    case 'missing-dependencies':
      return `Needs ${(warning.services ?? []).join(
        ', ',
      )} (not added automatically)`;
    case 'high-cost':
    default:
      return 'High cost impact';
  }
}

const isEnabled = (row: MergedApiRow) =>
  row.state === 'ENABLED' || row.state === 'PENDING_ENABLE';

function Control(props: {
  row: MergedApiRow;
  staged?: boolean;
  onStage: (service: string, enable: boolean | undefined) => void;
  onRequestException: (row: MergedApiRow) => void;
}) {
  const { row } = props;
  const why = row.reason ? REASON_TEXT[row.reason] : undefined;
  const whyId = useId();
  // A disabled control cannot take the focus, so a title alone is out of keyboard reach: the reason is text.
  const reason = (shown: boolean) =>
    shown && why ? (
      <Text as="div" id={whyId} variant="body-small">
        {why}
      </Text>
    ) : null;
  // The control states the rule only when the live state follows it; drift is said as it is (state and drift
  // columns), never hidden behind the rule.
  if (row.tier === 'forbidden') {
    return isEnabled(row) ? (
      <Text>No change here: ask the platform team.</Text>
    ) : (
      <Text title={REASON_TEXT.forbidden}>Locked off</Text>
    );
  }
  if (row.tier === 'locked') {
    return row.state === 'DISABLED' ? (
      <Text>
        {row.hint === 'locked-disabled'
          ? 'Disabled on this project: ask the platform team.'
          : 'No change here (platform baseline).'}
      </Text>
    ) : (
      <Text title={REASON_TEXT.locked}>Locked on</Text>
    );
  }
  if (row.tier === 'uncataloged') {
    return null;
  }
  if (row.tier === 'restricted') {
    const enabled = isEnabled(row);
    if (enabled && row.action !== 'request-exception') {
      return (
        <Text title="Restricted API enabled on this project (approved exception or drift); changes go through an admin.">
          Enabled{row.exception ? ' (exception)' : ''}
        </Text>
      );
    }
    const offered = row.action === 'request-exception';
    return (
      <>
        {/* The span carries the tooltip: the library's button takes none. */}
        <span title={offered ? row.approvalGuidance : why}>
          <Button
            variant="secondary"
            isDisabled={!offered}
            aria-label={`Request exception: ${row.displayName}`}
            aria-describedby={!offered && why ? whyId : undefined}
            onPress={() => props.onRequestException(row)}
          >
            Request exception
          </Button>
        </span>
        {reason(!offered)}
      </>
    );
  }
  const live = isEnabled(row);
  const checked = props.staged ?? live;
  const offered = row.action === 'toggle';
  return (
    <>
      <span title={offered ? undefined : why}>
        <Switch
          aria-label={row.displayName}
          isSelected={checked}
          isDisabled={!offered}
          aria-describedby={!offered && why ? whyId : undefined}
          onChange={() =>
            props.onStage(
              row.service,
              props.staged === undefined ? !live : undefined,
            )
          }
        />
      </span>
      {reason(!offered)}
    </>
  );
}

function PendingChip(props: { row: MergedApiRow }) {
  if (!props.row.pendingStatus) return null;
  return (
    <StatusChip status="amber" label={statusLabel(props.row.pendingStatus)} />
  );
}

interface Filters {
  search: string;
  tier: string;
  state: string;
  cost: string;
}

function matches(row: MergedApiRow, f: Filters): boolean {
  const q = f.search.trim().toLowerCase();
  if (
    q &&
    !row.service.toLowerCase().includes(q) &&
    !row.displayName.toLowerCase().includes(q)
  ) {
    return false;
  }
  if (f.tier && row.tier !== f.tier) return false;
  if (f.state && row.state !== f.state) return false;
  if (f.cost && row.costImpact !== f.cost) return false;
  return true;
}

/** Key of the "All" option: no tier, state or cost is spelled so. */
const ALL = '_all';

function Select(props: {
  label: string;
  value: string;
  options: string[];
  /** The words shown for an option; the option itself otherwise. */
  text?: Record<string, string>;
  onChange: (value: string) => void;
}) {
  return (
    <BuiSelect
      label={props.label}
      options={[
        { value: ALL, label: 'All' },
        ...props.options.map(o => ({ value: o, label: props.text?.[o] ?? o })),
      ]}
      value={props.value || ALL}
      onChange={key => props.onChange(key === ALL ? '' : String(key))}
      style={{ flex: '1 1 9rem', maxWidth: '14rem' }}
    />
  );
}

/**
 * The columns, with the same widths in every category table so that they line up; the first takes what is left. The
 * widths are shares of the table, so that it fits the 62rem that a 1280px screen leaves beside Backstage's open
 * sidebar; below the minimum width its box scrolls sideways.
 */
const COLUMNS = [
  { name: 'API' },
  { name: 'Tier', width: '15%' },
  { name: 'State', width: '19%' },
  { name: 'Request', width: '16%' },
  { name: 'Action', width: '27%' },
];
const TABLE_STYLE = { tableLayout: 'fixed', minWidth: '38rem' } as const;

/**
 * The suite's status chip never wraps and takes no style: in these narrow columns it would spill over its neighbour.
 */
const WRAPPING_CHIPS = 'gcp-allowlist-wrapping-chips';
const WRAPPING_CHIPS_CSS = `.${WRAPPING_CHIPS} [role='status'] { white-space: normal !important; height: auto !important; max-width: 100%; }`;

/**
 * The categorized switchboard (spec §4.2 item 2): a switch for `allowed`, "Request exception" for `restricted`,
 * locked off for `forbidden`, locked on for `locked`, "Not in the catalog" for an enabled API absent from the
 * catalog. Every row says its live state and its drift finding as text, so a forbidden API that is enabled never
 * reads as locked off. Staged toggles show in their new position; dependency and cost warnings show on the row.
 */
export function Switchboard(props: {
  rows: MergedApiRow[];
  staged: StagedToggles;
  warnings: BatchWarning[];
  onStage: (service: string, enable: boolean | undefined) => void;
  onRequestException: (row: MergedApiRow) => void;
}) {
  const [filters, setFilters] = useState<Filters>({
    search: '',
    tier: '',
    state: '',
    cost: '',
  });
  const set = (key: keyof Filters) => (value: string) =>
    setFilters(f => ({ ...f, [key]: value }));

  const groups = useMemo(() => {
    const byCategory = new Map<string, MergedApiRow[]>();
    for (const row of props.rows.filter(r => matches(r, filters))) {
      const category = row.tier === 'uncataloged' ? UNCATALOGED : row.category;
      byCategory.set(category, [...(byCategory.get(category) ?? []), row]);
    }
    return [...byCategory.entries()];
  }, [props.rows, filters]);

  const warningsOf = (service: string) =>
    props.warnings.filter(w => w.service === service);

  return (
    <Flex direction="column" gap="3" className={WRAPPING_CHIPS}>
      <style>{WRAPPING_CHIPS_CSS}</style>
      <Flex gap="3" align="end" style={{ flexWrap: 'wrap' }}>
        <SearchField
          label="Search"
          value={filters.search}
          onChange={set('search')}
          style={{ flex: '1 1 12rem', maxWidth: '18rem' }}
        />
        <Select
          label="Tier"
          value={filters.tier}
          options={[
            'allowed',
            'restricted',
            'forbidden',
            'locked',
            'uncataloged',
          ]}
          onChange={set('tier')}
        />
        <Select
          label="State"
          value={filters.state}
          options={Object.keys(STATE_TEXT)}
          text={STATE_TEXT}
          onChange={set('state')}
        />
        <Select
          label="Cost impact"
          value={filters.cost}
          options={['low', 'medium', 'high']}
          onChange={set('cost')}
        />
      </Flex>
      {groups.length === 0 && (
        <EmptyState
          title="No API matches the filters"
          description="Clear the search or a filter to see more APIs."
        />
      )}
      {groups.map(([category, rows]) => (
        <Box as="section" key={category}>
          <Text as="h3" variant="title-x-small" weight="bold">
            {category}
          </Text>
          <Box style={{ overflowX: 'auto' }}>
            <TableRoot aria-label={category} style={TABLE_STYLE}>
              <TableHeader>
                {COLUMNS.map((c, i) => (
                  <Column
                    key={c.name}
                    id={c.name}
                    isRowHeader={i === 0}
                    style={{ width: c.width }}
                  >
                    {c.name}
                  </Column>
                ))}
              </TableHeader>
              <TableBody>
                {rows.map(row => {
                  const staged = props.staged[row.service];
                  const docs = httpsUrl(row.docsUrl);
                  const rowWarnings = warningsOf(row.service);
                  return (
                    <Row
                      key={row.service}
                      id={row.service}
                      textValue={row.displayName}
                      data-service={row.service}
                    >
                      <Cell>
                        <Box
                          style={{
                            ...WRAPPED,
                            maxWidth: '28rem',
                          }}
                        >
                          <Text as="div">
                            <strong>{row.displayName}</strong>{' '}
                            {row.displayName !== row.service && (
                              <code>{row.service}</code>
                            )}
                          </Text>
                          {row.description && (
                            <Text as="div">{row.description}</Text>
                          )}
                          {row.dependencies.length > 0 && (
                            <Text as="div" variant="body-small">
                              Depends on {row.dependencies.join(', ')}
                            </Text>
                          )}
                          {docs && (
                            <Link
                              href={docs}
                              target="_blank"
                              rel="noreferrer noopener"
                            >
                              Documentation
                            </Link>
                          )}
                          {rowWarnings.length > 0 && (
                            <div role="alert">
                              {rowWarnings.map(w => (
                                <Text as="div" weight="bold" key={w.code}>
                                  {warningText(w)}
                                </Text>
                              ))}
                            </div>
                          )}
                        </Box>
                      </Cell>
                      <Cell>
                        {row.tier === 'uncataloged' ? (
                          <StatusChip
                            status="red"
                            label={statusLabel('UNCATALOGED_DRIFT')}
                          />
                        ) : (
                          <Text>{row.tier}</Text>
                        )}
                        {row.costImpact && (
                          <Text> · cost {row.costImpact}</Text>
                        )}
                      </Cell>
                      <Cell>
                        <Text as="div">{STATE_TEXT[row.state]}</Text>
                        {row.drift && (
                          <Text as="div">{driftText(row.drift)}</Text>
                        )}
                      </Cell>
                      <Cell>
                        <PendingChip row={row} />
                        {staged !== undefined && <Text> staged</Text>}
                      </Cell>
                      <Cell>
                        <Flex direction="column" align="start" gap="1">
                          <Control
                            row={row}
                            staged={staged}
                            onStage={props.onStage}
                            onRequestException={props.onRequestException}
                          />
                        </Flex>
                      </Cell>
                    </Row>
                  );
                })}
              </TableBody>
            </TableRoot>
          </Box>
        </Box>
      ))}
    </Flex>
  );
}
