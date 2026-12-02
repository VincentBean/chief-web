import { randomUUID } from 'node:crypto';

import { changeCount, type Database, integer, nowIso, nullableText, type Row, text } from './sqlite.js';

/**
 * Plane work items chief-web picked up (Plane B3).
 *
 * One row per work item, written before anything else is done with it, so a
 * story seen in the pick-up state on every tick becomes one session and not
 * one per tick. What chief-web owes Plane — the in-progress move, the review
 * move, the comment when a session ends without a pull request — is a flag
 * each, so a call that failed is simply tried again on the next tick.
 */
export interface PlaneIssue {
  readonly id: string;
  readonly workItemId: string;
  readonly projectId: string;
  /** The human-facing `LEO-198`. */
  readonly ref: string;
  readonly title: string;
  /** The story's page in Plane, when the base URL lets one be built. */
  readonly url: string | null;
  /** `null` before the session exists, and after it was deleted. */
  readonly sessionId: string | null;
  /**
   * The name of the session it became, kept after the session is deleted:
   * a null `sessionId` with a name means "deleted", without one "never created".
   */
  readonly sessionName: string | null;
  readonly pickedAt: string;
  readonly inProgressSynced: boolean;
  readonly reviewSynced: boolean;
  /** Whether the review comment, with the pull request and how to test it, was posted. */
  readonly reviewCommentPosted: boolean;
  /** The comment Plane is owed about how the session ended; `null` when none is. */
  readonly endedCommentOwed: string | null;
  readonly endedCommentPosted: boolean;
  readonly lastError: string | null;
  /** Setup attempts spent on creating its session. */
  readonly attempts: number;
  /** The `reported_at` of the session's test report last posted on the story; `null` before any. */
  readonly testReportPostedFor: string | null;
  /**
   * Screenshots of the report being posted that Plane already holds, as
   * `{ "for": reportedAt, "assets": { file: assetId } }`; `null` when none.
   */
  readonly testReportAssets: string | null;
}

export interface CreatePlaneIssueInput {
  readonly workItemId: string;
  readonly projectId: string;
  readonly ref: string;
  readonly title: string;
  readonly url?: string | null;
}

export interface UpdatePlaneIssueInput {
  readonly sessionId?: string | null;
  readonly sessionName?: string | null;
  readonly inProgressSynced?: boolean;
  readonly reviewSynced?: boolean;
  readonly reviewCommentPosted?: boolean;
  readonly endedCommentOwed?: string | null;
  readonly endedCommentPosted?: boolean;
  readonly lastError?: string | null;
  readonly attempts?: number;
  readonly testReportPostedFor?: string | null;
  readonly testReportAssets?: string | null;
}

export function mapPlaneIssue(row: Row): PlaneIssue {
  return {
    id: text(row, 'id'),
    workItemId: text(row, 'work_item_id'),
    projectId: text(row, 'project_id'),
    ref: text(row, 'ref'),
    title: text(row, 'title'),
    url: nullableText(row, 'url'),
    sessionId: nullableText(row, 'session_id'),
    sessionName: nullableText(row, 'session_name'),
    pickedAt: text(row, 'picked_at'),
    inProgressSynced: integer(row, 'in_progress_synced') === 1,
    reviewSynced: integer(row, 'review_synced') === 1,
    reviewCommentPosted: integer(row, 'review_comment_posted') === 1,
    endedCommentOwed: nullableText(row, 'ended_comment_owed'),
    endedCommentPosted: integer(row, 'ended_comment_posted') === 1,
    lastError: nullableText(row, 'last_error'),
    attempts: integer(row, 'attempts'),
    testReportPostedFor: nullableText(row, 'test_report_posted_for'),
    testReportAssets: nullableText(row, 'test_report_assets'),
  };
}

/**
 * Records a picked-up work item. Returns `null` when it is already tracked —
 * the dedupe the pick-up pass relies on.
 */
export function createPlaneIssue(db: Database, input: CreatePlaneIssueInput): PlaneIssue | null {
  const id = randomUUID();
  const inserted = changeCount(
    db
      .prepare(
        `INSERT INTO plane_issues (id, work_item_id, project_id, ref, title, url, session_id, picked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(work_item_id) DO NOTHING`,
      )
      .run(id, input.workItemId, input.projectId, input.ref, input.title, input.url ?? null, nowIso()),
  );
  return inserted === 0 ? null : getPlaneIssue(db, id);
}

export function getPlaneIssue(db: Database, id: string): PlaneIssue | null {
  const row = db.prepare('SELECT * FROM plane_issues WHERE id = ?').get(id);
  return row === undefined ? null : mapPlaneIssue(row);
}

export function findPlaneIssueByWorkItem(db: Database, workItemId: string): PlaneIssue | null {
  const row = db.prepare('SELECT * FROM plane_issues WHERE work_item_id = ?').get(workItemId);
  return row === undefined ? null : mapPlaneIssue(row);
}

export function findPlaneIssueBySession(db: Database, sessionId: string): PlaneIssue | null {
  const row = db.prepare('SELECT * FROM plane_issues WHERE session_id = ?').get(sessionId);
  return row === undefined ? null : mapPlaneIssue(row);
}

/** Every tracked work item, newest pick first. */
export function listPlaneIssues(db: Database): PlaneIssue[] {
  return db.prepare('SELECT * FROM plane_issues ORDER BY picked_at DESC, id ASC').all().map(mapPlaneIssue);
}

export function updatePlaneIssue(db: Database, id: string, input: UpdatePlaneIssueInput): PlaneIssue | null {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  const set = (column: string, value: string | number | null): void => {
    sets.push(`${column} = ?`);
    values.push(value);
  };
  const flag = (value: boolean): number => (value ? 1 : 0);
  if (input.sessionId !== undefined) set('session_id', input.sessionId);
  if (input.sessionName !== undefined) set('session_name', input.sessionName);
  if (input.inProgressSynced !== undefined) set('in_progress_synced', flag(input.inProgressSynced));
  if (input.reviewSynced !== undefined) set('review_synced', flag(input.reviewSynced));
  if (input.reviewCommentPosted !== undefined) set('review_comment_posted', flag(input.reviewCommentPosted));
  if (input.endedCommentOwed !== undefined) set('ended_comment_owed', input.endedCommentOwed);
  if (input.endedCommentPosted !== undefined) set('ended_comment_posted', flag(input.endedCommentPosted));
  if (input.lastError !== undefined) set('last_error', input.lastError);
  if (input.attempts !== undefined) set('attempts', input.attempts);
  if (input.testReportPostedFor !== undefined) set('test_report_posted_for', input.testReportPostedFor);
  if (input.testReportAssets !== undefined) set('test_report_assets', input.testReportAssets);
  if (sets.length > 0) {
    db.prepare(`UPDATE plane_issues SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }
  return getPlaneIssue(db, id);
}

/** Forgets a tracked work item, so the next tick may pick it up again. */
export function deletePlaneIssue(db: Database, id: string): boolean {
  return changeCount(db.prepare('DELETE FROM plane_issues WHERE id = ?').run(id)) > 0;
}
