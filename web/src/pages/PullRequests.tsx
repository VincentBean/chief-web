import { useCallback, useEffect, useRef, useState } from 'react';

import {
  fetchPrReview,
  fetchPrRun,
  fetchStackMerge,
  fetchStacks,
  type MergeMethod,
  type Stack,
  type StackMerge,
  startStackMerge,
  fetchPullRequestFeedback,
  fetchPullRequests,
  type PrReview,
  type PrConflictFix,
  type PrRun,
  prConflictFixPhaseLabel,
  prFailureStageLabel,
  prPhaseLabel,
  prReviewFailureStageLabel,
  prReviewPhaseLabel,
  type PullRequest,
  type PullRequestFeedback,
  type PullRequestList,
  pullRequestKey,
  type RepositoryPullRequests,
  type ReviewThread,
  sessionPath,
  startPrConflictFix,
  startPrReview,
  startPrRun,
  stopPrReview,
  stopPrRun,
} from '../api.ts';
import { type BodyPart, parseCommentBody, splitPath } from '../comment.ts';
import { ConfirmDialog } from '../ConfirmDialog.tsx';
import { describeError, redirectIfUnauthorised } from '../data.tsx';
import { Icon } from '../Icon.tsx';
import { Link } from '../router.tsx';
import { since } from '../schedule.ts';
import { useToast } from '../toast.tsx';
import { hasMergeable, MergeAllCard, MergeAllDialog, MergeMethodField, useRepositoryMerges } from './MergeAll.tsx';
import { Badge, EmptyState, Notice, PageHeader, Panel, Skeleton, StatusBadge } from '../ui.tsx';

/**
 * Every open pull request on the configured repositories, and the review
 * feedback each carries (US-021).
 *
 * Unlike the session list, nothing here polls GitHub. The list is one request
 * per repository against a rate-limited budget, so it is loaded once,
 * refreshed on demand, and revalidated only when the tab becomes visible again
 * after a while. A hidden tab costs nothing.
 */

const REVALIDATE_AFTER_MS = 120_000;
const RUN_POLL_MS = 2000;
const LIST_REVALIDATE_MS = 300_000;

interface FeedbackState {
  readonly loading: boolean;
  readonly value: PullRequestFeedback | null;
  readonly error: string | null;
}

