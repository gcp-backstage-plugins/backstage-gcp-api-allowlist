import { useMemo, useState } from 'react';
import { useApi } from '@backstage/core-plugin-api';
import { Box, Button, Flex, Text, TextAreaField } from '@backstage/ui';
import {
  BatchRefusalReason,
  ChangeSubmitResponse,
  diffToggleBatch,
  MAX_REASON_LENGTH,
  MergedApiRow,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { Dialog, ErrorPanel } from './shared';
import { StagedToggles, warningText } from './Switchboard';

const REFUSAL_TEXT: Record<BatchRefusalReason, string> = {
  'read-only': 'read access only',
  pending: 'a request is already open',
  'environment-not-allowed': 'not allowed in this environment',
  restricted: 'restricted: request an exception',
  forbidden: 'forbidden by the catalog',
  locked: 'locked by the platform baseline',
  uncataloged: 'not in the catalog',
  'unknown-tier': 'unknown tier',
  'unknown-service': 'unknown API',
  conflicting: 'staged both on and off',
};

function NamedList(props: { name: string; items: string[] }) {
  if (props.items.length === 0) return null;
  return (
    <>
      <Text as="h3" variant="title-x-small" weight="bold">
        {props.name}
      </Text>
      <Box as="ul" aria-label={props.name} mt="0" mb="0" pl="4">
        {props.items.map(item => (
          <li key={item}>
            <Text>{item}</Text>
          </li>
        ))}
      </Box>
    </>
  );
}

/**
 * Review before "Apply via GitOps" (spec §4.2 item 3): the exact diff from the batch engine (`+n / -m`), its
 * refusals and warnings, an optional reason, then one `POST /changes`. On failure the dialog stays open with the
 * error, and the staged toggles are kept by the page.
 */
export function BatchReviewDialog(props: {
  projectId: string;
  rows: MergedApiRow[];
  staged: StagedToggles;
  shadowMode: boolean;
  /** Undefined when auto-merge is off: nothing is said. */
  mayAutoMerge?: boolean;
  onApplied: (result: ChangeSubmitResponse) => void;
  onClose: () => void;
}) {
  const api = useApi(gcpApiAllowlistApiRef);
  const toggles = useMemo(
    () =>
      Object.entries(props.staged).map(([service, enable]) => ({
        service,
        enable,
      })),
    [props.staged],
  );
  const diff = useMemo(
    () => diffToggleBatch(props.rows, toggles),
    [props.rows, toggles],
  );
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  async function apply() {
    setBusy(true);
    setError(undefined);
    try {
      const trimmed = reason.trim();
      const result = await api.submitChanges(props.projectId, {
        toggles,
        ...(trimmed ? { reason: trimmed } : {}),
      });
      props.onApplied(result);
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }

  return (
    <Dialog
      title="Review changes"
      onClose={props.onClose}
      actions={
        <>
          <Button variant="secondary" onPress={props.onClose}>
            Cancel
          </Button>
          <Button isDisabled={!diff.ok} isPending={busy} onPress={apply}>
            Apply via GitOps
          </Button>
        </>
      }
    >
      <Flex direction="column" gap="2">
        <Text as="p">
          <strong>{diff.summary}</strong> on <code>{props.projectId}</code>
        </Text>
        {props.shadowMode && (
          <Text as="p">
            Dry run: nothing sent. Shadow mode is on: the merge request is not
            opened, the audit log records the diff.
          </Text>
        )}
        {diff.ok && props.mayAutoMerge !== undefined && (
          <Text as="p">
            {props.mayAutoMerge
              ? "This change may merge by itself once the Git provider's own rules are met, possibly without anybody reviewing it."
              : 'This change does not merge by itself: it waits for a review.'}
          </Text>
        )}
        <NamedList name="To enable" items={diff.apisToEnable} />
        <NamedList name="To disable" items={diff.apisToDisable} />
        <NamedList
          name="Refused"
          items={diff.refusals.map(
            r => `${r.service}: ${REFUSAL_TEXT[r.reason] ?? r.reason}`,
          )}
        />
        <NamedList
          name="Warnings"
          items={diff.warnings.map(
            w => `${w.service}: ${warningText(w).toLowerCase()}`,
          )}
        />
        <NamedList
          name="Already in that state"
          items={diff.noOps.map(n => n.service)}
        />
        <TextAreaField
          label="Reason (optional)"
          value={reason}
          maxLength={MAX_REASON_LENGTH}
          onChange={setReason}
        />
        {error !== undefined && (
          <ErrorPanel title="The change was not applied" error={error} />
        )}
      </Flex>
    </Dialog>
  );
}
