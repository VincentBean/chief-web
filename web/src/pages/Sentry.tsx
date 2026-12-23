import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';

import {
  approveSentryPlan,
  createSentryFixSession,
  fetchSentryIssues,
  MAX_SENTRY_FIX_BATCH,
  MAX_SENTRY_PLAN_CHARS,
  rejectSentryPlan,
  saveSentryPlan,
  type SentryFixSession,
  type SentryIssue,
  type SentryIssueList,
  type SentryIssueStatus,
  sentryIssueStatusLabel,
  sessionPath,
  unapproveSentryPlan,
} from '../api.ts';
import { type Bulk, BulkBar, TickAll, TickRow, useBulkRun, useSelection } from '../bulk.tsx';
import { ConfirmDialog } from '../ConfirmDialog.tsx';
import { describeError, redirectIfUnauthorised, useAppData } from '../data.tsx';
import { Icon } from '../Icon.tsx';
import { Link } from '../router.tsx';
import { since } from '../schedule.ts';
import { useToast } from '../toast.tsx';
import { Badge, EmptyState, Notice, PageHeader, Panel, Skeleton } from '../ui.tsx';

/**
 * Every Sentry issue chief-web is tracking, how far the pipeline got with it
 * (US-009), and — since nothing is fixed without a decision — the plan
 * proposed for it and the two buttons that settle it (US-008).
 *
 * Five sections rather than one list, because an operator arrives with one of
 * five questions: what is waiting on me, what have I said yes to, what is
 * running, what is done, what has been given up on. The first is the one that
 * costs them time, so it is at the top and carries the whole plan as text: a
 * decision that needs a click to read is a decision that gets postponed.
 *
 * Like the pull request list and unlike the session list, nothing here polls —
 * not even after a decision. The pipeline behind it moves on a fifteen-minute
 * tick, so a three-second poll would ask fifty times for the same answer; the
 * page loads once, refreshes on demand, revalidates when the tab comes back
 * into view, and patches in the one row the server just answered with.
 *
 * The sidebar's Sentry badge counts the plans waiting on a decision, and it is
 * read from the shared stats rather than from this list. So every decision and
 * every manual refresh here also re-reads the stats, or the badge would claim
 * work is waiting until its next poll.
 */

const REVALIDATE_AFTER_MS = 120_000;

/** The five groups the page renders, and which pipeline states feed each. */
const SECTIONS: readonly {
  readonly key: string;
  readonly title: string;
  readonly icon: 'tasklist' | 'check' | 'sync' | 'check-circle' | 'x-circle';
  readonly statuses: readonly SentryIssueStatus[];
  readonly empty: string;
}[] = [
  {
    key: 'planned',
    title: 'Needs your decision',
    icon: 'tasklist',
    statuses: ['planned'],
    empty: 'No plan is waiting on you. One lands here as soon as an issue is triaged as fixable.',
  },
  {
    key: 'approved',
    title: 'Approved',
    icon: 'check',
    statuses: ['approved'],
    empty: 'Nothing is approved and waiting. An approved plan sits here until its session is started.',
  },
  {
    key: 'working',
    title: 'Working',
    icon: 'sync',
    statuses: ['pending', 'working'],
    empty: 'Nothing is in flight. New unresolved issues appear here on the next poll.',
  },
  {
    key: 'fixed',
    title: 'Fixed',
    icon: 'check-circle',
    statuses: ['fixed'],
    empty: 'No issue has been fixed yet. One lands here when its pull request is merged.',
  },
  {
    key: 'cannot_fix',
    title: 'Cannot fix',
    icon: 'x-circle',
    statuses: ['cannot_fix'],
    empty: 'Nothing has been given up on, and no plan has been rejected.',
  },
];

/** Newest activity first, the order Sentry itself lists issues in. */
function byLastSeen(a: SentryIssue, b: SentryIssue): number {
  return b.lastSeen.localeCompare(a.lastSeen);
}

