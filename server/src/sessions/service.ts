import fs from 'node:fs';
import path from 'node:path';

import type { Config } from '../config.js';
import {
  buildQueuePosition,
  countStories,
  createSession,
  type Database,
  deleteSession,
  type EffortLevel,
  type FailureStage,
  featureBranchFor,
  getClaudeAccount,
  findPlaneIssueBySession,
  getPlanningDraft,
  getQueuedBuild,
  getRecurringTask,
  getRepository,
  getSession,
  isScheduleMissed,
  isValidSessionName,
  listChildSessions,
  listOpenPlanningQuestions,
  listSessions,
  listStories,
  nowIso,
  type PlanningDraftState,
  type PrTargetBranch,
  removeQueuedBuild,
  type Session,
  type SessionStatus,
  type Story,
  type StoryCounts,
  type StoryInput,
  syncStories,
  updateSession,
} from '../db/index.js';
import { logger } from '../lib/logger.js';
import type { SessionContainerView, SessionStartOptions } from '../orchestrator/index.js';
import { removeSessionWorkspace, sessionRepoDir, writeSessionFile } from '../orchestrator/index.js';
import {
  agentLogPathFor,
  type PrdStatus,
  type PrdStory,
  prdPathFor,
  progressPathFor,
  readPrdDocument,
} from '../prd/index.js';
import {
  claudeAccountSignedIn,
  getCodeReviewDefault,
  getExplicitDefaultClaudeAccountId,
} from '../settings/index.js';
import { hasPrivateKey } from '../ssh/index.js';
import { awaitedParent, draftHeldFor, wouldCycle } from '../stack/rules.js';
import { runSessionSetup, type SessionExecutor, type SetupResult } from './setup.js';
import type { VoiceEventSink } from '../voice/events.js';

/**
 * Session creation and repository setup (US-010).
 *
 * Creating a session is two things that can fail independently: a row, and a
 * container with a clone in it. The row is written first and always survives —
 * a failed clone leaves the session `pending` with the reason stored on it and
 * a "Retry setup" action, never a half-created session the user has to clean up
 * by hand.
 */

/** A failure with the HTTP status and error code the route should answer with. */
export class SessionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SessionError';
  }
}

/** The slice of the orchestrator (US-009) session setup drives. */
export interface SessionContainers {
  start(session: Session, options?: SessionStartOptions): Promise<SessionContainerView>;
  remove(sessionId: string): Promise<void>;
}

/**
 * The processes a deletion has to unwind before the container and the
 * workspace can go (US-015).
 *
 * They are declared here as one-method seams rather than imported, because
 * both services are built *after* this one — and because a `SessionService`
 * without them (every test that never builds or plans) then simply has nothing
 * to stop.
 */
export interface SessionLifecycle {
  /** The Ralph loop (US-013): signalled, and awaited, before anything is removed. */
  readonly builds?: { stop(sessionId: string): Promise<unknown> };
  /** The planning terminal (US-011): closed so no exec is left attached. */
  readonly planning?: { stop(sessionId: string): Promise<unknown> };
  /**
   * The scheduler (US-017), so a schedule missed while the session was still
   * pending is honoured the instant "Mark ready" makes it startable, instead
   * of waiting for the next poll.
   */
  readonly scheduler?: { fire(sessionId: string): Promise<boolean> };
  /**
   * Headless planning drafts (headless planning A2): a session is not marked
   * ready under a planner that is still writing its PRD, and deleting one
   * stops the planner first. A thunk-free seam for the same reason as the
   * others above.
   */
  readonly drafts?: {
    isDrafting(sessionId: string): boolean;
    cancel(sessionId: string): Promise<unknown>;
  };
  /**
   * The test environment (docs/testing.md): deleting a session removes its
   * Docker-in-Docker sidecar and the volume with the images it pulled.
   */
  readonly testEnvironments?: { discard(sessionId: string): Promise<unknown> };
}

