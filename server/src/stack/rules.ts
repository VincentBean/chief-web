import { type Database, getSession, type Session, type SessionStatus } from '../db/index.js';

/**
 * Sessions that build after another one (docs/sessions.md#building-after-another-session).
 *
 * A session can name a parent: the session it builds after. Three rules follow,
 * and every one of them is answered here from the two session rows alone, so
 * the build queue, the delivery, the PR sync and the UI cannot disagree:
 *
 * 1. **It starts only once the parent is built**: every story done and the
 *    branch pushed. Until then a start puts it on the build queue, where it
 *    waits without holding a slot.
 * 2. **It branches off the parent's branch.** When its first build starts, its
 *    feature branch is put on top of the parent's, and `stacked_on` records it.
 * 3. **Its pull request stays a draft until the parent is merged**, and targets
 *    the parent's branch until then, so it shows only this session's changes.
 *    Once the parent is merged the PR target is merged into the branch, the
 *    pull request is moved to the target and marked ready.
 */

/**
 * The parent statuses in which its branch is pushed with every story done:
 * the review chain, an open or merged pull request, and a finished delivery.
 * `finished` includes a pull request that was closed without merging; the
 * branch is still there, so the child may build on it.
 */
export const PARENT_BUILT_STATUSES = [
  'reviewing',
  'fixing',
  'pr-open',
  'merged',
  'finished',
] as const satisfies readonly SessionStatus[];

/** Whether a parent counts as built: its branch is pushed with every story done. */
export function isBuilt(session: Pick<Session, 'status'>): boolean {
  return (PARENT_BUILT_STATUSES as readonly SessionStatus[]).includes(session.status);
}

/** The session this one builds after, or null when it has none (or it was deleted). */
export function parentOf(db: Database, session: Pick<Session, 'parentSessionId'>): Session | null {
  return session.parentSessionId === null ? null : getSession(db, session.parentSessionId);
}

/**
 * The parent a session has to wait for before its build may start, or null
 * when it may start now.
 *
 * Only a session whose branch has not been put on top of anything yet waits.
 * Once its first build started it carries the parent's work, so a retry or a
 * resume never waits for the parent again, whatever the parent does next.
 */
export function awaitedParent(
  db: Database,
  session: Pick<Session, 'parentSessionId' | 'stackedOn'>,
): Session | null {
  if (session.parentSessionId === null || session.stackedOn !== null) return null;
  const parent = parentOf(db, session);
  if (parent === null) return null;
  return isBuilt(parent) ? null : parent;
}

/**
 * The branch a session's feature branch has to be put on top of when its
 * first build starts: the parent's branch, or the base branch when the
 * parent's work is already merged into it. Null when there is nothing to do:
 * no parent, or the branch was already put somewhere.
 */
export function stackTarget(
  db: Database,
  session: Pick<Session, 'parentSessionId' | 'stackedOn' | 'baseBranch'>,
): string | null {
  if (session.parentSessionId === null || session.stackedOn !== null) return null;
  const parent = parentOf(db, session);
  if (parent === null) return null;
  return parent.status === 'merged' ? session.baseBranch : parent.featureBranch;
}

/**
 * The unmerged parent a session's pull request is kept a draft for, or null
 * when nothing holds it: no parent, the parent is merged, or the branch was
 * never put on the parent's branch.
 */
export function draftHeldFor(
  db: Database,
  session: Pick<Session, 'parentSessionId' | 'stackedOn'>,
): Session | null {
  const parent = parentOf(db, session);
  if (parent === null || parent.status === 'merged') return null;
  return session.stackedOn === parent.featureBranch ? parent : null;
}

/**
 * Whether the branch still sits on a branch other than its own base or PR
 * target with nothing holding it there: the parent was merged, deleted or
 * unlinked. Such a branch has to catch up with the PR target (merge it in)
 * before its pull request can be moved there and marked ready.
 */
export function needsCatchUp(
  db: Database,
  session: Pick<Session, 'parentSessionId' | 'stackedOn' | 'baseBranch' | 'prTargetBranch'>,
): boolean {
  const on = session.stackedOn;
  if (on === null || on === session.prTargetBranch || on === session.baseBranch) return false;
  return draftHeldFor(db, session) === null;
}

/**
 * The branch the session's pull request targets right now: the parent's
 * branch while the draft is held for it, otherwise the PR target.
 */
export function pullRequestBase(
  db: Database,
  session: Pick<Session, 'parentSessionId' | 'stackedOn' | 'prTargetBranch'>,
): string {
  return draftHeldFor(db, session)?.featureBranch ?? session.prTargetBranch;
}

/**
 * Whether making `parentId` the parent of `sessionId` would close a loop:
 * walking up from the would-be parent reaches the session itself.
 */
export function wouldCycle(db: Database, sessionId: string, parentId: string): boolean {
  const seen = new Set<string>();
  let current: string | null = parentId;
  while (current !== null) {
    if (current === sessionId) return true;
    if (seen.has(current)) return true;
    seen.add(current);
    current = getSession(db, current)?.parentSessionId ?? null;
  }
  return false;
}