export function Sentry() {
  const toast = useToast();
  const { refresh: refreshStats } = useAppData();
  const [list, setList] = useState<SentryIssueList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const loadedAt = useRef(0);

  const load = useCallback((options: { refresh?: boolean } = {}): void => {
    if (options.refresh === true) {
      setRefreshing(true);
      void refreshStats();
    }
    fetchSentryIssues()
      .then((value) => {
        setList(value);
        setLoadError(null);
        loadedAt.current = Date.now();
      })
      .catch((error: unknown) => {
        if (redirectIfUnauthorised(error)) return;
        setLoadError(describeError(error));
      })
      .finally(() => setRefreshing(false));
  }, [refreshStats]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - loadedAt.current < REVALIDATE_AFTER_MS) return;
      load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  /**
   * A decided issue comes back from the server whole, so the row moves to its
   * new section without a reload — the page still asks Sentry for nothing.
   */
  const replace = useCallback((issue: SentryIssue): void => {
    setList((current) =>
      current === null
        ? current
        : { ...current, issues: current.issues.map((row) => (row.id === issue.id ? issue : row)) },
    );
  }, []);

  const issues = list?.issues ?? [];

  const changed = (issue: SentryIssue, message: string): void => {
    replace(issue);
    toast.ok(message);
    void refreshStats();
  };

  /** A bulk run decided its last issue; the message is null when nothing in it succeeded. */
  const runEnded = (message: string | null): void => {
    if (message !== null) toast.ok(message);
    void refreshStats();
  };

  return (
    <div className="page">
      <PageHeader
        title="Sentry"
        subtitle={
          list === null
            ? 'Reading tracked issues…'
            : `${String(issues.length)} tracked ${issues.length === 1 ? 'issue' : 'issues'} · read ${since(list.generatedAt)}`
        }
        actions={
          <button type="button" className="button" onClick={() => load({ refresh: true })} disabled={refreshing}>
            <Icon name="sync" />
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        }
      />

      {loadError !== null && <Notice kind="error">Could not load Sentry issues: {loadError}</Notice>}

      {list !== null && !list.tokenConfigured && (
        <Notice kind="warn">
          No Sentry auth token is configured, so nothing is being polled. Add one under{' '}
          <Link className="link" href="/settings#sentry">
            Settings → Sentry
          </Link>
          , then link a repository to a Sentry project.
        </Notice>
      )}

      {list === null && loadError === null && (
        <div className="panel">
          <div className="panel__body">
            <Skeleton lines={4} />
          </div>
        </div>
      )}

      {list !== null && issues.length === 0 && (
        <EmptyState
          icon="alert"
          title="No issues tracked yet"
          action={
            <Link className="button" href="/repositories">
              Link a repository
            </Link>
          }
        >
          Unresolved issues on the Sentry projects linked to your repositories appear here, each one triaged into a proposed fix
          plan for you to approve, or an explanation of why it cannot be fixed from the code.
        </EmptyState>
      )}

      {list !== null &&
        issues.length > 0 &&
        SECTIONS.map((section) => {
          const rows = issues.filter((issue) => section.statuses.includes(issue.status)).sort(byLastSeen);
          if (section.key === 'approved') {
            return (
              <ApprovedSection
                key={section.key}
                section={section}
                rows={rows}
                onChanged={changed}
                onDecided={replace}
                onRunEnd={runEnded}
                onStarted={(sessions, count) => {
                  if (sessions.length > 0) {
                    toast.ok(
                      sessions.length === 1
                        ? `${sessions[0]?.name ?? 'A session'} is fixing ${countIssues(count)}.`
                        : `${String(sessions.length)} sessions are fixing ${countIssues(count)}.`,
                    );
                  }
                  // The 201 carries the session, not the issues, so the list is
                  // read again: every issue of the batch is `working` now. After a
                  // refusal too: the last allowed attempt moves its issues on.
                  load({ refresh: true });
                }}
              />
            );
          }
          if (section.key === 'planned') {
            return (
              <PlannedSection
                key={section.key}
                section={section}
                rows={rows}
                onChanged={changed}
                onDecided={replace}
                onRunEnd={runEnded}
              />
            );
          }
          return (
            <Panel
              key={section.key}
              title={section.title}
              icon={section.icon}
              meta={<span className="panel__meta muted">{String(rows.length)}</span>}
            >
              {rows.length === 0 && <p className="muted">{section.empty}</p>}
              {rows.length > 0 && (
                <ul className="rows rows--divided">
                  {rows.map((issue) => (
                    <IssueRow key={issue.id} issue={issue} showState={section.key === 'working'} />
                  ))}
                </ul>
              )}
            </Panel>
          );
        })}
    </div>
  );
}