/** A session as the API returns it. */
export interface SessionView {
  readonly id: string;
  readonly repositoryId: string;
  /** Denormalised for the UI, which lists sessions across repositories. */
  readonly repositoryName: string;
  readonly name: string;
  readonly status: SessionStatus;
  readonly baseBranch: string;
  readonly featureBranch: string;
  readonly prTargetBranch: PrTargetBranch;
  readonly scheduledStartAt: string | null;
  /**
   * True when the scheduled moment passed while the session was still
   * `pending`, so nothing started it. The UI says so, and marking the session
   * ready starts it there and then.
   */
  readonly scheduleMissed: boolean;
  /**
   * Where the session's headless planning draft stands (headless planning
   * A5), for the list's "N questions" badge; `null` when it has none.
   */
  readonly planningDraft: { readonly state: PlanningDraftState; readonly openQuestions: number } | null;
  /** The Plane story this session was picked up from (Plane B5); null for any other session. */
  readonly plane: { readonly ref: string; readonly url: string | null } | null;
  /** UTC ISO time the session joined the unified build queue (US-001). */
  readonly queuedAt: string | null;
  /**
   * 1-based place in the FIFO build queue (US-018), or `null` when the session
   * is not waiting for a slot. The dashboard shows it as "Queued (#2)".
   */
  readonly queuePosition: number | null;
  readonly containerId: string | null;
  /**
   * The recurring task this session is a run of (US-004), or `null` for a
   * session somebody created by hand. The UI reads it to explain a run that
   * finished without a pull request because it changed nothing (US-006), and
   * to link the run back to the schedule it came from.
   */
  readonly recurringTaskId: string | null;
  /**
   * That task's name, denormalised so the session page can name the schedule
   * it links to without a second call. `null` whenever the id is.
   */
  readonly recurringTaskName: string | null;
  readonly prUrl: string | null;
  readonly lastError: string | null;
  /**
   * Which step a `failed` session failed at (US-019), so the UI can name it and
   * offer the retry that resumes from there. `null` for every session that is
   * not failed — and for one that failed before chief-web recorded stages.
   */
  readonly failureStage: FailureStage | null;
  /**
   * When a `waiting` session may resume: the expiry of the global hold Claude's
   * usage limit armed (US-003), or `null` for every session that is not held.
   * The UI counts down to it, and "Resume now" (US-008) is what ends it early.
   */
  readonly waitingUntil: string | null;
  /**
   * Whether the pull request this session opens should be reviewed
   * automatically (US-003). Editable up to the moment the session finishes,
   * which is when the review would have been requested.
   */
  readonly codeReview: boolean;
  /**
   * Whether delivery opens a pull request for this session (pull-request
   * US-002); when false it only pushes the feature branch.
   */
  readonly openPullRequest: boolean;
  /**
   * Whether the last delivery pushed the feature branch and stopped there,
   * pull request turned off — as opposed to a clean run, which pushed nothing.
   */
  readonly pushedOnly: boolean;
  /**
   * The feedback the session was started from (voice feedback US-001), or
   * `null` for a session that was not started from feedback.
   */
  readonly feedback: string | null;
  /**
   * The thinking effort this session launches at (thinking effort US-002), or
   * `null` to follow the global default.
   */
  readonly effort: EffortLevel | null;
  /**
   * The Claude account this session asked for (multiple accounts US-009), or
   * `null` to follow the default account.
   */
  readonly claudeAccountId: string | null;
  /**
   * The account it runs on, failover aside: `claudeAccountId`, else the
   * pinned default, else — when it is placed automatically — the account the
   * automatic choice last launched it on. `null` for an automatic session
   * that has not launched yet, or while no account is connected at all.
   */
  readonly effectiveClaudeAccountId: string | null;
  /**
   * True while it is pinned to no account — neither its own nor a pinned
   * default — so each launch chooses the account automatically.
   */
  readonly automaticClaudeAccount: boolean;
  /**
   * The account its container runs on instead while its own is on a
   * usage-limit hold (multiple accounts US-015), `null` when it runs on its own.
   */
  readonly failoverClaudeAccountId: string | null;
  /**
   * The most stories of this session that run at once (async stories US-001),
   * from 1 to 10. Editable until every story is behind the session; a change
   * during a build applies from the next story the scheduler starts.
   */
  readonly maxParallelStories: number;
  /**
   * The session this one builds after (docs/sessions.md#building-after-another-session),
   * or `null`. It starts only once that one is built, branches off its branch,
   * and keeps its pull request a draft until that one is merged.
   */
  readonly parent: SessionLinkView | null;
  /** The sessions that build after this one, oldest first. */
  readonly children: readonly SessionLinkView[];
  /**
   * The branch the feature branch was put on top of when its first build
   * started — the parent's, or the PR target once it caught up — or `null`.
   */
  readonly stackedOn: string | null;
  /** True while a start waits for the parent to be built; it is queued meanwhile. */
  readonly waitingForParent: boolean;
  /** True while the open pull request is kept a draft until the parent is merged. */
  readonly draftHeldForParent: boolean;
  /**
   * Story progress for the dashboard's `4/9 done`. Both are 0 until the
   * session has been marked ready and its PRD parsed into stories.
   */
  readonly stories: StoryCounts;
  /**
   * Whether `/workspace/repo` is a git clone. Read from the data volume rather
   * than remembered in memory, so a restart still knows which sessions never
   * finished their setup.
   */
  readonly cloned: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Another session as a session view links to it: its parent or one of its children. */
export interface SessionLinkView {
  readonly id: string;
  readonly name: string;
  readonly status: SessionStatus;
  readonly featureBranch: string;
  readonly prUrl: string | null;
}

/**
 * What "Mark ready" and "Back to planning" answer with (US-012).
 *
 * A PRD that does not parse is a *successful* request whose result the operator
 * has to read — the line-numbered errors are in `prd.errors` — exactly like a
 * failed clone. `ok` says whether the transition happened.
 */
export interface ReadyResult {
  readonly ok: boolean;
  /**
   * Whether the build was started as part of this call, which happens when the
   * session had a schedule it missed while it was still pending (US-017).
   */
  readonly started: boolean;
  readonly session: SessionView;
  readonly prd: PrdStatus;
  /** The session's stories as the database now holds them. */
  readonly stories: readonly Story[];
}

/**
 * The whole plan of a session as `prd.md` has it right now (calling-interface
 * US-001): what the call screen shows while the plan is still being written.
 * Never the raw markdown — the parse is the contract.
 */
export interface SessionPrdView {
  readonly status: PrdStatus;
  readonly project: string | null;
  readonly description: string | null;
  readonly stories: readonly SessionPrdStoryView[];
  readonly openQuestions: readonly string[];
}

export interface SessionPrdStoryView {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly priority: number;
  readonly status: PrdStory['status'];
  readonly acceptanceCriteria: readonly { readonly text: string; readonly checked: boolean }[];
}

/** What creating a session, or retrying its setup, answers with. */
export interface SessionSetupView {
  readonly session: SessionView;
  readonly setup: SetupResult;
}

export interface CreateSessionRequest {
  readonly repositoryId: string;
  readonly name: string;
  /** Defaults to the repository's default base branch. */
  readonly baseBranch?: string;
  readonly prTargetBranch: PrTargetBranch;
  /** UTC ISO-8601, already converted from the browser's timezone. */
  readonly scheduledStartAt?: string | null;
  /** Defaults to false. */
  readonly codeReview?: boolean;
  /** Defaults to the repository's `openPullRequestDefault`. */
  readonly openPullRequest?: boolean;
  /**
   * The recurring task this session is a run of (US-004), when it is one.
   * Only the scheduler passes it; a session created from the API is never a
   * run of anything.
   */
  readonly recurringTaskId?: string | null;
  /** The feedback the session is started from; already trimmed and bounded. */
  readonly feedback?: string | null;
  /** The thinking effort; omitted or null follows the global default. */
  readonly effort?: EffortLevel | null;
  /** The Claude account; omitted or null follows the default account. */
  readonly claudeAccountId?: string | null;
  /**
   * A ready-written PRD (send-to-chief US-006), already parsed by the caller.
   * Kept on the row and written into the clone by the first setup that
   * succeeds, so a failed setup followed by **Retry setup** still delivers it.
   */
  readonly pendingPrd?: string | null;
  /** The parallel-story limit; omitted takes the default of 3. */
  readonly maxParallelStories?: number;
  /**
   * The session this one builds after (docs/sessions.md#building-after-another-session):
   * a session of the same repository. Omitted or null builds on its own.
   */
  readonly parentSessionId?: string | null;
}

/** The longest feedback a session is started from (voice feedback US-001), after trimming. */
export const MAX_FEEDBACK_LENGTH = 4000;

/**
 * The statuses the code review flag is frozen in, and why (US-007).
 *
 * Every one of them is a session whose pull request exists: `reviewing` and
 * `fixing` are the review chain itself, `pr-open` and `merged` are after it,
 * and `finished` is a delivery that is over — with a pull request, or with the
 * decision not to review one already made. Turning the flag on or off in any
 * of them would change nothing that has not already happened.
 */
const CODE_REVIEW_LOCKED: Partial<Record<SessionStatus, string>> = {
  reviewing: 'its pull request is open and the review is running.',
  fixing: 'its pull request is open and the review feedback is being fixed.',
  finished: 'this session has finished, so its pull request has already been opened.',
  'pr-open': 'its pull request is already open and any review of it has run.',
  merged: 'its pull request has already been merged.',
};

/**
 * The statuses in which the pull-request flag no longer changes (US-008): the
 * same ones as the code review, for the same reason. Beyond these, a session
 * with a `prUrl` is locked whatever its status, because its pull request exists.
 */
const OPEN_PULL_REQUEST_LOCKED: Partial<Record<SessionStatus, string>> = {
  reviewing: 'its pull request is open and the review is running.',
  fixing: 'its pull request is open and the review feedback is being fixed.',
  finished: 'this session has finished, so its delivery is over.',
  'pr-open': 'its pull request is already open.',
  merged: 'its pull request has already been merged.',
};

/**
 * The statuses in which the thinking effort no longer changes (US-005). Every
 * other status can still launch an agent — a build iteration, a review fix or
 * a planning terminal — so the level there still decides something.
 */
const EFFORT_LOCKED: Partial<Record<SessionStatus, string>> = {
  finished: 'this session has finished, so no agent will run for it again.',
  merged: 'its pull request has already been merged.',
};

/**
 * The statuses in which the parallel-story limit no longer changes (async
 * stories US-001): every story is behind the session, so no scheduler will
 * start another. Everything else can still reach the story loop — a hold, a
 * question or a retry of a failed story all go back to it — and the scheduler
 * reads the limit each time it starts a story.
 */
const MAX_PARALLEL_STORIES_LOCKED: Partial<Record<SessionStatus, string>> = {
  reviewing: 'its stories are built and the review is running.',
  fixing: 'its stories are built and the review feedback is being fixed.',
  finished: 'this session has finished, so no story will run for it again.',
  'pr-open': 'its stories are built and its pull request is open.',
  merged: 'its pull request has already been merged.',
};

export class SessionService {
  /** Setups in flight, so two clicks cannot clone the same session twice. */
  private readonly running = new Map<string, Promise<SessionSetupView>>();

