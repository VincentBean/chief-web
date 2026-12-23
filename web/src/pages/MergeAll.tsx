import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  ApiError,
  fetchRepositoryMerge,
  fetchRepositoryMergePlan,
  fetchRepositoryMerges,
  MERGE_METHOD_LABELS,
  type MergeMethod,
  type RepositoryMerge,
  type RepositoryMergeEntry,
  type RepositoryMergePhase,
  type RepositoryMergePlan,
  type RepositoryPullRequests,
  startRepositoryMerge,
  stopRepositoryMerge,
} from '../api.ts';
import { ConfirmDialog } from '../ConfirmDialog.tsx';
import { describeError, redirectIfUnauthorised } from '../data.tsx';
import { Icon } from '../Icon.tsx';
import { since } from '../schedule.ts';
import { useToast } from '../toast.tsx';
import { Badge, Notice, Skeleton } from '../ui.tsx';

/**
 * "Merge all" on a repository of the Pull requests page: the dialog that shows
 * the plan, the card that follows the job, and the state behind both.
 */

const POLL_MS = 2000;

/** Whether the repository has a pull request Merge all may touch: on a `chief/` branch, not from a fork. */
export function hasMergeable(group: RepositoryPullRequests): boolean {
  return group.pullRequests.some((pull) => pull.headRef.startsWith('chief/') && !pull.fromFork);
}

function countOf(count: number): string {
  return `${String(count)} pull ${count === 1 ? 'request' : 'requests'}`;
}

export interface RepositoryMerges {
  /** The last job of each repository, by repository id. */
  readonly jobs: Readonly<Record<string, RepositoryMerge | undefined>>;
  readonly isRunning: (repositoryId: string) => boolean;
  /** Takes in a job the server answered with. */
  readonly take: (job: RepositoryMerge) => void;
  /** Reads the last jobs again. */
  readonly reload: () => Promise<void>;
  readonly stop: (job: RepositoryMerge) => void;
}

/**
 * The Merge all jobs of every repository. Finds the running ones when the page
 * opens, follows them, and calls `onOver` once for each that ends meanwhile.
 */