/**
 * Which rows of a section have their plan open in the editor.
 *
 * It is the section's state rather than the row's, because such a row may not
 * be ticked: a bulk decision would go over, or lose, what is being typed. An id
 * whose row left the section is forgotten, as the draft went with the row.
 */
interface EditingRows {
  has(id: string): boolean;
  set(id: string, on: boolean): void;
}

function useEditingRows(rows: readonly SentryIssue[]): EditingRows {
  const [ids, setIds] = useState<readonly string[]>([]);
  const open = ids.filter((id) => rows.some((row) => row.id === id));
  // Adjusting state while rendering, as `useSelection` does.
  if (open.length !== ids.length) setIds(open);

  return {
    has: (id) => open.includes(id),
    set: (id, on) =>
      setIds((current) => {
        const others = current.filter((other) => other !== id);
        return on ? [...others, id] : others;
      }),
  };
}

/** Whether there is a plan to approve as it is stored. */
function hasPlan(issue: SentryIssue): boolean {
  return issue.plan !== null && issue.plan.trim() !== '';
}

function countIssues(count: number): string {
  return `${String(count)} ${count === 1 ? 'issue' : 'issues'}`;
}

/** One decision for every ticked issue. */
interface Decision {
  /** What the bar says is happening: "Approving". */
  readonly label: string;
  readonly issues: readonly SentryIssue[];
  /** The toast afterwards, given how many issues it worked for: "3 issues". */
  readonly done: (count: string) => string;
  readonly request: (issue: SentryIssue) => Promise<SentryIssue>;
}

/** Sends a decision once per issue, moving each row as the server answers. */
function decideAll(
  bulk: Bulk,
  { label, issues, done, request }: Decision,
  onDecided: (issue: SentryIssue) => void,
  onRunEnd: (message: string | null) => void,
): void {
  void bulk
    .run({
      label,
      items: issues,
      idsOf: (issue) => [issue.id],
      nameOf: (issue) => issue.shortId,
      action: async (issue) => onDecided(await request(issue)),
    })
    .then(({ succeeded, stopped }) => {
      if (stopped) return;
      onRunEnd(succeeded.length === 0 ? null : done(countIssues(succeeded.length)));
    });
}

/**
 * The plans waiting on a decision, one by one or several at once (US-003).
 *
 * A bulk decision is the row's own request once per ticked issue. Every answer
 * moves its row straight away, but the toast and the sidebar's count wait for
 * the end of the run.
 */
function PlannedSection({
  section,
  rows,
  onChanged,
  onDecided,
  onRunEnd,
}: {
  readonly section: (typeof SECTIONS)[number];
  readonly rows: readonly SentryIssue[];
  readonly onChanged: (issue: SentryIssue, message: string) => void;
  /** One issue of a bulk run was decided. */
  readonly onDecided: (issue: SentryIssue) => void;
  /** A bulk run is over; the message is null when nothing in it succeeded. */
  readonly onRunEnd: (message: string | null) => void;
}) {
  const editing = useEditingRows(rows);
  const selection = useSelection(rows.filter((row) => !editing.has(row.id)).map((row) => row.id));
  const bulk = useBulkRun(selection);
  const [rejecting, setRejecting] = useState(false);

  const ticked = rows.filter((row) => selection.has(row.id));
  // A ticked issue without a plan can still be rejected.
  const approvable = ticked.filter(hasPlan);

  const decide = (decision: Decision): void => decideAll(bulk, decision, onDecided, onRunEnd);

  return (
    <Panel
      title={section.title}
      icon={section.icon}
      meta={<span className="panel__meta muted">{String(rows.length)}</span>}
    >
      {rows.length === 0 && <p className="muted">{section.empty}</p>}
      {rows.length > 0 && (
        <>
          <TickAll selection={selection} label="Select all" disabled={bulk.running} />
          <ul className="rows rows--divided">
            {rows.map((issue) => (
              <PlanRow
                key={issue.id}
                issue={issue}
                editing={editing.has(issue.id)}
                onEditing={(on) => editing.set(issue.id, on)}
                // The run may be about to decide any of them.
                locked={bulk.running}
                onChanged={onChanged}
                select={
                  <TickRow
                    selection={selection}
                    id={issue.id}
                    label={`Select ${issue.shortId}`}
                    disabled={bulk.running || editing.has(issue.id)}
                  />
                }
              />
            ))}
          </ul>
        </>
      )}

      <BulkBar selection={selection} bulk={bulk}>
        <button
          type="button"
          className="button button--danger"
          onClick={() => setRejecting(true)}
          disabled={ticked.length === 0}
        >
          <Icon name="x" />
          Reject ({String(ticked.length)})
        </button>
        <button
          type="button"
          className="button button--primary"
          onClick={() =>
            decide({
              label: 'Approving',
              issues: approvable,
              done: (count) => `Approved ${count}.`,
              request: (issue) => approveSentryPlan(issue.id),
            })
          }
          disabled={approvable.length === 0}
        >
          <Icon name="check" />
          Approve ({String(approvable.length)})
        </button>
      </BulkBar>

      <RejectDialog
        open={rejecting}
        issues={ticked}
        onConfirm={(reason) => {
          // Closed first: the bar behind it shows the progress.
          setRejecting(false);
          decide({
            label: 'Rejecting',
            issues: ticked,
            done: (count) => `Rejected ${count}.`,
            request: (issue) => rejectSentryPlan(issue.id, reason),
          });
        }}
        onCancel={() => setRejecting(false)}
      />
    </Panel>
  );
}

