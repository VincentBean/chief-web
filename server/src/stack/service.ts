import type { Config } from '../config.js';
import {
  type Database,
  getRepository,
  getSession,
  listStackedSessions,
  type Session,
  updateSession,
} from '../db/index.js';
import { runPush } from '../delivery/push.js';
import { isValidGithubSlug } from '../lib/git-url.js';
import { markPullRequestReadyForReview, type ReadyForReview } from '../lib/github-review.js';
import {
  fetchPullRequest,
  GithubApiError,
  type PullRequestWithBase,
  updatePullRequestBase,
} from '../lib/github.js';
import { logger } from '../lib/logger.js';
import type { SessionContainers, SessionExecutor } from '../sessions/index.js';
import { getGithubToken } from '../settings/index.js';
import { runCatchUp, runStack } from './git.js';
import { draftHeldFor, needsCatchUp, parentOf, stackTarget } from './rules.js';

/**
 * Moving a session's branch and pull request along with its parent
 * (docs/sessions.md#building-after-another-session).
 *
 * The rules live in `rules.ts`; this is what acts on them:
 *
 * - {@link StackService.prepare}, from the build launch: put the feature
 *   branch on top of the parent's branch before the first story runs.
 * - {@link StackService.catchUp}, from the delivery: merge the PR target into
 *   a branch whose parent was merged before its pull request was opened.
 * - {@link StackService.release}, from the delivery and the sweep: once the
 *   parent is merged, catch up, move the pull request to the PR target and
 *   mark it ready for review.
 * - {@link StackService.sweep}, from the PR sync's tick: release every open
 *   pull request whose parent was merged since its delivery ended.
 */

/** The slice of the GitHub API a release needs; tests pass a stub. */
export interface StackGithub {
  pullRequest(token: string, slug: string, number: number): Promise<PullRequestWithBase>;
  setBase(token: string, slug: string, number: number, base: string): Promise<void>;
  markReady(token: string, pullRequestId: string): Promise<ReadyForReview>;
}

/** The production gateway: the real REST API plus the one GraphQL mutation. */
export class GithubStack implements StackGithub {
  constructor(private readonly config: Pick<Config, 'githubApiUrl' | 'githubGraphqlUrl'>) {}

  pullRequest(token: string, slug: string, number: number): Promise<PullRequestWithBase> {
    return fetchPullRequest(token, this.config.githubApiUrl, slug, number);
  }

  setBase(token: string, slug: string, number: number, base: string): Promise<void> {
    return updatePullRequestBase(token, this.config.githubApiUrl, slug, number, base);
  }

  markReady(token: string, pullRequestId: string): Promise<ReadyForReview> {
    return markPullRequestReadyForReview(token, this.config.githubGraphqlUrl, pullRequestId);
  }
}

/** A branch that could not be put on top of its parent's; the build does not start. */
export class StackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StackError';
  }
}

/** What catching a branch up with its PR target answered. */
export interface CatchUpResult {
  readonly ok: boolean;
  /**
   * True when the merge conflicted and was left to the conflict scan: the
   * branch still counts as caught up, so the pull request moves to the PR
   * target, where the scan sees the conflict and resolves it.
   */
  readonly conflicted: boolean;
  readonly message: string;
}

/** What the build launch needs: put the branch in place before the first story. */
export interface BuildStacking {
  prepare(session: Session, containerId: string): Promise<Session>;
}

/** What the delivery needs: catch a branch up, and release its pull request. */
export interface DeliveryStacking {
  catchUp(session: Session): Promise<CatchUpResult>;
  release(session: Session): Promise<string | null>;
}

/** What the PR sync needs: one sweep per tick. */
export interface StackSweep {
  sweep(): Promise<number>;
}