export function useRepositoryMerges(onOver: () => void): RepositoryMerges {
  const toast = useToast();
  const [jobs, setJobs] = useState<Record<string, RepositoryMerge | undefined>>({});
  /** Ids of the jobs seen running, and of the ones seen over: answers can arrive out of order. */
  const running = useRef(new Set<string>());
  const over = useRef(new Set<string>());

  const take = useCallback(
    (job: RepositoryMerge): void => {
      if (job.running) {
        if (over.current.has(job.id)) return;
        running.current.add(job.id);
      } else {
        over.current.add(job.id);
      }
      setJobs((current) => {
        const known = current[job.repositoryId];
        const older = known !== undefined && known.id !== job.id && known.startedAt > job.startedAt;
        return older ? current : { ...current, [job.repositoryId]: job };
      });
      if (job.running || !running.current.delete(job.id)) return;
      const merged = `Merged ${countOf(job.merged.length)}`;
      if (job.stopRequested && job.remaining.length > 0) toast.info(`Merge all stopped. ${merged}.`);
      else if (job.skipped.length > 0) toast.info(`${merged}, skipped ${String(job.skipped.length)}.`);
      else toast.ok(`${merged}.`);
      onOver();
    },
    [onOver, toast],
  );

  const reload = useCallback(async (): Promise<void> => {
    try {
      for (const job of await fetchRepositoryMerges()) take(job);
    } catch (error: unknown) {
      redirectIfUnauthorised(error);
    }
  }, [take]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** The server no longer knows a job: it restarted, or a later job took its place. */
  const lost = useCallback(
    (id: string): void => {
      if (!running.current.delete(id)) return;
      over.current.add(id);
      setJobs((current) => Object.fromEntries(Object.entries(current).filter(([, job]) => job?.id !== id)));
      toast.error('That Merge all is no longer known, probably because chief-web restarted. What it merged stays merged.');
      void reload();
      onOver();
    },
    [onOver, reload, toast],
  );

  const runningKey = Object.values(jobs)
    .flatMap((job) => (job?.running === true ? [job.id] : []))
    .sort()
    .join(',');
  useEffect(() => {
    if (runningKey === '') return undefined;
    const timer = window.setInterval(() => {
      for (const id of runningKey.split(',')) {
        fetchRepositoryMerge(id)
          .then(take)
          .catch((error: unknown) => {
            if (redirectIfUnauthorised(error)) return;
            // Anything but a 404 is sorted out by the next tick.
            if (error instanceof ApiError && error.status === 404) lost(id);
          });
      }
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [runningKey, take, lost]);

  const stop = useCallback(
    (job: RepositoryMerge): void => {
      stopRepositoryMerge(job.id)
        .then(take)
        .catch((error: unknown) => {
          if (redirectIfUnauthorised(error)) return;
          if (error instanceof ApiError && error.status === 404) lost(job.id);
          else toast.error(describeError(error));
        });
    },
    [take, lost, toast],
  );

  return useMemo(
    () => ({ jobs, isRunning: (repositoryId) => jobs[repositoryId]?.running === true, take, reload, stop }),
    [jobs, take, reload, stop],
  );
}

/** How GitHub merges; the same choice for a stack and for a whole repository. */
export function MergeMethodField({
  id,
  value,
  onChange,
  hint,
}: {
  readonly id: string;
  readonly value: MergeMethod;
  readonly onChange: (method: MergeMethod) => void;
  readonly hint: string;
}) {
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        Merge method
      </label>
      <select id={id} className="field__input" value={value} onChange={(event) => onChange(event.target.value as MergeMethod)}>
        {(Object.keys(MERGE_METHOD_LABELS) as MergeMethod[]).map((method) => (
          <option key={method} value={method}>
            {MERGE_METHOD_LABELS[method]}
          </option>
        ))}
      </select>
      <p className="field__hint">{hint}</p>
    </div>
  );
}

/** What the dialog learned about `target`; compared by identity, so that it never shows another opening's plan. */
interface Loaded {
  readonly target: RepositoryPullRequests;
  readonly plan: RepositoryMergePlan | null;
  readonly error: string | null;
}

export function MergeAllDialog({
  target,
  method,
  onMethod,
  merges,
  onClose,
}: {
  /** The repository to merge; null while the dialog is closed. */
  readonly target: RepositoryPullRequests | null;
  readonly method: MergeMethod;
  readonly onMethod: (method: MergeMethod) => void;
  readonly merges: RepositoryMerges;
  readonly onClose: () => void;
}) {
  const { take, reload } = merges;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    setLoaded(null);
    setRefusal(null);
    if (target === null) return undefined;
    const controller = new AbortController();
    fetchRepositoryMergePlan(target.repositoryId, controller.signal)
      .then(({ plan, job }) => {
        if (controller.signal.aborted) return;
        if (job !== null) take(job);
        setLoaded({ target, plan, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || redirectIfUnauthorised(error)) return;
        setLoaded({ target, plan: null, error: describeError(error) });
      });
    return () => controller.abort();
  }, [target, take]);

  const current = loaded !== null && loaded.target === target ? loaded : null;
  const plan = current?.plan ?? null;
  const count = plan?.merge.length ?? 0;
  const running = target !== null && merges.isRunning(target.repositoryId);

  const onConfirm = (): void => {
    if (target === null || plan === null) return;
    setStarting(true);
    setRefusal(null);
    startRepositoryMerge(
      target.repositoryId,
      method,
      plan.merge.map((entry) => entry.number),
    )
      .then((job) => {
        take(job);
        onClose();
      })
      .catch((error: unknown) => {
        if (redirectIfUnauthorised(error)) return;
        // Shown in the dialog: a toast would be behind it.
        setRefusal(describeError(error));
        // Started from another tab, perhaps; then the panel follows that one.
        void reload();
      })
      .finally(() => setStarting(false));
  };

  return (
    <ConfirmDialog
      open={target !== null}
      title={target === null ? '' : `Merge all chief pull requests of ${target.repositoryName}?`}
      confirmLabel={plan === null ? 'Merge pull requests' : count === 0 ? 'Nothing to merge' : `Merge ${countOf(count)}`}
      busyLabel="Starting…"
      busy={starting}
      confirmDisabled={count === 0 || running}
      danger
      onConfirm={onConfirm}
      onCancel={onClose}
    >
      {current === null && (
        <div role="status" aria-label="Reading the open pull requests from GitHub">
          <Skeleton lines={3} />
        </div>
      )}
      {current?.error != null && <Notice kind="error">{current.error}</Notice>}
      {plan !== null && <Plan plan={plan} />}
      {count > 0 && (
        <>
          <Notice kind="warn">
            <strong>A merge cannot be undone.</strong> When a pull request conflicts, Claude Code resolves the conflict and
            pushes the result, and chief-web merges that <strong>without anyone reading it</strong>. GitHub&apos;s checks are
            the only gate.
          </Notice>
          <p>
            They are merged one after another. One that cannot be merged is skipped, together with what builds on it, and the
            next one gets its turn.
          </p>
          <MergeMethodField
            id="merge-all-method"
            value={method}
            onChange={onMethod}
            hint="Used for every pull request. The repository has to allow it."
          />
        </>
      )}
      {refusal !== null && <Notice kind="error">{refusal}</Notice>}
      {refusal === null && running && !starting && (
        <Notice kind="info">A Merge all is already running in this repository.</Notice>
      )}
    </ConfirmDialog>
  );
}

function Plan({ plan }: { readonly plan: RepositoryMergePlan }) {
  return (
    <>
      {plan.merge.length === 0 ? (
        <p>None of the open pull requests can be merged now.</p>
      ) : (
        <>
          <p>In this order:</p>
          <ol className="mergeall__list mergeall__list--ordered dialog__names" tabIndex={0} aria-label="Pull requests to merge, in order">
            {plan.merge.map((entry) => (
              <li key={entry.number}>
                <EntryLink entry={entry} /> → <code className="mono">{entry.targetBranch}</code>
              </li>
            ))}
          </ol>
        </>
      )}
      {plan.leftOut.length > 0 && (
        <>
          <p>Left out:</p>
          <ul className="mergeall__list dialog__names" tabIndex={0} aria-label="Pull requests left out">
            {plan.leftOut.map((entry) => (
              <li key={entry.number}>
                <EntryLink entry={entry} />
                <span className="mergeall__reason">{entry.message}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {plan.others > 0 && (
        <p className="muted">
          {plan.others === 1 ? '1 other open pull request is' : `${String(plan.others)} other open pull requests are`} not
          touched: not on a <code className="mono">chief/</code> branch, or from a fork.
        </p>
      )}
      {plan.truncated && (
        <Notice kind="warn">
          This repository has more open pull requests than chief-web reads at once, so this list is not complete. Run Merge all
          again afterwards for the rest.
        </Notice>
      )}
    </>
  );
}

const PHASE_LABEL: Record<RepositoryMergePhase, string> = {
  preparing: 'getting it ready',
  waiting: 'waiting for GitHub',
  fixing: 'Claude Code is fixing conflicts',
  merging: 'merging',
};

/** Where the repository's last Merge all is, or what came of it. Nothing when there was none. */
export function MergeAllCard({
  job,
  onStop,
}: {
  readonly job: RepositoryMerge | undefined;
  readonly onStop: (job: RepositoryMerge) => void;
}) {
  if (job === undefined) return null;
  const { current } = job;
  const total = job.merged.length + job.skipped.length + job.remaining.length + (current === null ? 0 : 1);
  const stopped = !job.running && job.stopRequested && job.remaining.length > 0;
  return (
    <section className="stack" aria-label="Merge all">
      <div className="row__line">
        <div className="row__main">
          <span className="row__title">
            <Icon name="git-pull-request" />
            {job.running ? `Merging ${countOf(total)}` : stopped ? 'Merge all was stopped' : 'Merge all is done'}
          </span>
          <span className="row__meta">
            {String(job.merged.length)} merged · {String(job.skipped.length)} skipped ·{' '}
            {job.running ? `${String(job.remaining.length)} to come` : `${String(job.remaining.length)} not reached`}
            {job.finishedAt !== null && ` · ${since(job.finishedAt)}`}
          </span>
        </div>
        {job.running && (
          <div className="row__actions">
            <button type="button" className="button button--small" disabled={job.stopRequested} onClick={() => onStop(job)}>
              <Icon name="stop" />
              {job.stopRequested ? 'Stopping…' : 'Stop'}
              <span className="visually-hidden"> Merge all</span>
            </button>
          </div>
        )}
      </div>

      {job.running && current !== null && (
        <div role="status">
          <p className="mergeall__current">
            <EntryLink entry={current} />
            <Badge tone="active" pulse>
              {PHASE_LABEL[current.phase]}
            </Badge>
          </p>
          {job.waitingOn !== null && current.phase !== 'merging' && <p className="row__meta">Waiting on: {job.waitingOn}</p>}
        </div>
      )}

      <Entries title="Merged" entries={job.merged}>
        {(entry) => (
          <>
            {entry.conflictsFixed && <Badge tone="review">conflicts fixed by Claude</Badge>}
            {entry.elsewhere && <Badge title="Somebody merged it on GitHub before chief-web did">merged elsewhere</Badge>}
          </>
        )}
      </Entries>
      <Entries title="Skipped" entries={job.skipped}>
        {(entry) => <span className="mergeall__reason">{entry.reason}</span>}
      </Entries>
      <Entries title={job.running ? 'Still to come' : 'Not reached'} entries={job.remaining} />
    </section>
  );
}

function Entries<T extends RepositoryMergeEntry>({
  title,
  entries,
  children,
}: {
  readonly title: string;
  readonly entries: readonly T[];
  readonly children?: (entry: T) => ReactNode;
}) {
  if (entries.length === 0) return null;
  return (
    <div>
      <h3 className="mergeall__title">{title}</h3>
      <ul className="mergeall__list">
        {entries.map((entry) => (
          <li key={entry.number}>
            <EntryLink entry={entry} /> {children?.(entry)}
          </li>
        ))}
      </ul>
    </div>
  );
}

function EntryLink({ entry }: { readonly entry: RepositoryMergeEntry }) {
  return (
    <>
      <a className="link" href={entry.url} target="_blank" rel="noreferrer">
        {entry.title}
      </a>{' '}
      <span className="mono muted">#{entry.number}</span>
    </>
  );
}