export function PullRequests() {
  const toast = useToast();
  const [list, setList] = useState<PullRequestList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  /** Only one row is open at a time: expanding costs a GitHub call. */
  const [expanded, setExpanded] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Record<string, FeedbackState>>({});
  /** Run state per pull request, seeded from the list and then polled. */
  const [runs, setRuns] = useState<Record<string, PrRun>>({});
  /** Review state per pull request, seeded and polled the same way. */
  const [reviews, setReviews] = useState<Record<string, PrReview>>({});
  const [confirming, setConfirming] = useState<{ group: RepositoryPullRequests; pull: PullRequest; count: number } | null>(null);
  const [starting, setStarting] = useState(false);
  const [confirmingReview, setConfirmingReview] = useState<{ group: RepositoryPullRequests; pull: PullRequest } | null>(null);
  const [startingReview, setStartingReview] = useState(false);
  const [preparing, setPreparing] = useState<string | null>(null);
  const [fixing, setFixing] = useState<ReadonlySet<string>>(new Set());
  /** Sessions built one after another (docs/sessions.md#merging-a-stack); local data, cheap to reload. */
  const [stacks, setStacks] = useState<Stack[]>([]);
  /** Stack merges seen on this page, by id: polled while they run. */
  const [merges, setMerges] = useState<Record<string, StackMerge>>({});
  const [confirmingStack, setConfirmingStack] = useState<Stack | null>(null);
  const [mergeMethod, setMergeMethod] = useState<MergeMethod>('squash');
  const [startingMerge, setStartingMerge] = useState(false);
  const [mergingAll, setMergingAll] = useState<RepositoryPullRequests | null>(null);
  /** Merges whose ending has been announced, so a late poll never says it twice. */
  const announced = useRef(new Set<string>());
  const loadedAt = useRef(0);
  const feedbackRef = useRef(feedback);
  feedbackRef.current = feedback;

  const load = useCallback((options: { refresh?: boolean } = {}): void => {
    if (options.refresh === true) setRefreshing(true);
    fetchPullRequests(options.refresh === true ? { refresh: true } : {})
      .then((value) => {
        setList(value);
        setLoadError(null);
        loadedAt.current = Date.now();
        setRuns((current) => {
          const next = { ...current };
          for (const group of value.repositories) {
            for (const pull of group.pullRequests) {
              if (pull.run !== null) next[pullRequestKey(group.repositoryId, pull.number)] = pull.run;
            }
          }
          return next;
        });
        setReviews((current) => {
          const next = { ...current };
          for (const group of value.repositories) {
            for (const pull of group.pullRequests) {
              if (pull.review !== null) next[pullRequestKey(group.repositoryId, pull.number)] = pull.review;
            }
          }
          return next;
        });
      })
      .catch((error: unknown) => {
        if (redirectIfUnauthorised(error)) return;
        setLoadError(describeError(error));
      })
      .finally(() => setRefreshing(false));
  }, []);

  const loadStacks = useCallback((): void => {
    fetchStacks()
      .then((value) => {
        setStacks(value);
        setMerges((current) => {
          const next = { ...current };
          for (const stack of value) if (stack.merge !== null && next[stack.merge.id] === undefined) next[stack.merge.id] = stack.merge;
          return next;
        });
      })
      .catch((error: unknown) => {
        redirectIfUnauthorised(error);
      });
  }, []);

  useEffect(() => {
    load();
    loadStacks();
  }, [load, loadStacks]);

  const onMergeAllOver = useCallback((): void => {
    load({ refresh: true });
    loadStacks();
  }, [load, loadStacks]);
  const mergeAll = useRepositoryMerges(onMergeAllOver);
  const stackMerging = (repositoryId: string): boolean =>
    stacks.some(
      (stack) => stack.repositoryId === repositoryId && stack.merge !== null && (merges[stack.merge.id] ?? stack.merge).running,
    );

  // A running stack merge is followed until it is over; then the pull
  // requests it merged are read from GitHub again.
  const runningMerges = Object.values(merges).filter((merge) => merge.running).map((merge) => merge.id);
  const runningKey = runningMerges.join(',');
  useEffect(() => {
    if (runningKey === '') return undefined;
    const ids = runningKey.split(',');
    const timer = window.setInterval(() => {
      for (const id of ids) {
        fetchStackMerge(id)
          .then((merge) => {
            setMerges((current) => ({ ...current, [id]: merge }));
            loadStacks();
            if (merge.running || announced.current.has(id)) return;
            announced.current.add(id);
            if (merge.error === null) toast.ok(`Merged ${merge.merged.join(', ')} in order.`);
            else toast.error(merge.error);
            load({ refresh: true });
          })
          .catch((error: unknown) => {
            redirectIfUnauthorised(error);
          });
      }
    }, RUN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [runningKey, load, loadStacks, toast]);

  const onMergeStack = (): void => {
    const stack = confirmingStack;
    if (stack === null) return;
    setStartingMerge(true);
    startStackMerge(stack.rootSessionId, mergeMethod)
      .then((result) => {
        setMerges((current) => ({ ...current, [result.merge.id]: result.merge }));
        setStacks((current) => current.map((entry) => (entry.rootSessionId === stack.rootSessionId ? result.stack : entry)));
        setConfirmingStack(null);
        toast.info('Merging the stack in order. This page follows it.');
      })
      .catch((error: unknown) => {
        if (redirectIfUnauthorised(error)) return;
        toast.error(describeError(error));
      })
      .finally(() => setStartingMerge(false));
  };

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

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, LIST_REVALIDATE_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [load]);

  const liveKeys = Object.entries(runs)
    .filter(([, run]) => run.running || run.queued)
    .map(([key, run]) => `${key}:${run.id}`)
    .sort()
    .join(',');

  useEffect(() => {
    if (liveKeys === '') return;
    const entries = liveKeys.split(',').map((entry) => {
      const cut = entry.lastIndexOf(':');
      return { key: entry.slice(0, cut), id: entry.slice(cut + 1) };
    });
    const tick = (): void => {
      for (const { key, id } of entries) {
        fetchPrRun(id)
          .then((run) => {
            setRuns((current) => ({ ...current, [key]: run }));
            if (!run.running && !run.queued) load({ refresh: true });
          })
          .catch(() => {
            // The next tick, or a refresh, sorts it out.
          });
      }
    };
    const timer = window.setInterval(tick, RUN_POLL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [liveKeys, load]);

  const liveReviewKeys = Object.entries(reviews)
    .filter(([, review]) => review.running || review.queued)
    .map(([key, review]) => `${key}:${review.id}`)
    .sort()
    .join(',');

  useEffect(() => {
    if (liveReviewKeys === '') return;
    const entries = liveReviewKeys.split(',').map((entry) => {
      const cut = entry.lastIndexOf(':');
      return { key: entry.slice(0, cut), id: entry.slice(cut + 1) };
    });
    const tick = (): void => {
      for (const { key, id } of entries) {
        fetchPrReview(id)
          .then((review) => {
            setReviews((current) => ({ ...current, [key]: review }));
            // A finished review may have started a feedback run; the refresh
            // picks that run up along with the review itself.
            if (!review.running && !review.queued) load({ refresh: true });
          })
          .catch(() => {
            // The next tick, or a refresh, sorts it out.
          });
      }
    };
    const timer = window.setInterval(tick, RUN_POLL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [liveReviewKeys, load]);

  const onStartReview = (): void => {
    if (confirmingReview === null) return;
    const { group, pull } = confirmingReview;
    const key = pullRequestKey(group.repositoryId, pull.number);
    setStartingReview(true);
    startPrReview(group.repositoryId, pull.number)
      .then((review) => {
        setReviews((current) => ({ ...current, [key]: review }));
        toast.ok(
          review.queued
            ? `Review of #${String(pull.number)} is queued (#${String(review.queuePosition ?? 1)}); it starts when a build slot frees.`
            : `Reviewing #${String(pull.number)}.`,
        );
      })
      .catch((error: unknown) => toast.error(describeError(error)))
      .finally(() => {
        setConfirmingReview(null);
        setStartingReview(false);
      });
  };

  const onFixConflicts = (group: RepositoryPullRequests, pull: PullRequest): void => {
    const key = pullRequestKey(group.repositoryId, pull.number);
    setFixing((current) => new Set(current).add(key));
    startPrConflictFix(group.repositoryId, pull.number)
      .then((started) => {
        toast.ok(`Fixing merge conflicts on #${String(started.prNumber)} (${started.headBranch} ← ${started.baseBranch}).`);
        // Fix rows are read past the listing cache, so a plain load shows the
        // badge without spending a GitHub call.
        load();
      })
      .catch((error: unknown) => toast.error(describeError(error)))
      .finally(() => {
        setFixing((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      });
  };

  const onStopReview = (group: RepositoryPullRequests, pull: PullRequest, review: PrReview): void => {
    const key = pullRequestKey(group.repositoryId, pull.number);
    const wasQueued = review.queued;
    stopPrReview(review.id)
      .then((stopped) => {
        setReviews((current) => ({ ...current, [key]: stopped }));
        if (wasQueued) toast.ok(`Review of #${String(pull.number)} left the queue.`);
      })
      .catch((error: unknown) => toast.error(describeError(error)));
  };

  const onStart = (): void => {
    if (confirming === null) return;
    const { group, pull } = confirming;
    const key = pullRequestKey(group.repositoryId, pull.number);
    setStarting(true);
    startPrRun(group.repositoryId, pull.number)
      .then((run) => {
        setRuns((current) => ({ ...current, [key]: run }));
        toast.ok(
          run.queued
            ? `Feedback on #${String(pull.number)} is queued (#${String(run.queuePosition ?? 1)}); it starts when a build slot frees.`
            : `Processing feedback on #${String(pull.number)}.`,
        );
      })
      .catch((error: unknown) => toast.error(describeError(error)))
      .finally(() => {
        setConfirming(null);
        setStarting(false);
      });
  };

  const onStop = (group: RepositoryPullRequests, pull: PullRequest, run: PrRun): void => {
    const key = pullRequestKey(group.repositoryId, pull.number);
    const wasQueued = run.queued;
    stopPrRun(run.id)
      .then((stopped) => {
        setRuns((current) => ({ ...current, [key]: stopped }));
        if (wasQueued) toast.ok(`Feedback on #${String(pull.number)} left the queue.`);
      })
      .catch((error: unknown) => toast.error(describeError(error)));
  };

  const loadFeedback = useCallback(async (group: RepositoryPullRequests, pull: PullRequest): Promise<PullRequestFeedback | null> => {
    const key = pullRequestKey(group.repositoryId, pull.number);
    const known = feedbackRef.current[key]?.value;
    if (known != null) return known;
    setFeedback((current) => ({ ...current, [key]: { loading: true, value: null, error: null } }));
    try {
      const value = await fetchPullRequestFeedback(group.repositoryId, pull.number);
      setFeedback((current) => ({ ...current, [key]: { loading: false, value, error: null } }));
      return value;
    } catch (error: unknown) {
      setFeedback((current) => ({ ...current, [key]: { loading: false, value: null, error: describeError(error) } }));
      return null;
    }
  }, []);

  const onToggle = (group: RepositoryPullRequests, pull: PullRequest): void => {
    const key = pullRequestKey(group.repositoryId, pull.number);
    if (expanded === key) {
      setExpanded(null);
      return;
    }
    setExpanded(key);
    void loadFeedback(group, pull);
  };

  const onProcess = (group: RepositoryPullRequests, pull: PullRequest): void => {
    const key = pullRequestKey(group.repositoryId, pull.number);
    setExpanded(key);
    setPreparing(key);
    void loadFeedback(group, pull)
      .then((value) => {
        if (value === null) return;
        const count = value.threads.filter((thread) => !thread.isResolved).length + value.reviews.length;
        if (count === 0) {
          toast.info('There is no unresolved review feedback on that pull request.');
          return;
        }
        setConfirming({ group, pull, count });
      })
      .finally(() => setPreparing(null));
  };

  const groups = list?.repositories ?? [];
  const total = groups.reduce((sum, group) => sum + group.pullRequests.length, 0);

  return (
    <div className="page">
      <PageHeader
        title="Pull requests"
        subtitle={
          list === null
            ? 'Asking GitHub…'
            : `${String(total)} open across ${String(groups.length)} ${groups.length === 1 ? 'repository' : 'repositories'} · asked GitHub ${since(list.fetchedAt)}`
        }
        actions={
          <button type="button" className="button" onClick={() => load({ refresh: true })} disabled={refreshing}>
            <Icon name="sync" />
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        }
      />

      {loadError !== null && <Notice kind="error">Could not load pull requests: {loadError}</Notice>}

      {list === null && loadError === null && (
        <div className="panel">
          <div className="panel__body">
            <Skeleton lines={4} />
          </div>
        </div>
      )}

      {list !== null && groups.length === 0 && (
        <EmptyState icon="repo" title="No repositories configured" action={<Link className="button" href="/repositories">Add a repository</Link>}>
          Open pull requests on every repository chief-web knows about appear here, whether or not chief-web opened them.
        </EmptyState>
      )}

      {groups.map((group) => (
        <Panel
          key={group.repositoryId}
          title={group.repositoryName}
          icon="repo"
          meta={<span className="panel__meta muted">{group.error !== null ? 'not loaded' : `${String(group.pullRequests.length)} open`}</span>}
          actions={
            <>
              <a className="link" href={`https://github.com/${group.githubSlug}/pulls`} target="_blank" rel="noreferrer">
                {group.githubSlug}
                <Icon name="link-external" />
              </a>
              {hasMergeable(group) && (
                <button
                  type="button"
                  className="button button--small button--primary"
                  disabled={mergeAll.isRunning(group.repositoryId) || stackMerging(group.repositoryId)}
                  onClick={() => setMergingAll(group)}
                >
                  <Icon name="git-pull-request" />
                  {mergeAll.isRunning(group.repositoryId) ? 'Merging…' : 'Merge all'}
                  <span className="visually-hidden"> chief pull requests of {group.repositoryName}</span>
                </button>
              )}
            </>
          }
        >
          {group.error !== null && (
            <Notice kind="error">
              Could not read pull requests for <code className="mono">{group.githubSlug}</code>: {group.message ?? group.error}
            </Notice>
          )}
          <MergeAllCard job={mergeAll.jobs[group.repositoryId]} onStop={mergeAll.stop} />
          {stacks
            .filter((stack) => stack.repositoryId === group.repositoryId)
            .map((stack) => (
              <StackCard
                key={stack.rootSessionId}
                stack={stack}
                merge={stack.merge === null ? null : (merges[stack.merge.id] ?? stack.merge)}
                blocked={mergeAll.isRunning(group.repositoryId)}
                onMerge={() => setConfirmingStack(stack)}
              />
            ))}
          {group.error === null && group.pullRequests.length === 0 && (
            <p className="muted">No open pull requests. Anything opened on GitHub appears here on the next refresh.</p>
          )}
          {group.pullRequests.length > 0 && (
            <ul className="rows rows--divided">
              {group.pullRequests.map((pull) => (
                <PullRequestRow
                  key={pull.number}
                  group={group}
                  pull={pull}
                  expanded={expanded === pullRequestKey(group.repositoryId, pull.number)}
                  feedback={feedback[pullRequestKey(group.repositoryId, pull.number)]}
                  run={runs[pullRequestKey(group.repositoryId, pull.number)]}
                  review={reviews[pullRequestKey(group.repositoryId, pull.number)]}
                  preparing={preparing === pullRequestKey(group.repositoryId, pull.number)}
                  fixing={fixing.has(pullRequestKey(group.repositoryId, pull.number))}
                  onToggle={() => onToggle(group, pull)}
                  onProcess={() => onProcess(group, pull)}
                  onStop={(run) => onStop(group, pull, run)}
                  onReview={() => setConfirmingReview({ group, pull })}
                  onStopReview={(review) => onStopReview(group, pull, review)}
                  onFixConflicts={() => onFixConflicts(group, pull)}
                />
              ))}
            </ul>
          )}
        </Panel>
      ))}

      <ConfirmDialog
        open={confirming !== null}
        title={confirming === null ? '' : `Process feedback on ${confirming.group.githubSlug} #${String(confirming.pull.number)}?`}
        confirmLabel={confirming === null ? 'Process' : `Process ${String(confirming.count)} ${confirming.count === 1 ? 'comment' : 'comments'}`}
        busyLabel="Starting…"
        busy={starting}
        onConfirm={onStart}
        onCancel={() => setConfirming(null)}
      >
        <p>
          chief-web checks out <code className="mono">{confirming?.pull.headRef}</code>, runs a headless Claude Code agent over the
          unresolved comments, then commits and pushes to that branch. The pull request updates for everyone watching it.
        </p>
        <p>
          It then replies to each comment it addressed and marks the thread resolved. <strong>Those replies are public</strong>, posted
          by the account your stored GitHub token belongs to.
        </p>
        {confirming?.pull.sessionId === null && (
          <p>chief-web has no workspace for this pull request yet, so it makes a fresh clone first.</p>
        )}
        <p className="field__hint">
          Nothing is force-pushed, no comment is deleted, and no thread the agent did not address is resolved. If the agent changes
          nothing, nothing is pushed.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={confirmingStack !== null}
        title={
          confirmingStack === null
            ? ''
            : `Merge ${String(openInStack(confirmingStack).length)} pull requests in order?`
        }
        confirmLabel="Merge all in order"
        busyLabel="Starting…"
        busy={startingMerge}
        danger
        onConfirm={onMergeStack}
        onCancel={() => setConfirmingStack(null)}
      >
        <p>
          chief-web merges them parents first:{' '}
          {confirmingStack !== null &&
            openInStack(confirmingStack).map((member, index) => (
              <span key={member.id}>
                {index > 0 && ' → '}
                <strong>{member.name}</strong> #{member.prNumber}
              </span>
            ))}
          . Before each one it merges the PR target into the branch, moves the pull request to it and marks it ready, so
          each shows and merges only its own changes.
        </p>
        <p>
          It waits for GitHub, checks included, up to 30 minutes per pull request, and stops at the first one GitHub will
          not merge: a conflict, a missing approval, a pull request that is still being reviewed. Everything before it stays
          merged. <strong>A merge cannot be undone.</strong>
        </p>
        <MergeMethodField
          id="stack-merge-method"
          value={mergeMethod}
          onChange={setMergeMethod}
          hint="Used for every pull request of the stack. The repository has to allow it."
        />
      </ConfirmDialog>

      <MergeAllDialog
        target={mergingAll}
        method={mergeMethod}
        onMethod={setMergeMethod}
        merges={mergeAll}
        onClose={() => setMergingAll(null)}
      />

      <ConfirmDialog
        open={confirmingReview !== null}
        title={confirmingReview === null ? '' : `Review ${confirmingReview.group.githubSlug} #${String(confirmingReview.pull.number)}?`}
        confirmLabel="Start review"
        busyLabel="Starting…"
        busy={startingReview}
        onConfirm={onStartReview}
        onCancel={() => setConfirmingReview(null)}
      >
        <p>
          chief-web checks out <code className="mono">{confirmingReview?.pull.headRef}</code> and runs a headless Claude Code agent over
          its diff against <code className="mono">{confirmingReview?.pull.baseRef}</code>. It changes nothing on the branch.
        </p>
        <p>
          The findings are posted to the pull request as one review, of type comment. <strong>That review is public</strong>, posted by
          the account your stored GitHub token belongs to. Findings that flag something then start a feedback run to work on them, as
          if you had pressed Address feedback.
        </p>
        <p className="field__hint">
          The review runs on the model chosen under Settings → Models → Review, and takes one build slot while it runs.
        </p>
      </ConfirmDialog>
    </div>
  );
}

/** The sessions of a stack that still have a pull request to merge, in order. */
function openInStack(stack: Stack): Stack['sessions'] {
  return stack.sessions.filter((member) => member.prNumber !== null && member.status !== 'merged');
}

const MERGE_PHASE_LABEL: Record<NonNullable<StackMerge['current']>['phase'], string> = {
  releasing: 'getting it ready',
  waiting: 'waiting for GitHub',
  merging: 'merging',
};

/**
 * A stack of sessions built one after another, parents first, and its
 * "Merge all in order" (docs/sessions.md#merging-a-stack).
 */
function StackCard({
  stack,
  merge,
  blocked,
  onMerge,
}: {
  readonly stack: Stack;
  readonly merge: StackMerge | null;
  /** A Merge all is going in the repository; the server refuses a stack merge until it is over. */
  readonly blocked: boolean;
  readonly onMerge: () => void;
}) {
  const running = merge?.running === true;
  const open = openInStack(stack);
  return (
    <section className="stack" aria-label={`Stack starting at ${stack.sessions[0]?.name ?? 'a session'}`}>
      <div className="row__line">
        <div className="row__main">
          <span className="row__title">
            <Icon name="git-branch" />
            Stack of {stack.sessions.length} sessions
          </span>
          <span className="row__meta">Each builds on the one before it. Merged parents first.</span>
        </div>
        <div className="row__actions">
          <button type="button" className="button button--small button--primary" disabled={running || blocked || open.length === 0} onClick={onMerge}>
            {running ? 'Merging…' : 'Merge all in order'}
          </button>
        </div>
      </div>
      <ol className="stack__list">
        {stack.sessions.map((member) => (
          <li key={member.id} className="stack__item" data-depth={Math.min(member.depth, 4)}>
            <Link className="link" href={sessionPath(member.id)}>
              {member.name}
            </Link>
            {member.prUrl !== null && (
              <a className="link mono" href={member.prUrl} target="_blank" rel="noreferrer">
                #{member.prNumber}
              </a>
            )}
            <StatusBadge session={member} />
            {running && merge.current?.id === member.id && <Badge tone="active">{MERGE_PHASE_LABEL[merge.current.phase]}</Badge>}
          </li>
        ))}
      </ol>
      {merge !== null && running && merge.waitingOn !== null && (
        <p className="row__meta">GitHub says: {merge.waitingOn}</p>
      )}
      {merge !== null && !running && merge.error !== null && (
        <Notice kind="error">
          {merge.merged.length > 0 ? `Merged ${merge.merged.join(', ')}, then stopped: ` : 'Nothing was merged: '}
          {merge.error}
        </Notice>
      )}
      {merge !== null && !running && merge.error === null && merge.merged.length > 0 && (
        <Notice kind="ok">Merged {merge.merged.join(', ')} in order.</Notice>
      )}
    </section>
  );
}

function PullRequestRow({
  group,
  pull,
  expanded,
  feedback,
  run,
  review,
  preparing,
  fixing,
  onToggle,
  onProcess,
  onStop,
  onReview,
  onStopReview,
  onFixConflicts,
}: {
  readonly group: RepositoryPullRequests;
  readonly pull: PullRequest;
  readonly expanded: boolean;
  readonly feedback: FeedbackState | undefined;
  readonly run: PrRun | undefined;
  readonly review: PrReview | undefined;
  readonly preparing: boolean;
  readonly fixing: boolean;
  readonly onToggle: () => void;
  readonly onProcess: () => void;
  readonly onStop: (run: PrRun) => void;
  readonly onReview: () => void;
  readonly onStopReview: (review: PrReview) => void;
  readonly onFixConflicts: () => void;
}) {
  const panelId = `pr-panel-${group.repositoryId}-${String(pull.number)}`;
  const unresolved =
    feedback?.value === undefined || feedback.value === null
      ? null
      : feedback.value.threads.filter((thread) => !thread.isResolved).length + feedback.value.reviews.length;
  // Only chief/ branches are the fixer's to push to, and a fix must not race
  // another agent working on the same branch.
  const canFixConflicts =
    !pull.fromFork &&
    pull.headRef.startsWith('chief/') &&
    review?.running !== true &&
    review?.queued !== true &&
    run?.running !== true &&
    run?.queued !== true &&
    run?.status !== 'pending' &&
    pull.conflictFix?.status !== 'running';

  return (
    <li className="row row--stacked pr__row">
      <div className="row__line">
        <Icon name="git-pull-request" className={pull.draft ? 'text-muted' : 'text-done'} />
        <div className="row__main">
          <span className="row__title">
            <a className="link link--strong" href={pull.url} target="_blank" rel="noreferrer">
              {pull.title}
            </a>
            <span className="mono muted"> #{pull.number}</span>
            {pull.sessionId !== null && <Badge tone="final">chief</Badge>}
            {pull.draft && <Badge>draft</Badge>}
            {pull.fromFork && <Badge tone="danger">fork</Badge>}
            {run !== undefined && <RunBadge run={run} />}
            {review !== undefined && <ReviewBadge review={review} />}
            {pull.conflictFix !== null && <ConflictFixBadge fix={pull.conflictFix} />}
          </span>
          <span className="row__meta">
            <span className="mono">
              {pull.headRef} → {pull.baseRef}
            </span>
            {pull.authorLogin !== null && ` · ${pull.authorLogin}`}
            {` · updated ${since(pull.updatedAt)}`}
            {pull.sessionId !== null && (
              <>
                {' · '}
                <Link className="link" href={sessionPath(pull.sessionId)}>
                  session
                </Link>
              </>
            )}
          </span>
        </div>
        <div className="row__actions">
          <button type="button" className="button button--small button--quiet pr__toggle" aria-expanded={expanded} aria-controls={panelId} onClick={onToggle}>
            <Icon name="comment" />
            Feedback{unresolved !== null && ` (${String(unresolved)})`}
            <span className="visually-hidden"> on pull request {pull.number}</span>
            <Icon name="chevron-down" />
          </button>
          {!pull.fromFork && review?.running !== true && review?.queued !== true && (
            <button type="button" className="button button--small" onClick={onReview}>
              <Icon name="search" />
              Review
              <span className="visually-hidden"> pull request {pull.number}</span>
            </button>
          )}
          {canFixConflicts && (
            <button type="button" className="button button--small" disabled={fixing} onClick={onFixConflicts}>
              {fixing ? 'Starting…' : 'Fix conflicts'}
              <span className="visually-hidden"> on pull request {pull.number}</span>
            </button>
          )}
          {review?.queued === true && (
            <button type="button" className="button button--small" onClick={() => onStopReview(review)}>
              <Icon name="x" />
              Leave queue
              <span className="visually-hidden"> — cancel the queued review of pull request {pull.number}</span>
            </button>
          )}
          {review?.running === true && (
            <button type="button" className="button button--small" onClick={() => onStopReview(review)}>
              <Icon name="stop" />
              Stop review
            </button>
          )}
          {!pull.fromFork && run?.running !== true && run?.queued !== true && (
            <button type="button" className="button button--small button--primary" disabled={preparing} onClick={onProcess}>
              <Icon name="zap" />
              {preparing ? 'Reading…' : 'Address feedback'}
            </button>
          )}
          {run?.queued === true && (
            <button type="button" className="button button--small" onClick={() => onStop(run)}>
              <Icon name="x" />
              Leave queue
              <span className="visually-hidden"> — cancel the queued feedback run on pull request {pull.number}</span>
            </button>
          )}
          {run?.running === true && (
            <button type="button" className="button button--small" onClick={() => onStop(run)}>
              <Icon name="stop" />
              Stop
            </button>
          )}
        </div>
      </div>

      {review !== undefined && review.status !== 'pending' && <ReviewSummary review={review} />}
      {run !== undefined && run.status !== 'pending' && <RunSummary run={run} />}
      {pull.conflictFix !== null && <ConflictFixSummary fix={pull.conflictFix} />}

      {expanded && (
        <div className="pr__panel" id={panelId}>
          <Feedback pull={pull} state={feedback} />
        </div>
      )}
    </li>
  );
}

function RunBadge({ run }: { readonly run: PrRun }) {
  if (run.queued) {
    return (
      <Badge tone="wait" title="Every build slot is taken; this run starts when one frees">
        feedback queued #{run.queuePosition ?? 1}
      </Badge>
    );
  }
  if (run.running && run.phase !== null) {
    return (
      <Badge tone="active" pulse>
        {prPhaseLabel(run.phase)}
      </Badge>
    );
  }
  if (run.status === 'failed') {
    return <Badge tone="danger">failed{run.failureStage === null ? '' : `: ${prFailureStageLabel(run.failureStage)}`}</Badge>;
  }
  if (run.status === 'finished') return <Badge tone="done">answered</Badge>;
  return null;
}

function ReviewBadge({ review }: { readonly review: PrReview }) {
  if (review.queued) {
    return (
      <Badge tone="wait" title="Every build slot is taken; this review starts when one frees">
        review queued #{review.queuePosition ?? 1}
      </Badge>
    );
  }
  if (review.running && review.phase !== null) {
    return (
      <Badge tone="review" pulse>
        {prReviewPhaseLabel(review.phase)}
        {review.pass !== null && review.pass > 1 && ` (pass ${String(review.pass)})`}
      </Badge>
    );
  }
  if (review.status === 'failed') {
    return (
      <Badge tone="danger">
        review failed{review.failureStage === null ? '' : `: ${prReviewFailureStageLabel(review.failureStage)}`}
      </Badge>
    );
  }
  if (review.status === 'finished') return <Badge tone="review">reviewed</Badge>;
  return null;
}

/**
 * What the merge conflict fixer has made of this pull request (US-006).
 *
 * Nobody starts one of these from here, so there is no button and no polling:
 * the badge is the scan reporting in. A pull request with no fix row shows
 * nothing at all, which is the "none" state — the vast majority of rows.
 */
function ConflictFixBadge({ fix }: { readonly fix: PrConflictFix }) {
  if (fix.running && fix.phase !== null) {
    return (
      <Badge tone="active" pulse>
        fixing conflicts: {prConflictFixPhaseLabel(fix.phase)}
        {fix.attempts > 1 && ` (attempt ${String(fix.attempts)})`}
      </Badge>
    );
  }
  if (fix.status === 'failed') {
    return (
      <Badge tone="danger">
        conflicts unresolved
        {fix.failureStageLabel === null ? '' : `: ${fix.failureStageLabel}`}
      </Badge>
    );
  }
  if (fix.status === 'succeeded') return <Badge tone="done">conflicts fixed</Badge>;
  // `running` on the row but nothing driving it: this server restarted mid-run.
  return <Badge tone="wait">conflict fix interrupted</Badge>;
}

/**
 * The failure an operator has to act on, spelled out: which stage broke, what
 * it said, and how many attempts were spent before it was given up on.
 */
function ConflictFixSummary({ fix }: { readonly fix: PrConflictFix }) {
  if (fix.running) {
    return (
      <p className="row__meta">
        Fixing merge conflicts · attempt {fix.attempts} of 3 · started{' '}
        {fix.startedAt === null ? 'just now' : since(fix.startedAt)}
      </p>
    );
  }
  if (fix.status === 'failed') {
    return (
      <div className="pr__run">
        <Notice kind="error">
          <strong>
            The merge conflicts could not be resolved automatically
            {fix.failureStageLabel === null ? '' : ` — it failed at ${fix.failureStageLabel}`}.
          </strong>{' '}
          {fix.attempts} of 3 attempts were spent; nothing was pushed, so{' '}
          <code className="mono">{fix.headBranch}</code> still has to be merged with{' '}
          <code className="mono">{fix.baseBranch}</code> by hand. It will only be tried again once
          the pull request or its base branch moves.
          {fix.lastError !== null && <span className="pr__error">{fix.lastError}</span>}
        </Notice>
      </div>
    );
  }
  if (fix.status === 'succeeded') {
    return (
      <div className="pr__run">
        <Notice kind="ok">
          The merge conflicts were resolved and pushed
          {fix.finishedAt === null ? '' : ` ${since(fix.finishedAt)}`}
          {fix.mergeSha === null ? '' : ` as ${fix.mergeSha.slice(0, 7)}`}.
        </Notice>
      </div>
    );
  }
  return (
    <p className="row__meta">
      A conflict fix was interrupted by a restart; it is wound back when the server comes back up,
      and the next scan looks at this pull request again.
    </p>
  );
}

function ReviewSummary({ review }: { readonly review: PrReview }) {
  if (review.running) {
    return (
      <p className="row__meta">
        Review {review.attempt} · started {review.startedAt === null ? 'just now' : since(review.startedAt)}
      </p>
    );
  }
  if (review.status === 'failed') {
    return (
      <div className="pr__run">
        <Notice kind="error">{review.lastError ?? 'The review failed.'}</Notice>
      </div>
    );
  }

  const total = (review.inlineComments ?? 0) + (review.foldedFindings ?? 0);
  return (
    <div className="pr__run">
      <Notice kind="ok">
        {total === 0
          ? 'The review found nothing to comment on.'
          : `The review posted ${String(total)} ${total === 1 ? 'finding' : 'findings'}${(review.foldedFindings ?? 0) > 0 ? ` (${String(review.foldedFindings)} in the review body)` : ''}.`}
        {review.headSha !== null && ` Reviewed ${review.headSha.slice(0, 7)}.`}
        {review.solverMessage !== null && ` ${review.solverMessage}`}
        {review.reviewUrl !== null && (
          <>
            {' '}
            <a className="link" href={review.reviewUrl} target="_blank" rel="noreferrer">
              Open on GitHub
              <Icon name="link-external" />
            </a>
          </>
        )}
      </Notice>
    </div>
  );
}

function RunSummary({ run }: { readonly run: PrRun }) {
  const addressed = run.threads.filter((thread) => thread.outcome === 'addressed').length;
  const replied = run.threads.filter((thread) => thread.replied).length;
  const resolved = run.threads.filter((thread) => thread.resolved).length;
  const unanswered = run.threads.filter((thread) => thread.error !== null && !thread.replied);
  const notes = [...new Set(run.threads.filter((thread) => thread.error !== null && thread.replied).map((thread) => thread.error ?? ''))];

  if (run.running) {
    return (
      <p className="row__meta">
        Pass {run.attempt} · started {run.startedAt === null ? 'just now' : since(run.startedAt)}
      </p>
    );
  }

  return (
    <div className="pr__run">
      {run.status === 'failed' ? (
        <Notice kind="error">{run.lastError ?? 'The run failed.'}</Notice>
      ) : (
        <Notice kind={replied > 0 && addressed === 0 ? 'warn' : 'ok'}>
          {run.headSha === null ? 'The agent changed nothing, so nothing was pushed.' : `Pushed ${run.headSha.slice(0, 7)}.`} Answered{' '}
          {replied} of {run.threads.length} comments, resolved {resolved}.
        </Notice>
      )}
      {notes.map((note) => (
        <p className="field__hint" key={note}>
          {note}
        </p>
      ))}
      {unanswered.length > 0 && (
        <ul className="threads">
          {unanswered.map((thread) => (
            <li className="thread" key={thread.threadId}>
              <div className="thread__head">
                <span className="thread__file">{thread.key}</span>
                <Badge tone="danger">not answered</Badge>
              </div>
              <div className="thread__body">
                <p>{thread.error}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Feedback({ pull, state }: { readonly pull: PullRequest; readonly state: FeedbackState | undefined }) {
  if (state === undefined || state.loading) return <Skeleton lines={3} />;
  if (state.error !== null) return <Notice kind="error">{state.error}</Notice>;
  if (state.value === null) return null;

  const unresolved = state.value.threads.filter((thread) => !thread.isResolved);
  const reviews = state.value.reviews;

  if (unresolved.length === 0 && reviews.length === 0) {
    return <Notice kind="ok">No unresolved review comments on this pull request.</Notice>;
  }

  return (
    <>
      <p className="field__hint">
        {unresolved.length} unresolved review {unresolved.length === 1 ? 'thread' : 'threads'} and {reviews.length} review{' '}
        {reviews.length === 1 ? 'summary' : 'summaries'}. Threads already resolved on GitHub are not shown.
        {pull.fromFork && ' This pull request comes from a fork, so chief-web cannot push to it.'}
      </p>
      <ul className="threads">
        {unresolved.map((thread) => (
          <ThreadItem key={thread.id} thread={thread} />
        ))}
        {reviews.map((review) => (
          <li className="thread" key={review.id}>
            <div className="thread__head">
              <span className="thread__path">
                <span className="thread__file">Review summary</span>
              </span>
              <span className="thread__author">
                {review.authorLogin ?? 'unknown'}
                {review.authorType === 'Bot' && ' · bot'}
              </span>
            </div>
            <CommentBody body={review.body} />
          </li>
        ))}
      </ul>
    </>
  );
}

function ThreadItem({ thread }: { readonly thread: ReviewThread }) {
  const comment = thread.comments[0];
  const path = thread.path === null ? null : splitPath(thread.path);
  return (
    <li className="thread">
      <div className="thread__head">
        <span className="thread__path">
          {path?.dir != null && <span className="thread__dir">{path.dir}</span>}
          <span className="thread__file">
            {path?.name ?? 'On the pull request'}
            {thread.line !== null && `:${String(thread.line)}`}
          </span>
        </span>
        <span className="thread__author">
          {comment?.authorLogin ?? 'unknown'}
          {comment?.authorType === 'Bot' && ' · bot'}
          {thread.isOutdated && ' · outdated'}
        </span>
      </div>
      <CommentBody body={comment?.body ?? ''} />
    </li>
  );
}

function CommentBody({ body }: { readonly body: string }) {
  const parts: BodyPart[] = parseCommentBody(body);
  return (
    <div className="thread__body">
      {parts.map((part, index) =>
        part.kind === 'code' ? (
          <pre className="output output--wrap" key={index}>
            {part.text}
          </pre>
        ) : (
          <p key={index}>
            {part.runs.map((run, runIndex) =>
              run.code ? (
                <code className="mono" key={runIndex}>
                  {run.text}
                </code>
              ) : (
                <span key={runIndex}>{run.text}</span>
              ),
            )}
          </p>
        ),
      )}
    </div>
  );
}
