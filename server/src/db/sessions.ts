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
} from './sqlite.js';

export const SESSION_STATUSES = [
  'pending',
  'ready',
  'building',
  /** Held by Claude's usage limit: the container and the build slot are kept. */
  'waiting',
  /**
   * The build agent asked the operator a question it cannot answer itself
   * (decisions US-001) and is blocked inside its iteration waiting for one.
   *
   * Nothing has been given up: the agent is alive with its whole context, the
   * container is up, the iteration's own clock is stopped, and the build slot
   * is still counted — so this is `waiting` with a question instead of a
   * timer. The open question is the `decisions` row; answering it puts the
   * session straight back to `building`.
   */
  'deciding',
  'failed',
  /** The build ran to the end; terminal for a session that opened no PR. */
  'finished',
  /**
   * The draft pull request is open and the automatic code review is running
   * over it (US-002). `pr_url` is set, and the pull request stays a draft
   * for as long as the session is anywhere in this chain.
   */
  'reviewing',
  /**
   * The review found something and the feedback run is pushing fixes for it
   * and replying to the threads (US-002). Still a draft pull request; the
   * next stop is `pr-open` once that run is over.
   */
  'fixing',
  /**
   * The build is done and its pull request is open on GitHub, not merged yet
   * (US-001). `pr_url` is set. The sync leaves the session here until GitHub
   * reports the PR merged (`merged`) or closed unmerged (back to `finished`).
   *
   * Reached from `reviewing`/`fixing` once the pull request has been marked
   * ready for review, or straight from delivery when no review was asked for.
   */
  'pr-open',
  /**
   * That pull request was merged on GitHub — terminal, and the one status
   * nothing transitions out of. The build container is removed on the way in,
   * because nothing will ever need it again.
   */
  'merged',
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export const PR_TARGET_BRANCHES = ['develop', 'main'] as const;
export type PrTargetBranch = (typeof PR_TARGET_BRANCHES)[number];

/**
 * Where a `failed` session failed (US-019).
 *
 * Every path to `failed` records one of these next to the human-readable
 * `last_error`, because the stage is what decides how a retry resumes: an
 * `agent`, `prd` or `container_lost` failure is retried by starting the loop
 * again at the first story that is not done, while `push`, `pull_request`,
 * `review` and `feedback` re-run only the delivery of work that is already
 * committed.
 *
 * A clone or setup failure is deliberately not in this list: it leaves the
 * session `pending` with a "Retry setup" action (US-010), never `failed`.
 */
export const FAILURE_STAGES = [
  /** One headless `claude -p` iteration: stalled, timed out, or would not run. */
  'agent',
  /** `prd.md` could no longer be read, so the loop cannot tell what is done. */
  'prd',
  /** `git push` of the feature branch. */
  'push',
  /** Opening the pull request at GitHub. */
  'pull_request',
  /**
   * The automatic code review of the pull request (US-006). The branch is
   * pushed and the pull request is open by the time it runs, so it is a
   * delivery stage: a retry re-runs the review and nothing else.
   */
  'review',
  /**
   * The feedback run the review's findings were handed to (US-006). The pull
   * request is open and reviewed by the time it runs, so it is a delivery
   * stage like the review before it: a retry re-runs the delivery, never a
   * story.
   */
  'feedback',
  /** The session's container disappeared while it was building (US-009). */
  'container_lost',
] as const;
export type FailureStage = (typeof FAILURE_STAGES)[number];

/** What the UI calls a stage, in the operator's words. */
export function failureStageLabel(stage: FailureStage): string {
  switch (stage) {
    case 'agent':
      return 'the agent';
    case 'prd':
      return 'the PRD';
    case 'push':
      return 'the push';
    case 'pull_request':
      return 'the pull request';
    case 'review':
      return 'the code review';
    case 'feedback':
      return 'the feedback run';
    case 'container_lost':
      return 'the container';
  }
}

/**
 * The stages that come after the build (US-006): the work is committed, so a
 * retry re-runs delivery from the step that failed and never the story loop.
 */
export function isDeliveryStage(
  stage: FailureStage | null,
): stage is 'push' | 'pull_request' | 'review' | 'feedback' {
  return (
    stage === 'push' || stage === 'pull_request' || stage === 'review' || stage === 'feedback'
  );
}

/** Thinking efforts Claude Code accepts as `--effort`, lowest first. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isEffortLevel(value: string): value is EffortLevel {
  return (EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * How many of a session's stories may run at the same time (async stories
 * US-001): 1 builds the PRD one story after another, the upper bound keeps a
 * single session from swallowing the machine.
 */
export const MIN_PARALLEL_STORIES = 1;
export const MAX_PARALLEL_STORIES = 10;
export const DEFAULT_PARALLEL_STORIES = 3;

export function isValidMaxParallelStories(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_PARALLEL_STORIES &&
    value <= MAX_PARALLEL_STORIES
  );
}

