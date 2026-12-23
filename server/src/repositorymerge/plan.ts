import {
  type Database,
  findPrReview,
  findPrRun,
  getQueuedBuild,
  listSessions,
  prRefId,
  type Session,
} from '../db/index.js';
import type { OpenPullRequest } from '../lib/github-review.js';
import { CHIEF_BRANCH_PREFIX, isCandidate } from '../prconflicts/index.js';
import { pullRequestNumberOf } from '../prsync/index.js';
import { draftHeldFor, needsCatchUp } from '../stack/rules.js';

/**
 * What "Merge all" on a repository would merge, in which order, and what it
 * leaves out and why. Decided from a GitHub listing and local rows alone; it
 * changes nothing.
 *
 * A pull request counts as stacked while `draftHeldFor` says so: its branch
 * contains an unmerged parent's work. Merging it without that parent would
 * merge the parent's work along with it, so it is only ever in the list after
 * its parent, and is left out when the parent is.
 *
 * A running conflict fix is no reason to leave a pull request out: Merge all
 * joins that fix instead (prconflicts/wait.ts).
 */

export interface PlannedPullRequest {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly headBranch: string;
  /** The branch it is merged into; a stacked one is moved there first. */
  readonly targetBranch: string;
  /** The session that owns the branch; null when it is gone. */
  readonly sessionId: string | null;
  /** The pull request earlier in the list that its session builds after; null when there is none. */
  readonly parentNumber: number | null;
}

export type LeftOutReason =
  /** A build, delivery, review or feedback run is still going or queued. */
  | 'busy'
  | 'draft'
  /** It targets another branch than it should be merged into. */
  | 'base'
  /** It builds on a session that this would not merge. */
  | 'parent';

export interface LeftOutPullRequest {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly reason: LeftOutReason;
  /** The reason as a sentence to show. */
  readonly message: string;
}

export interface MergePlan {
  /** In merge order. */
  readonly merge: readonly PlannedPullRequest[];
  /** Lowest number first. */
  readonly leftOut: readonly LeftOutPullRequest[];
  /** Open pull requests on other branches or from a fork, which are never touched. */
  readonly others: number;
}

interface Candidate {
  readonly pull: OpenPullRequest;
  readonly session: Session | null;
  /** The unmerged session whose work this branch contains; null when it stands on its own. */
  readonly heldFor: Session | null;
}

type Refusal = Pick<LeftOutPullRequest, 'reason' | 'message'>;

export function planMerge(db: Database, repositoryId: string, pulls: readonly OpenPullRequest[]): MergePlan {
  const sessions = listSessions(db, { repositoryId });
  const candidates = pulls
    .filter(isCandidate)
    .sort((left, right) => left.number - right.number)
    .map((pull): Candidate => {
      const session = sessionOf(sessions, pull);
      return { pull, session, heldFor: session === null ? null : draftHeldFor(db, session) };
    });

  const refusals = new Map<number, Refusal>();
  let included: Candidate[] = [];
  for (const candidate of candidates) {
    const refusal = ownRefusal(db, repositoryId, candidate);
    if (refusal === null) included.push(candidate);
    else refusals.set(candidate.pull.number, refusal);
  }

  // Leaving one out can leave out what builds on it, and so on down the stack.
  for (;;) {
    const sessionIds = new Set(included.map((candidate) => candidate.session?.id));
    const orphans = included.filter(({ heldFor }) => heldFor !== null && !sessionIds.has(heldFor.id));
    if (orphans.length === 0) break;
    for (const { pull, heldFor } of orphans) {
      refusals.set(pull.number, {
        reason: 'parent',
        message: `It builds on "${heldFor?.name ?? ''}", which is not merged yet and is not in this list.`,
      });
    }
    included = included.filter((candidate) => !orphans.includes(candidate));
  }

  return {
    merge: inMergeOrder(included),
    leftOut: candidates.flatMap(({ pull }) => {
      const refusal = refusals.get(pull.number);
      return refusal === undefined ? [] : [{ number: pull.number, title: pull.title, url: pull.url, ...refusal }];
    }),
    others: pulls.length - candidates.length,
  };
}

