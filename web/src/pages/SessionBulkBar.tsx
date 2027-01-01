import { type ReactNode, useState } from 'react';

import {
  ApiError,
  type Build,
  deleteSession,
  leaveQueue,
  markSessionReady,
  retrySession,
  type Session,
  startBuild,
} from '../api.ts';
import { type Bulk, BulkBar, type Selection } from '../bulk.tsx';
import { ConfirmDialog } from '../ConfirmDialog.tsx';
import { useAppData } from '../data.tsx';
import { Icon } from '../Icon.tsx';
import { startsIn } from '../schedule.ts';
import { useToast } from '../toast.tsx';

/** What a start came to; every one of them is a success. */
type StartOutcome = 'started' | 'queued' | 'scheduled';

function isStartable(session: Session): boolean {
  return (
    (session.status === 'pending' && session.cloned) ||
    (session.status === 'ready' && session.queuePosition === null)
  );
}

function isScheduled(session: Session): boolean {
  return session.scheduledStartAt !== null && Date.parse(session.scheduledStartAt) > Date.now();
}

/**
 * Runs a build start. During a usage-limit hold the server refuses it with a
 * 429, but has put the session on the queue by then: that is a queued session,
 * not a failure.
 */
async function queuedDuringHold(start: () => Promise<StartOutcome>): Promise<StartOutcome> {
  try {
    return await start();
  } catch (cause: unknown) {
    if (cause instanceof ApiError && cause.code === 'usage_limit_hold') return 'queued';
    throw cause;
  }
}

function outcomeOf(build: Build | null): StartOutcome {
  return build?.queued === true ? 'queued' : 'started';
}

/** "Mark ready" and "Start build" in one, as `startAgentSession` does it on the server. */
async function startSession(session: Session): Promise<StartOutcome> {
  let current = session;
  if (session.status === 'pending') {
    const ready = await markSessionReady(session.id);
    if (!ready.ok) {
      const first = ready.prd.errors[0];
      if (first === undefined) throw new Error(`${ready.prd.path} does not parse.`);
      // Line 0 is about the file as a whole, e.g. that it does not exist.
      throw new Error(first.line > 0 ? `${ready.prd.path}, line ${String(first.line)}: ${first.message}` : first.message);
    }
    // A schedule that had already passed was honoured by marking it ready.
    if (ready.started) return ready.session.queuePosition === null ? 'started' : 'queued';
    current = ready.session;
  }
  if (isScheduled(current)) return 'scheduled';
  return queuedDuringHold(async () => outcomeOf(await startBuild(session.id)));
}

async function retry(session: Session): Promise<StartOutcome> {
  return queuedDuringHold(async () => {
    const result = await retrySession(session.id);
    if (!result.ok) throw new Error(result.message);
    return outcomeOf(result.build);
  });
}

function count(sessions: number): string {
  return `${String(sessions)} ${sessions === 1 ? 'session' : 'sessions'}`;
}

