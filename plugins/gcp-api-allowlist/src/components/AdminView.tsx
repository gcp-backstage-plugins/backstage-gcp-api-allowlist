import { Box, Flex, Text } from '@backstage/ui';
import { ExceptionQueue } from './ExceptionQueue';

/** The administrator's view (spec §4.3), shown to holders of `gcp.apiallowlist.admin.manage` only. */
export function AdminView(props: { email?: string; dryRun?: boolean }) {
  return (
    <Flex direction="column" gap="3">
      <Box>
        <Text as="h2" variant="title-small" weight="bold">
          Exception requests
        </Text>
      </Box>
      <ExceptionQueue email={props.email} dryRun={props.dryRun} />
    </Flex>
  );
}