/** Why a pull request is left out whatever happens to the others; null when nothing about itself stops it. */
function ownRefusal(db: Database, repositoryId: string, { pull, session, heldFor }: Candidate): Refusal | null {
  const busy = busyWith(db, repositoryId, pull.number, session);
  if (busy !== null) return { reason: 'busy', message: busy };

  // Moving a stacked pull request and marking it ready goes through its
  // session, so that session has to be the one that opened it.
  const releasable = heldFor !== null && session !== null && opened(session, pull);
  const target = session?.prTargetBranch ?? null;

  // The parent is merged or gone, but the pull request sync has not moved this
  // one along yet.
  const settling =
    session !== null && session.status === 'pr-open' && opened(session, pull) && needsCatchUp(db, session)
      ? ` The session it built after is merged or gone; chief-web moves it to "${session.prTargetBranch}" and marks it ready on the next pull request sync.`
      : '';

  // `pr-open` is the end of a delivery: in any other status the parent is not
  // the only thing that keeps it a draft.
  if (pull.draft && !(releasable && session.status === 'pr-open')) {
    return { reason: 'draft', message: `It is a draft.${settling}` };
  }

  if (target === null) {
    // Merging it would only move its changes to another chief-web branch, and
    // without a session nothing moves it to the right one.
    return pull.baseRef.startsWith(CHIEF_BRANCH_PREFIX)
      ? { reason: 'base', message: `It targets "${pull.baseRef}", another chief-web branch, and has no session that says where it belongs.` }
      : null;
  }
  if (pull.baseRef === target) return null;
  if (releasable && pull.baseRef === heldFor.featureBranch) return null;
  return {
    reason: 'base',
    message: `It targets "${pull.baseRef}", but its session is meant for "${target}".${settling}`,
  };
}

/** What chief-web is still doing on a pull request, as a sentence; null when nothing. */
export function busyWith(db: Database, repositoryId: string, number: number, session: Session | null): string | null {
  switch (session?.status) {
    case 'reviewing':
      return 'Its code review is still running.';
    case 'fixing':
      return 'Its review findings are still being fixed.';
    case 'building':
    case 'waiting':
    case 'deciding':
      return 'Its session is still being built or delivered.';
    default:
      break;
  }
  if (session !== null && getQueuedBuild(db, 'session', session.id) !== null) {
    return 'Its session is waiting on the build queue.';
  }

  // A stopped or cancelled run goes back to `pending` for good, so only the
  // queue tells one that still has to start.
  const ref = prRefId(repositoryId, number);
  if (findPrReview(db, repositoryId, number)?.status === 'running') return 'A code review of it is still running.';
  if (getQueuedBuild(db, 'pr-review', ref) !== null) return 'A code review of it is waiting on the build queue.';
  if (findPrRun(db, repositoryId, number)?.status === 'running') return 'A feedback run on it is still running.';
  if (getQueuedBuild(db, 'pr-feedback', ref) !== null) return 'A feedback run on it is waiting on the build queue.';
  return null;
}

/**
 * The session a pull request belongs to, by its branch. A merged session only
 * counts for the pull request it opened: a later one on the same branch is
 * not its work.
 */
function sessionOf(sessions: readonly Session[], pull: OpenPullRequest): Session | null {
  const onBranch = sessions.filter((session) => session.featureBranch === pull.headRef);
  return (
    onBranch.find((session) => opened(session, pull)) ??
    onBranch.find((session) => session.status !== 'merged') ??
    null
  );
}

export function opened(session: Session, pull: Pick<OpenPullRequest, 'number'>): boolean {
  return session.prUrl !== null && pullRequestNumberOf(session.prUrl) === pull.number;
}

/** Parents before what builds after them; otherwise the lowest number first. `included` is sorted by number. */
function inMergeOrder(included: readonly Candidate[]): PlannedPullRequest[] {
  const numbers = new Map(
    included.flatMap(({ pull, session }) => (session === null ? [] : [[session.id, pull.number] as const])),
  );
  const parentNumber = ({ session }: Candidate): number | null =>
    session?.parentSessionId == null ? null : (numbers.get(session.parentSessionId) ?? null);

  const left = [...included];
  const placed = new Set<number>();
  const ordered: PlannedPullRequest[] = [];
  while (left.length > 0) {
    const ready = left.findIndex((candidate) => {
      const parent = parentNumber(candidate);
      return parent === null || placed.has(parent);
    });
    // Sessions cannot form a loop (`wouldCycle`); -1 would be one, and then
    // the lowest number goes first rather than this never ending.
    const [next] = left.splice(Math.max(ready, 0), 1);
    if (next === undefined) break;
    placed.add(next.pull.number);
    ordered.push({
      number: next.pull.number,
      title: next.pull.title,
      url: next.pull.url,
      headBranch: next.pull.headRef,
      targetBranch: next.session?.prTargetBranch ?? next.pull.baseRef,
      sessionId: next.session?.id ?? null,
      parentNumber: parentNumber(next),
    });
  }
  return ordered;
}
