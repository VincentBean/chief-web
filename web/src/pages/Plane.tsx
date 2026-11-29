import { useCallback, useEffect, useState } from 'react';

import { fetchPlaneIssues, pickUpPlaneIssueAgain, type PlaneIssue, type PlaneIssueList, retryPlaneIssue } from '../api.ts';
import { describeError, redirectIfUnauthorised } from '../data.tsx';
import { Icon } from '../Icon.tsx';
import { Link } from '../router.tsx';
import { since } from '../schedule.ts';
import { useToast } from '../toast.tsx';
import { Badge, EmptyState, Notice, PageHeader, Panel, Skeleton } from '../ui.tsx';

/** How many failed session creations the poller allows; mirrors the server's `MAX_PICKUP_ATTEMPTS`. */
const MAX_PICKUP_ATTEMPTS = 3;

/**
 * The Plane page (Plane B5): every story chief-web has picked up, where its
 * session stands, what Plane has been told, and the two ways out of a dead
 * end: "Retry" for a story whose session could not be created, and "Pick up
 * again" for one whose session is gone.
 */
export function Plane() {
  const toast = useToast();
  const [list, setList] = useState<PlaneIssueList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [acting, setActing] = useState<string | null>(null);

  const load = useCallback((): void => {
    setRefreshing(true);
    fetchPlaneIssues()
      .then((value) => {
        setList(value);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (redirectIfUnauthorised(error)) return;
        setLoadError(describeError(error));
      })
      .finally(() => setRefreshing(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const act = (issue: PlaneIssue, action: (id: string) => Promise<void>, done: string): void => {
    setActing(issue.id);
    action(issue.id)
      .then(() => {
        toast.ok(done);
        load();
      })
      .catch((error: unknown) => toast.error(describeError(error)))
      .finally(() => setActing(null));
  };

  const issues = list?.issues ?? [];

  return (
    <div className="page">
      <PageHeader
        title="Plane"
        subtitle={
          list === null
            ? 'Reading picked-up stories…'
            : `${String(issues.length)} picked-up ${issues.length === 1 ? 'story' : 'stories'} · read ${since(list.generatedAt)}`
        }
        actions={
          <button type="button" className="button" onClick={load} disabled={refreshing}>
            <Icon name="sync" />
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        }
      />

      {loadError !== null && <Notice kind="error">Could not load the Plane stories: {loadError}</Notice>}

      {list !== null && !list.configured && (
        <Notice kind="warn">
          No Plane token or workspace is configured, so nothing is being polled. Set Plane up under{' '}
          <Link className="link" href="/settings#plane">
            Settings → Plane
          </Link>
          .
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
          icon="tasklist"
          title="No stories picked up yet"
          action={
            <Link className="button" href="/settings#plane">
              Plane settings
            </Link>
          }
        >
          Every story moved to the pick-up state in Plane becomes a session here, with a planning draft whose open questions
          you answer on the session page. Nothing is built until you start it.
        </EmptyState>
      )}

      {issues.length > 0 && (
        <Panel title="Picked-up stories" icon="tasklist" meta={<span className="panel__meta muted">{String(issues.length)}</span>}>
          <ul className="rows rows--divided">
            {issues.map((issue) => (
              <IssueRow
                key={issue.id}
                issue={issue}
                busy={acting === issue.id}
                onRetry={() => act(issue, retryPlaneIssue, `${issue.ref} will be tried again on this poll.`)}
                onPickUpAgain={() => act(issue, pickUpPlaneIssueAgain, `${issue.ref} will be picked up again if it is still in the pick-up state.`)}
              />
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}

function IssueRow({
  issue,
  busy,
  onRetry,
  onPickUpAgain,
}: {
  readonly issue: PlaneIssue;
  readonly busy: boolean;
  readonly onRetry: () => void;
  readonly onPickUpAgain: () => void;
}) {
  const gaveUp = issue.sessionName === null && issue.attempts >= MAX_PICKUP_ATTEMPTS;
  const deleted = issue.sessionId === null && issue.sessionName !== null;
  return (
    <li className="row">
      <div className="cell-stack">
        <span className="cell-stack__title">
          {issue.url === null ? (
            <span className="mono">{issue.ref}</span>
          ) : (
            <a className="link link--strong mono" href={issue.url} target="_blank" rel="noreferrer">
              {issue.ref}
            </a>
          )}{' '}
          {issue.title}
        </span>
        <span className="cell-stack__meta">
          {issue.sessionId !== null ? (
            <>
              Session{' '}
              <Link className="link" href={`/sessions/${encodeURIComponent(issue.sessionId)}`}>
                {issue.sessionName ?? 'open'}
              </Link>
              {issue.sessionStatus !== null && <> · {issue.sessionStatus}</>}
            </>
          ) : deleted ? (
            <>Session {issue.sessionName} was deleted</>
          ) : gaveUp ? (
            <>No session: creating one failed {String(issue.attempts)} times</>
          ) : (
            <>Waiting for a session{issue.attempts > 0 ? ` (attempt ${String(issue.attempts + 1)} of ${String(MAX_PICKUP_ATTEMPTS)})` : ''}</>
          )}
          {' · picked up '}
          {since(issue.pickedAt)}
        </span>
        {issue.lastError !== null && <span className="cell-stack__meta field__error">{issue.lastError}</span>}
      </div>
      <div className="row__actions">
        {issue.reviewSynced ? (
          <Badge tone="review">in review</Badge>
        ) : issue.inProgressSynced ? (
          <Badge tone="active">in progress</Badge>
        ) : issue.sessionId !== null ? (
          <Badge tone="wait" title="The move to in progress is retried on every poll">
            not moved yet
          </Badge>
        ) : null}
        {issue.reviewSynced && !issue.reviewCommentPosted && (
          <Badge tone="wait" title="The comment with the pull request and test steps is retried on every poll">
            test steps not posted
          </Badge>
        )}
        {issue.endedCommentPosted && <Badge title="Plane was told why the work stopped">commented</Badge>}
        {issue.sessionName === null && issue.attempts > 0 && (
          <button type="button" className="button button--quiet" onClick={onRetry} disabled={busy}>
            Retry
          </button>
        )}
        {issue.sessionId === null && (
          <button type="button" className="button button--quiet" onClick={onPickUpAgain} disabled={busy}>
            Pick up again
          </button>
        )}
      </div>
    </li>
  );
}
