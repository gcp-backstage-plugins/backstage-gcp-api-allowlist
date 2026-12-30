import { useCallback, useEffect, useState } from 'react';
import { useApi } from '@backstage/core-plugin-api';
import {
  Box,
  Button,
  Cell,
  Column,
  Flex,
  Row,
  SearchField,
  Select,
  TableBody,
  TableHeader,
  TableRoot,
  Text,
} from '@backstage/ui';
import type {
  ChangeRequestView,
  ExceptionQueueResponse,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  EmptyState,
  StatusChip,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { statusLabel } from '../statusLabels';
import { formatUtc } from './ChangeHistory';
import { ApproveDialog, RejectDialog } from './DecisionDialogs';
import { ErrorPanel, WRAPPED } from './shared';

const PAGE_SIZE = 20;

type Decision = { kind: 'approve' | 'reject'; request: ChangeRequestView };

/**
 * The exception requests (spec §4.3): the ones waiting, oldest first, with their decisions, or the decided ones. The
 * server pages and filters them.
 */
export function ExceptionQueue(props: { email?: string; dryRun?: boolean }) {
  const api = useApi(gcpApiAllowlistApiRef);
  const [status, setStatus] = useState<'pending' | 'decided'>('pending');
  const [project, setProject] = useState('');
  const [page, setPage] = useState(1);
  const [tick, setTick] = useState(0);
  const [queue, setQueue] = useState<ExceptionQueueResponse>();
  const [error, setError] = useState<unknown>();
  const [decision, setDecision] = useState<Decision>();
  const [done, setDone] = useState<string>();
  const reload = useCallback(() => setTick(t => t + 1), []);

  useEffect(() => {
    let live = true;
    api
      .listExceptions({
        status,
        ...(project.trim() ? { project: project.trim() } : {}),
        page,
      })
      .then(
        response => {
          if (!live) return;
          setQueue(response);
          setError(undefined);
        },
        e => live && setError(e),
      );
    return () => {
      live = false;
    };
  }, [api, status, project, page, tick]);

  const pages = Math.max(1, Math.ceil((queue?.total ?? 0) / PAGE_SIZE));
  const decided = (text: string) => {
    setDecision(undefined);
    setDone(text);
    reload();
  };

  let body;
  if (error !== undefined) {
    body = (
      <ErrorPanel
        title="The exception requests cannot be loaded"
        error={error}
        onRetry={reload}
      />
    );
  } else if (!queue) {
    body = (
      <Text as="p" aria-busy="true">
        Loading the requests…
      </Text>
    );
  } else if (queue.items.length === 0) {
    body = (
      <EmptyState
        title={
          status === 'pending'
            ? 'No exception request is waiting'
            : 'No exception request has been decided'
        }
        description={
          project.trim()
            ? 'No project of the requests matches this filter.'
            : 'Developers ask for a restricted API from the page of their project.'
        }
      />
    );
  } else {
    body = (
      <Box style={{ overflowX: 'auto' }}>
        <TableRoot
          aria-label="Exception requests"
          style={{ tableLayout: 'auto' }}
        >
          <TableHeader>
            {[
              'Project',
              'API',
              'Requester',
              'Justification',
              'Asked on',
              status === 'pending' ? 'Decision' : 'Outcome',
            ].map((h, i) => (
              <Column key={h} id={h} isRowHeader={i === 0}>
                {h}
              </Column>
            ))}
          </TableHeader>
          <TableBody>
            {queue.items.map(item => (
              <Row key={item.id} id={item.id}>
                <Cell>
                  <Box style={{ ...WRAPPED, minWidth: '8rem' }}>
                    <Text as="div">{item.projectId}</Text>
                    {item.environment && (
                      <Text as="div" variant="body-small">
                        {item.environment}
                      </Text>
                    )}
                  </Box>
                </Cell>
                <Cell>
                  <Box style={{ ...WRAPPED, minWidth: '9rem' }}>
                    <Text>{item.apisToEnable.join(', ')}</Text>
                  </Box>
                </Cell>
                <Cell>
                  <Box style={{ ...WRAPPED, minWidth: '8rem' }}>
                    <Text>{item.actorEmail}</Text>
                  </Box>
                </Cell>
                <Cell>
                  <Box
                    style={{
                      ...WRAPPED,
                      whiteSpace: 'pre-wrap',
                      minWidth: '12rem',
                      maxWidth: '24rem',
                    }}
                  >
                    <Text>{item.justification}</Text>
                  </Box>
                </Cell>
                <Cell>
                  <Text style={{ whiteSpace: 'nowrap' }}>
                    {formatUtc(item.createdAt)}
                  </Text>
                </Cell>
                <Cell>
                  <Actions
                    item={item}
                    own={item.actorEmail === props.email}
                    onDecide={kind => setDecision({ kind, request: item })}
                  />
                </Cell>
              </Row>
            ))}
          </TableBody>
        </TableRoot>
      </Box>
    );
  }

  return (
    <>
      <Flex gap="3" align="end" style={{ flexWrap: 'wrap' }}>
        <Select
          label="Requests"
          options={[
            { value: 'pending', label: 'Waiting' },
            { value: 'decided', label: 'Decided' },
          ]}
          value={status}
          onChange={key => {
            setStatus(key === 'decided' ? 'decided' : 'pending');
            setPage(1);
            setQueue(undefined);
          }}
          style={{ flex: '1 1 9rem', maxWidth: '14rem' }}
        />
        <SearchField
          label="Project"
          value={project}
          onChange={value => {
            setProject(value);
            setPage(1);
          }}
          style={{ flex: '1 1 12rem', maxWidth: '18rem' }}
        />
      </Flex>
      {done && (
        <Text as="p" role="status">
          {done}
        </Text>
      )}
      {body}
      {pages > 1 && (
        <Flex gap="3" align="center" style={{ flexWrap: 'wrap' }}>
          <Button
            variant="secondary"
            isDisabled={page <= 1}
            onPress={() => setPage(p => p - 1)}
          >
            Previous page
          </Button>
          <Text>
            Page {page} of {pages} ({queue?.total} requests)
          </Text>
          <Button
            variant="secondary"
            isDisabled={page >= pages}
            onPress={() => setPage(p => p + 1)}
          >
            Next page
          </Button>
        </Flex>
      )}
      {decision?.kind === 'approve' && (
        <ApproveDialog
          dryRun={props.dryRun}
          request={decision.request}
          onDone={decided}
          onClose={() => setDecision(undefined)}
        />
      )}
      {decision?.kind === 'reject' && (
        <RejectDialog
          request={decision.request}
          onDone={decided}
          onClose={() => setDecision(undefined)}
        />
      )}
    </>
  );
}

function Actions(props: {
  item: ChangeRequestView;
  own: boolean;
  onDecide: (kind: 'approve' | 'reject') => void;
}) {
  const { item } = props;
  if (item.status !== 'PENDING_APPROVAL') {
    const rejected = item.status === 'REJECTED' && !item.approvedBy;
    let colour: 'red' | 'green' | 'grey' = rejected ? 'red' : 'green';
    if (item.shadow) colour = 'grey';
    let label = rejected ? 'Rejected' : 'Approved';
    if (item.shadow) label = 'Approved (dry run)';
    return (
      <Box style={{ ...WRAPPED, maxWidth: '18rem' }}>
        <StatusChip status={colour} label={label} />
        {!rejected && !item.shadow && (
          <Text as="div" variant="body-small">
            {statusLabel(item.status)}, by {item.approvedBy}
          </Text>
        )}
        {item.decisionReason && (
          <Text as="div" variant="body-small">
            {item.decisionReason}
          </Text>
        )}
      </Box>
    );
  }
  if (props.own) {
    return (
      <Box style={{ maxWidth: '14rem' }}>
        <Text>Your own request: another administrator decides it.</Text>
      </Box>
    );
  }
  const about = `${item.apisToEnable.join(', ')} on ${item.projectId}`;
  return (
    <Flex gap="2" style={{ flexWrap: 'wrap' }}>
      <Button
        aria-label={`Approve ${about}`}
        onPress={() => props.onDecide('approve')}
      >
        Approve
      </Button>
      <Button
        variant="secondary"
        aria-label={`Reject ${about}`}
        onPress={() => props.onDecide('reject')}
      >
        Reject
      </Button>
    </Flex>
  );
}
