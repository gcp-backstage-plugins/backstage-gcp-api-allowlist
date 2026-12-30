import { useCallback, useEffect, useMemo, useState, ReactNode } from 'react';
import { useApi } from '@backstage/core-plugin-api';
import { useSearchParams } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Flex,
  Link,
  Text,
  ToggleButton,
} from '@backstage/ui';
import {
  ChangeRequestView,
  diffToggleBatch,
  DryRunReason,
  MergedApiRow,
  MeResponse,
  ProjectApisResponse,
  ProjectsResponse,
  RepositoryCheck,
} from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  AllowlistApiError,
  gcpApiAllowlistApiRef,
} from '../api/AllowlistClient';
import { AdminView } from './AdminView';
import { autoMergeText } from './autoMergeText';
import { dryRunText } from './dryRunText';
import { BatchReviewDialog } from './BatchReviewDialog';
import { ChangeHistory } from './ChangeHistory';
import { ExceptionRequestDialog } from './ExceptionRequestDialog';
import { ProjectSelector } from './ProjectSelector';
import { repositoryCheckText } from './repositoryCheckText';
import { ErrorPanel, httpsUrl, StaleNotice, WRAPPED } from './shared';
import { statusLabel } from '../statusLabels';
import { StagedToggles, Switchboard } from './Switchboard';

type DialogState =
  | { kind: 'review' }
  | { kind: 'exception'; row: MergedApiRow }
  | undefined;

interface Sent {
  request: ChangeRequestView;
  /** A dry run: what reading the Git repository said. */
  repositoryCheck?: RepositoryCheck;
  dryRunReason?: DryRunReason;
}

function LastChange(props: Sent) {
  const { request, repositoryCheck } = props;
  const mr = httpsUrl(request.mrUrl);
  let text: string;
  if (request.shadow) {
    text = `${dryRunText(
      props.dryRunReason,
    )} The audit log records the diff that would have been committed.`;
  } else if (request.status === 'MR_OPEN') {
    text = 'Merge request opened';
  } else if (request.status === 'MERGED' && request.autoMerge) {
    text = 'Merge request opened and already merged';
  } else if (request.status === 'PENDING_APPROVAL') {
    text = 'Exception requested: waiting for an admin';
  } else {
    text = `Request status: ${statusLabel(request.status)}`;
  }
  const merge = request.shadow ? undefined : autoMergeText(request);
  return (
    <Box role="status" aria-label="Last change" my="2">
      <Text as="p">
        {text}
        {mr && !request.shadow && (
          <>
            {' '}
            <Link href={mr} target="_blank" rel="noreferrer noopener">
              open it
            </Link>
          </>
        )}
      </Text>
      {merge && <Text as="p">{merge}</Text>}
      {repositoryCheck && (
        <Text as="p">{repositoryCheckText(repositoryCheck)}</Text>
      )}
    </Box>
  );
}

/** What the user may do; nothing of the administration shows until the backend says so. */
function useMe() {
  const api = useApi(gcpApiAllowlistApiRef);
  const [me, setMe] = useState<MeResponse>();
  useEffect(() => {
    let live = true;
    api.getMe().then(
      answer => live && setMe(answer),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api]);
  return me;
}

function useProjects() {
  const api = useApi(gcpApiAllowlistApiRef);
  const [state, setState] = useState<{
    response?: ProjectsResponse;
    error?: unknown;
  }>({});
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    // The error stays until the answer: Retry keeps the focus, and is where it was if it fails again.
    setState(previous => (previous.error === undefined ? {} : previous));
    api.listProjects().then(
      response => live && setState({ response }),
      error => live && setState({ error }),
    );
    return () => {
      live = false;
    };
  }, [api, tick]);
  return { ...state, retry: () => setTick(t => t + 1) };
}

function useProjectApis(projectId: string | undefined) {
  const api = useApi(gcpApiAllowlistApiRef);
  const [state, setState] = useState<{
    projectId?: string;
    response?: ProjectApisResponse;
    readAt?: Date;
    error?: unknown;
  }>({});
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!projectId) return undefined;
    let live = true;
    // A failed read keeps what was read of this project; so does a project that can no longer be read.
    const failed = (
      error: unknown,
      otherwise: ProjectApisResponse | undefined,
    ) =>
      setState(previous =>
        previous.projectId === projectId && previous.response?.status === 'ok'
          ? { ...previous, error }
          : {
              projectId,
              response: otherwise,
              error: otherwise ? undefined : error,
            },
      );
    api.getProjectApis(projectId).then(
      response => {
        if (!live) return;
        if (response.status === 'unreadable') {
          failed(
            new Error(
              `the backend's service account needs ${response.missingPermission}`,
            ),
            response,
          );
        } else setState({ projectId, response, readAt: new Date() });
      },
      error => live && failed(error, undefined),
    );
    return () => {
      live = false;
    };
  }, [api, projectId, tick]);
  const current = state.projectId === projectId ? state : {};
  return {
    ...current,
    reload: useCallback(() => setTick(t => t + 1), []),
  };
}

