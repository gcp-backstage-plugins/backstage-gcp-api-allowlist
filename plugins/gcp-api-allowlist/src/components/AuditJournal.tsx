import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApi } from '@backstage/core-plugin-api';
import {
  Box,
  Button,
  Cell,
  Column,
  Flex,
  Link,
  Row,
  SearchField,
  Select,
  TableBody,
  TableHeader,
  TableRoot,
  Text,
} from '@backstage/ui';
import {
  AuditFilter,
  GCP_API_ALLOWLIST_PLUGIN_ID,
  JournalEntry,
  JournalResponse,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import { EmptyState } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { formatUtc } from './ChangeHistory';
import {
  DateEntry,
  DateField,
  ErrorPanel,
  httpsUrl,
  Pager,
  WRAPPED,
} from './shared';

const PAGE_SIZE = 50;
const EVERY = '__all__';

/** An action without the plugin's own prefix, the same on every line. */
const short = (action: string) =>
  action.replace(`${GCP_API_ALLOWLIST_PLUGIN_ID}.`, '');

/** The CSV of the filtered journal, asked for with the filters in the request, then saved. */
function Export(props: { filter: AuditFilter }) {
  const api = useApi(gcpApiAllowlistApiRef);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  async function save() {
    setBusy(true);
    setError(undefined);
    try {
      const href = URL.createObjectURL(await api.exportAudit(props.filter));
      const link = document.createElement('a');
      link.href = href;
      link.download = 'api-allowlist-audit.csv';
      link.click();
      URL.revokeObjectURL(href);
    } catch (e) {
      setError(e);
    }
    setBusy(false);
  }
  return (
    <Box>
      <Button variant="secondary" isPending={busy} onPress={save}>
        Export CSV
      </Button>
      {error !== undefined && (
        <ErrorPanel title="The export failed" error={error} />
      )}
    </Box>
  );
}

/** The append-only journal (spec §4.3): filtered and paged by the server, exported as CSV. */
export function AuditJournal() {
  const api = useApi(gcpApiAllowlistApiRef);
  const [project, setProject] = useState('');
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  const [from, setFrom] = useState<DateEntry>({ state: 'empty' });
  const [to, setTo] = useState<DateEntry>({ state: 'empty' });
  const first = from.state === 'day' ? from.day : '';
  const last = to.state === 'day' ? to.day : '';
  // A date that is not applied is said, and nothing is listed as if it had never been typed.
  const problem = dateProblem(from, to);
  const [page, setPage] = useState(1);
  const [tick, setTick] = useState(0);
  const [journal, setJournal] = useState<JournalResponse>();
  const [error, setError] = useState<unknown>();
  const reload = useCallback(() => setTick(t => t + 1), []);
  const filter = useMemo(
    () =>
      Object.fromEntries(
        Object.entries({
          project: project.trim(),
          actor: actor.trim(),
          action,
          from: first,
          to: last,
        }).filter(([, value]) => value),
      ) as Record<string, string>,
    [project, actor, action, first, last],
  );

  useEffect(() => {
    if (problem) return undefined;
    let live = true;
    api.listAudit({ ...filter, page }).then(
      response => {
        if (!live) return;
        setJournal(response);
        setError(undefined);
      },
      e => live && setError(e),
    );
    return () => {
      live = false;
    };
  }, [api, filter, page, tick, problem]);

  const narrow =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setPage(1);
    };
  const field = { flex: '1 1 12rem', maxWidth: '16rem' };

  let body;
  if (problem) {
    body = (
      <Text as="p" role="alert">
        {problem}
      </Text>
    );
  } else if (error !== undefined) {
    body = (
      <ErrorPanel
        title="The audit log cannot be loaded"
        error={error}
        onRetry={reload}
      />
    );
  } else if (!journal) {
    body = (
      <Text as="p" aria-busy="true">
        Loading the audit log…
      </Text>
    );
  } else if (journal.items.length === 0) {
    body = (
      <EmptyState
        title="No entry"
        description="Nothing matches these filters."
      />
    );
  } else {
    body = <Entries items={journal.items} />;
  }

  return (
    <>
      <Flex gap="3" align="end" style={{ flexWrap: 'wrap' }}>
        <SearchField
          label="Project"
          value={project}
          onChange={narrow(setProject)}
          style={field}
        />
        <SearchField
          label="Person"
          value={actor}
          onChange={narrow(setActor)}
          style={field}
        />
        <Select
          label="Action"
          options={[
            { value: EVERY, label: 'All' },
            ...(journal?.actions ?? []).map(a => ({
              value: a,
              label: short(a),
            })),
          ]}
          value={action || EVERY}
          onChange={key => narrow(setAction)(key === EVERY ? '' : String(key))}
          style={field}
        />
        <DateField label="From (UTC)" onChange={narrow(setFrom)} />
        <DateField label="To (UTC)" onChange={narrow(setTo)} />
        {!problem && <Export filter={filter} />}
      </Flex>
      <Text as="p" variant="body-small">
        Project and person are matched whole.
      </Text>
      {body}
      {!problem && (
        <Pager
          page={page}
          total={journal?.total ?? 0}
          size={PAGE_SIZE}
          things="entries"
          onPage={setPage}
        />
      )}
    </>
  );
}