/** "Started 2 sessions, queued 1 session." — the outcomes that happened, in a fixed order. */
function summarise(outcomes: readonly StartOutcome[], startedWord: string): string {
  const parts = (
    [
      ['started', startedWord],
      ['queued', 'queued'],
      ['scheduled', 'left to their schedule:'],
    ] as const
  ).flatMap(([outcome, word]) => {
    const times = outcomes.filter((candidate) => candidate === outcome).length;
    return times === 0 ? [] : [`${word} ${count(times)}`];
  });
  const text = parts.join(', ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/**
 * What can be done with the ticked sessions (US-002). Every action has its own
 * rule for which of them it applies to, and does only those.
 */
export function SessionBulkBar({
  sessions,
  selection,
  bulk,
  disabled,
}: {
  /** The ticked sessions. */
  readonly sessions: readonly Session[];
  readonly selection: Selection;
  readonly bulk: Bulk;
  /** An action of a single row is still going. */
  readonly disabled: boolean;
}) {
  const { refresh } = useAppData();
  const toast = useToast();
  /**
   * The confirmation on screen and the sessions it was opened for. The list is
   * polled underneath it, so what it names is read again on every render, but
   * never grows past what the operator pressed the button for.
   */
  const [asking, setAsking] = useState<{ action: 'start' | 'delete'; ids: readonly string[] } | null>(null);

  const startable = sessions.filter(isStartable);
  const failed = sessions.filter((session) => session.status === 'failed');
  const queued = sessions.filter((session) => session.queuePosition !== null);

  const asked = (action: 'start' | 'delete', from: readonly Session[]): readonly Session[] =>
    asking?.action === action ? from.filter((session) => asking.ids.includes(session.id)) : [];
  const starting = asked('start', startable);
  const deleting = asked('delete', sessions);
  const ask = (action: 'start' | 'delete', items: readonly Session[]): void =>
    setAsking({ action, ids: items.map((session) => session.id) });

  /** One run, then one refresh and one toast. `summary` is asked only when something succeeded. */
  const run = async (
    label: string,
    items: readonly Session[],
    action: (session: Session) => Promise<unknown>,
    summary: (succeeded: number) => string,
  ): Promise<void> => {
    setAsking(null);
    const result = await bulk.run({
      label,
      items,
      idsOf: (session) => [session.id],
      nameOf: (session) => session.name,
      action,
    });
    if (result.stopped) return;
    await refresh();
    const done = result.succeeded.length;
    const failures = result.failed.length;
    if (failures === 0) toast.ok(summary(done));
    else if (done === 0) toast.error(`${label}: ${count(failures)} failed.`);
    else toast.warn(`${summary(done)} ${count(failures)} failed.`);
  };

  const onStart = (): void => {
    const outcomes: StartOutcome[] = [];
    void run(
      'Starting',
      starting,
      async (session) => outcomes.push(await startSession(session)),
      () => summarise(outcomes, 'started'),
    );
  };

  const onRetry = (): void => {
    const outcomes: StartOutcome[] = [];
    void run(
      'Retrying',
      failed,
      async (session) => outcomes.push(await retry(session)),
      () => summarise(outcomes, 'retried'),
    );
  };

  const onLeaveQueue = (): void =>
    void run(
      'Leaving the queue',
      queued,
      (session) => leaveQueue(session.id),
      (done) => `${count(done)} left the build queue.`,
    );

  const onDelete = (): void =>
    void run(
      'Deleting',
      deleting,
      (session) => deleteSession(session.id),
      (done) => `Deleted ${count(done)}. Nothing on the remote changed.`,
    );

  return (
    <>
      <BulkBar selection={selection} bulk={bulk}>
        <button
          type="button"
          className="button"
          onClick={() => ask('start', startable)}
          disabled={disabled || startable.length === 0}
        >
          <Icon name="play" />
          Start ({startable.length})
        </button>
        <button type="button" className="button" onClick={onRetry} disabled={disabled || failed.length === 0}>
          <Icon name="sync" />
          Retry ({failed.length})
        </button>
        <button type="button" className="button" onClick={onLeaveQueue} disabled={disabled || queued.length === 0}>
          Leave queue ({queued.length})
        </button>
        <button
          type="button"
          className="button button--danger"
          onClick={() => ask('delete', sessions)}
          disabled={disabled || sessions.length === 0}
        >
          <Icon name="trash" />
          Delete ({sessions.length})
        </button>
      </BulkBar>

      <ConfirmDialog
        open={asking?.action === 'start'}
        title={`Start ${count(starting.length)}?`}
        confirmLabel={`Start ${count(starting.length)}`}
        confirmDisabled={starting.length === 0}
        onConfirm={onStart}
        onCancel={() => setAsking(null)}
      >
        <p>
          A session that is still being planned is marked ready first. What does not fit in a free build
          slot waits in the queue.
        </p>
        <SessionNames
          sessions={starting}
          detail={(session) => isScheduled(session) && ` — ${startsIn(session.scheduledStartAt ?? '')}, not now`}
        />
      </ConfirmDialog>

      <ConfirmDialog
        open={asking?.action === 'delete'}
        title={`Delete ${count(deleting.length)}?`}
        confirmLabel={`Delete ${count(deleting.length)}`}
        confirmDisabled={deleting.length === 0}
        danger
        onConfirm={onDelete}
        onCancel={() => setAsking(null)}
      >
        <BulkDeletionWarning sessions={deleting} />
      </ConfirmDialog>
    </>
  );
}

/** The sessions a confirmation is about; scrolls when there are many. */
function SessionNames({
  sessions,
  detail,
}: {
  readonly sessions: readonly Session[];
  readonly detail: (session: Session) => ReactNode;
}) {
  return (
    <ul className="dialog__names" tabIndex={0} aria-label="Sessions">
      {sessions.map((session) => (
        <li key={session.id}>
          <strong>{session.name}</strong>
          {detail(session)}
        </li>
      ))}
    </ul>
  );
}

/** `DeletionWarning` in `Sessions.tsx`, for several sessions at once. */
function BulkDeletionWarning({ sessions }: { readonly sessions: readonly Session[] }) {
  const namesOf = (status: Session['status']): string =>
    sessions
      .filter((session) => session.status === status)
      .map((session) => session.name)
      .join(', ');
  const building = namesOf('building');
  const waiting = namesOf('waiting');
  const deciding = namesOf('deciding');

  return (
    <>
      <p>
        The container and the workspace of each on this server are removed: the clone, the PRD and
        everything the agent has written that is not committed.
      </p>
      <p>These remote branches, and any pull request on them, are left untouched:</p>
      <SessionNames
        sessions={sessions}
        detail={(session) => (
          <>
            {' '}
            — <code className="mono">{session.featureBranch}</code>
            {session.prUrl !== null && ' and its pull request'}
          </>
        )}
      />
      {building !== '' && (
        <p>
          <strong>Building now: {building}.</strong> The loop is stopped and the agent ended gracefully
          first, which can take a moment.
        </p>
      )}
      {waiting !== '' && (
        <p>
          <strong>Mid-build, waiting on Claude’s usage limit: {waiting}.</strong> Deleting is deleting a
          build in progress: it will not resume when the limit lifts.
        </p>
      )}
      {deciding !== '' && (
        <p>
          <strong>Mid-build, waiting for your decision: {deciding}.</strong> Deleting ends the agent, and
          the question goes with it.
        </p>
      )}
    </>
  );
}
