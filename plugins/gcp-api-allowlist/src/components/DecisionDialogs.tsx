import { useState } from 'react';
import { useApi } from '@backstage/core-plugin-api';
import {
  Box,
  Button,
  Checkbox,
  Flex,
  Link,
  Radio,
  RadioGroup,
  Text,
  TextAreaField,
} from '@backstage/ui';
import {
  ChangeRequestView,
  ExceptionDecisionResponse,
  MAX_REASON_LENGTH,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { repositoryCheckText } from './repositoryCheckText';
import {
  DateEntry,
  DateField,
  Dialog,
  ErrorPanel,
  httpsUrl,
  outcomeUnknown,
  WRAPPED,
} from './shared';

interface DecisionProps {
  request: ChangeRequestView;
  /** Decided by whoever asked: said before it is confirmed. */
  own?: boolean;
  /** Shadow mode or sample data: nothing leaves the plugin. */
  dryRun?: boolean;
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
      if (outcomeUnknown(e)) {
        // The dialog closes and the queue is read again.
        props.onDone(
          'The answer was lost: it is not known whether the decision was recorded. The queue is read again: check the request before deciding again.',
        );
        return;
      }
      setError(e);
      setBusy(false);
    }
  }
  return { busy, error, send };
}

function About(props: { request: ChangeRequestView; own?: boolean }) {
  const { request } = props;
  return (
    <Box style={WRAPPED}>
      <Text as="p">
        <code>{request.apisToEnable.join(', ')}</code> on{' '}
        <code>{request.projectId}</code>, asked by {request.actorEmail}.
      </Text>
      <Text as="p" style={{ whiteSpace: 'pre-wrap' }}>
        Justification: {request.justification}
      </Text>
      {props.own && (
        <Text as="p" weight="bold">
          This is your own request: the audit log records it as such.
        </Text>
      )}
    </Box>
  );
}

function outcome({ request, repositoryCheck }: ExceptionDecisionResponse) {
  if (request.shadow) {
    return `Approved as a dry run: nothing was sent.${
      repositoryCheck ? ` ${repositoryCheckText(repositoryCheck)}` : ''
    }`;
  }
  if (request.status === 'MR_OPEN') {
    return 'Approved: the merge request is open and waits for its review.';
  }
  return request.status === 'APPLIED'
    ? 'Approved: the project already has this API, no merge request was needed.'
    : 'Approved: the file already lists this API, no merge request was needed; the project does not show it yet.';
}

/** Why the approval cannot be sent yet; "no expiry" is chosen, never read from a date that is not there. */
function whyNotYet(expiry: 'none' | 'day' | undefined, entry: DateEntry) {
  if (!expiry) return 'Choose whether the exception expires.';
  if (expiry === 'none') return undefined;
  if (entry.state === 'empty') return 'Give the last day.';
  if (entry.state !== 'day') return 'The last day is incomplete.';
  return entry.day < new Date().toISOString().slice(0, 10)
    ? 'The last day is in the past.'
    : undefined;
}

/** Approval with a last day or none (spec §4.3); the merge request is then opened. */
export function ApproveDialog(props: DecisionProps) {
  const api = useApi(gcpApiAllowlistApiRef);
  const { busy, error, send } = useDecision(props);
  const [expiry, setExpiry] = useState<'none' | 'day'>();
  const [entry, setEntry] = useState<DateEntry>({ state: 'empty' });
  const missing = whyNotYet(expiry, entry);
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
            isDisabled={missing !== undefined}
            onPress={() =>
              send(
                () =>
                  api.approveException(props.request.id, {
                    expiresAt:
                      expiry === 'day' && entry.state === 'day'
                        ? `${entry.day}T23:59:59.000Z`
                        : null,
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
        <About request={props.request} own={props.own} />
        <Text as="p">
          {props.dryRun
            ? 'Shadow mode or sample data: the approval is recorded as a dry run. No merge request, ticket or message leaves, no exception becomes active, and the requester has to ask again once writes are on.'
            : 'A merge request that enables the API is opened; it is not merged by itself.'}
        </Text>
        <Box>
          <RadioGroup
            label="Expiry (required)"
            value={expiry ?? null}
            onChange={value => {
              setExpiry(value === 'day' ? 'day' : 'none');
              setEntry({ state: 'empty' });
            }}
          >
            <Radio value="none">No expiry</Radio>
            <Radio value="day">Ends after a day</Radio>
          </RadioGroup>
          {expiry === 'day' && (
            <DateField
              label="Last day of the exception (UTC)"
              onChange={setEntry}
            />
          )}
          {missing && (
            <Text as="p" role="status">
              {missing}
            </Text>
          )}
          <Text as="p" variant="body-small">
            The expiry disables nothing by itself: after it, the API shows as
            drift if it is still enabled.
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
  const [checked, setChecked] = useState(false);
  const blank = reason.trim().length === 0;
  const { mrUrl, mrId, branch } = props.request;
  // An earlier approval failed half way, and its merge request cannot be looked up, or read.
  const [unreadable, setUnreadable] = useState(false);
  const unfound = unreadable || (!mrId && Boolean(branch));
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
            isDisabled={blank || (unfound && !checked)}
            isPending={busy}
            onPress={() =>
              send(
                () =>
                  api
                    .rejectException(props.request.id, {
                      reason: reason.trim(),
                      ...(unfound ? { mergeRequestClosed: true } : {}),
                    })
                    .catch(e => {
                      if (e?.details?.reason === 'merge-request-unreadable') {
                        setUnreadable(true);
                      }
                      throw e;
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
        <About request={props.request} own={props.own} />
        {mrId && (
          <Box style={WRAPPED}>
            <Text as="p">
              An earlier approval opened a merge request. Close it first: the
              rejection is refused while it is open, or once it is merged.
            </Text>
            {httpsUrl(mrUrl) ? (
              <Link href={mrUrl} target="_blank" rel="noreferrer noopener">
                Open the merge request
              </Link>
            ) : (
              <Text as="p">Branch {branch}</Text>
            )}
          </Box>
        )}
        {unfound && branch && (
          <Box style={WRAPPED}>
            <Text as="p">
              An earlier approval may have opened a merge request from the
              branch <code>{branch}</code>,{' '}
              {unreadable ? 'which cannot be read.' : 'whose address was lost.'}
            </Text>
            <Checkbox isSelected={checked} onChange={setChecked}>
              I have checked that no merge request of this branch is open or
              merged
            </Checkbox>
          </Box>
        )}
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
