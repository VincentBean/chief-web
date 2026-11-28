import { randomUUID } from 'node:crypto';

import {
  changeCount,
  type Database,
  enumeration,
  integer,
  nowIso,
  nullableText,
  type Row,
  text,
  withTransaction,
} from './sqlite.js';

/**
 * Headless planning drafts (headless planning A1).
 *
 * A pending session can be planned without a terminal: a one-shot `claude -p`
 * researches the code, writes `prd.md`, and ends with the questions it could
 * not settle on its own. The operator answers them on the session page, and
 * each round of answers resumes the same Claude conversation. One row per
 * session says where that stands; the questions are rows of their own so a
 * round's answers survive a restart and the history of what was decided stays
 * readable.
 */
export const PLANNING_DRAFT_STATES = [
  /** Asked for, waiting on a free planning slot. */
  'queued',
  /** The planner is running. */
  'drafting',
  /** The planner finished with questions only the operator can answer. */
  'questions',
  /** The planner finished with nothing left open. */
  'done',
  /** The planner could not finish; `last_error` says why. */
  'failed',
  /** The server stopped while the planner ran. */
  'interrupted',
  /** The Claude account hit its usage limit; retried once the hold ends. */
  'held',
] as const;
export type PlanningDraftState = (typeof PLANNING_DRAFT_STATES)[number];

export interface PlanningDraft {
  readonly sessionId: string;
  /** The planner's Claude session id, once its first run reported one. */
  readonly claudeSessionId: string | null;
  readonly state: PlanningDraftState;
  /** How many runs have finished with an answer; the next questions are this round. */
  readonly round: number;
  /** What the next run is told; `null` once it has been sent and answered. */
  readonly pendingPrompt: string | null;
  /** The operator's description the draft started from, if any. */
  readonly context: string | null;
  /** The story brief in the workspace, relative to the clone, if any. */
  readonly briefPath: string | null;
  readonly lastError: string | null;
  readonly startedAt: string;
  readonly updatedAt: string;
}

export const PLANNING_QUESTION_STATUSES = ['open', 'answered', 'dismissed'] as const;
export type PlanningQuestionStatus = (typeof PLANNING_QUESTION_STATUSES)[number];

export interface PlanningQuestion {
  readonly id: string;
  readonly sessionId: string;
  readonly round: number;
  readonly position: number;
  readonly question: string;
  readonly context: string | null;
  readonly options: readonly string[];
  readonly recommendation: string | null;
  readonly status: PlanningQuestionStatus;
  readonly answer: string | null;
  readonly askedAt: string;
  readonly answeredAt: string | null;
}

export interface PlanningQuestionInput {
  readonly question: string;
  readonly context?: string | null;
  readonly options?: readonly string[];
  readonly recommendation?: string | null;
}

export interface UpdatePlanningDraftInput {
  readonly claudeSessionId?: string | null;
  readonly state?: PlanningDraftState;
  readonly round?: number;
  readonly pendingPrompt?: string | null;
  readonly lastError?: string | null;
}