  constructor(
    private readonly config: Config,
    private readonly db: Database,
    private readonly containers: SessionContainers,
    private readonly exec: SessionExecutor,
    private readonly lifecycle: SessionLifecycle = {},
    /** Voice background events (voice US-015); `null` where nothing listens. */
    private readonly events: VoiceEventSink | null = null,
  ) {}

  list(repositoryId?: string): SessionView[] {
    const sessions = listSessions(
      this.db,
      repositoryId === undefined ? {} : { repositoryId },
    );
    const pinnedDefault = this.pinnedDefaultAccountId();
    return sessions.map((session) => this.toView(session, pinnedDefault));
  }

  get(id: string): SessionView | null {
    const session = getSession(this.db, id);
    return session === null ? null : this.toView(session);
  }

  /**
   * Writes the session row, then clones into a fresh container. The clone's
   * outcome is part of the answer, not an exception: a rejected remote is
   * something the operator has to read, not a 500.
   */
  async create(request: CreateSessionRequest): Promise<SessionSetupView> {
    const session = this.register(request);
    return this.setup(session.id);
  }

  /**
   * The first half of `create`: every check that can refuse the request, then
   * the `pending` row. Nothing is cloned yet; `setup(id)` does that. The agent
   * API answers between the two, so a slow clone never holds its request open.
   */
  register(request: CreateSessionRequest): Session {
    const repository = getRepository(this.db, request.repositoryId);
    if (repository === null) {
      throw new SessionError(400, 'repository_not_found', 'No such repository.');
    }
    if (!isValidSessionName(request.name)) {
      throw new SessionError(
        400,
        'invalid_session_name',
        'Use letters, numbers, hyphens and underscores only.',
      );
    }
    if (request.claudeAccountId !== undefined && request.claudeAccountId !== null) {
      this.requireUsableAccount(request.claudeAccountId);
    }
    if (request.parentSessionId !== undefined && request.parentSessionId !== null) {
      this.requireParent(repository.id, request.parentSessionId, null);
    }
    if (!hasPrivateKey(this.config, repository.id)) {
      throw new SessionError(
        400,
        'repository_key_missing',
        `"${repository.name}" has no private key on the data volume, so nothing can be cloned. Edit the repository and add one.`,
      );
    }
    if (
      listSessions(this.db, { repositoryId: repository.id }).some(
        (existing) => existing.name === request.name,
      )
    ) {
      throw new SessionError(
        409,
        'session_name_taken',
        `"${repository.name}" already has a session named "${request.name}". Pick another name.`,
      );
    }

    let session: Session;
    try {
      session = createSession(this.db, {
        repositoryId: repository.id,
        name: request.name,
        baseBranch: request.baseBranch ?? repository.defaultBaseBranch,
        prTargetBranch: request.prTargetBranch,
        featureBranch: featureBranchFor(request.name),
        status: 'pending',
        scheduledStartAt: request.scheduledStartAt ?? null,
        codeReview: request.codeReview ?? getCodeReviewDefault(this.db),
        openPullRequest: request.openPullRequest ?? repository.openPullRequestDefault,
        recurringTaskId: request.recurringTaskId ?? null,
        feedback: request.feedback ?? null,
        effort: request.effort ?? null,
        claudeAccountId: request.claudeAccountId ?? null,
        pendingPrd: request.pendingPrd ?? null,
        parentSessionId: request.parentSessionId ?? null,
        ...(request.maxParallelStories === undefined
          ? {}
          : { maxParallelStories: request.maxParallelStories }),
      });
    } catch (cause) {
      // The check above loses a race between two submissions; the unique index
      // is what actually decides, so translate its complaint too.
      if (!isDuplicateName(cause)) throw cause;
      throw new SessionError(
        409,
        'session_name_taken',
        `"${repository.name}" already has a session named "${request.name}". Pick another name.`,
      );
    }

    logger.info('session created', {
      session: session.id,
      repository: repository.id,
      name: session.name,
      featureBranch: session.featureBranch,
      ...(session.parentSessionId === null ? {} : { parent: session.parentSessionId }),
    });

    return session;
  }

