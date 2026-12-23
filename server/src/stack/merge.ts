import type { Config } from '../config.js';
import {
  type Database,
  getRepository,
  getSession,
  listSessions,
  type Session,
  type SessionStatus,
  updateSession,
} from '../db/index.js';
import { isValidGithubSlug } from '../lib/git-url.js';
import {
  fetchPullRequestMergeability,
  MERGE_METHODS,
  type MergeMethod,
  mergePullRequest,
  type PullRequestMergeability,
} from '../lib/github.js';
import { logger } from '../lib/logger.js';
import { type MergeGithub, mergeWhenReady } from '../lib/merge-when-ready.js';
import { getGithubToken } from '../settings/index.js';
import type { DeliveryStacking } from './service.js';

/**
 * "Merge all in order" on the Pull requests page
 * (docs/sessions.md#merging-a-stack).
 *
 * A stack is a session whose parent is gone or merged, plus every session
 * that builds after it, directly or further down. Merging it walks the
 * sessions parents first. For each one it releases the pull request the
 * stacked way (the PR target merged in, the pull request moved to it and
 * marked ready), waits until GitHub will merge it — its checks included —
 * merges it, and writes the session down as merged, which is what lets the
 * next one go. It stops at the first pull request that cannot be merged, and
 * says why: everything before it is merged, nothing after it is touched.
 *
 * The job lives in memory. A restart in the middle of one simply ends it;
 * pressing the button again picks up at the first session not merged yet.
 */

/** The slice of the GitHub API a stack merge needs; tests pass a stub. */
export type StackMergeGithub = MergeGithub;

export class GithubStackMerge implements StackMergeGithub {
  constructor(private readonly config: Pick<Config, 'githubApiUrl'>) {}

  mergeability(token: string, slug: string, number: number): Promise<PullRequestMergeability> {
    return fetchPullRequestMergeability(token, this.config.githubApiUrl, slug, number);
  }

  merge(token: string, slug: string, number: number, method: MergeMethod, sha: string): Promise<void> {
    return mergePullRequest(token, this.config.githubApiUrl, slug, number, { method, sha });
  }
}

/** A request the route has to refuse, with its HTTP status and error code. */
export class StackMergeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'StackMergeError';
  }
}

/** One session of a stack, in merge order. */
export interface StackMemberView {
  readonly id: string;
  readonly name: string;
  readonly status: SessionStatus;
  readonly prUrl: string | null;
  readonly prNumber: number | null;
  readonly parentSessionId: string | null;
  /** How deep it is: 0 for the first session, 1 for one that builds after it, … */
  readonly depth: number;
}

export type StackMergePhase = 'releasing' | 'waiting' | 'merging';

/** Where a merge of a stack is, or how it ended. */
export interface StackMergeJobView {
  /** The job's id: the first session of the stack when it started. */
  readonly id: string;
  readonly running: boolean;
  readonly method: MergeMethod;
  /** The session being worked on now; null once the job is over. */
  readonly current: { readonly id: string; readonly name: string; readonly phase: StackMergePhase } | null;
  /** The sessions this job merged, in order. */
  readonly merged: readonly string[];
  /** Why it stopped early; null while it runs and when it merged everything. */
  readonly error: string | null;
  /** The last thing GitHub said while the job waited on it. */
  readonly waitingOn: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface StackView {
  /** The first session to merge: it builds after nothing that is still open. */
  readonly rootSessionId: string;
  readonly repositoryId: string;
  readonly sessions: readonly StackMemberView[];
  /** The last merge of this stack, running or finished, since the server started; null when there was none. */
  readonly merge: StackMergeJobView | null;
}

export interface StackMergeOptions {
  /** How long to wait between looks at a pull request GitHub will not merge yet. */
  readonly pollMs?: number;
  /** How long one pull request may take to become mergeable before the job gives up. */
  readonly waitMs?: number;
  /** Whether a Merge all is going in a repository; the two would merge the same pull requests. */
  readonly repositoryMergeRunning?: (repositoryId: string) => boolean;
}

/** Statuses a stack member is never in: merged work is done. */
const DONE: readonly SessionStatus[] = ['merged'];

interface Job {
  view: StackMergeJobView;
  readonly repositoryId: string;
  readonly sessionIds: readonly string[];
  done: Promise<void>;
}

export class StackMergeService {
  /** Every merge since the server started, by id. */
  private readonly jobs = new Map<string, Job>();
  private readonly pollMs: number;
  private readonly waitMs: number;
  private readonly repositoryMergeRunning: (repositoryId: string) => boolean;

  constructor(
    private readonly db: Database,
    private readonly stacking: Pick<DeliveryStacking, 'release'>,
    private readonly github: StackMergeGithub,
    options: StackMergeOptions = {},
  ) {
    this.pollMs = options.pollMs ?? 15_000;
    this.waitMs = options.waitMs ?? 30 * 60_000;
    this.repositoryMergeRunning = options.repositoryMergeRunning ?? (() => false);
  }

