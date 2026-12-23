import { randomUUID } from 'node:crypto';

import type { Config } from '../config.js';
import { type Database, getRepository, getSession, type Session, updateSession } from '../db/index.js';
import { MERGE_METHODS, type MergeMethod } from '../lib/github.js';
import { logger } from '../lib/logger.js';
import { type MergeGithub, mergeWhenReady } from '../lib/merge-when-ready.js';
import { pause } from '../lib/pause.js';
import { type ConflictFixLookup, type ConflictScan, fixConflictsAndWait } from '../prconflicts/index.js';
import { getGithubToken } from '../settings/index.js';
import { type DeliveryStacking, GithubStackMerge } from '../stack/index.js';
import { draftHeldFor } from '../stack/rules.js';
import { busyWith, opened, type PlannedPullRequest } from './plan.js';
import { RepositoryMergeError, type RepositoryMergeService } from './service.js';

/**
 * The job behind "Merge all" on a repository: it merges the planned pull
 * requests one by one and has the conflict fixer resolve what conflicts on the
 * way.
 *
 * Unlike a stack merge it does not end at the first pull request it cannot
 * merge: that one is skipped with its reason, together with what builds on it,
 * and the next one gets its turn.
 *
 * The job lives in memory. A restart ends it; starting again plans afresh, so
 * it picks up whatever is still open.
 */

/** How often one job has the conflicts of one pull request fixed. */
const MAX_FIXES = 2;

export type RepositoryMergePhase =
  /** Being checked, and released when it builds on another session. */
  | 'preparing'
  /** GitHub will not merge it yet. */
  | 'waiting'
  | 'fixing'
  | 'merging';

export interface MergeListEntry {
  readonly number: number;
  readonly title: string;
  readonly url: string;
}

export interface MergedEntry extends MergeListEntry {
  /** Whether this job had its merge conflicts fixed. */
  readonly conflictsFixed: boolean;
  /** True when somebody else merged it before the job could. */
  readonly elsewhere: boolean;
}

export interface SkippedEntry extends MergeListEntry {
  /** Why, as a sentence to show. */
  readonly reason: string;
}

/** Where a Merge all is, or how it ended. */
export interface RepositoryMergeJobView {
  readonly id: string;
  readonly repositoryId: string;
  readonly running: boolean;
  /** True once **Stop** was pressed; the job is over when `running` is false too. */
  readonly stopRequested: boolean;
  readonly method: MergeMethod;
  readonly current: (MergeListEntry & { readonly phase: RepositoryMergePhase }) | null;
  /** What GitHub or the conflict fixer last said about the current one. */
  readonly waitingOn: string | null;
  readonly merged: readonly MergedEntry[];
  readonly skipped: readonly SkippedEntry[];
  /** Still to come, in order; after a stop, what was not merged. */
  readonly remaining: readonly MergeListEntry[];
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface RepositoryMergeOptions {
  /** How long to wait between looks at a pull request or a conflict fix. */
  readonly pollMs?: number;
  /** How long GitHub, or a conflict fix that cannot start, is waited for. */
  readonly waitMs?: number;
  /** Whether a stack merge is going in a repository; the two would merge the same pull requests. */
  readonly stackMergeRunning?: (repositoryId: string) => boolean;
}

/** How one pull request's turn ended. */
type Turn =
  | { readonly kind: 'merged'; readonly conflictsFixed: boolean; readonly elsewhere: boolean }
  | { readonly kind: 'skipped'; readonly reason: string }
  | { readonly kind: 'stopped' };

const STOPPED: Turn = { kind: 'stopped' };
const skipped = (reason: string): Turn => ({ kind: 'skipped', reason });

interface Job {
  view: RepositoryMergeJobView;
  readonly token: string;
  readonly slug: string;
  readonly stop: AbortController;
  /** Planned pull requests that stay unmerged, by number: what builds on them is skipped. */
  readonly unmerged: Set<number>;
  done: Promise<void>;
}

export class RepositoryMergeJobs {
  /** The last job of each repository since the server started. */
  private readonly jobs = new Map<string, Job>();
  private readonly pollMs: number;
  private readonly waitMs: number;
  private readonly stackMergeRunning: (repositoryId: string) => boolean;

