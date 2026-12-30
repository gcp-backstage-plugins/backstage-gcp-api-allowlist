import { useCallback, useEffect, useState } from 'react';
import { useApi } from '@backstage/core-plugin-api';
import { Box, Button, Flex, Text } from '@backstage/ui';
import type {
  ApiTier,
  CatalogIssue,
  CatalogResponse,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { KpiTile } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { formatUtc } from './formatUtc';
import { ErrorPanel, WRAPPED, outcomeUnknown } from './shared';

const TIERS: Array<[ApiTier, string]> = [
  ['locked', 'Locked'],
  ['allowed', 'Allowed'],
  ['restricted', 'Restricted'],
  ['forbidden', 'Forbidden'],
];

/** What the last read of the source gave, in words. */
const ATTEMPT = {
  ok: 'The last check succeeded',
  'kept-last-known-good':
    'The catalog read last is invalid: the previous one stays active',
  invalid: 'The catalog read last is invalid and there is no previous one',
  'source-error':
    'The source of the catalog cannot be read: the active catalog is kept',
};

const SYNCED: Record<string, string> = {
  ok: 'The catalog was read: it is up to date.',
  'kept-last-known-good': 'The catalog was read and refused: see below.',
  invalid: 'The catalog was read and refused: see below.',
  'source-error': 'The source could not be read.',
};

function Fact(props: { label: string; value: string }) {
  return (
    <Box style={WRAPPED}>
      <Text as="div" variant="body-small">
        {props.label}
      </Text>
      <Text as="div">{props.value}</Text>
    </Box>
  );
}

function Issues(props: { title: string; issues: CatalogIssue[] }) {
  if (props.issues.length === 0) return null;
  return (
    <Box>
      <Text as="h3" weight="bold">
        {props.title} ({props.issues.length})
      </Text>
      <ul style={{ ...WRAPPED, margin: 0, paddingInlineStart: '1.25rem' }}>
        {props.issues.map(issue => (
          <li key={`${issue.path}:${issue.line}:${issue.message}`}>
            <Text>
              <code>{issue.path || '(document)'}</code>
              {issue.line ? `, line ${issue.line}` : ''}: {issue.message}
            </Text>
          </li>
        ))}
      </ul>
    </Box>
  );
}

/** The active catalog, the last read of its source and what was wrong with it; "Sync now" (spec §4.3). */
export function CatalogStatus() {
  const api = useApi(gcpApiAllowlistApiRef);
  const [status, setStatus] = useState<CatalogResponse>();
  const [error, setError] = useState<unknown>();
  const [syncError, setSyncError] = useState<unknown>();
  const [outcome, setOutcome] = useState<string>();
  const [busy, setBusy] = useState(false);
  const load = useCallback(
    () =>
      api.getCatalog().then(
        response => {
          setStatus(response);
          setError(undefined);
        },
        e => setError(e),
      ),
    [api],
  );
  useEffect(() => {
    load();
  }, [load]);

  async function sync() {
    setBusy(true);
    setSyncError(undefined);
    setOutcome(undefined);
    try {
      const result = await api.syncCatalog();
      await load();
      setOutcome(SYNCED[result.outcome] ?? result.outcome);
    } catch (e) {
      if (outcomeUnknown(e)) {
        await load();
        setOutcome(
          'The answer was lost: it is not known whether the catalog was synced. The status was read again.',
        );
      } else setSyncError(e);
    }
    setBusy(false);
  }

  if (error !== undefined) {
    return (
      <ErrorPanel
        title="The catalog status cannot be loaded"
        error={error}
        onRetry={load}
      />
    );
  }
  if (!status) {
    return (
      <Text as="p" aria-busy="true">
        Loading the catalog status…
      </Text>
    );
  }
  const { catalog, lastAttempt } = status;
  return (
    <Flex direction="column" gap="3">
      <Flex gap="3" align="center" style={{ flexWrap: 'wrap' }}>
        <Button isPending={busy} onPress={sync}>
          Sync now
        </Button>
        {outcome && (
          <Text as="p" role="status">
            {outcome}
          </Text>
        )}
      </Flex>
      {syncError !== undefined && (
        <ErrorPanel title="The catalog was not synced" error={syncError} />
      )}
      <Text as="p" weight="bold">
        {lastAttempt ? ATTEMPT[lastAttempt.status] : 'Never checked yet'}
      </Text>
      <Flex gap="4" style={{ flexWrap: 'wrap' }}>
        <Fact
          label="Active catalog"
          value={catalog?.name ?? 'No catalog is active'}
        />
        {status.commitSha && <Fact label="Commit" value={status.commitSha} />}
        {lastAttempt?.commitSha &&
          lastAttempt.status !== 'ok' &&
          lastAttempt.commitSha !== status.commitSha && (
            <Fact label="Refused commit" value={lastAttempt.commitSha} />
          )}
        {status.syncedAt && (
          <Fact label="Active since" value={formatUtc(status.syncedAt)} />
        )}
        {lastAttempt && (
          <Fact label="Last check" value={formatUtc(lastAttempt.at)} />
        )}
      </Flex>
      {catalog && (
        <Flex gap="3" style={{ flexWrap: 'wrap' }}>
          {TIERS.map(([tier, title]) => (
            <KpiTile
              key={tier}
              label={title}
              value={String(catalog.countsByTier[tier])}
            />
          ))}
        </Flex>
      )}
      <Issues title="Errors" issues={lastAttempt?.issues ?? []} />
      <Issues title="Warnings" issues={lastAttempt?.warnings ?? []} />
    </Flex>
  );
}