  /**
   * Every stack of two or more sessions with at least one pull request among
   * them, for the Pull requests page. Local reads only: no GitHub call.
   */
  stacks(repositoryId?: string): StackView[] {
    const open = listSessions(this.db, repositoryId === undefined ? {} : { repositoryId }).filter(
      (session) => !DONE.includes(session.status),
    );
    const byId = new Map(open.map((session) => [session.id, session]));
    const children = new Map<string, Session[]>();
    for (const session of open) {
      if (session.parentSessionId === null || !byId.has(session.parentSessionId)) continue;
      const siblings = children.get(session.parentSessionId) ?? [];
      siblings.push(session);
      children.set(session.parentSessionId, siblings);
    }
    const roots = open
      .filter((session) => (session.parentSessionId === null || !byId.has(session.parentSessionId)) && children.has(session.id))
      .sort(byCreation);

    return roots
      .map((root) => this.viewOf(root, children))
      .filter((stack) => stack.sessions.some((member) => member.prUrl !== null) || stack.merge?.running === true);
  }

  /** One stack, by its first session; null when that is not the first session of a stack. */
  stack(rootSessionId: string): StackView | null {
    const root = getSession(this.db, rootSessionId);
    if (root === null) return null;
    return this.stacks(root.repositoryId).find((stack) => stack.rootSessionId === rootSessionId) ?? null;
  }