  /** Whether a setup (a create's clone or a **Retry setup**) is running for the session now. */
  isSettingUp(id: string): boolean {
    return this.running.has(id);
  }

  /**
   * Spawns the container and runs the clone. Safe to call again after a
   * failure — that is the "Retry setup" action — and concurrent calls for the
   * same session share one run.
   */
  setup(id: string): Promise<SessionSetupView> {
    const inFlight = this.running.get(id);
    if (inFlight !== undefined) return inFlight;

    const run = this.performSetup(id).finally(() => this.running.delete(id));
    this.running.set(id, run);
    return run;
  }

  /** The parsed story list of a session, empty until it has been marked ready. */
  stories(id: string): Story[] {
    this.requireSession(id);
    return listStories(this.db, id);
  }

  /**
   * The parsed `prd.md` of any session, planned or not. A missing or broken
   * file is still a 200: its state is in `status`, next to whatever stories
   * the parser did find.
   */
  prd(id: string): SessionPrdView {
    const session = this.requireSession(id);
    const { status, parsed } = readPrdDocument(this.prdFile(session), prdPathFor(session.name));
    return {
      status,
      project: parsed?.project ?? null,
      description: parsed?.description ?? null,
      stories: (parsed?.stories ?? []).map((story) => ({
        id: story.id,
        title: story.title,
        description: story.description,
        priority: story.priority,
        status: story.status,
        acceptanceCriteria: story.acceptanceCriteria.map((criterion) => ({
          text: criterion.text,
          checked: criterion.done,
        })),
      })),
      openQuestions: parsed?.openQuestions ?? [],
    };
  }

  /**
   * "Mark ready": the gate between planning and building.
   *
   * chief-web guarantees the PRD is usable before anything is built, so the
   * file is parsed first and the session only becomes `ready` when it parses
   * cleanly. On success the stories are synced into the `stories` table, which
   * is what the build loop reads; on failure nothing changes and the errors
   * come back with their line numbers.
   */
  async markReady(id: string): Promise<ReadyResult> {
    const session = this.requireSession(id);
    if (session.status !== 'pending') {
      throw new SessionError(
        409,
        'session_not_pending',
        `Only a pending session can be marked ready; "${session.name}" is ${session.status}.`,
      );
    }
    if (this.lifecycle.drafts?.isDrafting(session.id) === true) {
      throw new SessionError(
        409,
        'session_drafting',
        `Claude is still drafting the plan for "${session.name}". Wait for it to finish first.`,
      );
    }

    const document = readPrdDocument(this.prdFile(session), prdPathFor(session.name));
    if (!document.status.exists) {
      return this.refusal(session, {
        ...document.status,
        errors: [
          {
            line: 0,
            message: `${document.status.path} does not exist yet. Plan the feature first — Claude writes the PRD.`,
          },
        ],
      });
    }
    if (document.parsed === null || !document.status.parses) {
      return this.refusal(session, document.status);
    }

    const stories = syncStories(this.db, session.id, document.parsed.stories.map(storyInputOf));
    const updated =
      updateSession(this.db, session.id, {
        status: 'ready',
        lastError: null,
        failureStage: null,
      }) ?? session;

    logger.info('session marked ready', {
      session: session.id,
      name: session.name,
      stories: stories.length,
    });

    // A schedule the session slept through while it was still pending is
    // honoured now rather than at the next poll: "mark ready to start" is the
    // whole of what the UI promises, and the operator has just confirmed it
    // (US-017). A schedule still in the future is left to the scheduler.
    const started =
      this.lifecycle.scheduler !== undefined &&
      updated.scheduledStartAt !== null &&
      updated.scheduledStartAt <= nowIso()
        ? await this.lifecycle.scheduler.fire(updated.id)
        : false;
    const current = started ? (getSession(this.db, updated.id) ?? updated) : updated;

    return { ok: true, started, session: this.toView(current), prd: document.status, stories };
  }

