import { Badge, Box, Flex, Text, ToggleButton } from '@backstage/ui';
import type { ProjectListItem } from '@gcp-backstage/backstage-plugin-gcp-api-allowlist-common';
import {
  EmptyState,
  StatusChip,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { ACCENT, WRAPPED } from './shared';

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

function Summary(props: { project: ProjectListItem }) {
  const { summary } = props.project;
  if (summary === undefined || summary.status !== 'ok') {
    return (
      <StatusChip
        status="grey"
        label={summary?.status === 'unreadable' ? 'Not readable' : 'Not loaded'}
      />
    );
  }
  return (
    <>
      <Text>{plural(summary.enabledCount, 'API enabled', 'APIs enabled')}</Text>
      {summary.pendingCount > 0 && (
        <Text>
          {plural(summary.pendingCount, 'open request', 'open requests')}
        </Text>
      )}
      {summary.driftCount > 0 ? (
        <StatusChip status="amber" label={`${summary.driftCount} drift`} />
      ) : (
        <StatusChip status="green" label="No drift" />
      )}
    </>
  );
}

/**
 * The user's projects as gcp-core scopes them (spec §4.2 item 1): environment badge, enabled API count, open
 * requests and a drift warning. Selecting one is reported to the page, which keeps it in the URL.
 */
export function ProjectSelector(props: {
  projects: ProjectListItem[];
  value?: string;
  onSelect: (projectId: string) => void;
}) {
  if (props.projects.length === 0) {
    return (
      <EmptyState
        title="No GCP project"
        description="No project grants you read access through the gcp-core access resolver. Ask the owner of a project to add you (or your group) to it."
      />
    );
  }
  return (
    <nav aria-label="Projects">
      <Box as="ul" m="0" p="0" style={{ listStyle: 'none' }}>
        <Flex gap="2" style={{ flexWrap: 'wrap' }}>
          {props.projects.map(project => {
            const selected = project.projectId === props.value;
            return (
              <li key={project.projectId} style={{ maxWidth: '100%' }}>
                <ToggleButton
                  isSelected={selected}
                  onChange={() => props.onSelect(project.projectId)}
                  style={{
                    height: 'auto',
                    maxWidth: '100%',
                    padding: 'var(--bui-space-3)',
                    whiteSpace: 'normal',
                    textAlign: 'left',
                    fontWeight: 'var(--bui-font-weight-regular)',
                    // The card keeps its colours when selected: its chips are read on the neutral background.
                    background: 'var(--bui-bg-neutral-1)',
                    color: 'var(--bui-fg-primary)',
                    border: `2px solid ${
                      selected ? ACCENT : 'var(--bui-border-2)'
                    }`,
                  }}
                >
                  <Flex
                    direction="column"
                    align="start"
                    gap="1"
                    style={WRAPPED}
                  >
                    <Text weight="bold">{project.displayName}</Text>
                    <Text as="span" variant="body-small">
                      <code>{project.projectId}</code>
                    </Text>
                    <Flex gap="2" align="center" style={{ flexWrap: 'wrap' }}>
                      {project.environment && (
                        <Badge size="small">{project.environment}</Badge>
                      )}
                      {project.accessLevel === 'read' && <Text>read only</Text>}
                      <Summary project={project} />
                    </Flex>
                  </Flex>
                </ToggleButton>
              </li>
            );
          })}
        </Flex>
      </Box>
    </nav>
  );
}