  constructor(
    private readonly db: Database,
    private readonly planner: Pick<RepositoryMergeService, 'plan'>,
    private readonly github: MergeGithub,
    private readonly stacking: Pick<DeliveryStacking, 'release'>,
    private readonly scan: Pick<ConflictScan, 'fixNow'>,
    private readonly fixes: ConflictFixLookup,
    options: RepositoryMergeOptions = {},
  ) {
    this.pollMs = options.pollMs ?? 15_000;
    this.waitMs = options.waitMs ?? 30 * 60_000;
    this.stackMergeRunning = options.stackMergeRunning ?? (() => false);
  }

  /**
   * Plans afresh and starts merging, in the background. Only pull requests in
   * `numbers`, the ones the operator confirmed, are merged; one of those the
   * new plan leaves out is reported as skipped. Throws a
   * {@link RepositoryMergeError} when there is nothing to start.
   */
  async start(repositoryId: string, method: MergeMethod, numbers: readonly number[]): Promise<RepositoryMergeJobView> {
    if (!(MERGE_METHODS as readonly string[]).includes(method)) {
      throw new RepositoryMergeError(400, 'invalid_merge_method', `The merge method must be one of: ${MERGE_METHODS.join(', ')}.`);
    }
    this.refuseWhileMerging(repositoryId);
    const plan = await this.planner.plan(repositoryId);
    // Again after the plan: another merge can start while GitHub is being read.
    this.refuseWhileMerging(repositoryId);
    const confirmed = new Set(numbers);
    const entries = plan.merge.filter((entry) => confirmed.has(entry.number));
    if (entries.length === 0) {
      throw new RepositoryMergeError(400, 'nothing_to_merge', 'None of these pull requests can be merged now.');
    }
    // The plan refuses both, but it had to wait for GitHub since.
    const token = getGithubToken(this.db);
    const repository = getRepository(this.db, repositoryId);
    if (repository === null) throw new RepositoryMergeError(404, 'repository_not_found', 'No such repository.');
    if (token === null) throw new RepositoryMergeError(400, 'github_token_missing', 'No GitHub token is configured, so nothing can be merged.');

    const job: Job = {
      view: {
        id: randomUUID(),
        repositoryId,
        running: true,
        stopRequested: false,
        method,
        current: null,
        waitingOn: null,
        merged: [],
        skipped: plan.leftOut
          .filter((entry) => confirmed.has(entry.number))
          .map((entry) => ({ ...listEntry(entry), reason: entry.message })),
        remaining: entries.map(listEntry),
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
      token,
      slug: repository.githubSlug,
      stop: new AbortController(),
      unmerged: new Set(plan.merge.filter((entry) => !confirmed.has(entry.number)).map((entry) => entry.number)),
      done: Promise.resolve(),
    };
    this.jobs.set(repositoryId, job);
    logger.info('merging the pull requests of a repository', {
      job: job.view.id,
      repository: repositoryId,
      pullRequests: entries.map((entry) => entry.number),
      method,
    });
    job.done = this.run(job, entries);
    return job.view;
  }

  /** Whether a job is going in that repository, one that is stopping included. */
  running(repositoryId: string): boolean {
    return this.jobs.get(repositoryId)?.view.running === true;
  }

  /** A repository's last job, running or finished; null when there was none since the server started. */
  latest(repositoryId: string): RepositoryMergeJobView | null {
    return this.jobs.get(repositoryId)?.view ?? null;
  }

  /** The last job of every repository that had one since the server started. */
  all(): RepositoryMergeJobView[] {
    return [...this.jobs.values()].map((job) => job.view);
  }

  /** One job by its id; null when it is unknown or a later one of its repository replaced it. */
  job(id: string): RepositoryMergeJobView | null {
    return this.byId(id)?.view ?? null;
  }

  /**
   * Ends a job before its next merge. A conflict fix that is running is left
   * to finish by itself. Does nothing to a job that is over; answers null when
   * there is no such job.
   */
  stop(id: string): RepositoryMergeJobView | null {
    const job = this.byId(id);
    if (job === null) return null;
    if (job.view.running && !job.view.stopRequested) {
      this.update(job, { stopRequested: true });
      job.stop.abort();
    }
    return job.view;
  }

  /** Resolves once that job is over; for tests. */
  whenIdle(id: string): Promise<void> {
    return this.byId(id)?.done ?? Promise.resolve();
  }

  private refuseWhileMerging(repositoryId: string): void {
    if (this.running(repositoryId)) {
      throw new RepositoryMergeError(409, 'repository_merge_running', 'The pull requests of this repository are already being merged.');
    }
    if (this.stackMergeRunning(repositoryId)) {
      throw new RepositoryMergeError(
        409,
        'stack_merge_running',
        'A stack of this repository is being merged. Start Merge all once that is over.',
      );
    }
  }

  private byId(id: string): Job | null {
    return [...this.jobs.values()].find((job) => job.view.id === id) ?? null;
  }

  private async run(job: Job, entries: readonly PlannedPullRequest[]): Promise<void> {
    for (const entry of entries) {
      if (job.stop.signal.aborted) break;
      const before = job.view.remaining;
      this.update(job, { remaining: before.filter(({ number }) => number !== entry.number) });
      this.at(job, entry, 'preparing', null);

      let turn: Turn;
      try {
        turn = await this.mergeOne(job, entry);
      } catch (cause) {
        logger.error('merging a pull request crashed', { job: job.view.id, number: entry.number, error: describe(cause) });
        turn = skipped(`Merging it stopped unexpectedly: ${describe(cause)}`);
      }

      if (turn.kind === 'stopped') {
        this.update(job, { remaining: before });
        break;
      }
      if (turn.kind === 'merged') {
        const { conflictsFixed, elsewhere } = turn;
        this.update(job, { merged: [...job.view.merged, { ...listEntry(entry), conflictsFixed, elsewhere }] });
        logger.info('pull request merged by Merge all', { job: job.view.id, number: entry.number, conflictsFixed, elsewhere });
      } else {
        job.unmerged.add(entry.number);
        this.update(job, { skipped: [...job.view.skipped, { ...listEntry(entry), reason: turn.reason }] });
        logger.warn('pull request skipped by Merge all', { job: job.view.id, number: entry.number, reason: turn.reason });
      }
    }
    this.update(job, { running: false, current: null, waitingOn: null, finishedAt: new Date().toISOString() });
    logger.info('Merge all is over', {
      job: job.view.id,
      merged: job.view.merged.length,
      skipped: job.view.skipped.length,
      remaining: job.view.remaining.length,
    });
  }

  private async mergeOne(job: Job, entry: PlannedPullRequest): Promise<Turn> {
    // First, before anything can push to a branch that is merged and deleted.
    const over = await this.endedElsewhere(job, entry, false);
    if (over !== null) return over;
    if (job.stop.signal.aborted) return STOPPED;

    if (entry.parentNumber !== null && job.unmerged.has(entry.parentNumber)) {
      return skipped(`It builds on #${String(entry.parentNumber)}, which was not merged.`);
    }
    const session = entry.sessionId === null ? null : getSession(this.db, entry.sessionId);
    if (session === null && entry.parentNumber !== null) {
      return skipped('Its session was deleted meanwhile, so chief-web can no longer move it to its target branch.');
    }
    // The plan checked this too, but that can be hours ago.
    const busy = busyWith(this.db, job.view.repositoryId, entry.number, session);
    if (busy !== null) return skipped(busy);

    if (session !== null && session.parentSessionId !== null && opened(session, entry)) {
      const failure = await this.release(session);
      if (job.stop.signal.aborted) return STOPPED;
      if (failure !== null) return this.skip(job, entry, false, failure);
    }
    return this.mergeOrFix(job, entry);
  }

  /** Gets a pull request that builds on another session ready to merge. Answers why that failed. */
  private async release(session: Session): Promise<string | null> {
    // `release` leaves a held draft alone without a word, and it would then be
    // waited for in vain.
    const parent = draftHeldFor(this.db, session);
    if (parent !== null) return `It builds on "${parent.name}", which is not merged.`;
    const failure = await this.stacking.release(session);
    return failure === null ? null : `It could not be made ready to merge: ${failure}`;
  }

  /** Merges it once GitHub will, with its conflicts fixed when it has any. */
  private async mergeOrFix(job: Job, entry: PlannedPullRequest): Promise<Turn> {
    const label = `#${String(entry.number)}`;
    let conflictsFixed = false;
    for (let round = 0; ; round += 1) {
      const outcome = await mergeWhenReady(this.github, {
        token: job.token,
        slug: job.slug,
        number: entry.number,
        label,
        baseBranch: entry.targetBranch,
        method: job.view.method,
        pollMs: this.pollMs,
        waitMs: this.waitMs,
        waitWhileUnstable: true,
        endWhenClosed: true,
        signal: job.stop.signal,
        onPhase: (progress) => {
          this.at(job, entry, progress.phase, progress.phase === 'waiting' ? progress.waitingOn : job.view.waitingOn);
        },
      });
      switch (outcome.kind) {
        case 'merged':
        case 'already-merged':
          return this.merged(entry, conflictsFixed, outcome.kind === 'already-merged');
        case 'stopped':
          return STOPPED;
        case 'closed':
          return skipped(outcome.message);
        case 'conflicted':
          break;
        default:
          return this.skip(job, entry, conflictsFixed, outcome.message);
      }

      // Rounds rather than pushed fixes, so that GitHub and the fixer
      // disagreeing about the conflict cannot go on for ever.
      if (round === MAX_FIXES) {
        return skipped(`${outcome.message} The conflict fixer already had ${String(MAX_FIXES)} turns at it in this run.`);
      }
      this.at(job, entry, 'fixing', outcome.message);
      const fix = await fixConflictsAndWait(this.scan, this.fixes, job.view.repositoryId, entry.number, {
        pollMs: this.pollMs,
        waitMs: this.waitMs,
        signal: job.stop.signal,
        keepWaiting: async () => (await this.stateOf(job, entry)) === 'open',
        onProgress: (message) => this.at(job, entry, 'fixing', message),
      });
      if (job.stop.signal.aborted) return STOPPED;
      switch (fix.outcome) {
        case 'resolved':
          conflictsFixed ||= fix.fixed;
          break;
        case 'dropped':
          break;
        // Not our stop, so it is no longer open: look at once how it ended.
        case 'stopped':
          continue;
        default:
          return this.skip(job, entry, conflictsFixed, fix.message);
      }
      // The checks of a new commit need a moment to register; until they do,
      // GitHub would merge it without them.
      this.at(job, entry, 'waiting', fix.message);
      await pause(this.pollMs, job.stop.signal);
    }
  }

  /** Skips it, unless the reason turns out to be that somebody merged or closed it. */
  private async skip(job: Job, entry: PlannedPullRequest, conflictsFixed: boolean, reason: string): Promise<Turn> {
    return (await this.endedElsewhere(job, entry, conflictsFixed)) ?? skipped(reason);
  }

  private async endedElsewhere(job: Job, entry: PlannedPullRequest, conflictsFixed: boolean): Promise<Turn | null> {
    switch (await this.stateOf(job, entry)) {
      case 'merged':
        return this.merged(entry, conflictsFixed, true);
      case 'closed':
        return skipped(`#${String(entry.number)} was closed without merging.`);
      default:
        return null;
    }
  }

  /** Whether it is still open. One that cannot be read counts as open: the merge step reports that. */
  private async stateOf(job: Job, entry: PlannedPullRequest): Promise<'open' | 'merged' | 'closed'> {
    try {
      return (await this.github.mergeability(job.token, job.slug, entry.number)).state;
    } catch {
      return 'open';
    }
  }

  /** Writes the session down as merged, which is what lets the ones that build on it go. */
  private merged(entry: PlannedPullRequest, conflictsFixed: boolean, elsewhere: boolean): Turn {
    const session = entry.sessionId === null ? null : getSession(this.db, entry.sessionId);
    // Somebody else's merge says nothing about a session that is building
    // again; the pull request sync leaves such a one alone too.
    if (session !== null && (!elsewhere || ['pr-open', 'reviewing', 'fixing'].includes(session.status))) {
      updateSession(this.db, session.id, { status: 'merged', lastError: null });
    }
    return { kind: 'merged', conflictsFixed, elsewhere };
  }

  private at(job: Job, entry: PlannedPullRequest, phase: RepositoryMergePhase, waitingOn: string | null): void {
    this.update(job, { current: { ...listEntry(entry), phase }, waitingOn });
  }

  private update(job: Job, patch: Partial<RepositoryMergeJobView>): void {
    job.view = { ...job.view, ...patch };
  }
}

function listEntry({ number, title, url }: MergeListEntry): MergeListEntry {
  return { number, title, url };
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function createRepositoryMergeJobs(
  config: Pick<Config, 'githubApiUrl'>,
  db: Database,
  planner: Pick<RepositoryMergeService, 'plan'>,
  stacking: Pick<DeliveryStacking, 'release'>,
  scan: Pick<ConflictScan, 'fixNow'>,
  fixes: ConflictFixLookup,
  github: MergeGithub = new GithubStackMerge(config),
  options: RepositoryMergeOptions = {},
): RepositoryMergeJobs {
  return new RepositoryMergeJobs(db, planner, github, stacking, scan, fixes, options);
}
