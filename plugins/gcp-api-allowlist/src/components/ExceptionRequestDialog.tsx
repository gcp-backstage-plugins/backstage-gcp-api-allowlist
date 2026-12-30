import { useState } from 'react';
import { useApi } from '@backstage/core-plugin-api';
import { Button, Flex, Text, TextAreaField } from '@backstage/ui';
import {
  ExceptionSubmitResponse,
  MAX_REASON_LENGTH,
  MergedApiRow,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { Dialog, ErrorPanel, outcomeUnknown } from './shared';

/**
 * Exception request for a `restricted` API (spec §4.2 item 5): the catalog's approval guidance, a mandatory
 * justification, then `POST /exceptions`. The row turns `PENDING_APPROVAL` once the page reloads it.
 */
export function ExceptionRequestDialog(props: {
  projectId: string;
  row: MergedApiRow;
  onRequested: (result: ExceptionSubmitResponse) => void;
  /** The answer never came: what was sent may have been recorded. */
  onLost: () => void;
  onClose: () => void;
}) {
  const api = useApi(gcpApiAllowlistApiRef);
  const [justification, setJustification] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const blank = justification.trim().length === 0;

  async function submit() {
    if (blank) return;
    setBusy(true);
    setError(undefined);
    try {
      props.onRequested(
        await api.requestException(props.projectId, {
          service: props.row.service,
          justification: justification.trim(),
        }),
      );
    } catch (e) {
      if (outcomeUnknown(e)) {
        props.onLost();
        return;
      }
      setError(e);
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={`Request exception: ${props.row.displayName}`}
      onClose={props.onClose}
      actions={
        <>
          <Button variant="secondary" onPress={props.onClose}>
            Cancel
          </Button>
          <Button isDisabled={blank} isPending={busy} onPress={submit}>
            Submit request
          </Button>
        </>
      }
    >
      <Flex direction="column" gap="2">
        <Text as="p">
          <code>{props.row.service}</code> is restricted: an admin approves or
          rejects the request, then a merge request enables it.
        </Text>
        {props.row.approvalGuidance && (
          <Text as="p">
            <strong>What to include:</strong> {props.row.approvalGuidance}
          </Text>
        )}
        <TextAreaField
          label="Justification"
          value={justification}
          maxLength={MAX_REASON_LENGTH}
          isRequired
          onChange={setJustification}
        />
        {error !== undefined && (
          <ErrorPanel title="The request was not recorded" error={error} />
        )}
      </Flex>
    </Dialog>
  );
}