/** Session names are slugs: letters, numbers, hyphens and underscores. */
export const SESSION_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface Session {
  readonly id: string;
  readonly repositoryId: string;
  readonly name: string;
  readonly status: SessionStatus;
  readonly baseBranch: string;
  readonly featureBranch: string;
  readonly prTargetBranch: PrTargetBranch;
  /** UTC ISO timestamp the build should start at, or null when unscheduled. */
  readonly scheduledStartAt: string | null;
  readonly containerId: string | null;
  readonly prUrl: string | null;
  readonly lastError: string | null;
  /** Which step failed, whenever the status is `failed` (US-019). */
  readonly failureStage: FailureStage | null;
  /**
   * UTC ISO timestamp a `waiting` session may resume at — the far end of the
   * usage-limit hold (US-003) — and null for every other status.
   */
  readonly waitingUntil: string | null;
  /**
   * Whether the pull request this session opens should get an automatic code
   * review (US-003). Stored as 0/1; false for every session created before the
   * feature existed.
   */
  readonly codeReview: boolean;
  /**
   * Whether delivery opens a pull request for this session (pull-request
   * US-002), or only pushes the feature branch. Stored as 0/1; true for every
   * session created before the feature existed.
   */
  readonly openPullRequest: boolean;
  /**
   * Whether the last delivery ended by pushing the feature branch without
   * opening a pull request, because {@link openPullRequest} was off. Stored as
   * 0/1. It is what tells that ending apart from a recurring-task run that
   * committed nothing: both finish with no pull request.
   */
  readonly pushedOnly: boolean;
  /**
   * The recurring task this session is a run of (US-001), and null for every
   * session a human started. Nulled if that task is deleted; the run itself is
   * an ordinary session and outlives it.
   */
  readonly recurringTaskId: string | null;
  /**
   * The functional description of this branch, written by the description
   * agent for the pull request body (US-003), and null until one has been.
   *
   * Kept on the session so a retried delivery reuses it: the description costs
   * an agent run, the branch it described has not changed, and the pull request
   * body is written once.
   */
  readonly prDescription: string | null;
  /**
   * How to check the change by hand: numbered steps the description agent
   * writes next to the description, posted on the Plane story when it moves to
   * review. Null until written, and when the pass did not write any.
   */
  readonly testInstructions: string | null;
  /**
   * The feedback this session was started from (voice feedback US-001): what
   * the operator said or typed about the running app, kept on the session so
   * planning, a resume in the terminal and the session page can all read it.
   * Null for every session that was not started from feedback.
   */
  readonly feedback: string | null;
  /**
   * The thinking effort every launch of this session runs at (thinking effort
   * US-002), or null to follow the global default.
   */
  readonly effort: EffortLevel | null;
  /**
   * The Claude account every container of this session mounts (multiple
   * accounts US-009), or null to follow the default account.
   */
  readonly claudeAccountId: string | null;
  /**
   * The account its container mounts instead while its own account is on a
   * usage-limit hold (multiple accounts US-015), or null when it runs on its
   * own. Written by the orchestrator at each agent launch.
   */
  readonly failoverClaudeAccountId: string | null;
  /**
   * The account the automatic choice last launched the session's agent work
   * on, while it is pinned to no account (neither its own nor a pinned
   * default); null otherwise, and before its first launch. Written by the
   * orchestrator at each agent launch.
   */
  readonly automaticClaudeAccountId: string | null;
  /**
   * A PRD handed over with the session (send-to-chief US-006) that is still
   * waiting for a successful setup to be written into the clone; null once
   * it has been, and for every session created without one.
   */
  readonly pendingPrd: string | null;
  /**
   * The most stories of this session the scheduler runs at once (async
   * stories US-001), always within {@link MIN_PARALLEL_STORIES}–
   * {@link MAX_PARALLEL_STORIES}. Read each time a story is started, so a
   * change during a build never stops an agent that is already running.
   */
  readonly maxParallelStories: number;
  /**
   * The session this one builds after (docs/sessions.md#building-after-another-session),
   * or null. It starts only once that one is built, branches off its branch,
   * and keeps its pull request a draft until that one is merged.
   */
  readonly parentSessionId: string | null;
  /**
   * The branch the feature branch was last put on top of: the parent's
   * branch when the first build started, then the PR target once the parent
   * was merged and the target merged in. Null until the first build of a
   * session with a parent, and for every session without one.
   */
  readonly stackedOn: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateSessionInput {
  readonly repositoryId: string;
  readonly name: string;
  readonly baseBranch: string;
  readonly prTargetBranch: PrTargetBranch;
  /** Defaults to `chief/<name>`, mirroring chief's branch convention. */
  readonly featureBranch?: string;
  readonly status?: SessionStatus;
  readonly scheduledStartAt?: string | null;
  /** Defaults to false: a session asks for a review only when it says so. */
  readonly codeReview?: boolean;
  /** Defaults to true: delivery opened a pull request before this was a choice. */
  readonly openPullRequest?: boolean;
  /** Set only by the scheduler when firing a recurring task (US-001). */
  readonly recurringTaskId?: string | null;
  /** The feedback the session was started from; defaults to null. */
  readonly feedback?: string | null;
  /** The thinking effort; defaults to null, the global default. */
  readonly effort?: EffortLevel | null;
  /** The Claude account; defaults to null, the default account. */
  readonly claudeAccountId?: string | null;
  /** A PRD to write into the clone once setup succeeds; defaults to null. */
  readonly pendingPrd?: string | null;
  /** Defaults to {@link DEFAULT_PARALLEL_STORIES}. */
  readonly maxParallelStories?: number;
  /** The session this one builds after; defaults to null. */
  readonly parentSessionId?: string | null;
}

export interface UpdateSessionInput {
  readonly name?: string;
  readonly status?: SessionStatus;
  readonly baseBranch?: string;
  readonly featureBranch?: string;
  readonly prTargetBranch?: PrTargetBranch;
  readonly scheduledStartAt?: string | null;
  readonly containerId?: string | null;
  readonly prUrl?: string | null;
  readonly lastError?: string | null;
  readonly failureStage?: FailureStage | null;
  readonly waitingUntil?: string | null;
  readonly codeReview?: boolean;
  readonly openPullRequest?: boolean;
  readonly pushedOnly?: boolean;
  readonly recurringTaskId?: string | null;
  readonly prDescription?: string | null;
  readonly testInstructions?: string | null;
  readonly feedback?: string | null;
  readonly effort?: EffortLevel | null;
  readonly claudeAccountId?: string | null;
  readonly failoverClaudeAccountId?: string | null;
  readonly automaticClaudeAccountId?: string | null;
  readonly pendingPrd?: string | null;
  readonly maxParallelStories?: number;
  readonly parentSessionId?: string | null;
  readonly stackedOn?: string | null;
}

export interface ListSessionsFilter {
  readonly repositoryId?: string;
  readonly status?: SessionStatus;
}

const COLUMNS: Record<keyof UpdateSessionInput, string> = {
  name: 'name',
  status: 'status',
  baseBranch: 'base_branch',
  featureBranch: 'feature_branch',
  prTargetBranch: 'pr_target_branch',
  scheduledStartAt: 'scheduled_start_at',
  containerId: 'container_id',
  prUrl: 'pr_url',
  lastError: 'last_error',
  failureStage: 'failure_stage',
  waitingUntil: 'waiting_until',
  codeReview: 'code_review',
  openPullRequest: 'open_pull_request',
  pushedOnly: 'pushed_only',
  recurringTaskId: 'recurring_task_id',
  prDescription: 'pr_description',
  testInstructions: 'test_instructions',
  feedback: 'feedback',
  effort: 'effort',
  claudeAccountId: 'claude_account_id',
  failoverClaudeAccountId: 'failover_claude_account_id',
  automaticClaudeAccountId: 'automatic_claude_account_id',
  pendingPrd: 'pending_prd',
  maxParallelStories: 'max_parallel_stories',
  parentSessionId: 'parent_session_id',
  stackedOn: 'stacked_on',
};

export function isValidSessionName(name: string): boolean {
  return SESSION_NAME_PATTERN.test(name);
}

function assertValidMaxParallelStories(value: number): void {
  if (!isValidMaxParallelStories(value)) {
    throw new Error(
      `Invalid maxParallelStories ${value}: use an integer from ${MIN_PARALLEL_STORIES} to ${MAX_PARALLEL_STORIES}`,
    );
  }
}

function assertValidSessionName(name: string): void {
  if (!isValidSessionName(name)) {
    throw new Error(
      `Invalid session name "${name}": use letters, numbers, hyphens and underscores only`,
    );
  }
}

/** SQLite has no boolean type; flags are stored as 0/1 integers. */
function sqlBoolean(value: boolean): number {
  return value ? 1 : 0;
}

export function featureBranchFor(name: string): string {
  return `chief/${name}`;
}

function failureStageOf(row: Row): FailureStage | null {
  const value = nullableText(row, 'failure_stage');
  if (value === null) return null;
  if (!(FAILURE_STAGES as readonly string[]).includes(value)) {
    throw new Error(`Unexpected value for column "failure_stage": ${JSON.stringify(value)}`);
  }
  return value as FailureStage;
}

/**
 * A stored effort that is not one of {@link EFFORT_LEVELS} — hand-edited, or
 * from a level Claude Code has since dropped — reads as null, so a launch
 * falls back to the default instead of passing an unknown `--effort`.
 */
function effortOf(row: Row): EffortLevel | null {
  const value = nullableText(row, 'effort');
  return value !== null && isEffortLevel(value) ? value : null;
}

/**
 * A stored limit outside {@link MIN_PARALLEL_STORIES}–{@link MAX_PARALLEL_STORIES}
 * — only reachable by hand-editing the row — reads as the default, so the
 * scheduler never runs zero stories or an unbounded number of them.
 */
function maxParallelStoriesOf(row: Row): number {
  const value = integer(row, 'max_parallel_stories');
  return isValidMaxParallelStories(value) ? value : DEFAULT_PARALLEL_STORIES;
}

export function mapSession(row: Row): Session {
  return {
    id: text(row, 'id'),
    repositoryId: text(row, 'repository_id'),
    name: text(row, 'name'),
    status: enumeration(row, 'status', SESSION_STATUSES),
    baseBranch: text(row, 'base_branch'),
    featureBranch: text(row, 'feature_branch'),
    prTargetBranch: enumeration(row, 'pr_target_branch', PR_TARGET_BRANCHES),
    scheduledStartAt: nullableText(row, 'scheduled_start_at'),
    containerId: nullableText(row, 'container_id'),
    prUrl: nullableText(row, 'pr_url'),
    lastError: nullableText(row, 'last_error'),
    failureStage: failureStageOf(row),
    waitingUntil: nullableText(row, 'waiting_until'),
    codeReview: integer(row, 'code_review') === 1,
    openPullRequest: integer(row, 'open_pull_request') !== 0,
    pushedOnly: integer(row, 'pushed_only') === 1,
    recurringTaskId: nullableText(row, 'recurring_task_id'),
    prDescription: nullableText(row, 'pr_description'),
    testInstructions: nullableText(row, 'test_instructions'),
    feedback: nullableText(row, 'feedback'),
    effort: effortOf(row),
    claudeAccountId: nullableText(row, 'claude_account_id'),
    failoverClaudeAccountId: nullableText(row, 'failover_claude_account_id'),
    automaticClaudeAccountId: nullableText(row, 'automatic_claude_account_id'),
    pendingPrd: nullableText(row, 'pending_prd'),
    maxParallelStories: maxParallelStoriesOf(row),
    parentSessionId: nullableText(row, 'parent_session_id'),
    stackedOn: nullableText(row, 'stacked_on'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

export function createSession(db: Database, input: CreateSessionInput): Session {
  assertValidSessionName(input.name);
  if (input.maxParallelStories !== undefined) assertValidMaxParallelStories(input.maxParallelStories);

  const now = nowIso();
  const session: Session = {
    id: randomUUID(),
    repositoryId: input.repositoryId,
    name: input.name,
    status: input.status ?? 'pending',
    baseBranch: input.baseBranch,
    featureBranch: input.featureBranch ?? featureBranchFor(input.name),
    prTargetBranch: input.prTargetBranch,
    scheduledStartAt: input.scheduledStartAt ?? null,
    containerId: null,
    prUrl: null,
    lastError: null,
    failureStage: null,
    waitingUntil: null,
    codeReview: input.codeReview ?? false,
    openPullRequest: input.openPullRequest ?? true,
    pushedOnly: false,
    recurringTaskId: input.recurringTaskId ?? null,
    prDescription: null,
    testInstructions: null,
    feedback: input.feedback ?? null,
    effort: input.effort ?? null,
    claudeAccountId: input.claudeAccountId ?? null,
    failoverClaudeAccountId: null,
    automaticClaudeAccountId: null,
    pendingPrd: input.pendingPrd ?? null,
    maxParallelStories: input.maxParallelStories ?? DEFAULT_PARALLEL_STORIES,
    parentSessionId: input.parentSessionId ?? null,
    stackedOn: null,
    createdAt: now,
    updatedAt: now,
  };

  db.prepare(
    `INSERT INTO sessions
       (id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
        scheduled_start_at, container_id, pr_url, last_error, failure_stage,
        waiting_until, code_review, open_pull_request, recurring_task_id, feedback,
        effort, claude_account_id, pending_prd, max_parallel_stories, parent_session_id,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.id,
    session.repositoryId,
    session.name,
    session.status,
    session.baseBranch,
    session.featureBranch,
    session.prTargetBranch,
    session.scheduledStartAt,
    session.containerId,
    session.prUrl,
    session.lastError,
    session.failureStage,
    session.waitingUntil,
    sqlBoolean(session.codeReview),
    sqlBoolean(session.openPullRequest),
    session.recurringTaskId,
    session.feedback,
    session.effort,
    session.claudeAccountId,
    session.pendingPrd,
    session.maxParallelStories,
    session.parentSessionId,
    session.createdAt,
    session.updatedAt,
  );

  return session;
}

export function getSession(db: Database, id: string): Session | null {
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
  return row ? mapSession(row) : null;
}

export function listSessions(db: Database, filter: ListSessionsFilter = {}): Session[] {
  const conditions: string[] = [];
  const params: Record<string, string> = {};

  if (filter.repositoryId !== undefined) {
    conditions.push('repository_id = :repository_id');
    params[':repository_id'] = filter.repositoryId;
  }
  if (filter.status !== undefined) {
    conditions.push('status = :status');
    params[':status'] = filter.status;
  }

  const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM sessions${where} ORDER BY updated_at DESC`)
    .all(params)
    .map(mapSession);
}

/**
 * Sessions held by Claude's usage limit whose hold has run out (US-006).
 *
 * Ordered the way they will be resumed, and tie-broken on the id exactly as
 * the build queue is: a hold parks every session on the same
 * expiry, so without the tie-break "their existing order" would be no order
 * at all — and the sessions that do not fit under the concurrency cap go on
 * that very queue, where the same comparison has to agree.
 *
 * A `waiting` row with no expiry is due immediately: nothing is holding it.
 */
export function listDueWaitingSessions(db: Database, now: string = nowIso()): Session[] {
  return db
    .prepare(
      `SELECT * FROM sessions
        WHERE status = 'waiting' AND (waiting_until IS NULL OR waiting_until <= ?)
        ORDER BY waiting_until ASC, id ASC`,
    )
    .all(now)
    .map(mapSession);
}

/**
 * Every session held by Claude's usage limit, whether or not its hold has run
 * out (US-008).
 *
 * "Resume now" ends the hold before the hour is up, so the sessions it brings
 * back are exactly the ones {@link listDueWaitingSessions} is still refusing.
 * They come back in the same order, for the same reason: whatever does not fit
 * under the concurrency cap goes on the build queue, where the comparison has
 * to agree.
 */
export function listWaitingSessions(db: Database): Session[] {
  return db
    .prepare(
      `SELECT * FROM sessions
        WHERE status = 'waiting'
        ORDER BY waiting_until ASC, id ASC`,
    )
    .all()
    .map(mapSession);
}

/** Ready sessions whose scheduled start time has passed (US-017). */
export function listDueScheduledSessions(db: Database, now: string = nowIso()): Session[] {
  return db
    .prepare(
      `SELECT * FROM sessions
        WHERE status = 'ready' AND scheduled_start_at IS NOT NULL AND scheduled_start_at <= ?
        ORDER BY scheduled_start_at ASC`,
    )
    .all(now)
    .map(mapSession);
}

/**
 * Whether a schedule was missed: its moment passed while the session was still
 * `pending`, so nothing started it (US-017). The session has to be marked ready
 * before it can build, and doing so starts it there and then.
 */
export function isScheduleMissed(
  session: Pick<Session, 'status' | 'scheduledStartAt'>,
  now: string = nowIso(),
): boolean {
  return (
    session.status === 'pending' &&
    session.scheduledStartAt !== null &&
    session.scheduledStartAt <= now
  );
}

/**
 * The sessions that build after this one, oldest first
 * (docs/sessions.md#building-after-another-session).
 */
export function listChildSessions(db: Database, parentSessionId: string): Session[] {
  return db
    .prepare('SELECT * FROM sessions WHERE parent_session_id = ? ORDER BY created_at ASC, id ASC')
    .all(parentSessionId)
    .map(mapSession);
}

/**
 * Every session whose branch was put on top of another branch: a parent's,
 * or the PR target once it caught up. The PR sync sweeps these for pull
 * requests nothing holds as a draft any more.
 */
export function listStackedSessions(db: Database): Session[] {
  return db
    .prepare('SELECT * FROM sessions WHERE stacked_on IS NOT NULL ORDER BY created_at ASC, id ASC')
    .all()
    .map(mapSession);
}

export function countSessionsByStatus(db: Database, status: SessionStatus): number {
  const row = db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE status = ?').get(status);
  return row ? integer(row, 'count') : 0;
}

export function countSessionsForRepository(db: Database, repositoryId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM sessions WHERE repository_id = ?')
    .get(repositoryId);
  return row ? integer(row, 'count') : 0;
}

/** Applies the provided fields only; returns the updated row, or null if absent. */
export function updateSession(
  db: Database,
  id: string,
  patch: UpdateSessionInput,
): Session | null {
  if (patch.name !== undefined) assertValidSessionName(patch.name);
  if (patch.maxParallelStories !== undefined) {
    assertValidMaxParallelStories(patch.maxParallelStories);
  }

  const assignments: string[] = [];
  const params: Record<string, string | number | null> = { ':id': id, ':updated_at': nowIso() };

  for (const [field, column] of Object.entries(COLUMNS)) {
    const value = patch[field as keyof UpdateSessionInput];
    if (value === undefined) continue;
    assignments.push(`${column} = :${column}`);
    params[`:${column}`] = typeof value === 'boolean' ? sqlBoolean(value) : value;
  }

  if (assignments.length > 0) {
    assignments.push('updated_at = :updated_at');
    db.prepare(`UPDATE sessions SET ${assignments.join(', ')} WHERE id = :id`).run(params);
  }

  return getSession(db, id);
}

/**
 * Moves a session to `failed` with both halves of the diagnosis: the sentence
 * the operator reads, and the stage a retry resumes from (US-019). Every path
 * to `failed` goes through here, so neither half can be forgotten.
 */
export function failSession(
  db: Database,
  id: string,
  stage: FailureStage,
  message: string,
): Session | null {
  return updateSession(db, id, { status: 'failed', lastError: message, failureStage: stage });
}

/** Deletes a session and, by cascade, its stories. */
export function deleteSession(db: Database, id: string): boolean {
  return changeCount(db.prepare('DELETE FROM sessions WHERE id = ?').run(id)) > 0;
}