export class StackService implements BuildStacking, DeliveryStacking, StackSweep {
  /**
   * The git and GitHub work in flight per session. The delivery, the sweep
   * and a stack merge can all reach the same session; they take turns, so two
   * of them never run git in the same clone at once.
   */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly config: Pick<
      Config,
      'sessionSetupTimeoutMs' | 'pushTimeoutMs' | 'githubApiUrl' | 'githubGraphqlUrl'
    >,
    private readonly db: Database,
    private readonly containers: SessionContainers,
    private readonly exec: SessionExecutor,
    private readonly github: StackGithub = new GithubStack(config),
  ) {}

  /**
   * Puts the feature branch on top of the parent's branch, or on the fresh
   * base branch when the parent is already merged, and records where. A
   * session with nothing to do is answered unchanged. Throws a
   * {@link StackError} when git refuses, so the build is not started on a
   * branch that is missing the parent's work.
   */
  async prepare(session: Session, containerId: string): Promise<Session> {
    const current = getSession(this.db, session.id) ?? session;
    const onto = stackTarget(this.db, current);
    if (onto === null) return current;

    const result = await runStack(this.exec, containerId, {
      featureBranch: current.featureBranch,
      baseBranch: current.baseBranch,
      ontoBranch: onto,
      timeoutMs: this.config.sessionSetupTimeoutMs,
    });
    if (!result.ok) {
      throw new StackError(
        result.output === '' ? result.message : `${result.message}\n\n${result.output}`,
      );
    }

    logger.info('session branch put on top of its parent', {
      session: current.id,
      name: current.name,
      branch: current.featureBranch,
      onto,
      parent: current.parentSessionId,
    });
    return updateSession(this.db, current.id, { stackedOn: onto }) ?? current;
  }

  /**
   * Merges the PR target into the feature branch and pushes it, then records
   * the branch as caught up. A conflict is left for the conflict scan, which
   * resolves it once the pull request targets the PR target. Never throws.
   */
  catchUp(session: Session): Promise<CatchUpResult> {
    return this.locked(session.id, async () => {
      const caught = await this.mergeTarget(session);
      if (caught.ok) this.recordCaughtUp(session, caught);
      return caught;
    });
  }

  /** Runs `work` once nothing else is working on this session. */
  private locked<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    const settled = run.catch(() => undefined);
    this.locks.set(sessionId, settled);
    void settled.then(() => {
      if (this.locks.get(sessionId) === settled) this.locks.delete(sessionId);
    });
    return run;
  }

  /** Writes down that the branch sits on the PR target now. */
  private recordCaughtUp(session: Session, caught: CatchUpResult): void {
    updateSession(this.db, session.id, { stackedOn: session.prTargetBranch });
    logger.info(caught.conflicted ? 'stacked branch conflicts with its PR target; left to the conflict scan' : 'stacked branch caught up with its PR target', {
      session: session.id,
      name: session.name,
      branch: session.featureBranch,
      target: session.prTargetBranch,
    });
  }

  /**
   * The git half of a catch-up: merge the PR target in and push, recording
   * nothing. A release records only once the pull request has moved too, so
   * one that fails half-way is picked up again by the next sweep; running it
   * twice costs nothing, because a branch that already contains the target
   * is left alone.
   */
  private async mergeTarget(session: Session): Promise<CatchUpResult> {
    let containerId: string;
    try {
      containerId = (await this.containers.start(session)).id;
    } catch (cause) {
      return {
        ok: false,
        conflicted: false,
        message: `The session container could not be started to merge "${session.prTargetBranch}" in: ${describe(cause)}`,
      };
    }

    let merged;
    try {
      merged = await runCatchUp(this.exec, containerId, {
        featureBranch: session.featureBranch,
        targetBranch: session.prTargetBranch,
        timeoutMs: this.config.sessionSetupTimeoutMs,
      });
    } catch (cause) {
      return { ok: false, conflicted: false, message: `Merging "${session.prTargetBranch}" in failed: ${describe(cause)}` };
    }
    if (!merged.ok && !merged.conflicted) {
      return { ok: false, conflicted: false, message: withOutput(merged.message, merged.output) };
    }

    if (merged.ok) {
      try {
        const push = await runPush(this.exec, containerId, {
          featureBranch: session.featureBranch,
          timeoutMs: this.config.pushTimeoutMs,
        });
        if (!push.ok) return { ok: false, conflicted: false, message: withOutput(push.message, push.stderr) };
      } catch (cause) {
        return { ok: false, conflicted: false, message: `Pushing "${session.featureBranch}" failed: ${describe(cause)}` };
      }
    }

    return { ok: true, conflicted: merged.conflicted, message: merged.message };
  }

  /**
   * Lets go of a pull request nothing holds as a draft any more: catches the
   * branch up when it still sits on the parent's, moves the pull request to
   * the PR target and marks it ready for review. Answers null when that is
   * done (or there was nothing to do), and why not otherwise. Never throws.
   *
   * A session whose parent is still unmerged is left alone: that is the
   * draft doing its job.
   */
  release(session: Session): Promise<string | null> {
    return this.locked(session.id, () => this.releaseNow(session));
  }

  private async releaseNow(session: Session): Promise<string | null> {
    const current = getSession(this.db, session.id) ?? session;
    if (draftHeldFor(this.db, current) !== null) return null;
    if (current.prUrl === null) return null;

    const token = getGithubToken(this.db);
    if (token === null) return 'No GitHub token is configured, so the pull request could not be released.';
    const repository = getRepository(this.db, current.repositoryId);
    if (repository === null || !isValidGithubSlug(repository.githubSlug)) {
      return 'This session’s repository has no usable GitHub slug, so the pull request could not be released.';
    }
    const number = pullRequestNumber(current.prUrl);
    if (number === null) return `"${current.prUrl}" is not a pull request URL.`;

    let caught: CatchUpResult | null = null;
    if (needsCatchUp(this.db, current)) {
      caught = await this.mergeTarget(current);
      if (!caught.ok) return caught.message;
    }

    try {
      const pullRequest = await this.github.pullRequest(token, repository.githubSlug, number);
      // Merged or closed by somebody meanwhile: nothing left to release.
      if (pullRequest.state !== 'open') return null;
      if (pullRequest.baseRef !== current.prTargetBranch) {
        await this.github.setBase(token, repository.githubSlug, number, current.prTargetBranch);
      }
      if (pullRequest.draft) {
        if (pullRequest.nodeId === null) {
          return `Pull request #${String(number)} is a draft, but GitHub did not return an id for it, so it could not be marked ready for review.`;
        }
        await this.github.markReady(token, pullRequest.nodeId);
      }
    } catch (cause) {
      const detail = cause instanceof GithubApiError ? cause.message : describe(cause);
      return `The pull request could not be moved to "${current.prTargetBranch}" and marked ready: ${detail}`;
    }
    if (caught !== null) this.recordCaughtUp(current, caught);

    logger.info('stacked pull request released', {
      session: current.id,
      name: current.name,
      number,
      target: current.prTargetBranch,
    });
    return null;
  }

  /**
   * Releases every open pull request whose draft nothing holds any more: the
   * parent was merged, deleted or unlinked since the delivery ended. Called
   * from the PR sync's tick, right after it noticed the merges. A failure is
   * written on the session and tried again on the next tick. Returns how many
   * were released.
   */
  async sweep(): Promise<number> {
    let released = 0;
    for (const session of listStackedSessions(this.db)) {
      if (session.status !== 'pr-open' || session.prUrl === null) continue;
      if (session.stackedOn === session.prTargetBranch) continue;
      if (draftHeldFor(this.db, session) !== null) continue;

      const parent = parentOf(this.db, session);
      const failure = await this.release(session);
      if (failure === null) {
        released += 1;
        updateSession(this.db, session.id, { lastError: null });
        continue;
      }
      updateSession(this.db, session.id, {
        lastError: `${parent === null ? 'The session it built after is gone' : `"${parent.name}" was merged`}, but this pull request could not be released yet: ${failure} chief-web tries again on the next pull request sync.`,
      });
      logger.warn('could not release a stacked pull request; trying again next tick', {
        session: session.id,
        name: session.name,
        error: failure,
      });
    }
    return released;
  }
}

export function createStackService(
  config: Pick<Config, 'sessionSetupTimeoutMs' | 'pushTimeoutMs' | 'githubApiUrl' | 'githubGraphqlUrl'>,
  db: Database,
  containers: SessionContainers,
  exec: SessionExecutor,
  github?: StackGithub,
): StackService {
  return new StackService(config, db, containers, exec, github);
}

/** The number in `https://github.com/owner/repo/pull/123`, or null. */
function pullRequestNumber(prUrl: string): number | null {
  const match = /\/pull\/(\d+)(?:[/?#]|$)/.exec(prUrl);
  if (match === null) return null;
  const number = Number.parseInt(match[1] ?? '', 10);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function withOutput(message: string, output: string): string {
  return output === '' ? message : `${message}\n\n${output}`;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
