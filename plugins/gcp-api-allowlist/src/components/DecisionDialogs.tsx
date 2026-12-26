import { useId, useState } from 'react';
import { useApi } from '@backstage/core-plugin-api';
import { Box, Button, Flex, Text, TextAreaField } from '@backstage/ui';
import {
  ChangeRequestView,
  ExceptionDecisionResponse,
  MAX_REASON_LENGTH,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { repositoryCheckText } from './repositoryCheckText';
import { Dialog, ErrorPanel } from './shared';

interface DecisionProps {
  request: ChangeRequestView;
  /** The sentence that says what happened. */
  onDone: (text: string) => void;
  onClose: () => void;
}

function useDecision(props: DecisionProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  async function send(
    call: () => Promise<ExceptionDecisionResponse>,
    words: (answer: ExceptionDecisionResponse) => string,
  ) {
    setBusy(true);
    setError(undefined);
    try {
      props.onDone(words(await call()));
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }
  return { busy, error, send };
}

function About(props: { request: ChangeRequestView }) {
  const { request } = props;
  return (
    <Text as="p">
      <code>{request.apisToEnable.join(', ')}</code> on{' '}
      <code>{request.projectId}</code>, asked by {request.actorEmail}.
    </Text>
  );
}

function outcome({ request, repositoryCheck }: ExceptionDecisionResponse) {
  if (request.shadow) {
    return `Approved as a dry run: nothing was sent.${
      repositoryCheck ? ` ${repositoryCheckText(repositoryCheck)}` : ''
    }`;
  }
  return request.status === 'MR_OPEN'
    ? 'Approved: the merge request is open and waits for its review.'
    : 'Approved: the file already enables this API, no merge request was needed.';
}

/** Approval with an optional last day (spec §4.3); the merge request is then opened. */
export function ApproveDialog(props: DecisionProps) {
  const api = useApi(gcpApiAllowlistApiRef);
  const { busy, error, send } = useDecision(props);
  const [lastDay, setLastDay] = useState('');
  const id = useId();
  return (
    <Dialog
      title="Approve the exception"
      onClose={props.onClose}
      actions={
        <>
          <Button variant="secondary" onPress={props.onClose}>
            Cancel
          </Button>
          <Button
            isPending={busy}
            onPress={() =>
              send(
                () =>
                  api.approveException(props.request.id, {
                    ...(lastDay
                      ? { expiresAt: `${lastDay}T23:59:59.000Z` }
                      : {}),
                  }),
                outcome,
              )
            }
          >
            Approve
          </Button>
        </>
      }
    >
      <Flex direction="column" gap="2">
        <About request={props.request} />
        <Text as="p">A merge request that enables the API is opened.</Text>
        <Box>
          <label htmlFor={id}>
            <Text>Last day of the exception (optional, UTC)</Text>
          </label>
          <Box>
            <input
              id={id}
              type="date"
              value={lastDay}
              min={new Date().toISOString().slice(0, 10)}
              onChange={event => setLastDay(event.target.value)}
              style={{
                font: 'inherit',
                color: 'var(--bui-fg-primary)',
                background: 'var(--bui-bg-neutral-1)',
                border: '1px solid var(--bui-border-2)',
                borderRadius: 'var(--bui-radius-2)',
                padding: 'var(--bui-space-2)',
                colorScheme: 'light dark',
              }}
            />
          </Box>
          <Text as="p" variant="body-small">
            After it, the API shows as drift if it is still enabled: nothing
            disables it by itself.
          </Text>
        </Box>
        {error !== undefined && (
          <ErrorPanel title="The request was not approved" error={error} />
        )}
      </Flex>
    </Dialog>
  );
}

/** Rejection with its reason, which the requester reads. */
export function RejectDialog(props: DecisionProps) {
  const api = useApi(gcpApiAllowlistApiRef);
  const { busy, error, send } = useDecision(props);
  const [reason, setReason] = useState('');
  const blank = reason.trim().length === 0;
  return (
    <Dialog
      title="Reject the exception"
      onClose={props.onClose}
      actions={
        <>
          <Button variant="secondary" onPress={props.onClose}>
            Cancel
          </Button>
          <Button
            isDisabled={blank}
            isPending={busy}
            onPress={() =>
              send(
                () =>
                  api.rejectException(props.request.id, {
                    reason: reason.trim(),
                  }),
                () => 'Rejected: the requester reads your reason.',
              )
            }
          >
            Reject
          </Button>
        </>
      }
    >
      <Flex direction="column" gap="2">
        <About request={props.request} />
        <TextAreaField
          label="Reason"
          description="The requester reads it."
          value={reason}
          maxLength={MAX_REASON_LENGTH}
          isRequired
          onChange={setReason}
        />
        {error !== undefined && (
          <ErrorPanel title="The request was not rejected" error={error} />
        )}
      </Flex>
    </Dialog>
  );
}