/**
 * The end-user page (spec §4.2): project selector, categorized switchboard, staged batch, review and "Apply via
 * GitOps", exception requests, change history. The selected project lives in the URL (`?project=`).
 */
export function AllowlistPage() {
  const projects = useProjects();
  const [params, setParams] = useSearchParams();
  const me = useMe();
  const administering = Boolean(me?.admin) && params.get('view') === 'admin';
  const projectId = params.get('project') ?? undefined;
  const apis = useProjectApis(projectId);
  const [staged, setStaged] = useState<StagedToggles>({});
  const [dialog, setDialog] = useState<DialogState>();
  const [lastChange, setLastChange] = useState<Sent>();
  const [historyKey, setHistoryKey] = useState(0);
  // What was sent whose answer never came.
  const [lost, setLost] = useState<'change' | 'request'>();

  // A batch belongs to one project: selecting another drops it.
  useEffect(() => {
    setStaged({});
    setDialog(undefined);
    setLastChange(undefined);
    setLost(undefined);
  }, [projectId]);

  const rows = useMemo(
    () => (apis.response?.status === 'ok' ? apis.response.rows : []),
    [apis.response],
  );
  const toggles = useMemo(
    () =>
      Object.entries(staged).map(([service, enable]) => ({ service, enable })),
    [staged],
  );
  const diff = useMemo(() => diffToggleBatch(rows, toggles), [rows, toggles]);
  const shadowMode = projects.response?.shadowMode ?? false;

  const stage = (service: string, enable: boolean | undefined) =>
    setStaged(current => {
      const next = { ...current };
      if (enable === undefined) delete next[service];
      else next[service] = enable;
      return next;
    });

  const readAgain = () => {
    setDialog(undefined);
    apis.reload();
    setHistoryKey(k => k + 1);
  };
  const afterWrite = (sent: Sent) => {
    setLastChange(sent);
    setLost(undefined);
    readAgain();
  };
  const afterLost = (what: 'change' | 'request') => {
    setLastChange(undefined);
    setLost(what);
    readAgain();
  };

  let body: ReactNode;
  if (administering) {
    body = (
      <AdminView
        email={me?.email}
        dryRun={me?.dryRun}
        sampleData={projects.response?.sampleData}
      />
    );
  } else if (projects.error !== undefined) {
    // An answer that could not be read came from somewhere: the backend was reached.
    const unreachable =
      !(projects.error instanceof AllowlistApiError) ||
      (projects.error.code === 'UNAVAILABLE' &&
        !(projects.error.status && projects.error.status < 300));
    body = (
      <ErrorPanel
        title={
          unreachable
            ? 'The GCP API allowlist backend cannot be reached'
            : 'The projects cannot be loaded'
        }
        error={projects.error}
        onRetry={projects.retry}
      />
    );
  } else if (!projects.response) {
    body = (
      <Text as="p" aria-busy="true">
        Loading your projects…
      </Text>
    );
  } else {
    body = (
      <>
        <ProjectSelector
          projects={projects.response.items}
          value={projectId}
          onSelect={id => setParams({ project: id })}
        />
        {projectId && (
          <ProjectView
            projectId={projectId}
            apis={apis}
            staged={staged}
            diff={diff}
            onStage={stage}
            onReview={() => setDialog({ kind: 'review' })}
            onDiscard={() => setStaged({})}
            onRequestException={row => setDialog({ kind: 'exception', row })}
            lastChange={lastChange}
            historyKey={historyKey}
          />
        )}
      </>
    );
  }

  return (
    <>
      {/* A div, not a main: the Backstage app shell already has the page's main landmark. */}
      <Box p={{ initial: '3', sm: '6' }}>
        <Flex direction="column" gap="4">
          <Text as="h1" variant="title-medium" weight="bold">
            GCP API allowlist
          </Text>
          {me?.admin && (
            <nav aria-label="Views">
              <Flex gap="2" style={{ flexWrap: 'wrap' }}>
                <ToggleButton
                  isSelected={!administering}
                  onChange={() =>
                    setParams(projectId ? { project: projectId } : {})
                  }
                >
                  My projects
                </ToggleButton>
                <ToggleButton
                  isSelected={administering}
                  onChange={() => setParams({ view: 'admin' })}
                >
                  Administration
                </ToggleButton>
              </Flex>
            </nav>
          )}
          {projects.response?.sampleData && (
            <Alert
              status="warning"
              icon
              title="Sample data: the states of the APIs and the drift shown here are invented by a simulator, whatever the project."
            />
          )}
          {shadowMode && (
            <Alert
              status="warning"
              icon
              title={`${dryRunText(
                projects.response?.dryRunReason,
              )} Changes are recorded in the audit log, no merge request is opened.`}
            />
          )}
          {lost && !administering && (
            <Alert
              role="alert"
              status="warning"
              icon
              title={`The answer was lost: it is not known whether your ${lost} was recorded. The project is being read again: look at the change history before sending it again.`}
            />
          )}
          {body}
        </Flex>
      </Box>
      {dialog?.kind === 'review' && projectId && (
        <BatchReviewDialog
          projectId={projectId}
          rows={rows}
          staged={staged}
          shadowMode={shadowMode}
          dryRunReason={projects.response?.dryRunReason}
          autoMerge={
            apis.response?.status === 'ok' &&
            apis.response.autoMerge !== undefined
          }
          onApplied={result => {
            setStaged({});
            afterWrite(result);
          }}
          onLost={() => afterLost('change')}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog?.kind === 'exception' && projectId && (
        <ExceptionRequestDialog
          projectId={projectId}
          row={dialog.row}
          onRequested={result => afterWrite(result)}
          onLost={() => afterLost('request')}
          onClose={() => setDialog(undefined)}
        />
      )}
    </>
  );
}

function ProjectView(props: {
  projectId: string;
  apis: ReturnType<typeof useProjectApis>;
  staged: StagedToggles;
  diff: ReturnType<typeof diffToggleBatch>;
  onStage: (service: string, enable: boolean | undefined) => void;
  onReview: () => void;
  onDiscard: () => void;
  onRequestException: (row: MergedApiRow) => void;
  lastChange?: Sent;
  historyKey: number;
}) {
  const { apis, diff } = props;
  const count = Object.keys(props.staged).length;
  let board: ReactNode;
  if (apis.error !== undefined && !apis.response) {
    board = (
      <ErrorPanel
        title="The APIs of this project cannot be loaded"
        error={apis.error}
        onRetry={apis.reload}
      />
    );
  } else if (!apis.response) {
    board = (
      <Text as="p" aria-busy="true" style={WRAPPED}>
        Loading the APIs of {props.projectId}…
      </Text>
    );
  } else if (apis.response.status === 'unreadable') {
    board = (
      <ErrorPanel
        title={`The enabled APIs of ${props.projectId} cannot be read: the backend's service account needs ${apis.response.missingPermission} on this project (docs/iam-permissions.md).`}
      />
    );
  } else {
    board = (
      <>
        {!apis.response.catalogLoaded && (
          <ErrorPanel title="No API catalog is loaded yet: only the enabled APIs are shown. Ask an admin to sync the catalog." />
        )}
        {!apis.response.canToggle && (
          <Text as="p">
            You have read access to this project: changes need configure access.
          </Text>
        )}
        <Switchboard
          rows={apis.response.rows}
          staged={props.staged}
          warnings={diff.warnings}
          onStage={props.onStage}
          onRequestException={props.onRequestException}
        />
      </>
    );
  }
  return (
    <Flex direction="column" gap="3">
      {props.lastChange && (
        <LastChange
          request={props.lastChange.request}
          repositoryCheck={props.lastChange.repositoryCheck}
        />
      )}
      {count > 0 && (
        <Box
          as="section"
          aria-label="Staged changes"
          p="2"
          style={{
            position: 'sticky',
            top: 0,
            zIndex: 1,
            background: 'var(--bui-bg-app)',
            border: '1px solid var(--bui-border-2)',
            borderRadius: 'var(--bui-radius-3)',
          }}
        >
          <Flex gap="3" align="center" style={{ flexWrap: 'wrap' }}>
            <Text>
              +{diff.apisToEnable.length} to enable, -
              {diff.apisToDisable.length} to disable
            </Text>
            <Button onPress={props.onReview}>Review changes</Button>
            <Button variant="secondary" onPress={props.onDiscard}>
              Discard
            </Button>
          </Flex>
        </Box>
      )}
      <Text as="h2" variant="title-small" weight="bold">
        APIs
      </Text>
      {apis.error !== undefined && apis.response && apis.readAt && (
        <StaleNotice
          what="The APIs of this project"
          readAt={apis.readAt}
          error={apis.error}
          onRetry={apis.reload}
        />
      )}
      {board}
      <Text as="h2" variant="title-small" weight="bold">
        Change history
      </Text>
      <ChangeHistory
        projectId={props.projectId}
        refreshKey={props.historyKey}
        onSettled={apis.reload}
      />
    </Flex>
  );
}
