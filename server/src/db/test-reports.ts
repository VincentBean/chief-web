import { type Database, enumeration, integer, nowIso, type Row, text } from './sqlite.js';

/**
 * What the last test of a session's app found (docs/testing.md).
 *
 * A test story's agent starts the app, tries the change in a browser, and
 * leaves a `report.json` and its screenshots next to the PRD. The build loop
 * reads that file after every attempt that wrote one, normalises it into a
 * {@link TestReport}, and stores it here: one row per session, the newest
 * attempt's. The screenshots stay in the workspace; the report names them.
 */

export const TEST_OUTCOMES = ['passed', 'failed', 'not_possible'] as const;
/** How the test ended: everything worked, something did not, or the app could not be run. */
export type TestOutcome = (typeof TEST_OUTCOMES)[number];

export const TEST_CHECK_RESULTS = ['passed', 'failed', 'skipped'] as const;
export type TestCheckResult = (typeof TEST_CHECK_RESULTS)[number];

/** One thing the agent tried in the running app. */
export interface TestCheck {
  readonly name: string;
  readonly result: TestCheckResult;
  readonly details: string | null;
  /** File names in the report's directory. */
  readonly screenshots: readonly string[];
}

export interface TestScreenshot {
  /** A file name in the report's directory, never a path. */
  readonly file: string;
  readonly caption: string | null;
}

export interface TestReport {
  readonly outcome: TestOutcome;
  readonly summary: string;
  /** How the app was started, in a sentence or a few commands; null when it was not. */
  readonly environment: string | null;
  readonly checks: readonly TestCheck[];
  /** What the agent fixed and committed because a check failed. */
  readonly fixes: readonly string[];
  readonly screenshots: readonly TestScreenshot[];
}

export interface StoredTestReport {
  readonly sessionId: string;
  /** The test story it was written for, `TEST-001`. */
  readonly storyId: string;
  readonly outcome: TestOutcome;
  readonly report: TestReport;
  /** The story attempt that wrote it, 1-based. */
  readonly attempt: number;
  readonly reportedAt: string;
}

export interface SaveTestReportInput {
  readonly sessionId: string;
  readonly storyId: string;
  readonly report: TestReport;
  readonly attempt: number;
}

function mapTestReport(row: Row): StoredTestReport {
  return {
    sessionId: text(row, 'session_id'),
    storyId: text(row, 'story_id'),
    outcome: enumeration(row, 'outcome', TEST_OUTCOMES),
    report: JSON.parse(text(row, 'report')) as TestReport,
    attempt: integer(row, 'attempt'),
    reportedAt: text(row, 'reported_at'),
  };
}

/** Stores `input` as the session's report, replacing the one before it. */
export function saveTestReport(db: Database, input: SaveTestReportInput): StoredTestReport {
  const reportedAt = nowIso();
  db.prepare(
    `INSERT INTO test_reports (session_id, story_id, outcome, report, attempt, reported_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       story_id = excluded.story_id,
       outcome = excluded.outcome,
       report = excluded.report,
       attempt = excluded.attempt,
       reported_at = excluded.reported_at`,
  ).run(input.sessionId, input.storyId, input.report.outcome, JSON.stringify(input.report), input.attempt, reportedAt);
  return {
    sessionId: input.sessionId,
    storyId: input.storyId,
    outcome: input.report.outcome,
    report: input.report,
    attempt: input.attempt,
    reportedAt,
  };
}

export function getTestReport(db: Database, sessionId: string): StoredTestReport | null {
  const row = db.prepare('SELECT * FROM test_reports WHERE session_id = ?').get(sessionId);
  return row === undefined ? null : mapTestReport(row);
}