  /**
   * "Back to planning": returns a ready session to `pending` so its PRD can be
   * edited again. The stories stay in the database — the next "Mark ready"
   * reconciles them with the file, and until then they are the last good list.
   */
  backToPlanning(id: string): ReadyResult {
    const session = this.requireSession(id);
    if (session.status !== 'ready') {
      throw new SessionError(
        409,
        'session_not_ready',
        `Only a ready session can go back to planning; "${session.name}" is ${session.status}.`,
      );
    }

    const updated = updateSession(this.db, session.id, { status: 'pending' }) ?? session;
    logger.info('session returned to planning', { session: session.id, name: session.name });

    return {
      ok: true,
      started: false,
      session: this.toView(updated),
      prd: this.prdStatus(updated),
      stories: listStories(this.db, session.id),
    };
  }

  /**
   * Sets, changes or clears the scheduled start (US-017).
   *
   * Only while the session is `pending` or `ready`: once it is building there
   * is nothing left to schedule, and once it is finished or failed a timestamp
   * would only be a trap the next time the loop is started by hand.
   */
  setSchedule(id: string, scheduledStartAt: string | null): SessionView {
    const session = this.requireSession(id);
    if (session.status !== 'pending' && session.status !== 'ready') {
      throw new SessionError(
        409,
        'session_not_schedulable',
        `Only a pending or ready session can be scheduled; "${session.name}" is ${session.status}.`,
      );
    }

    const updated = updateSession(this.db, session.id, { scheduledStartAt }) ?? session;
    logger.info(scheduledStartAt === null ? 'session schedule cleared' : 'session scheduled', {
      session: session.id,
      name: session.name,
      scheduledStartAt,
    });
    return this.toView(updated);
  }

  /**
   * Turns the automatic code review on or off (US-003).
   *
   * Allowed until the delivery reaches the point the flag decides something,
   * which is the moment the pull request is opened. From there on the answer
   * is already being acted on — the review is running, its feedback run is
   * running, or both are over — and a toggle would say something about this
   * session that is not true of it, so every post-delivery status refuses
   * (US-007).
   */
  setCodeReview(id: string, codeReview: boolean): SessionView {
    const session = this.requireSession(id);
    const locked = CODE_REVIEW_LOCKED[session.status];
    if (locked !== undefined) {
      throw new SessionError(
        409,
        'code_review_locked',
        `The code review of "${session.name}" can no longer be changed: ${locked}`,
      );
    }

    const updated = updateSession(this.db, session.id, { codeReview }) ?? session;
    logger.info('session code review updated', {
      session: session.id,
      name: session.name,
      codeReview,
    });
    return this.toView(updated);
  }

  /**
   * Turns opening a pull request on or off (US-008).
   *
   * Allowed while the delivery still has to decide it — also while building,
   * and on a failed session, so a delivery whose push worked but whose pull
   * request did not can be retried as push-only. Refused once the pull request
   * exists or the delivery is over.
   */
  setOpenPullRequest(id: string, openPullRequest: boolean): SessionView {
    const session = this.requireSession(id);
    const locked =
      OPEN_PULL_REQUEST_LOCKED[session.status] ??
      (session.prUrl === null ? undefined : 'its pull request has already been opened.');
    if (locked !== undefined) {
      throw new SessionError(
        409,
        'open_pull_request_locked',
        `The pull request of "${session.name}" can no longer be turned ${openPullRequest ? 'on' : 'off'}: ${locked}`,
      );
    }

    const updated = updateSession(this.db, session.id, { openPullRequest }) ?? session;
    logger.info('session open pull request updated', {
      session: session.id,
      name: session.name,
      openPullRequest,
    });
    return this.toView(updated);
  }

  /**
   * Sets or clears the session's own thinking effort (US-005); `null` makes it
   * follow the global default again.
   *
   * Only the row changes. A build that is running keeps its current iteration
   * and reads the new level when it launches the next one.
   */
  setEffort(id: string, effort: EffortLevel | null): SessionView {
    const session = this.requireSession(id);
    const locked = EFFORT_LOCKED[session.status];
    if (locked !== undefined) {
      throw new SessionError(
        409,
        'effort_locked',
        `The thinking effort of "${session.name}" can no longer be changed: ${locked}`,
      );
    }

    const updated = updateSession(this.db, session.id, { effort }) ?? session;
    logger.info('session effort updated', {
      session: session.id,
      name: session.name,
      effort,
    });
    return this.toView(updated);
  }