/**
 * Confirms rejecting one plan or several, with one optional reason that every
 * issue gets.
 */
function RejectDialog({
  open,
  issues,
  busy = false,
  onConfirm,
  onCancel,
}: {
  readonly open: boolean;
  readonly issues: readonly SentryIssue[];
  readonly busy?: boolean;
  /** The reason is undefined when none was given. */
  readonly onConfirm: (reason: string | undefined) => void;
  readonly onCancel: () => void;
}) {
  const reasonId = useId();
  const [reason, setReason] = useState('');
  const [wasOpen, setWasOpen] = useState(open);
  // Every opening starts with an empty reason.
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setReason('');
  }

  const text = reason.trim();
  const tooLong = text.length > MAX_SENTRY_PLAN_CHARS;
  const several = issues.length > 1;
  const names = issues.map((issue) => issue.shortId).join(', ');

  return (
    <ConfirmDialog
      open={open}
      title={several ? `Reject the plans for ${countIssues(issues.length)}?` : `Reject the plan for ${names}?`}
      confirmLabel={several ? `Reject ${String(issues.length)} plans` : 'Reject plan'}
      busyLabel="Rejecting…"
      busy={busy}
      confirmDisabled={issues.length === 0 || tooLong}
      danger
      onConfirm={() => onConfirm(text === '' ? undefined : text)}
      onCancel={onCancel}
    >
      {several ? (
        <>
          <p>
            The issues move to <strong>Cannot fix</strong>, and chief-web also resolves them in Sentry so the poller does not
            bring them back and propose the same plans again.
          </p>
          <p className="row__meta mono">{names}</p>
        </>
      ) : (
        <p>
          The issue moves to <strong>Cannot fix</strong>, and chief-web also resolves it in Sentry so the poller does not bring it
          back and propose the same plan again.
        </p>
      )}
      <div className="field">
        <label className="field__label" htmlFor={reasonId}>
          Reason (optional)
        </label>
        <textarea
          id={reasonId}
          className="field__input field__textarea"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={4}
          placeholder="The stack trace is in a vendored file we do not own."
        />
        <p className="field__hint">
          {tooLong
            ? `A reason can be at most ${MAX_SENTRY_PLAN_CHARS.toLocaleString()} characters.`
            : several
              ? 'Kept as the explanation of every one of these issues when given.'
              : 'Kept as the issue’s explanation when given.'}
        </p>
      </div>
    </ConfirmDialog>
  );
}

/**
 * The approved issues, and what can be done with several of them at once:
 * turn them into fix sessions (US-009), send them back for review, or reject
 * them (US-004).
 *
 * One session is one branch and one pull request, so it covers one repository
 * and at most {@link MAX_SENTRY_FIX_BATCH} issues. The server enforces that;
 * here any rows can be ticked together and {@link batchesByRepository} splits
 * them, one request per session. A session that cannot be created does not stop
 * the ones after it, and its issues stay ticked.
 *
 * **Create fix session for all** skips the ticking: it sends every approved
 * issue, split the same way, and stops at the first failure.
 */
