import { useEffect, useMemo, useState } from 'react';
import { useApi } from '@backstage/core-plugin-api';
import { Box, Button, Flex, Text, TextAreaField } from '@backstage/ui';
import {
  BatchRefusalReason,
  ChangeSubmitResponse,
  diffToggleBatch,
  MAX_REASON_LENGTH,
  MergedApiRow,
  RepositoryCheck,
  DryRunReason,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { repositoryCheckText } from './repositoryCheckText';
import { dryRunText } from './dryRunText';
import { Dialog, ErrorPanel, outcomeUnknown } from './shared';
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
  dryRunReason?: DryRunReason;
  /** Auto-merge is on: the server is asked what to announce. Off: nothing is said or sent about it. */
  autoMerge?: boolean;
  onApplied: (result: ChangeSubmitResponse) => void;
  /** The answer never came: what was sent may have been recorded. */
  onLost: () => void;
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
  // The server's answer on the state of now, asked again after a sending that failed. `null`: nothing to say.
  const [announced, setAnnounced] = useState<boolean | null>();
  const [check, setCheck] = useState<RepositoryCheck>();
  const [attempt, setAttempt] = useState(0);
  const asked = Boolean(props.autoMerge && diff.ok);
  const { projectId } = props;
  useEffect(() => {
    if (!asked) return undefined;
    let live = true;
    setAnnounced(undefined);
    setCheck(undefined);
    api.previewChanges(projectId, { toggles }).then(
      preview => {
        if (!live) return;
        setAnnounced(preview.autoMerge?.mayMerge ?? null);
        setCheck(preview.repositoryCheck);
      },
      // Not known: a review is announced, and the change is sent as one that waits for it.
      () => live && setAnnounced(false),
    );
    return () => {
      live = false;
    };
  }, [api, asked, projectId, toggles, attempt]);
  const checking = asked && announced === undefined;
  const refused = Boolean(check?.checked && check.refusal);

  async function apply() {
    setBusy(true);
    setError(undefined);
    try {
      const trimmed = reason.trim();
      const result = await api.submitChanges(props.projectId, {
        toggles,
        ...(trimmed ? { reason: trimmed } : {}),
        // Only what was announced may be asked.
        ...(asked && typeof announced === 'boolean'
          ? { autoMerge: announced }
          : {}),
      });
      props.onApplied(result);
    } catch (e) {
      if (outcomeUnknown(e)) {
        props.onLost();
        return;
      }
      setError(e);
      setBusy(false);
      setAttempt(n => n + 1);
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
          <Button
            isDisabled={!diff.ok || checking}
            isPending={busy}
            onPress={apply}
          >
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
            {dryRunText(props.dryRunReason)} The merge request is not opened,
            the audit log records the diff.
          </Text>
        )}
        {checking && (
          <Text as="p" aria-busy="true">
            Checking whether this change may merge by itself…
          </Text>
        )}
        {/* A change that would be refused neither merges nor waits for a review. */}
        {asked && typeof announced === 'boolean' && !refused && (
          <Text as="p">
            {announced
              ? "This change may merge by itself once the Git provider's own rules are met, possibly without anybody reviewing it."
              : 'This change does not merge by itself: it waits for a review.'}
          </Text>
        )}
        {asked && check && <Text as="p">{repositoryCheckText(check)}</Text>}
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
