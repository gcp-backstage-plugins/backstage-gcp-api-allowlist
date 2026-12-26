import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApi } from '@backstage/core-plugin-api';
import {
  Box,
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
  GCP_API_ALLOWLIST_PLUGIN_ID,
  JournalEntry,
  JournalResponse,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  CsvExportButton,
  EmptyState,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { gcpApiAllowlistApiRef } from '../api/AllowlistClient';
import { formatUtc } from './ChangeHistory';
import { DateField, ErrorPanel, httpsUrl, Pager, WRAPPED } from './shared';

const PAGE_SIZE = 50;
const EVERY = '__all__';

/** An action without the plugin's own prefix, the same on every line. */
const short = (action: string) =>
  action.replace(`${GCP_API_ALLOWLIST_PLUGIN_ID}.`, '');

/** The CSV of the filtered journal; its address needs discovery, asked once per filter. */
function Export(props: { filter: Record<string, string> }) {
  const api = useApi(gcpApiAllowlistApiRef);
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let live = true;
    api.auditCsvUrl(props.filter).then(
      address => live && setUrl(address),
      () => live && setUrl(undefined),
    );
    return () => {
      live = false;
    };
  }, [api, props.filter]);
  return url ? (
    <CsvExportButton url={url} filename="api-allowlist-audit.csv" />
  ) : null;
}

/** The append-only journal (spec §4.3): filtered and paged by the server, exported as CSV. */
export function AuditJournal() {
  const api = useApi(gcpApiAllowlistApiRef);
  const [project, setProject] = useState('');
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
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
          from,
          to,
        }).filter(([, value]) => value),
      ) as Record<string, string>,
    [project, actor, action, from, to],
  );

  useEffect(() => {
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
  }, [api, filter, page, tick]);

  const narrow = (set: (value: string) => void) => (value: string) => {
    set(value);
    setPage(1);
  };
  const field = { flex: '1 1 12rem', maxWidth: '16rem' };

  let body;
  if (error !== undefined) {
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
        <DateField label="From (UTC)" value={from} onChange={narrow(setFrom)} />
        <DateField label="To (UTC)" value={to} onChange={narrow(setTo)} />
        <Export filter={filter} />
      </Flex>
      <Text as="p" variant="body-small">
        Project and person are matched whole.
      </Text>
      {body}
      <Pager
        page={page}
        total={journal?.total ?? 0}
        size={PAGE_SIZE}
        things="entries"
        onPage={setPage}
      />
    </>
  );
}

function Entries(props: { items: JournalEntry[] }) {
  return (
    <Box style={{ overflowX: 'auto' }}>
      <TableRoot aria-label="Audit log" style={{ tableLayout: 'auto' }}>
        <TableHeader>
          {['When', 'Who', 'What', 'Project', 'APIs', 'Details', 'Links'].map(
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
                  {entry.reason && <Text as="div">{entry.reason}</Text>}
                </Box>
              </Cell>
              <Cell>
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
              </Cell>
            </Row>
          ))}
        </TableBody>
      </TableRoot>
    </Box>
  );
}