function ApprovedSection({
  section,
  rows,
  onChanged,
  onDecided,
  onRunEnd,
  onStarted,
}: {
  readonly section: (typeof SECTIONS)[number];
  readonly rows: readonly SentryIssue[];
  readonly onChanged: (issue: SentryIssue, message: string) => void;
  /** One issue of a bulk run was decided. */
  readonly onDecided: (issue: SentryIssue) => void;
  /** A bulk decision is over; the message is null when nothing in it succeeded. */
  readonly onRunEnd: (message: string | null) => void;
  /** Creating sessions is over; `sessions` is empty when none could be created. */
  readonly onStarted: (sessions: readonly SentryFixSession[], count: number) => void;
}) {
  const editing = useEditingRows(rows);
  const selection = useSelection(rows.filter((row) => !editing.has(row.id)).map((row) => row.id));
  const bulk = useBulkRun(selection);
  const [dialog, setDialog] = useState<'selected' | 'all' | 'reject' | null>(null);
  // Only for "for all"; a run over the ticked issues is `bulk.running`.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const locked = busy || bulk.running;
  const ticked = rows.filter((row) => selection.has(row.id));
  const tickedBatches = batchesByRepository(ticked);
  const allBatches = batchesByRepository(rows);

  const decide = (decision: Decision): void => {
    setError(null);
    decideAll(bulk, decision, onDecided, onRunEnd);
  };

  /** Creates one session per batch of the ticked issues. */
  const fixTicked = (): void => {
    // Closed first: the bar behind it shows the progress.
    setDialog(null);
    setError(null);
    const created: SentryFixSession[] = [];
    void bulk
      .run({
        label: 'Creating fix session',
        items: tickedBatches,
        idsOf: (ids) => ids,
        nameOf: (ids) => {
          const { repositoryName, shortIds } = describeBatch(ids, ticked);
          return `${repositoryName} (${shortIds})`;
        },
        action: async (ids) => {
          created.push(await createSentryFixSession(ids));
        },
      })
      .then(({ succeeded, stopped }) => {
        if (stopped) return;
        onStarted(created, succeeded.flat().length);
      });
  };

  /**
   * Creates one session per batch of all approved issues, in order. A failure
   * stops the run: the sessions already created stand, their issues are
   * `working`, and the rest stay approved for the next press.
   */
  const fixAll = (): void => {
    if (allBatches.length === 0) return;
    setBusy(true);
    setError(null);
    void (async () => {
      const created: SentryFixSession[] = [];
      let count = 0;
      try {
        for (const ids of allBatches) {
          created.push(await createSentryFixSession(ids));
          count += ids.length;
        }
        selection.clear();
      } catch (cause: unknown) {
        if (redirectIfUnauthorised(cause)) return;
        setError(
          created.length === 0
            ? describeError(cause)
            : `${describeError(cause)} (${String(created.length)} of ${String(allBatches.length)} sessions were created before this)`,
        );
      } finally {
        // The dialog closes so an error is not hidden behind it.
        setDialog(null);
        setBusy(false);
        if (created.length > 0) onStarted(created, count);
      }
    })();
  };

  return (
    <Panel
      title={section.title}
      icon={section.icon}
      meta={<span className="panel__meta muted">{String(rows.length)}</span>}
      actions={
        <button type="button" className="button" onClick={() => setDialog('all')} disabled={locked || rows.length === 0}>
          <Icon name="play" />
          Create fix session for all
        </button>
      }
    >
      {error !== null && (
        <p className="row__meta text-danger" role="alert">
          Could not create the fix session: {error}
        </p>
      )}
      {rows.length === 0 && <p className="muted">{section.empty}</p>}
      {rows.length > 0 && (
        <>
          <TickAll selection={selection} label="Select all" disabled={locked} />
          <ul className="rows rows--divided">
            {rows.map((issue) => (
              <PlanRow
                key={issue.id}
                issue={issue}
                editing={editing.has(issue.id)}
                onEditing={(on) => editing.set(issue.id, on)}
                // The session is built from the plans as they stand when it is
                // created, so nothing on a row may change while that happens.
                locked={locked}
                onChanged={onChanged}
                select={
                  <TickRow
                    selection={selection}
                    id={issue.id}
                    label={`Select ${issue.shortId}`}
                    disabled={locked || editing.has(issue.id)}
                  />
                }
              />
            ))}
          </ul>
        </>
      )}

      <BulkBar selection={selection} bulk={bulk}>
        <button
          type="button"
          className="button button--danger"
          onClick={() => setDialog('reject')}
          disabled={busy || ticked.length === 0}
        >
          <Icon name="x" />
          Reject ({String(ticked.length)})
        </button>
        <button
          type="button"
          className="button"
          onClick={() =>
            decide({
              label: 'Moving back',
              issues: ticked,
              done: (count) => `Moved ${count} back to Needs your decision.`,
              request: (issue) => unapproveSentryPlan(issue.id),
            })
          }
          disabled={busy || ticked.length === 0}
        >
          <Icon name="arrow-left" />
          Back to review ({String(ticked.length)})
        </button>
        <button
          type="button"
          className="button button--primary"
          onClick={() => setDialog('selected')}
          disabled={busy || ticked.length === 0}
        >
          <Icon name="play" />
          Create fix session ({String(ticked.length)})
        </button>
      </BulkBar>

      <RejectDialog
        open={dialog === 'reject'}
        issues={ticked}
        onConfirm={(reason) => {
          setDialog(null);
          decide({
            label: 'Rejecting',
            issues: ticked,
            done: (count) => `Rejected ${count}.`,
            request: (issue) => rejectSentryPlan(issue.id, reason),
          });
        }}
        onCancel={() => setDialog(null)}
      />

      <FixSessionDialog
        open={dialog === 'selected'}
        subject={countIssues(ticked.length)}
        rows={ticked}
        batches={tickedBatches}
        onConfirm={fixTicked}
        onCancel={() => setDialog(null)}
      />

      <FixSessionDialog
        open={dialog === 'all'}
        subject={`all ${String(rows.length)} approved ${rows.length === 1 ? 'issue' : 'issues'}`}
        rows={rows}
        batches={allBatches}
        busy={busy}
        onConfirm={fixAll}
        onCancel={() => setDialog(null)}
      />
    </Panel>
  );
}