  /**
   * Sets how many of the session's stories may run at once (async stories
   * US-001), from 1 to 10 — the route has already checked the range.
   *
   * Only the row changes. The scheduler reads the limit when it starts a
   * story, so agents already running are never stopped by a lower one.
   */
  setMaxParallelStories(id: string, maxParallelStories: number): SessionView {
    const session = this.requireSession(id);
    const locked = MAX_PARALLEL_STORIES_LOCKED[session.status];
    if (locked !== undefined) {
      throw new SessionError(
        409,
        'max_parallel_stories_locked',
        `The parallel-story limit of "${session.name}" can no longer be changed: ${locked}`,
      );
    }

    const updated = updateSession(this.db, session.id, { maxParallelStories }) ?? session;
    logger.info('session max parallel stories updated', {
      session: session.id,
      name: session.name,
      maxParallelStories,
    });
    return this.toView(updated);
  }

  /**
   * Binds the session to a Claude account (multiple accounts US-009); `null`
   * makes it follow the default account again. Locked in the same statuses as
   * the thinking effort, for the same reason.
   *
   * Only the row changes. A running container keeps its credentials until the
   * next launch of agent work, which recreates it on the new account — the
   * agent iteration running now is not interrupted.
   */
  setClaudeAccount(id: string, claudeAccountId: string | null): SessionView {
    const session = this.requireSession(id);
    const locked = EFFORT_LOCKED[session.status];
    if (locked !== undefined) {
      throw new SessionError(
        409,
        'claude_account_locked',
        `The Claude account of "${session.name}" can no longer be changed: ${locked}`,
      );
    }
    if (claudeAccountId !== null) this.requireUsableAccount(claudeAccountId);

    const updated = updateSession(this.db, session.id, { claudeAccountId }) ?? session;
    logger.info('session claude account updated', {
      session: session.id,
      name: session.name,
      claudeAccountId,
    });
    return this.toView(updated);
  }

  /**
   * Sets or clears the session this one builds after
   * (docs/sessions.md#building-after-another-session).
   *
   * A parent can be chosen until the first build starts: from then on the
   * branch sits on top of the parent's, and changing the parent would not
   * move it. Clearing is allowed until the pull request is merged, and turns
   * it back into an ordinary session: a start no longer waits, and a pull
   * request held as a draft is moved to the PR target and marked ready on
   * the next pull request sync.
   */
  setParent(id: string, parentSessionId: string | null): SessionView {
    const session = this.requireSession(id);
    if (parentSessionId !== null) {
      if (session.stackedOn !== null || (session.status !== 'pending' && session.status !== 'ready')) {
        throw new SessionError(
          409,
          'parent_session_locked',
          `The build of "${session.name}" has already started from its branch, so the session it builds after can no longer be changed. You can still remove it.`,
        );
      }
      this.requireParent(session.repositoryId, parentSessionId, session.id);
    } else if (session.status === 'merged') {
      throw new SessionError(
        409,
        'parent_session_locked',
        `The session "${session.name}" builds after can no longer be changed: its pull request has already been merged.`,
      );
    }

    const updated = updateSession(this.db, session.id, { parentSessionId }) ?? session;
    logger.info(parentSessionId === null ? 'session no longer builds after another' : 'session builds after another', {
      session: session.id,
      name: session.name,
      parent: parentSessionId,
    });
    return this.toView(updated);
  }

  /**
   * A session another one may build after: it exists, it is of the same
   * repository, and choosing it closes no loop.
   */
  private requireParent(repositoryId: string, parentId: string, childId: string | null): Session {
    const parent = getSession(this.db, parentId);
    if (parent === null) {
      throw new SessionError(400, 'parent_session_not_found', 'There is no session with that id to build after.');
    }
    if (parent.repositoryId !== repositoryId) {
      throw new SessionError(
        400,
        'invalid_parent_session',
        `"${parent.name}" is a session of another repository; a session can only build after one of its own repository.`,
      );
    }
    if (childId !== null && (parentId === childId || wouldCycle(this.db, childId, parentId))) {
      throw new SessionError(
        400,
        'invalid_parent_session',
        parentId === childId
          ? 'A session cannot build after itself.'
          : `"${parent.name}" already builds after this session, directly or further down the line, so this would be a loop.`,
      );
    }
    return parent;
  }

  /** The pinned default account, resolved once per list rather than once per row. */
  private pinnedDefaultAccountId(): string | null {
    return getExplicitDefaultClaudeAccountId(this.db);
  }

  /** An account a session may be bound to: it exists and is signed in. */
  private requireUsableAccount(accountId: string): void {
    const account = getClaudeAccount(this.db, accountId);
    if (account === null) {
      throw new SessionError(400, 'claude_account_unknown', 'No such Claude account.');
    }
    if (!claudeAccountSignedIn(account)) {
      throw new SessionError(
        409,
        'claude_account_not_authenticated',
        `The Claude account "${account.nickname ?? account.email ?? account.id}" is not signed in. Sign it in under Settings → Claude Code first.`,
      );
    }
  }

