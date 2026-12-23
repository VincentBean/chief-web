import { GithubApiError, type MergeMethod, type PullRequestMergeability } from './github.js';
import { pause } from './pause.js';

/**
 * "Wait until GitHub will merge it, then merge it": the step a stack merge
 * and a repository's Merge all share. It knows nothing about sessions or
 * jobs; the caller names the pull request and hears about it through
 * {@link MergeWhenReadyInput.onPhase}.
 */

/** The slice of the GitHub API the step needs; tests pass a stub. */
export interface MergeGithub {
  mergeability(token: string, slug: string, number: number): Promise<PullRequestMergeability>;
  merge(token: string, slug: string, number: number, method: MergeMethod, sha: string): Promise<void>;
}

export type MergeWaitPhase =
  | { readonly phase: 'merging' }
  /** GitHub will not merge it yet; `waitingOn` is what it said last. */
  | { readonly phase: 'waiting'; readonly waitingOn: string };

export interface MergeWhenReadyInput {
  readonly token: string;
  readonly slug: string;
  readonly number: number;
  /** How messages name the pull request, such as `#12 of "my session"`. */
  readonly label: string;
  /** The branch it has to target; it is not merged while it targets another. */
  readonly baseBranch: string;
  readonly method: MergeMethod;
  /** How long to wait between looks at a pull request GitHub will not merge yet. */
  readonly pollMs: number;
  /** How long it may take to become mergeable before this gives up. */
  readonly waitMs: number;
  /**
   * Also wait while `mergeable_state` is `unstable`: checks that are not
   * required are failing or still running, and GitHub would merge anyway.
   * Off by default.
   */
  readonly waitWhileUnstable?: boolean;
  /**
   * End at once, as `already-merged` or `closed`, when somebody else merged
   * or closed it. Off by default: such a pull request is then waited for like
   * one GitHub cannot decide on.
   */
  readonly endWhenClosed?: boolean;
  /** Aborting it ends the wait as `stopped`; a merge call already sent is finished. */
  readonly signal?: AbortSignal;
  readonly onPhase?: (phase: MergeWaitPhase) => void;
}

/**
 * How it ended. `message` is a full sentence for the operator.
 *
 * `refused` is every merge call that failed for a reason waiting will not
 * change, one GitHub never answered included; `unreadable` is a pull request
 * whose state could not be read.
 */
export interface MergeOutcome {
  readonly kind:
    | 'merged'
    | 'conflicted'
    | 'refused'
    | 'timed-out'
    | 'unreadable'
    /** Only with `endWhenClosed`. */
    | 'already-merged'
    | 'closed'
    /** Only with `signal`. */
    | 'stopped';
  readonly message: string;
}

/** 405 answers that waiting will not change: the method, or a human review. */
const NOT_WORTH_WAITING =
  /not allowed on this repository|approving review|review is required|changes requested|not up to date/i;

/**
 * Waits until GitHub will merge the pull request and merges it, at the head it
 * just looked at. A pull request GitHub cannot decide on yet, or whose
 * required checks are still running, is looked at again every `pollMs` for up
 * to `waitMs`. Never rejects because of GitHub: every ending is an outcome.
 */
export async function mergeWhenReady(github: MergeGithub, input: MergeWhenReadyInput): Promise<MergeOutcome> {
  const { token, slug, number, label, method } = input;
  const deadline = Date.now() + input.waitMs;
  let last = 'GitHub has not decided whether it can be merged yet.';
  const stopped: MergeOutcome = { kind: 'stopped', message: `${label} was not merged: the merge was stopped.` };
  for (;;) {
    if (input.signal?.aborted === true) return stopped;
    let state: PullRequestMergeability;
    try {
      state = await github.mergeability(token, slug, number);
    } catch (cause) {
      return { kind: 'unreadable', message: `${label} could not be read: ${describe(cause)}` };
    }
    // Asked again after the read, so nothing is merged once it was stopped.
    if (input.signal?.aborted) return stopped;

    if (input.endWhenClosed === true && state.state !== 'open') {
      return state.state === 'merged'
        ? { kind: 'already-merged', message: `${label} was already merged on GitHub.` }
        : { kind: 'closed', message: `${label} was closed without merging.` };
    }

    if (state.mergeable === 'conflicted') {
      return { kind: 'conflicted', message: `${label} conflicts with "${state.baseRef}".` };
    }
    if (state.mergeable === 'clean') {
      const obstacle = obstacleOf(state, input);
      if (obstacle !== null) {
        last = obstacle;
      } else {
        input.onPhase?.({ phase: 'merging' });
        try {
          await github.merge(token, slug, number, method, state.headSha);
          return { kind: 'merged', message: `${label} is merged.` };
        } catch (cause) {
          const detail = describe(cause);
          const status = cause instanceof GithubApiError ? cause.status : undefined;
          if (status !== 405 && status !== 409) return { kind: 'refused', message: `${label} could not be merged: ${detail}` };
          if (NOT_WORTH_WAITING.test(detail)) return { kind: 'refused', message: `GitHub will not merge ${label}: ${detail}` };
          last = detail;
        }
      }
    }

    if (Date.now() >= deadline) {
      return {
        kind: 'timed-out',
        message: `GitHub would not merge ${label} within ${String(Math.round(input.waitMs / 60_000))} minutes: ${last}`,
      };
    }
    input.onPhase?.({ phase: 'waiting', waitingOn: last });
    await pause(input.pollMs, input.signal);
  }
}

/** Why a pull request without conflicts is not to be merged yet; null when it is. */
function obstacleOf(state: PullRequestMergeability, input: MergeWhenReadyInput): string | null {
  if (state.mergeableState === 'draft') return 'It is still a draft on GitHub.';
  if (state.baseRef !== input.baseBranch) return `It still targets "${state.baseRef}".`;
  if (input.waitWhileUnstable === true && state.mergeableState === 'unstable') {
    return 'Its checks are failing or still running.';
  }
  return null;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