/** Why the dates cannot be applied; the server refuses what is not a day. */
function dateProblem(from: DateEntry, to: DateEntry) {
  if (from.state === 'incomplete') {
    return 'From: the date is incomplete. Complete it or clear it.';
  }
  if (to.state === 'incomplete') {
    return 'To: the date is incomplete. Complete it or clear it.';
  }
  return from.state === 'day' && to.state === 'day' && from.day > to.day
    ? 'From is after To.'
    : undefined;
}

function Entries(props: { items: JournalEntry[] }) {
  return (
    <Box style={{ overflowX: 'auto' }}>
      <TableRoot aria-label="Audit log" style={{ tableLayout: 'auto' }}>
        <TableHeader>
          {['When', 'Who', 'What', 'Project', 'APIs', 'Details and links'].map(
            (h, i) => (
              <Column key={h} id={h} isRowHeader={i === 0}>
                {h}
              </Column>
            ),
          )}
        </TableHeader>
        <TableBody>
          {props.items.map(entry => (
            <Row key={entry.id} id={String(entry.id)}>
              <Cell>
                <Text style={{ whiteSpace: 'nowrap' }}>
                  {formatUtc(entry.occurredAt)}
                </Text>
              </Cell>
              <Cell>
                <Box style={{ ...WRAPPED, minWidth: '8rem' }}>
                  <Text>{entry.actor}</Text>
                </Box>
              </Cell>
              <Cell>
                <Box style={{ ...WRAPPED, minWidth: '8rem' }}>
                  <Text>{short(entry.action)}</Text>
                </Box>
              </Cell>
              <Cell>
                <Box style={{ ...WRAPPED, minWidth: '8rem' }}>
                  <Text>{entry.project}</Text>
                </Box>
              </Cell>
              <Cell>
                <Box style={{ ...WRAPPED, minWidth: '9rem' }}>
                  {entry.apis?.map(a => (
                    <Text as="div" key={a}>
                      {a}
                    </Text>
                  ))}
                </Box>
              </Cell>
              <Cell>
                <Box
                  style={{ ...WRAPPED, minWidth: '9rem', maxWidth: '20rem' }}
                >
                  {entry.outcome && <Text as="div">{entry.outcome}</Text>}
                  {entry.dryRun && <Text as="div">dry run</Text>}
                  {entry.ownRequest && <Text as="div">own request</Text>}
                  {entry.reason && <Text as="div">{entry.reason}</Text>}
                  <Flex gap="2" style={{ flexWrap: 'wrap' }}>
                    {httpsUrl(entry.mrUrl) && (
                      <Link
                        href={entry.mrUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                      >
                        MR/PR
                      </Link>
                    )}
                    {entry.ticketKey &&
                      (httpsUrl(entry.ticketUrl) ? (
                        <Link
                          href={entry.ticketUrl}
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          {entry.ticketKey}
                        </Link>
                      ) : (
                        <Text>{entry.ticketKey}</Text>
                      ))}
                  </Flex>
                </Box>
              </Cell>
            </Row>
          ))}
        </TableBody>
      </TableRoot>
    </Box>
  );
}