export function mapPlanningDraft(row: Row): PlanningDraft {
  return {
    sessionId: text(row, 'session_id'),
    claudeSessionId: nullableText(row, 'claude_session_id'),
    state: enumeration(row, 'state', PLANNING_DRAFT_STATES),
    round: integer(row, 'round'),
    pendingPrompt: nullableText(row, 'pending_prompt'),
    context: nullableText(row, 'context'),
    briefPath: nullableText(row, 'brief_path'),
    lastError: nullableText(row, 'last_error'),
    startedAt: text(row, 'started_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

export function mapPlanningQuestion(row: Row): PlanningQuestion {
  return {
    id: text(row, 'id'),
    sessionId: text(row, 'session_id'),
    round: integer(row, 'round'),
    position: integer(row, 'position'),
    question: text(row, 'question'),
    context: nullableText(row, 'context'),
    options: parseOptions(nullableText(row, 'options')),
    recommendation: nullableText(row, 'recommendation'),
    status: enumeration(row, 'status', PLANNING_QUESTION_STATUSES),
    answer: nullableText(row, 'answer'),
    askedAt: text(row, 'asked_at'),
    answeredAt: nullableText(row, 'answered_at'),
  };
}

export function getPlanningDraft(db: Database, sessionId: string): PlanningDraft | null {
  const row = db.prepare('SELECT * FROM planning_drafts WHERE session_id = ?').get(sessionId);
  return row === undefined ? null : mapPlanningDraft(row);
}

/**
 * Starts a session's draft over: a fresh row in `queued` carrying `prompt`,
 * with every question of an earlier draft dismissed. The Claude session id is
 * dropped too — a new draft is a new conversation.
 */
export function createPlanningDraft(
  db: Database,
  sessionId: string,
  prompt: string,
  origin: { readonly context?: string | null; readonly briefPath?: string | null } = {},
): PlanningDraft {
  const now = nowIso();
  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO planning_drafts (
         session_id, claude_session_id, state, round, pending_prompt, context, brief_path,
         last_error, started_at, updated_at
       ) VALUES (?, NULL, 'queued', 0, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         claude_session_id = NULL, state = 'queued', round = 0, pending_prompt = excluded.pending_prompt,
         context = excluded.context, brief_path = excluded.brief_path,
         last_error = NULL, started_at = excluded.started_at, updated_at = excluded.updated_at`,
    ).run(sessionId, prompt, origin.context ?? null, origin.briefPath ?? null, now, now);
    db.prepare(
      "UPDATE planning_questions SET status = 'dismissed', answered_at = ? WHERE session_id = ? AND status = 'open'",
    ).run(now, sessionId);
  });
  return getPlanningDraft(db, sessionId) as PlanningDraft;
}

export function updatePlanningDraft(
  db: Database,
  sessionId: string,
  input: UpdatePlanningDraftInput,
): PlanningDraft | null {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  const set = (column: string, value: string | number | null): void => {
    sets.push(`${column} = ?`);
    values.push(value);
  };
  if (input.claudeSessionId !== undefined) set('claude_session_id', input.claudeSessionId);
  if (input.state !== undefined) set('state', input.state);
  if (input.round !== undefined) set('round', input.round);
  if (input.pendingPrompt !== undefined) set('pending_prompt', input.pendingPrompt);
  if (input.lastError !== undefined) set('last_error', input.lastError);
  set('updated_at', nowIso());
  db.prepare(`UPDATE planning_drafts SET ${sets.join(', ')} WHERE session_id = ?`).run(...values, sessionId);
  return getPlanningDraft(db, sessionId);
}

/** Drafts in any of `states`, oldest update first — the order a queue serves them in. */
export function listPlanningDraftsByState(
  db: Database,
  states: readonly PlanningDraftState[],
): PlanningDraft[] {
  if (states.length === 0) return [];
  const marks = states.map(() => '?').join(', ');
  return db
    .prepare(`SELECT * FROM planning_drafts WHERE state IN (${marks}) ORDER BY updated_at ASC, session_id ASC`)
    .all(...states)
    .map(mapPlanningDraft);
}

/**
 * Marks every draft left `drafting` by a process that is gone as
 * `interrupted`. Returns how many there were.
 */
export function interruptRunningPlanningDrafts(db: Database): number {
  return changeCount(
    db
      .prepare(
        "UPDATE planning_drafts SET state = 'interrupted', last_error = ?, updated_at = ? WHERE state = 'drafting'",
      )
      .run('chief-web restarted while the planner was running.', nowIso()),
  );
}

/** Records one round of questions, in the planner's order. */
export function addPlanningQuestions(
  db: Database,
  sessionId: string,
  round: number,
  questions: readonly PlanningQuestionInput[],
): PlanningQuestion[] {
  const now = nowIso();
  const insert = db.prepare(
    `INSERT INTO planning_questions (
       id, session_id, round, position, question, context, options, recommendation,
       status, answer, asked_at, answered_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, NULL)`,
  );
  withTransaction(db, () => {
    questions.forEach((question, position) => {
      insert.run(
        randomUUID(),
        sessionId,
        round,
        position,
        question.question,
        question.context ?? null,
        question.options === undefined || question.options.length === 0 ? null : JSON.stringify(question.options),
        question.recommendation ?? null,
        now,
      );
    });
  });
  return listPlanningQuestions(db, sessionId).filter((question) => question.round === round);
}

/** Every question of the session's draft, oldest round first, in order. */
export function listPlanningQuestions(db: Database, sessionId: string): PlanningQuestion[] {
  return db
    .prepare('SELECT * FROM planning_questions WHERE session_id = ? ORDER BY round ASC, position ASC')
    .all(sessionId)
    .map(mapPlanningQuestion);
}

export function listOpenPlanningQuestions(db: Database, sessionId: string): PlanningQuestion[] {
  return listPlanningQuestions(db, sessionId).filter((question) => question.status === 'open');
}

/** How many questions are open per session, for the sessions list's badge. */
export function countOpenPlanningQuestionsBySession(db: Database): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of db
    .prepare("SELECT session_id, COUNT(*) AS open FROM planning_questions WHERE status = 'open' GROUP BY session_id")
    .all()) {
    counts.set(text(row, 'session_id'), integer(row, 'open'));
  }
  return counts;
}

/**
 * Closes an open question with the operator's answer. Returns false when it
 * was not open any more, so two answers sent at once cannot both count.
 */
export function answerPlanningQuestion(db: Database, id: string, answer: string): boolean {
  return (
    changeCount(
      db
        .prepare(
          "UPDATE planning_questions SET status = 'answered', answer = ?, answered_at = ? WHERE id = ? AND status = 'open'",
        )
        .run(answer, nowIso(), id),
    ) > 0
  );
}

/** Dismisses whatever is still open, as a change request supersedes it. */
export function dismissOpenPlanningQuestions(db: Database, sessionId: string): number {
  return changeCount(
    db
      .prepare(
        "UPDATE planning_questions SET status = 'dismissed', answered_at = ? WHERE session_id = ? AND status = 'open'",
      )
      .run(nowIso(), sessionId),
  );
}

function parseOptions(raw: string | null): string[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((option): option is string => typeof option === 'string') : [];
  } catch {
    return [];
  }
}
