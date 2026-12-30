import { useSearchParams } from 'react-router-dom';
import { Flex, Text, ToggleButton } from '@backstage/ui';
import { AuditJournal } from './AuditJournal';
import { ExceptionQueue } from './ExceptionQueue';

const SECTIONS = [
  { id: 'exceptions', title: 'Exception requests' },
  { id: 'audit', title: 'Audit log' },
];

/** The administrator's view (spec §4.3), shown to holders of `gcp.apiallowlist.admin.manage` only. */
export function AdminView(props: { email?: string; dryRun?: boolean }) {
  const [params, setParams] = useSearchParams();
  const section =
    SECTIONS.find(s => s.id === params.get('section')) ?? SECTIONS[0];
  return (
    <Flex direction="column" gap="3">
      <nav aria-label="Administration">
        <Flex gap="2" style={{ flexWrap: 'wrap' }}>
          {SECTIONS.map(s => (
            <ToggleButton
              key={s.id}
              isSelected={s === section}
              onChange={() => setParams({ view: 'admin', section: s.id })}
            >
              {s.title}
            </ToggleButton>
          ))}
        </Flex>
      </nav>
      <Text as="h2" variant="title-small" weight="bold">
        {section.title}
      </Text>
      {section.id === 'audit' ? (
        <AuditJournal />
      ) : (
        <ExceptionQueue email={props.email} dryRun={props.dryRun} />
      )}
    </Flex>
  );
}
