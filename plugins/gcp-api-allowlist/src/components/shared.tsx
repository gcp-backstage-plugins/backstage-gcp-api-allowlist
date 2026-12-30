import { AllowlistApiError } from '../api/AllowlistClient';
import { formatUtc } from './formatUtc';
import {
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from 'react';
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
  const box = useRef<HTMLDivElement>(null);
  // A Retry that succeeds takes the panel away with the focus on it: it goes to what stands there now.
  useLayoutEffect(() => {
    const node = box.current;
    return () => {
      if (!node?.contains(document.activeElement)) return;
      const content = node.parentElement;
      queueMicrotask(() => {
        const lost =
          !document.activeElement || document.activeElement === document.body;
        if (!content?.isConnected || !lost) return;
        content.tabIndex = -1;
        content.focus();
      });
    };
  }, []);
  return (
    <div ref={box}>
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
    </div>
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

/** What a date field holds: a whole day (`YYYY-MM-DD`), nothing, or a day begun and not finished. */
export type DateEntry =
  | { state: 'empty' | 'incomplete' }
  | { state: 'day'; day: string };

/**
 * A day, typed or picked from a calendar. A day begun and not finished is said as such, never taken for none: the
 * library gives a value for a whole date only, and may keep the last one while a part is erased, so the parts
 * themselves are read.
 */
export function DateField(props: {
  label: string;
  onChange: (entry: DateEntry) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const day = useRef('');
  const last = useRef('empty');
  // Read when a part changes: the observer stays the same, so that no change falls between two of them.
  const changed = useRef(props.onChange);
  changed.current = props.onChange;
  const report = useCallback(() => {
    const parts = [
      ...(box.current?.querySelectorAll('[role="spinbutton"]') ?? []),
    ];
    // The library's own mark: the word it says for an empty part is in the browser's language.
    const empty = parts.filter(part =>
      part.hasAttribute('data-placeholder'),
    ).length;
    let entry: DateEntry = { state: 'incomplete' };
    if (empty === parts.length) entry = { state: 'empty' };
    else if (empty === 0 && day.current) {
      entry = { state: 'day', day: day.current };
    }
    const key = entry.state === 'day' ? entry.day : entry.state;
    if (key === last.current) return;
    last.current = key;
    changed.current(entry);
  }, []);
  useEffect(() => {
    const node = box.current;
    if (!node) return undefined;
    const observer = new MutationObserver(report);
    observer.observe(node, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-placeholder'],
    });
    return () => observer.disconnect();
  }, [report]);
  return (
    <div ref={box}>
      {/* The library's empty segments reach 4.03:1 in the dark theme (axe: 4.5:1 is needed). */}
      <style>{`.${DATE_CLASS} [role='spinbutton'][data-placeholder] { color: var(--bui-fg-primary); }`}</style>
      <DatePicker
        className={DATE_CLASS}
        label={props.label}
        granularity="day"
        onChange={value => {
          day.current = value ? value.toString() : '';
          report();
        }}
      />
    </div>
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

/**
 * Whether what was sent may have been recorded although no answer says so: the connection dropped, or something else
 * than the backend answered (a gateway). A refusal of the backend is not this: it says what happened.
 */
export function outcomeUnknown(error: unknown) {
  return !(error instanceof AllowlistApiError) || error.code === 'UNAVAILABLE';
}

/** What was read before a later read failed: kept on the screen, and said so. */
export function StaleNotice(props: {
  what: string;
  readAt: Date;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <ErrorPanel
      title={`${
        props.what
      } could not be read again: shown as read at ${formatUtc(
        props.readAt.toISOString(),
      )}.`}
      error={props.error}
      onRetry={props.onRetry}
    />
  );
}