  /**
   * Deletes the session, its container and its workspace (US-015).
   *
   * Everything chief-web created *here* goes; nothing on the remote does. The
   * branch that was pushed and the pull request that was opened are the whole
   * point of the session and stay exactly as they are — deleting a session is
   * cleaning up this server, not undoing the work.
   *
   * A `building` session is stopped first, so the agent process is signalled
   * and the loop unwound before its container is pulled out from under it. So
   * is a `deciding` one (decisions US-007): its agent is alive and waiting for
   * an answer that is never coming now, and it holds this workspace.
   * Docker is asked before anything local is removed: if the daemon cannot be
   * reached, the container's fate is unknown, and the honest answer is to
   * refuse rather than to orphan a running container next to a deleted
   * workspace.
   */
  async delete(id: string): Promise<void> {
    const session = this.requireSession(id);

    if ((session.status === 'building' || session.status === 'deciding') && this.lifecycle.builds !== undefined) {
      try {
        await this.lifecycle.builds.stop(session.id);
      } catch (cause) {
        // The loop loses its container in a moment either way; a refused stop
        // must not leave the session undeletable.
        logger.warn('could not stop the build of a session being deleted', {
          session: session.id,
          error: describe(cause),
        });
      }
    }

    if (this.lifecycle.drafts !== undefined) {
      try {
        await this.lifecycle.drafts.cancel(session.id);
      } catch (cause) {
        logger.warn('could not stop the planning draft of a session being deleted', {
          session: session.id,
          error: describe(cause),
        });
      }
    }

    if (this.lifecycle.planning !== undefined) {
      try {
        await this.lifecycle.planning.stop(session.id);
      } catch (cause) {
        logger.warn('could not close the planning terminal of a session being deleted', {
          session: session.id,
          error: describe(cause),
        });
      }
    }

    try {
      await this.containers.remove(session.id);
    } catch (cause) {
      throw new SessionError(
        502,
        'session_container_unavailable',
        `The container of "${session.name}" could not be removed, so nothing was deleted: ${describe(cause)}`,
      );
    }

    // Never throws; a volume left behind is disk space, not a reason to keep the session.
    await this.lifecycle.testEnvironments?.discard(session.id);

    removeSessionWorkspace(this.config, session.id);
    // The build queue has no foreign key to lean on (its ref is polymorphic),
    // so a deleted session takes its place in the queue out by hand. The pump
    // would drop it anyway, but not before it was counted as waiting.
    removeQueuedBuild(this.db, 'session', session.id);
    // The stories go with it, by cascade.
    deleteSession(this.db, session.id);

    logger.info('session deleted', {
      session: session.id,
      name: session.name,
      featureBranch: session.featureBranch,
    });
  }

  private refusal(session: Session, prd: PrdStatus): ReadyResult {
    logger.info('session not marked ready: the PRD does not parse', {
      session: session.id,
      errors: prd.errors.length,
    });
    return {
      ok: false,
      started: false,
      session: this.toView(session),
      prd,
      stories: listStories(this.db, session.id),
    };
  }

  private requireSession(id: string): Session {
    const session = getSession(this.db, id);
    if (session === null) {
      throw new SessionError(404, 'session_not_found', 'This session no longer exists.');
    }
    return session;
  }

  private prdFile(session: Session): string {
    return sessionPrdFile(this.config, session);
  }

  private prdStatus(session: Session): PrdStatus {
    return readPrdDocument(this.prdFile(session), prdPathFor(session.name)).status;
  }

  private async performSetup(id: string): Promise<SessionSetupView> {
    const session = this.requireSession(id);
    if (session.status !== 'pending') {
      throw new SessionError(
        409,
        'session_not_pending',
        `Only a pending session can be set up; "${session.name}" is ${session.status}.`,
      );
    }
    const repository = getRepository(this.db, session.repositoryId);
    if (repository === null) {
      throw new SessionError(400, 'repository_not_found', 'No such repository.');
    }

    const result = await this.cloneInContainer(session, repository.sshUrl);

    if (result.ok) {
      updateSession(this.db, session.id, { lastError: null });
      if (session.pendingPrd !== null) this.writePendingPrd(session, session.pendingPrd);
      logger.info('session repository ready', {
        session: session.id,
        featureBranch: session.featureBranch,
      });
    } else {
      // The session stays `pending` with its reason attached; the container is
      // not worth keeping, and a retry recreates it around the same workspace.
      updateSession(this.db, session.id, { lastError: result.message });
      await this.discardContainer(session.id);
      logger.warn('session setup failed', {
        session: session.id,
        code: result.code,
        message: result.message,
      });
    }

    this.events?.publish({
      kind: 'session.setup',
      sessionId: session.id,
      name: session.name,
      ok: result.ok,
      message: result.ok ? null : result.message,
    });
    const updated = getSession(this.db, session.id) ?? session;
    return { session: this.toView(updated), setup: result };
  }

  /**
   * Writes the PRD a session was created with into its fresh clone and clears
   * it from the row. A write that fails keeps it there, with the reason as the
   * session's error, so the next **Retry setup** tries again.
   */
  private writePendingPrd(session: Session, prd: string): void {
    try {
      writeSessionFile(this.config, session.id, prdPathFor(session.name), prd);
      updateSession(this.db, session.id, { pendingPrd: null });
    } catch (cause) {
      const message = `The PRD could not be written into the session's workspace: ${describe(cause)}`;
      updateSession(this.db, session.id, { lastError: message });
      logger.warn('session prd not written', { session: session.id, error: describe(cause) });
    }
  }

  /** Never throws: an unreachable daemon is reported the same way git is. */
  private async cloneInContainer(session: Session, repoUrl: string): Promise<SetupResult> {
    let container: SessionContainerView;
    try {
      container = await this.containers.start(session);
    } catch (cause) {
      return {
        ok: false,
        code: 'clone_failed',
        message: `The session container could not be started: ${describe(cause)}`,
        stderr: '',
      };
    }

    try {
      return await runSessionSetup(this.exec, container.id, {
        repoUrl,
        baseBranch: session.baseBranch,
        featureBranch: session.featureBranch,
        timeoutMs: this.config.sessionSetupTimeoutMs,
      });
    } catch (cause) {
      return {
        ok: false,
        code: 'clone_failed',
        message: `The repository setup could not be run in the session container: ${describe(cause)}`,
        stderr: '',
      };
    }
  }

