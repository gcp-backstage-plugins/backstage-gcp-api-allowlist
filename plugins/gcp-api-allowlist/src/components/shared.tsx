import type { ReactNode } from 'react';
import {
  Alert,
  Button,
  DatePicker,
  Dialog as BuiDialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  Flex,
  Text,
} from '@backstage/ui';
import {
  cssVar,
  gcpSuiteTokens,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';

/** Accent of this plugin (SUITE §8), overridable through `--gcp-suite-accent-gcp-api-allowlist`; never a text colour. */
export const ACCENT = cssVar(
  'accent-gcp-api-allowlist',
  gcpSuiteTokens.accents['gcp-api-allowlist'],
);

/** A message of one long word (a project id, a service name) wraps instead of widening the page. */
export const WRAPPED = { overflowWrap: 'anywhere' } as const;

/** A link is shown only when it is an absolute HTTPS URL (SUITE §5): never `javascript:` or a relative path. */
export function httpsUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The message to show for a failed call: the backend's message (already sanitised) or the error's, followed by the
 * reason the backend gives in `details.message`, when it gives one.
 */
export function errorText(error: unknown): string {
  if (!(error instanceof Error) || !error.message) return 'unexpected error';
  const why = (error as { details?: { message?: unknown } | null }).details
    ?.message;
  return typeof why === 'string' && why
    ? `${error.message}: ${why}`
    : error.message;
}

export function ErrorPanel(props: {
  title: string;
  error?: unknown;
  onRetry?: () => void;
}) {
  return (
    <Alert
      role="alert"
      status="danger"
      icon
      my="2"
      style={WRAPPED}
      title={props.title}
      description={
        props.error !== undefined ? errorText(props.error) : undefined
      }
      customActions={
        props.onRetry && (
          <Button variant="secondary" onPress={props.onRetry}>
            Retry
          </Button>
        )
      }
    />
  );
}

/**
 * A modal dialog named by its title. Escape and the close button close it, a click outside does not; the library
 * keeps the focus in it, hides the page behind it from assistive technologies and gives the focus back to the control
 * that opened it.
 */
export function Dialog(props: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  actions: ReactNode;
}) {
  return (
    <BuiDialog
      isOpen
      isDismissable={false}
      onOpenChange={open => {
        if (!open) props.onClose();
      }}
      width={640}
    >
      <DialogHeader>{props.title}</DialogHeader>
      <DialogBody style={WRAPPED}>{props.children}</DialogBody>
      <DialogFooter>{props.actions}</DialogFooter>
    </BuiDialog>
  );
}

const DATE_CLASS = 'gcp-api-allowlist-date';

/** A day, typed or picked from a calendar, as `YYYY-MM-DD`; empty while incomplete. */
export function DateField(props: {
  label: string;
  onChange: (day: string) => void;
}) {
  return (
    <>
      {/* The library's empty segments reach 4.03:1 in the dark theme (axe: 4.5:1 is needed). */}
      <style>{`.${DATE_CLASS} [role='spinbutton'][aria-valuetext='Empty'] { color: var(--bui-fg-primary); }`}</style>
      <DatePicker
        className={DATE_CLASS}
        label={props.label}
        granularity="day"
        onChange={value => props.onChange(value ? value.toString() : '')}
      />
    </>
  );
}

/** The pages of a table the server pages; nothing for a single page. */
export function Pager(props: {
  page: number;
  total: number;
  size: number;
  things: string;
  onPage: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(props.total / props.size));
  if (pages <= 1) return null;
  return (
    <Flex gap="3" align="center" style={{ flexWrap: 'wrap' }}>
      <Button
        variant="secondary"
        isDisabled={props.page <= 1}
        onPress={() => props.onPage(props.page - 1)}
      >
        Previous page
      </Button>
      <Text>
        Page {props.page} of {pages} ({props.total} {props.things})
      </Text>
      <Button
        variant="secondary"
        isDisabled={props.page >= pages}
        onPress={() => props.onPage(props.page + 1)}
      >
        Next page
      </Button>
    </Flex>
  );
}