  /**
   * Starts merging the stack that begins with `rootSessionId`, in the
   * background. Refused when it is not the start of a stack, when a merge of
   * it, or a Merge all in its repository, is already running, and when there is
   * no GitHub token.
   */
  start(rootSessionId: string, method: MergeMethod): StackView {
    if (!(MERGE_METHODS as readonly string[]).includes(method)) {
      throw new StackMergeError(400, 'invalid_merge_method', `The merge method must be one of: ${MERGE_METHODS.join(', ')}.`);
    }
    const stack = this.stack(rootSessionId);
    if (stack === null) {
      throw new StackMergeError(404, 'stack_not_found', 'That session does not start a stack of sessions with pull requests.');
    }
    if (this.jobFor(stack.sessions.map((member) => member.id))?.view.running === true) {
      throw new StackMergeError(409, 'stack_merge_running', 'This stack is already being merged.');
    }
    if (this.repositoryMergeRunning(stack.repositoryId)) {
      throw new StackMergeError(
        409,
        'repository_merge_running',
        'Merge all is running in this repository. Merge the stack once that is over.',
      );
    }
    const token = getGithubToken(this.db);
    if (token === null) {
      throw new StackMergeError(400, 'github_token_missing', 'No GitHub token is configured, so nothing can be merged. Add one on the settings page.');
    }
    const repository = getRepository(this.db, stack.repositoryId);
    if (repository === null || !isValidGithubSlug(repository.githubSlug)) {
      throw new StackMergeError(400, 'invalid_github_slug', 'The repository of this stack has no usable GitHub slug.');
    }

    const view: StackMergeJobView = {
      id: rootSessionId,
      running: true,
      method,
      current: null,
      merged: [],
      error: null,
      waitingOn: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    const job: Job = {
      view,
      repositoryId: stack.repositoryId,
      sessionIds: stack.sessions.map((member) => member.id),
      done: Promise.resolve(),
    };
    this.jobs.set(rootSessionId, job);
    logger.info('merging a stack', { root: rootSessionId, sessions: stack.sessions.map((member) => member.name), method });
    job.done = this.run(rootSessionId, stack.sessions.map((member) => member.id), token, repository.githubSlug, method)
      .catch((cause: unknown) => this.finish(rootSessionId, `The merge stopped unexpectedly: ${describe(cause)}`))
      .then(() => undefined);
    return this.stack(rootSessionId) ?? stack;
  }

  /**
   * Whether a stack of that repository is being merged. Asked of the jobs, not
   * of `stacks`: a stack is no longer listed once one session of it is left.
   */
  running(repositoryId: string): boolean {
    return [...this.jobs.values()].some((job) => job.view.running && job.repositoryId === repositoryId);
  }

  /** One merge, running or finished, by the id `start` gave it; null when there is none. */
  job(id: string): StackMergeJobView | null {
    return this.jobs.get(id)?.view ?? null;
  }

  /** Resolves once that merge is over; for tests. */
  whenIdle(id: string): Promise<void> {
    return this.jobs.get(id)?.done ?? Promise.resolve();
  }

  /** The latest merge that covered any of these sessions. */
  private jobFor(sessionIds: readonly string[]): Job | null {
    let latest: Job | null = null;
    for (const job of this.jobs.values()) {
      if (!job.sessionIds.some((id) => sessionIds.includes(id))) continue;
      if (latest === null || job.view.startedAt >= latest.view.startedAt) latest = job;
    }
    return latest;
  }

  private async run(rootId: string, ids: readonly string[], token: string, slug: string, method: MergeMethod): Promise<void> {
    for (const id of ids) {
      const session = getSession(this.db, id);
      if (session === null) return this.finish(rootId, 'A session of the stack was deleted while it was being merged.');
      if (session.status === 'merged') continue;

      const refusal = notMergeable(session);
      if (refusal !== null) return this.finish(rootId, refusal);
      const number = pullRequestNumber(session.prUrl);
      if (number === null) return this.finish(rootId, `"${session.name}" has no pull request chief-web can read.`);

      this.update(rootId, { current: { id, name: session.name, phase: 'releasing' }, waitingOn: null });
      const released = await this.stacking.release(session);
      if (released !== null) return this.finish(rootId, `"${session.name}" could not be made ready to merge: ${released}`);

      const failure = await this.mergeMember(rootId, session, token, slug, number, method);
      if (failure !== null) return this.finish(rootId, failure);

      updateSession(this.db, session.id, { status: 'merged', lastError: null });
      logger.info('stack member merged', { root: rootId, session: session.id, name: session.name, number, method });
      const job = this.jobs.get(rootId);
      this.update(rootId, { merged: [...(job?.view.merged ?? []), session.name], waitingOn: null });
    }
    this.finish(rootId, null);
  }

  /** Merges one member once GitHub will. Answers null once it is merged, and why not otherwise. */
  private async mergeMember(
    rootId: string,
    session: Session,
    token: string,
    slug: string,
    number: number,
    method: MergeMethod,
  ): Promise<string | null> {
    const outcome = await mergeWhenReady(this.github, {
      token,
      slug,
      number,
      label: `#${String(number)} of "${session.name}"`,
      baseBranch: session.prTargetBranch,
      method,
      pollMs: this.pollMs,
      waitMs: this.waitMs,
      onPhase: (progress) => {
        this.update(rootId, {
          current: { id: session.id, name: session.name, phase: progress.phase },
          ...(progress.phase === 'waiting' ? { waitingOn: progress.waitingOn } : {}),
        });
      },
    });
    switch (outcome.kind) {
      case 'merged':
        return null;
      case 'conflicted':
        return (
          `${outcome.message} chief-web's conflict fix ` +
          'takes it on its next scan (or press Fix conflicts); press Merge all again once it is resolved.'
        );
      default:
        return outcome.message;
    }
  }

  private finish(rootId: string, error: string | null): void {
    this.update(rootId, { running: false, current: null, error, finishedAt: new Date().toISOString() });
    const job = this.jobs.get(rootId);
    if (error === null) {
      logger.info('stack merged', { root: rootId, merged: job?.view.merged });
    } else {
      logger.warn('stack merge stopped', { root: rootId, merged: job?.view.merged, error });
    }
  }

  private update(rootId: string, patch: Partial<StackMergeJobView>): void {
    const job = this.jobs.get(rootId);
    if (job !== undefined) job.view = { ...job.view, ...patch };
  }

  private viewOf(root: Session, children: ReadonlyMap<string, Session[]>): StackView {
    const sessions: StackMemberView[] = [];
    const visit = (session: Session, depth: number): void => {
      sessions.push({
        id: session.id,
        name: session.name,
        status: session.status,
        prUrl: session.prUrl,
        prNumber: pullRequestNumber(session.prUrl),
        parentSessionId: session.parentSessionId,
        depth,
      });
      for (const child of [...(children.get(session.id) ?? [])].sort(byCreation)) visit(child, depth + 1);
    };
    visit(root, 0);
    return {
      rootSessionId: root.id,
      repositoryId: root.repositoryId,
      sessions,
      merge: this.jobFor(sessions.map((member) => member.id))?.view ?? null,
    };
  }
}

/** Why a session of the stack cannot be merged now; null when it can be tried. */
function notMergeable(session: Session): string | null {
  if (session.prUrl === null) {
    return `"${session.name}" has no pull request yet (it is ${session.status}), so the stack stops there.`;
  }
  switch (session.status) {
    case 'pr-open':
      return null;
    case 'reviewing':
    case 'fixing':
      return `The code review of "${session.name}" is still running; merge again once it is over.`;
    case 'finished':
      return `The pull request of "${session.name}" was closed without merging, so the stack stops there.`;
    default:
      return `"${session.name}" is ${session.status}, so the stack stops there.`;
  }
}

function byCreation(left: Session, right: Session): number {
  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

function pullRequestNumber(prUrl: string | null): number | null {
  const match = /\/pull\/(\d+)(?:[/?#]|$)/.exec(prUrl ?? '');
  if (match === null) return null;
  const number = Number.parseInt(match[1] ?? '', 10);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function createStackMergeService(
  config: Pick<Config, 'githubApiUrl'>,
  db: Database,
  stacking: Pick<DeliveryStacking, 'release'>,
  github: StackMergeGithub = new GithubStackMerge(config),
  options: StackMergeOptions = {},
): StackMergeService {
  return new StackMergeService(db, stacking, github, options);
}