  private async discardContainer(sessionId: string): Promise<void> {
    try {
      await this.containers.remove(sessionId);
    } catch (cause) {
      logger.warn('could not remove the container of a failed setup', {
        session: sessionId,
        error: describe(cause),
      });
    }
  }

  private draftSummary(sessionId: string): SessionView['planningDraft'] {
    const draft = getPlanningDraft(this.db, sessionId);
    if (draft === null) return null;
    return {
      state: draft.state,
      openQuestions: draft.state === 'questions' ? listOpenPlanningQuestions(this.db, sessionId).length : 0,
    };
  }

  private planeRef(sessionId: string): SessionView['plane'] {
    const issue = findPlaneIssueBySession(this.db, sessionId);
    return issue === null ? null : { ref: issue.ref, url: issue.url };
  }

  /** The session's parent and children, and what the parent holds back. */
  private lineage(
    session: Session,
  ): Pick<SessionView, 'parent' | 'children' | 'stackedOn' | 'waitingForParent' | 'draftHeldForParent'> {
    const parent = session.parentSessionId === null ? null : getSession(this.db, session.parentSessionId);
    return {
      parent: parent === null ? null : linkView(parent),
      children: listChildSessions(this.db, session.id).map(linkView),
      stackedOn: session.stackedOn,
      waitingForParent: awaitedParent(this.db, session) !== null,
      draftHeldForParent: session.prUrl !== null && draftHeldFor(this.db, session) !== null,
    };
  }

  private toView(session: Session, pinnedDefault = this.pinnedDefaultAccountId()): SessionView {
    const pinned = session.claudeAccountId ?? pinnedDefault;
    const repository = getRepository(this.db, session.repositoryId);
    return {
      id: session.id,
      repositoryId: session.repositoryId,
      repositoryName: repository?.name ?? 'unknown repository',
      name: session.name,
      status: session.status,
      baseBranch: session.baseBranch,
      featureBranch: session.featureBranch,
      prTargetBranch: session.prTargetBranch,
      scheduledStartAt: session.scheduledStartAt,
      scheduleMissed: isScheduleMissed(session),
      planningDraft: this.draftSummary(session.id),
      plane: this.planeRef(session.id),
      queuedAt: getQueuedBuild(this.db, 'session', session.id)?.queuedAt ?? null,
      queuePosition: buildQueuePosition(this.db, 'session', session.id),
      containerId: session.containerId,
      recurringTaskId: session.recurringTaskId,
      recurringTaskName:
        session.recurringTaskId === null
          ? null
          : (getRecurringTask(this.db, session.recurringTaskId)?.name ?? null),
      prUrl: session.prUrl,
      lastError: session.lastError,
      failureStage: session.failureStage,
      waitingUntil: session.waitingUntil,
      codeReview: session.codeReview,
      openPullRequest: session.openPullRequest,
      pushedOnly: session.pushedOnly,
      feedback: session.feedback,
      effort: session.effort,
      claudeAccountId: session.claudeAccountId,
      effectiveClaudeAccountId: pinned ?? session.automaticClaudeAccountId,
      automaticClaudeAccount: pinned === null,
      failoverClaudeAccountId: session.failoverClaudeAccountId,
      maxParallelStories: session.maxParallelStories,
      ...this.lineage(session),
      stories: countStories(this.db, session.id),
      cloned: isCloned(this.config, session.id),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }
}

function linkView(session: Session): SessionLinkView {
  return {
    id: session.id,
    name: session.name,
    status: session.status,
    featureBranch: session.featureBranch,
    prUrl: session.prUrl,
  };
}

/** Absolute path of a session's `prd.md` on the data volume. */
export function sessionPrdFile(
  config: Pick<Config, 'workspacesDir'>,
  session: Pick<Session, 'id' | 'name'>,
): string {
  return path.join(sessionRepoDir(config, session.id), prdPathFor(session.name));
}

/** Absolute path of the build loop's `progress.md`, next to the PRD (US-013). */
export function sessionProgressFile(
  config: Pick<Config, 'workspacesDir'>,
  session: Pick<Session, 'id' | 'name'>,
): string {
  return path.join(sessionRepoDir(config, session.id), progressPathFor(session.name));
}

/** Absolute path of the build loop's `agent.log`, next to the PRD (US-016). */
export function sessionAgentLogFile(
  config: Pick<Config, 'workspacesDir'>,
  session: Pick<Session, 'id' | 'name'>,
): string {
  return path.join(sessionRepoDir(config, session.id), agentLogPathFor(session.name));
}

/** True once `/workspace/repo` on the data volume is a git working copy. */
export function isCloned(config: Pick<Config, 'workspacesDir'>, sessionId: string): boolean {
  return fs.existsSync(path.join(sessionRepoDir(config, sessionId), '.git'));
}

export function createSessionService(
  config: Config,
  db: Database,
  containers: SessionContainers,
  exec: SessionExecutor,
  lifecycle: SessionLifecycle = {},
  events: VoiceEventSink | null = null,
): SessionService {
  return new SessionService(config, db, containers, exec, lifecycle, events);
}

/**
 * The parsed PRD's story as the `stories` table takes it. Exported because
 * every re-read of `prd.md` — "Mark ready" here, and each iteration of the
 * build loop (US-013) — has to sync the table the same way.
 */
export function storyInputOf(story: PrdStory): StoryInput {
  return {
    storyId: story.id,
    title: story.title,
    priority: story.priority,
    status: story.status,
  };
}

function isDuplicateName(cause: unknown): boolean {
  return cause instanceof Error && /UNIQUE constraint failed: sessions\./.test(cause.message);
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
