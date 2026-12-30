import { useCallback, useEffect, useRef, useState } from 'react';
import { useApi } from '@backstage/core-plugin-api';
import type {
  GitOpsTrackingStatus,
  HistoryItem,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  Box,
  Cell,
  Column,
  Flex,
  Link as BuiLink,
  Row,
  TableBody,
  TableHeader,
  TableRoot,
  Text,
} from '@backstage/ui';
import {
  EmptyState,
  RagStatus,
  StatusChip,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { statusLabel } from '../statusLabels';
import { formatUtc } from './formatUtc';
import { autoMergeText } from './autoMergeText';
import { ErrorPanel, httpsUrl, WRAPPED, StaleNotice } from './shared';

/** Refresh interval of the history while a request is still moving (merge request, pipeline, approval). */
export const HISTORY_REFRESH_MS = 30_000;

/** Statuses after which a request no longer changes: no refresh needed. */
const FINAL: ReadonlySet<GitOpsTrackingStatus> = new Set<GitOpsTrackingStatus>([
  'MERGED',
  'APPLIED',
  'REJECTED',
  'FAILED',
  'DRY_RUN',
]);

const COLOUR: Record<GitOpsTrackingStatus, RagStatus> = {
  APPLIED: 'green',
  // Merged and no longer blocking; the live state does not show the batch yet.
  MERGED: 'green',
  MR_OPEN: 'amber',
  PIPELINE_RUNNING: 'amber',
  PENDING_APPROVAL: 'amber',
  REJECTED: 'red',
  FAILED: 'red',
  // Unknown is not a failure: the GitOps provider could not be asked.
  UNKNOWN: 'grey',
  DRY_RUN: 'grey',
};

function Link(props: { href?: string; children: string }) {
  const href = httpsUrl(props.href);
  if (!href) return null;
  return (
    <BuiLink href={href} target="_blank" rel="noreferrer noopener">
      {props.children}
    </BuiLink>
  );
}

/**
 * Change history and pipeline tracker of a project (spec §4.2 item 4): date, actor, APIs, the GitOps status as the
 * backend tracks it (MR, pipeline, merged, applied as seen in the live state), and the MR/PR, pipeline and ITSM links. Refreshes every
 * `HISTORY_REFRESH_MS` while a request is still moving; `refreshKey` forces a reload (after a submission).
 * `onSettled` is called when a request shown as moving becomes final (it no longer blocks its APIs: the switchboard
 * reloads).
 */
export function ChangeHistory(props: {
  projectId: string;
  refreshKey?: number;
  onSettled?: () => void;
}) {
  const api = useApi(gcpApiAllowlistApiRef);
  // With the project it was read for, and when: a failed read keeps it on the screen, of that project only.
  const [read, setRead] = useState<{
    projectId: string;
    items: HistoryItem[];
    at: Date;
  }>();
  const items = read?.projectId === props.projectId ? read.items : undefined;
  const moving = useRef(new Set<string>());
  const onSettled = useRef(props.onSettled);
  onSettled.current = props.onSettled;
  const [error, setError] = useState<unknown>();
  const [tick, setTick] = useState(0);

  const load = useCallback(() => setTick(t => t + 1), []);

  useEffect(() => {
    let live = true;
    api.getHistory(props.projectId).then(
      response => {
        if (!live) return;
        const settled = response.items.some(
          i => moving.current.has(i.id) && FINAL.has(i.gitopsStatus),
        );
        moving.current = new Set(
          response.items.filter(i => !FINAL.has(i.gitopsStatus)).map(i => i.id),
        );
        if (settled) onSettled.current?.();
        setRead({
          projectId: props.projectId,
          items: response.items,
          at: new Date(),
        });
        setError(undefined);
      },
      e => {
        if (live) setError(e);
      },
    );
    return () => {
      live = false;
    };
  }, [api, props.projectId, props.refreshKey, tick]);

  const anyMoving = (items ?? []).some(i => !FINAL.has(i.gitopsStatus));
  useEffect(() => {
    if (!anyMoving) return undefined;
    const timer = setTimeout(load, HISTORY_REFRESH_MS);
    return () => clearTimeout(timer);
  }, [anyMoving, items, load]);

  if (error !== undefined && !items) {
    return (
      <ErrorPanel
        title="The change history cannot be loaded"
        error={error}
        onRetry={load}
      />
    );
  }
  if (!items) {
    return (
      <Text as="p" aria-busy="true">
        Loading the change history…
      </Text>
    );
  }
  // A failed read keeps what was read, and says so.
  const stale = error !== undefined && read && (
    <StaleNotice
      what="The change history"
      readAt={read.at}
      error={error}
      onRetry={load}
    />
  );
  if (items.length === 0) {
    return (
      <>
        {stale}
        <EmptyState
          title="No change request yet"
          description="Requests applied via GitOps and exception requests appear here."
        />
      </>
    );
  }
  return (
    <>
      {stale}
      <Box style={{ overflowX: 'auto' }}>
        <TableRoot aria-label="Change history" style={{ tableLayout: 'auto' }}>
          <TableHeader>
            {['Date', 'By', 'APIs', 'Reason', 'Status', 'Links'].map((h, i) => (
              <Column key={h} id={h} isRowHeader={i === 1}>
                {h}
              </Column>
            ))}
          </TableHeader>
          <TableBody>
            {items.map(item => (
              <Row key={item.id} id={item.id}>
                <Cell>
                  <Text style={{ whiteSpace: 'nowrap' }}>
                    {formatUtc(item.createdAt)}
                  </Text>
                </Cell>
                <Cell>
                  <Box style={{ ...WRAPPED, minWidth: '8rem' }}>
                    <Text as="div">{item.actorEmail}</Text>
                    {item.kind === 'EXCEPTION' && (
                      <Text as="div">exception request</Text>
                    )}
                  </Box>
                </Cell>
                <Cell>
                  <Box style={{ ...WRAPPED, minWidth: '9rem' }}>
                    {item.apisToEnable.map(s => (
                      <Text as="div" key={`+${s}`}>
                        +{s}
                      </Text>
                    ))}
                    {item.apisToDisable.map(s => (
                      <Text as="div" key={`-${s}`}>
                        -{s}
                      </Text>
                    ))}
                  </Box>
                </Cell>
                {/* Shown here only: the merge request description does not carry the requester's text. */}
                <Cell>
                  <Box
                    style={{
                      ...WRAPPED,
                      whiteSpace: 'pre-wrap',
                      minWidth: '10rem',
                      maxWidth: '24rem',
                    }}
                  >
                    <Text>{item.justification}</Text>
                  </Box>
                </Cell>
                <Cell>
                  <StatusChip
                    status={COLOUR[item.gitopsStatus] ?? 'grey'}
                    label={statusLabel(item.gitopsStatus)}
                  />
                  {item.kind === 'EXCEPTION' &&
                    item.approvedBy === item.actorEmail && (
                      <Box>
                        <Text>Approved by its requester</Text>
                      </Box>
                    )}
                  {item.kind === 'EXCEPTION' && item.decisionReason && (
                    <Box style={{ ...WRAPPED, maxWidth: '20rem' }}>
                      <Text>Rejected: {item.decisionReason}</Text>
                    </Box>
                  )}
                  {autoMergeText(item) && (
                    <Box style={{ ...WRAPPED, maxWidth: '20rem' }}>
                      <Text>{autoMergeText(item)}</Text>
                    </Box>
                  )}
                </Cell>
                <Cell>
                  <Flex gap="2" style={{ flexWrap: 'wrap' }}>
                    <Link href={item.mrUrl}>MR/PR</Link>
                    <Link href={item.pipelineUrl}>Pipeline</Link>
                    {item.itsmTicketKey && (
                      <Link href={item.itsmTicketUrl}>
                        {item.itsmTicketKey}
                      </Link>
                    )}
                  </Flex>
                </Cell>
              </Row>
            ))}
          </TableBody>
        </TableRoot>
      </Box>
    </>
  );
}