/** Confirms creating fix sessions, listing which issues each of them gets. */
function FixSessionDialog({
  open,
  subject,
  rows,
  batches,
  busy = false,
  onConfirm,
  onCancel,
}: {
  readonly open: boolean;
  /** What is fixed, for the title: "3 issues". */
  readonly subject: string;
  readonly rows: readonly SentryIssue[];
  /** The ids of `rows`, one list per session. */
  readonly batches: readonly (readonly string[])[];
  readonly busy?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const single = batches.length === 1;
  return (
    <ConfirmDialog
      open={open}
      title={single ? `Create one session fixing ${subject}?` : `Create ${String(batches.length)} sessions fixing ${subject}?`}
      confirmLabel={single ? 'Create fix session' : `Create ${String(batches.length)} fix sessions`}
      busyLabel="Creating…"
      busy={busy}
      confirmDisabled={batches.length === 0}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <p>
        {single
          ? 'One agent session fixes all of them on one branch and opens one pull request.'
          : `A session covers one repository and at most ${String(MAX_SENTRY_FIX_BATCH)} issues, so they are split into one session per batch below, each with its own pull request.`}{' '}
        Each issue moves to <strong>Working</strong> and links to its session.
      </p>
      {batches.map((ids) => {
        const { repositoryName, shortIds } = describeBatch(ids, rows);
        return (
          <p key={ids[0]} className="row__meta">
            {repositoryName}: <span className="mono">{shortIds}</span>
          </p>
        );
      })}
    </ConfirmDialog>
  );
}

/** The repository and the issues of one batch, as the operator knows them. */
function describeBatch(
  ids: readonly string[],
  rows: readonly SentryIssue[],
): { readonly repositoryName: string; readonly shortIds: string } {
  const issues = rows.filter((row) => ids.includes(row.id));
  return {
    repositoryName: issues[0]?.repositoryName ?? '',
    shortIds: issues.map((issue) => issue.shortId).join(', '),
  };
}

/**
 * Approved issues as the batches the server accepts: grouped by
 * repository, in the order the rows are listed, and cut into chunks of at most
 * {@link MAX_SENTRY_FIX_BATCH}.
 */
function batchesByRepository(rows: readonly SentryIssue[]): string[][] {
  const byRepository = new Map<string, string[]>();
  for (const row of rows) {
    const ids = byRepository.get(row.repositoryId) ?? [];
    ids.push(row.id);
    byRepository.set(row.repositoryId, ids);
  }
  const batches: string[][] = [];
  for (const ids of byRepository.values()) {
    for (let start = 0; start < ids.length; start += MAX_SENTRY_FIX_BATCH) {
      batches.push(ids.slice(start, start + MAX_SENTRY_FIX_BATCH));
    }
  }
  return batches;
}

/**
 * A plan that no session has been built from yet — proposed or approved — and
 * everything that can still be done to it (US-008): edit it, approve it, send
 * an approved one back for review, or reject it.
 *
 * The state is the row's own, except for whether it is being edited, which its
 * section needs to know. Two rows being edited at once is normal — a plan is
 * read, half-rewritten, left alone while the next one is read — and a failure
 * belongs beside the button that caused it rather than at the top of
 * the page. Nothing is optimistic: the row only moves when the server has said
 * it moved, so a refused decision leaves the plan, the edit and the buttons
 * exactly as they were.
 */
function PlanRow({
  issue,
  editing,
  onEditing,
  select,
  locked = false,
  onChanged,
}: {
  readonly issue: SentryIssue;
  /** Whether the plan is open in the editor. */
  readonly editing: boolean;
  readonly onEditing: (on: boolean) => void;
  /** The row's checkbox. */
  readonly select?: ReactNode;
  /** Every button off, while the ticked rows are being acted on. */
  readonly locked?: boolean;
  readonly onChanged: (issue: SentryIssue, message: string) => void;
}) {
  const approved = issue.status === 'approved';
  const [draft, setDraft] = useState(issue.plan ?? '');
  const [rejecting, setRejecting] = useState(false);
  const [busy, setBusy] = useState<'approve' | 'save' | 'unapprove' | 'reject' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const edited = draft.trim();
  // What Approve or Save would send: an untouched plan is left alone, so the
  // cap is a check on the edit rather than on the plan. A plan the classifier
  // itself wrote up to the cap is still approvable as it stands.
  const submission = editing && edited !== (issue.plan ?? '') ? edited : undefined;
  const tooLong = submission !== undefined && submission.length > MAX_SENTRY_PLAN_CHARS;
  const emptyEdit = editing && edited === '';
  const disabled = locked || busy !== null;

  const settle = (work: Promise<SentryIssue>, kind: NonNullable<typeof busy>, message: string): void => {
    setBusy(kind);
    setError(null);
    work
      .then((updated) => {
        setRejecting(false);
        onEditing(false);
        onChanged(updated, message);
      })
      .catch((cause: unknown) => {
        if (redirectIfUnauthorised(cause)) return;
        // The row keeps its plan, its edit and its buttons; only the reason
        // dialog closes, so the error is not hidden behind it.
        setRejecting(false);
        setError(describeError(cause));
      })
      .finally(() => setBusy(null));
  };

  const approve = (): void => {
    if (emptyEdit || tooLong) return;
    // An untouched plan is approved as it stands; sending it back unchanged
    // would only risk a normalisation the operator never asked for.
    settle(approveSentryPlan(issue.id, submission), 'approve', `Approved the plan for ${issue.shortId}.`);
  };

  const save = (): void => {
    if (emptyEdit || tooLong) return;
    if (submission === undefined) {
      onEditing(false);
      return;
    }
    settle(saveSentryPlan(issue.id, submission), 'save', `Saved the plan for ${issue.shortId}.`);
  };

  const unapprove = (): void => {
    settle(unapproveSentryPlan(issue.id), 'unapprove', `Moved ${issue.shortId} back to Needs your decision.`);
  };

  const reject = (reason: string | undefined): void => {
    settle(rejectSentryPlan(issue.id, reason), 'reject', `Rejected the plan for ${issue.shortId}.`);
  };

  return (
    <IssueRow issue={issue} showState={false} select={select}>
      {editing ? (
        <div className="field">
          <textarea
            className="field__input field__textarea"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={10}
            spellCheck={false}
            aria-label={`Fix plan for ${issue.shortId}`}
          />
          <p className="field__hint">
            {tooLong
              ? `A plan can be at most ${MAX_SENTRY_PLAN_CHARS.toLocaleString()} characters; this one is ${edited.length.toLocaleString()}.`
              : emptyEdit
                ? 'A plan cannot be empty. Reject the issue instead of emptying its plan.'
                : approved
                  ? 'Saving replaces the approved plan; the fix session is given exactly what you leave here.'
                  : 'Approving sends this text, and the fix session is given exactly what you leave here.'}
          </p>
        </div>
      ) : issue.plan === null ? (
        <p className="row__meta">No plan was stored with this proposal.</p>
      ) : (
        <pre className="output output--wrap">{issue.plan}</pre>
      )}

      {error !== null && (
        <p className="row__meta text-danger" role="alert">
          {error}
        </p>
      )}

      <div className="row__actions">
        <button
          type="button"
          className="button button--quiet"
          onClick={() => {
            setDraft(issue.plan ?? '');
            onEditing(!editing);
          }}
          disabled={disabled}
        >
          <Icon name="pencil" />
          {editing ? 'Discard edit' : 'Edit plan'}
        </button>
        {approved && !editing && (
          <button type="button" className="button button--quiet" onClick={unapprove} disabled={disabled}>
            <Icon name="arrow-left" />
            {busy === 'unapprove' ? 'Moving back…' : 'Back to review'}
          </button>
        )}
        <button
          type="button"
          className="button button--danger"
          onClick={() => setRejecting(true)}
          disabled={disabled}
        >
          <Icon name="x" />
          Reject
        </button>
        {approved ? (
          editing && (
            <button
              type="button"
              className="button button--primary"
              onClick={save}
              disabled={disabled || emptyEdit || tooLong}
            >
              <Icon name="check" />
              {busy === 'save' ? 'Saving…' : 'Save plan'}
            </button>
          )
        ) : (
          <button
            type="button"
            className="button button--primary"
            onClick={approve}
            disabled={disabled || emptyEdit || tooLong}
          >
            <Icon name="check" />
            {busy === 'approve' ? 'Approving…' : 'Approve'}
          </button>
        )}
      </div>

      <RejectDialog
        open={rejecting}
        issues={[issue]}
        busy={busy === 'reject'}
        onConfirm={reject}
        onCancel={() => setRejecting(false)}
      />
    </IssueRow>
  );
}

function IssueRow({
  issue,
  showState,
  select,
  children,
}: {
  readonly issue: SentryIssue;
  readonly showState: boolean;
  /** A checkbox, on the sections where rows are picked in batches (US-009). */
  readonly select?: ReactNode;
  /** The plan, the decision buttons and their errors, under the meta line. */
  readonly children?: ReactNode;
}) {
  return (
    <li className="row row--stacked">
      <div className="row__line">
        {select}
        <Icon name="alert" className={issue.status === 'fixed' ? 'text-done' : 'text-muted'} />
        <div className="row__main">
          <span className="row__title">
            <a className="link link--strong" href={issue.permalink} target="_blank" rel="noreferrer">
              {issue.title}
              <Icon name="link-external" />
            </a>
            {/* Only the Working section needs the internal state spelled out:
                in the other sections the heading already says it. */}
            {showState && (
              <Badge tone={issue.status === 'working' ? 'active' : 'wait'} pulse={issue.status === 'working'}>
                {sentryIssueStatusLabel(issue.status)}
              </Badge>
            )}
            {issue.status === 'fixed' && issue.resolvedInSentry && <Badge tone="done">resolved in Sentry</Badge>}
            {issue.level !== null && <Badge>{issue.level}</Badge>}
          </span>
          <span className="row__meta">
            <span className="mono">{issue.shortId}</span>
            {` · ${issue.repositoryName}`}
            {issue.culprit !== null && (
              <>
                {' · '}
                <span className="mono">{issue.culprit}</span>
              </>
            )}
            {` · ${String(issue.eventCount)} ${issue.eventCount === 1 ? 'event' : 'events'}`}
            {` · last seen ${since(issue.lastSeen)}`}
            {` · first seen ${since(issue.firstSeen)}`}
            {issue.sessionId !== null && (
              <>
                {' · '}
                <Link className="link" href={sessionPath(issue.sessionId)}>
                  {issue.sessionName ?? 'session'}
                </Link>
              </>
            )}
          </span>
          {/* Why it was given up on — or why its plan was rejected — is the
              whole point of the section, so it is read without a click. */}
          {issue.explanation !== null && issue.status === 'cannot_fix' && (
            <p className="row__meta">{issue.explanation}</p>
          )}
        </div>
      </div>
      {children}
    </li>
  );
}
