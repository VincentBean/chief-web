import fs from 'node:fs';
import path from 'node:path';

import type { Config } from '../config.js';
import {
  type BuildQueueEntry,
  type BuildQueueKind,
  buildQueuePosition,
  countActivePrConflictFixes,
  countActivePrReviews,
  countActivePrRuns,
  countSessionsByStatus,
  type Database,
  enqueueBuild,
  failSession,
  getDependencyPlan,
  getDependencyPlanOrigin,
  getDependencyPlanStoryIds,
  type FailureStage,
  type Decision,
  type DependencyPlanSource,
  getQueuedBuild,
  getSession,
  listBuildQueue,
  listDueWaitingSessions,
  listPrConflictFixes,
  listPrReviews,
  listPrRuns,
  listSessions,
  listStories,
  listWaitingSessions,
  nowIso,
  parsePrRefId,
  prRefId,
  removeBuildQueueEntry,
  removeQueuedBuild,
  replaceDependencyPlan,
  type Session,
  type SessionStatus,
  type Story,
  type StoryStatus,
  syncStories,
  updateSession,
  updateStory,
} from '../db/index.js';
import { ExecDeadline } from '../docker/index.js';
import { logger } from '../lib/logger.js';
import { isUsageLimitRefusal, UsageLimitHold } from '../limits/index.js';
import { type SessionContainerView, sessionWorkspaceDir } from '../orchestrator/index.js';
import {
  type ParsedPrd,
  type PrdStatus,
  type PrdStory,
  prdPathFor,
  progressPathFor,
  isTestStory,
  readPrdDocument,
  setStoryStatus,
} from '../prd/index.js';
import {
  CONTAINER_REPO_DIR,
  isCloned,
  type SessionContainers,
  sessionPrdFile,
  sessionProgressFile,
  storyInputOf,
} from '../sessions/index.js';
import {
  ADVISOR_MODELS,
  type AdvisorModel,
  pinnedClaudeAccountId,
  runningClaudeAccountId,
  effortFor,
  getAgentTimeoutMs,
  getBuildModel,
  getMaxConcurrentSessions,
  getStoredAdvisorModel,
  isAdvisorModel,
} from '../settings/index.js';
import { type StoryTarget, storyBranch, storyWorktreeDir } from './agent.js';
import { ASK_OPERATOR_TOOL, type DecisionWatcher } from './decisions.js';
import { storyAskDir } from './mcp.js';
import { type BuildLogs, type BuildLogWriter, NullBuildLogs, storyPrefixedWriter } from './log.js';
import {
  classifyIteration,
  iterationCap,
  MAX_RETRIES,
  remainingStories,
  selectNextStory,
  selectRunnableStories,
} from './loop.js';
import { StoryMerger } from './merge.js';
import { describePlan, normalizePlan, parseDependencyAnswer, type RawPlan, sequentialPlan } from './plan.js';
import { agentPrompt, dependencyAnalysisPrompt } from './prompts.js';
import type { AgentResult, AgentRunner, StoryWorkspaceRecovery } from './runner.js';
import { RUNNER_WORKSPACE_DIR } from '../runner/index.js';
import { awaitedParent } from '../stack/rules.js';
import type { BuildStacking } from '../stack/service.js';
import { type PreparedTestRun, TEST_STORY_MIN_TIMEOUT_MS, type TestRunHooks } from '../testrun/index.js';
import type { VoiceEventSink } from '../voice/events.js';

/**
 * The Ralph loop (US-013).
 *
 * "Start build" turns a `ready` session into a `building` one and hands it to a
 * loop that, over and over: picks the lowest-priority story that is not `done`,
 * runs one headless `claude -p` inside the session container, and then looks at
 * the world to decide what happened — `prd.md` as the agent left it, and the
 * git history. Nothing about an iteration is taken on the agent's word.
 *
 * Everything that must survive lives outside this class: the statuses are in
 * `prd.md` on the data volume, the work is in commits, and the learnings are in
 * `progress.md`. So a build that is stopped, or a server that is restarted,
 * loses at most the iteration that was in flight — which is exactly why the
 * loop can afford to be this simple.
 */

/** A failure with the HTTP status and code the route should answer with. */
export class BuildError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BuildError';
  }
}

/** What the session page needs to render the build state. */
export interface BuildView {
  readonly sessionId: string;
  readonly sessionName: string;
  readonly status: SessionStatus;
  /** True while this server is driving a loop for the session. */
  readonly running: boolean;
  /** Iterations started so far in the current run; 0 when none is running. */
  readonly iteration: number;
  /** The dynamic cap this run aborts at. */
  readonly maxIterations: number;
  /** The story the current iteration is implementing. */
  readonly currentStoryId: string | null;
  /** Consecutive fruitless iterations on that story; a retry counter. */
  readonly attempts: number;
  readonly stories: readonly Story[];
  readonly prd: PrdStatus;
  readonly lastError: string | null;
  /** Which step failed, when the session is `failed` (US-019). */
  readonly failureStage: FailureStage | null;
  /** The per-iteration agent timeout in force right now, in milliseconds. */
  readonly agentTimeoutMs: number;
  /** Model this session's iterations run on; `null` is the CLI's own default. */
  readonly buildModel: string | null;
  readonly startedAt: string | null;
  /** Waiting for a build slot: a `ready` session with a `queued_at` (US-018). */
  readonly queued: boolean;
  /** Its 1-based place in the FIFO queue — the "#2" the UI shows — or null. */
  readonly queuePosition: number | null;
  /**
   * The session this one waits for before it may start
   * (docs/sessions.md#building-after-another-session): its parent, while that
   * one is not built yet. A start puts it on the queue, where it waits
   * without holding a slot; `null` when nothing holds it back.
   */
  readonly waitingForParent: { readonly id: string; readonly name: string; readonly status: SessionStatus } | null;
  /** Build slots in use right now, of every kind, across the server (US-006). */
  readonly activeBuilds: number;
  /** The cap those builds are counted against (US-004). */
  readonly maxConcurrentBuilds: number;
  /**
   * The question the agent is waiting on (decisions US-005), or `null`.
   *
   * It rides along with the build view rather than on an endpoint of its own
   * because it *is* build state: the session page already polls this, and a
   * question that arrived in the same tick as the status that explains it must
   * not be a poll behind it.
   */
  readonly decision: DecisionView | null;
  /**
   * Every open question of the session, oldest first (async stories US-010):
   * a parallel run can have one per story waiting at once. `decision` is the
   * newest of them.
   */
  readonly decisions: readonly DecisionView[];
  /** How long a question stands before the agent stops waiting for it. */
  readonly decisionTimeoutMs: number | null;
  /**
   * Every story of the PRD as the scheduler sees it (async stories US-012):
   * what it waits on, what it is doing and how many attempts it has spent.
   */
  readonly storyPlan: readonly StoryPlanView[];
  /** Where the dependency plan came from; `null` while there is none yet. */
  readonly planSource: DependencyPlanSource | null;
  /** Why the plan fell back to the sequential chain; `null` for an agent plan. */
  readonly planReason: string | null;
}

/** What a story attempt of a parallel run is doing (async stories US-012). */
type StoryPhase = 'running' | 'merging';

/** Where one story stands in the build (async stories US-012). */
export const STORY_PLAN_STATES = [
  'waiting on dependencies',
  'ready',
  'running',
  'merging',
  'deciding',
  'blocked',
  'done',
] as const;
export type StoryPlanState = (typeof STORY_PLAN_STATES)[number];

/** One story of {@link BuildView.storyPlan}. */
export interface StoryPlanView {
  readonly storyId: string;
  /** The stories it waits on, in priority order; empty when it waits on none. */
  readonly dependsOn: readonly string[];
  readonly state: StoryPlanState;
  /** Failed attempts it has spent in the current run; 0 when nothing runs. */
  readonly attempts: number;
}

/** One question of the session, as the page renders it (decisions US-005). */
export interface DecisionView {
  readonly id: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly context: string | null;
  readonly recommendation: string | null;
  /** The story the iteration was on when it asked. */
  readonly storyId: string | null;
  readonly askedAt: string;
  /** When the agent will stop waiting; null when nothing is waiting any more. */
  readonly waitingUntil: string | null;
  /** False once the agent has gone: the row is history, not a question. */
  readonly waiting: boolean;
}

/**
 * What the loop does with the work it produces (US-014).
 *
 * Two moments: after every story it completes, so `origin` is never more than
 * one story behind the container, and once at the end, when the branch is
 * pushed again and turned into a pull request. Both are someone else's
 * business — `DeliveryService` implements this — which keeps the loop about
 * running stories and lets a failed delivery be retried on its own.
 */
export interface BuildCompletion {
  /**
   * Pushes the feature branch after a completed story. Best-effort: it must
   * never throw and never end the run, because the commits are safe locally
   * and the next story pushes them again.
   */
  push(session: Session): Promise<void>;
  /** Every story is done: deliver the branch and settle the session's state. */
  complete(session: Session, stories: readonly Story[]): Promise<void>;
}

/**
 * The default hand-off: the session is finished, with nothing pushed.
 *
 * `finished` — and not `pr-open` (US-002) — is exactly right here: no pull
 * request was opened, so there is nothing for the PR sync to follow, and this
 * is where such a session's life ends.
 */
export class MarkSessionFinished implements BuildCompletion {
  constructor(private readonly db: Database) {}

  push(): Promise<void> {
    return Promise.resolve();
  }

  complete(session: Session): Promise<void> {
    updateSession(this.db, session.id, {
      status: 'finished',
      lastError: null,
      failureStage: null,
    });
    return Promise.resolve();
  }
}

/** One live loop. Mutable on purpose: it is the run's own scratch space. */
interface RunState {
  containerId: string;
  iteration: number;
  attempts: number;
  storyId: string | null;
  readonly maxIterations: number;
  readonly startedAt: string;
  stopping: boolean;
  /**
   * Whether this run has settled its dependency plan (async stories US-005):
   * analysed, reused or not needed. Not part of {@link ParkedRun} on purpose —
   * a resumed run checks the stored plan against `prd.md` again.
   */
  planned: boolean;
  /**
   * The failed attempts each story has spent in a parallel run (async stories
   * US-009); the sequential loop counts its one story in {@link attempts}.
   */
  readonly storyAttempts: Map<string, number>;
  /**
   * What each story of a parallel run is doing right now (async stories
   * US-012): an entry from the moment its attempt is registered until the
   * scheduler has taken its outcome, `merging` while it waits for and goes
   * through its merge. Read by the build view only.
   */
  readonly phases: Map<string, StoryPhase>;
  /**
   * Stories that used up their retries in this run (US-010). A Retry starts a
   * new run, and a fresh budget.
   */
  readonly blocked: string[];
  /**
   * The expiry of the global hold this run must park on (US-005), or null.
   *
   * The limit is on the account, so one session being refused takes every
   * other run off the agent too. Setting a field rather than tearing the run
   * down from outside is what lets the loop park itself at a point where its
   * own bookkeeping is finished, exactly as it does for "Stop build".
   */
  holdUntil: string | null;
  /**
   * Re-runs the parallel scheduler (async stories US-010): a question opened
   * or closed, so a story stopped or started counting toward the limit. A
   * no-op outside a parallel run.
   */
  wake: () => void;
  /**
   * The Claude account the run's container runs on (multiple accounts
   * US-014): the one a refusal holds, and the one {@link BuildService.holdAll}
   * matches against. Taken from the container at every agent launch, because
   * a launch may move the container to another account — a failover, or the
   * automatic choice leaving a nearly drained one — while the run goes on.
   */
  accountId: string | null;
  /**
   * The held account this run last moved off while running, until an agent
   * launch has actually put it somewhere else. A run whose container stayed
   * on that account — the orchestrator disagreed, or sibling stories kept it
   * there — parks on its next hold rather than moving again, so a container
   * that cannot move never turns into a loop of refusals.
   */
  movedFrom: string | null;
  /**
   * Called when the run carries on on another account instead of parking on a
   * hold someone else armed: what {@link BuildService.holdRun} waits on
   * besides {@link finished}, because a run that moved does not finish.
   */
  moved: () => void;
  /** Resolves when the loop has finished; awaited by "Stop build". */
  finished: Promise<void>;
}

/**
 * What a parked run left behind, so the resume is a continuation (US-006).
 *
 * The `RunState` itself dies with the loop, and everything durable about a
 * session is in `prd.md` and the git history — but the counters are neither.
 * They are this process's account of how far the run got and how many retries
 * the current story has already spent, and a hold must cost the session an
 * hour and nothing else. So they are kept here for exactly as long as the
 * session is `waiting`, and a resume starts from them rather than from zero.
 */
interface ParkedRun {
  readonly iteration: number;
  readonly attempts: number;
  readonly storyId: string | null;
  readonly maxIterations: number;
  readonly startedAt: string;
  /** The per-story attempts of a parallel run (async stories US-009). */
  readonly storyAttempts: ReadonlyMap<string, number>;
}

/**
 * Where one story attempt works (async stories US-006): the clone, or — for a
 * session that runs stories in parallel — the story's own worktree. The files
 * are host paths on the data volume.
 */
interface StoryWorkspace {
  /** The worktree the agent runs in; `null` for the clone. */
  readonly story: StoryTarget | null;
  /** `chief-story/<session>/<story-id>`; `null` for the clone. */
  readonly branch: string | null;
  readonly prdFile: string;
  readonly progressFile: string;
  /**
   * The clone's `progress.md` as it was copied into the worktree: what the
   * story's additions are measured against when it is merged (US-007).
   */
  readonly progressStart: string;
}

/** One story attempt of a parallel run, set up and about to start its agent (async stories US-009). */
interface PreparedAttempt {
  readonly iteration: number;
  readonly containerId: string;
  readonly workspace: StoryWorkspace;
  /** The status the attempt is judged against: what the mark left. */
  readonly before: StoryStatus;
  readonly headBefore: string | null;
}

/**
 * How one story attempt of a parallel run ended (async stories US-009). The
 * scheduler alone turns these into the run's ending.
 */
type StoryOutcome =
  | { readonly code: 'merged' }
  /** Not finished, but not fruitless either: its retries start over. */
  | { readonly code: 'progress' }
  /** Stalled, out of time, or done but not merged: one of its retries spent. */
  | { readonly code: 'failed'; readonly result: AgentResult; readonly mergeFailed: string | null }
  /** Its agent (or resolution agent) was refused for the usage limit; the hold is armed. */
  | { readonly code: 'held' }
  /** Stopped or held from outside before it could be judged; nothing spent. */
  | { readonly code: 'interrupted' }
  /** Something the run cannot carry on from. */
  | { readonly code: 'fatal'; readonly stage: FailureStage; readonly message: string };

/** What one re-read of `prd.md` produced. */
interface PrdSnapshot {
  readonly stories: readonly Story[];
  readonly parsed: ParsedPrd | null;
  readonly status: PrdStatus;
  /** False when the file could not be parsed, so nothing was synced. */
  readonly synced: boolean;
}

/**
 * The session statuses that occupy a build slot.
 *
 * A `waiting` session (US-003) is held by Claude's usage limit rather than
 * working, but it has not given anything back: its container is still up and
 * its loop resumes in the same place once the hold lifts. Counting it as an
 * active build is what stops a fourth session from starting into a limit that
 * has already refused the other three.
 *
 * A `deciding` one (decisions US-001) has given up even less: its agent is
 * alive inside its iteration, holding the container and the working tree,
 * waiting for an answer. Handing its slot away would start a second build
 * into a pool that is still fully occupied.
 *
 * A `reviewing` one (US-002) is running the delivery's code review, which is
 * an agent in the session's own container just as a build iteration is. The
 * session was counted for that review back when it stayed `building` through
 * it, and it has to stay counted now that it does not, or the cap would hand
 * the slot it is still using to a queued build. `fixing` is deliberately not
 * here: the feedback run the session is waiting on holds a slot of its own
 * through {@link countActivePrRuns}, and counting both would spend two.
 */
const ACTIVE_BUILD_STATUSES: readonly SessionStatus[] = ['building', 'waiting', 'deciding', 'reviewing'];

/**
 * How long an answer may be (decisions US-006). Generous enough for a
 * paragraph with a code snippet in it, bounded because it goes into a prompt.
 */
export const MAX_DECISION_ANSWER_CHARS = 4000;

/**
 * The statuses "Stop build" acts on: a run in flight, one parked on the usage
 * limit, and one waiting for a decision (decisions US-007). All three hold a
 * slot and a container, and all three go back to `ready` with everything they
 * committed intact.
 */
const STOPPABLE_STATUSES: readonly SessionStatus[] = ['building', 'waiting', 'deciding'];

/**
 * A kind of work that can hold a build slot (US-001).
 *
 * The three queueable kinds plus the merge-conflict fixer, which shares the
 * pool but keeps its timer-retry instead of joining the queue.
 */
export type BuildSlotKind = BuildQueueKind | 'pr-conflict-fix';
/**
 * One build slot that is in use, and what is using it (US-006).
 *
 * The overview page renders these as the meter's breakdown, so `label` is for
 * a person — a session name, "Review of PR #12" — while `kind` and `refId` are
 * how the rest of the server names the same work.
 */
export interface BuildSlotUse {
  readonly kind: BuildSlotKind;
  /** A session id, or `<repositoryId>:<prNumber>` for the pull-request kinds. */
  readonly refId: string;
  readonly label: string;
}

/** One entry of the unified queue, with its 1-based place in it (US-006). */
export interface QueuedBuildView {
  readonly kind: BuildQueueKind;
  readonly refId: string;
  readonly label: string;
  /** 1-based FIFO position: the "#2" the UI shows. */
  readonly position: number;
  readonly queuedAt: string;
}

/** The whole build pool in one answer: what holds it, and what waits for it. */
export interface BuildPoolView {
  /** Slots in use — always `slots.length`, and exactly what the cap counts. */
  readonly active: number;
  readonly max: number;
  /** `max - active`; negative when the cap was lowered under running work. */
  readonly free: number;
  readonly slots: readonly BuildSlotUse[];
  /** Everything in the unified FIFO queue — always `queue.length`. */
  readonly queued: number;
  readonly queue: readonly QueuedBuildView[];
}

/**
 * How one piece of work reads to a person.
 *
 * A session is its name; a pull-request kind is its number, because the number
 * is what the operator sees on GitHub and the repository is usually obvious
 * from the rest of the page. A reference that cannot be parsed is shown raw
 * rather than hidden — an unreadable label beats a missing slot.
 */
function slotLabel(db: Database, kind: BuildSlotKind, refId: string): string {
  if (kind === 'session') return getSession(db, refId)?.name ?? refId;
  const pr = parsePrRefId(refId);
  const number = pr === null ? refId : `#${String(pr.prNumber)}`;
  if (kind === 'pr-review') return `Review of PR ${number}`;
  if (kind === 'pr-feedback') return `Feedback on PR ${number}`;
  return `Conflict fix: PR ${number}`;
}


/**
 * How the pump starts one kind of queued entry.
 *
 * Registered per kind at composition time rather than imported here, because
 * the services that start reviews and feedback runs sit *above* this one and
 * already depend on it for the cap. The pump only ever asks three things: is
 * it still there, is it already running, and start it.
 */
export interface QueuedStart {
  /** False when the referent is gone; the entry is dropped rather than started. */
  exists?(entry: BuildQueueEntry): boolean;
  /** True when this server is already running that work — skip, never start twice. */
  isRunning?(entry: BuildQueueEntry): boolean;
  /**
   * True while the entry may not start yet for a reason of its own: a session
   * whose parent is not built (docs/sessions.md#building-after-another-session).
   * It keeps its place, and the entries behind it are served meanwhile.
   */
  waiting?(entry: BuildQueueEntry): boolean;
  /** Starts the entry. It is already out of the queue by the time this runs. */
  start(entry: BuildQueueEntry): Promise<void>;
  /**
   * The Claude account the entry would launch on (multiple accounts US-014),
   * so the pump can skip it while that account is held and serve the rest.
   * Without it the entry waits only while every account is held.
   */
  accountId?(entry: BuildQueueEntry): string | null;
  /** Puts a start that threw somewhere the operator will see it. */
  onFailed?(entry: BuildQueueEntry, message: string): void;
}

/** The in-flight key of one piece of work, so two kinds cannot collide on an id. */
function slotKey(kind: BuildSlotKind, refId: string): string {
  return `${kind}:${refId}`;
}

export class BuildService {
  private readonly runs = new Map<string, RunState>();
  /**
   * Work whose container is being started right now, of every kind (US-001).
   * It is not `building`, `running` or anything else in the database yet, so
   * it has to be counted against the cap here or two simultaneous starts —
   * the pump and a conflict-fix scan, say — would both see the same free slot.
   */
  private readonly starting = new Map<string, { kind: BuildSlotKind; refId: string }>();
  /** How the pump starts each kind of queued entry; see {@link registerStart}. */
  private readonly starters = new Map<BuildQueueKind, QueuedStart>();
  /**
   * The counters of the runs parked on a usage-limit hold (US-006), by session
   * id. Written by {@link park} and spent by the launch that resumes them.
   */
  private readonly parked = new Map<string, ParkedRun>();
  /** Merges finished parallel stories into the clone (async stories US-007). */
  private readonly merger: StoryMerger;
  /** Serialises {@link pump}, so one freed slot is handed to one session. */
  private draining: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: Config,
    private readonly db: Database,
    private readonly containers: SessionContainers,
    private readonly runner: AgentRunner,
    private readonly completion: BuildCompletion,
    private readonly logs: BuildLogs = new NullBuildLogs(),
    /**
     * The global usage-limit hold (US-002). One per database, handed in rather
     * than made per call site, so it is obvious that every part of the server
     * is arming and reading the same hold.
     */
    private readonly hold: UsageLimitHold = new UsageLimitHold(db),
    /** Voice background events (voice US-015); `null` where nothing listens. */
    private readonly events: VoiceEventSink | null = null,
    /**
     * The operator's half of `ask_operator` (decisions US-004); `null` where
     * no question can be relayed — a test on a stub executor, or any install
     * whose Docker client cannot attach an exec. An iteration then launches
     * with no `--mcp-config` and no clock to pause, exactly as it did before
     * decisions existed.
     */
    private readonly decisions: DecisionWatcher | null = null,
    /**
     * A test story's extras (docs/testing.md): its Docker daemon, its browser,
     * its prompt section and its report. `null` runs a test story like any
     * other story, without them.
     */
    private readonly testRuns: TestRunHooks | null = null,
    /**
     * Puts a session's branch on top of its parent's before its first story
     * (docs/sessions.md#building-after-another-session). `null` launches every
     * session on the branch its setup made, as before parents existed.
     */
    private readonly stacking: BuildStacking | null = null,
  ) {
    this.merger = new StoryMerger(config, db, runner);
    // Sessions are the one kind this service starts itself; reviews and
    // feedback runs register theirs from above.
    this.registerStart('session', {
      exists: (entry) => getSession(this.db, entry.refId) !== null,
      isRunning: (entry) => this.runs.has(entry.refId),
      waiting: (entry) => {
        const session = getSession(this.db, entry.refId);
        return session !== null && awaitedParent(this.db, session) !== null;
      },
      accountId: (entry) => {
        const session = getSession(this.db, entry.refId);
        return session === null ? null : pinnedClaudeAccountId(this.db, session);
      },
      start: async (entry) => {
        const session = this.requireSession(entry.refId);
        // Something may have changed while it waited — it went back to
        // planning, or its stories are all done.
        this.assertStartable(session);
        try {
          await this.launch(session);
        } catch (cause) {
          throw new Error(
            `The queued build could not be started, so the session left the queue: ${describe(cause)}`,
            { cause },
          );
        }
      },
      onFailed: (entry, message) => {
        updateSession(this.db, entry.refId, { lastError: message });
      },
    });
  }

  /**
   * Teaches the pump how to start one kind of queued entry (US-001).
   *
   * Wired at composition time. A kind with nothing registered is not a
   * deadlock: the pump drops those entries rather than letting one sit at the
   * head forever with the queue behind it.
   */
  registerStart(kind: BuildQueueKind, starter: QueuedStart): void {
    this.starters.set(kind, starter);
  }

  /**
   * Counts an in-flight start of any kind against the cap until the returned
   * function is called (US-001). Every start path — the pump, a review, a
   * conflict-fix scan — claims here first, so two of them can never hand the
   * same free slot to two different agents.
   */
  claimStart(kind: BuildSlotKind, refId: string): () => void {
    const key = slotKey(kind, refId);
    this.starting.set(key, { kind, refId });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.starting.delete(key);
    };
  }

  /** True while a start of that work is in flight here. */
  isStarting(kind: BuildSlotKind, refId: string): boolean {
    return this.starting.has(slotKey(kind, refId));
  }

  /**
   * Puts any kind of work at the back of the queue, or leaves it where it
   * already is. Idempotent, so an automatic trigger that fires twice does not
   * queue the same pull request twice.
   */
  enqueue(kind: BuildQueueKind, refId: string): BuildQueueEntry {
    return enqueueBuild(this.db, { kind, refId });
  }

  /** Takes any kind of work back out of the queue; false when it was not in it. */
  leaveQueue(kind: BuildQueueKind, refId: string): boolean {
    return removeQueuedBuild(this.db, kind, refId);
  }

  /** The whole queue in FIFO order, every kind together. */
  queue(): BuildQueueEntry[] {
    return listBuildQueue(this.db);
  }

  /**
   * Every build slot in use right now, and what is using it (US-006).
   *
   * This is the pool's occupancy, and the only definition of it: `freeSlots()`
   * subtracts its length and the stats page lists its entries, so the meter can
   * never show capacity the cap will not hand out. It counts exactly what the
   * cap does — sessions `building`, `waiting` or `reviewing`, starts in flight
   * here, running feedback runs, running reviews and running conflict fixes.
   *
   * Keyed on kind and reference, so work that is both starting here and already
   * live in the database — the window between a row going `running` and its
   * claim being released — is the one slot it actually is.
   */
  slotsInUse(): BuildSlotUse[] {
    const uses = new Map<string, BuildSlotUse>();
    const add = (kind: BuildSlotKind, refId: string, label: string): void => {
      uses.set(slotKey(kind, refId), { kind, refId, label });
    };

    for (const status of ACTIVE_BUILD_STATUSES) {
      for (const session of listSessions(this.db, { status })) {
        add('session', session.id, session.name);
      }
    }
    for (const run of listPrRuns(this.db)) {
      if (run.status !== 'running') continue;
      const refId = prRefId(run.repositoryId, run.prNumber);
      add('pr-feedback', refId, slotLabel(this.db, 'pr-feedback', refId));
    }
    for (const review of listPrReviews(this.db)) {
      if (review.status !== 'running') continue;
      const refId = prRefId(review.repositoryId, review.prNumber);
      add('pr-review', refId, slotLabel(this.db, 'pr-review', refId));
    }
    for (const fix of listPrConflictFixes(this.db)) {
      if (fix.status !== 'running') continue;
      const refId = prRefId(fix.repositoryId, fix.prNumber);
      add('pr-conflict-fix', refId, slotLabel(this.db, 'pr-conflict-fix', refId));
    }
    // Starts whose work the database cannot see yet: the container is coming
    // up, so nothing but this set is holding their slot.
    for (const [key, claim] of this.starting) {
      if (uses.has(key)) continue;
      uses.set(key, { ...claim, label: slotLabel(this.db, claim.kind, claim.refId) });
    }
    return [...uses.values()];
  }

  /**
   * The whole pool for the overview page (US-006): the slots in use with a
   * label each, and the unified queue in FIFO order.
   *
   * One read of the same accounting `freeSlots()` does, so the number on the
   * meter and the number the cap enforces are the same number by construction
   * rather than by two places agreeing to count the same way.
   */
  pool(): BuildPoolView {
    const max = getMaxConcurrentSessions(this.db, this.config);
    const slots = this.slotsInUse();
    const queue = this.queue().map((entry, index) => ({
      kind: entry.kind,
      refId: entry.refId,
      label: slotLabel(this.db, entry.kind, entry.refId),
      position: index + 1,
      queuedAt: entry.queuedAt,
    }));
    return {
      active: slots.length,
      max,
      free: max - slots.length,
      slots,
      queued: queue.length,
      queue,
    };
  }

  status(sessionId: string): BuildView {
    return this.toView(this.requireSession(sessionId));
  }

  /**
   * Starts the loop, or takes a place in the queue (US-018).
   *
   * The cap is checked before anything is spawned, so a start beyond it costs
   * nothing and is not a refusal: the session stays `ready` with a `queued_at`
   * and is launched by {@link pump} the moment a slot frees. Everything below
   * the cap behaves exactly as it did — the container is brought up first, so a
   * broken environment is a failed *request* rather than a session that
   * flickers into `building` and straight back out to `failed`.
   */
  async start(sessionId: string): Promise<BuildView> {
    const session = this.requireSession(sessionId);
    if (this.runs.has(sessionId)) return this.toView(session);

    this.assertStartable(session);

    // A session that builds after another one waits for that one to be built
    // (docs/sessions.md#building-after-another-session). The queue is where it
    // waits: it holds no slot there, keeps its place, and the pump starts it
    // once its parent's branch is pushed — whether that is seconds or days
    // away, and across restarts.
    const parent = awaitedParent(this.db, session);
    if (parent !== null) return this.toView(this.enqueueSession(session, undefined, parent));

    // Nothing may be launched while the hold is on (US-005): the limit is on
    // the account, so a fresh session would be refused within seconds and
    // spend an iteration finding out what the held sessions already know. The
    // queue is exactly the right place to put it — it is already the answer to
    // "there is no room for you yet", and the pump hands it a slot by itself
    // once the hold lifts.
    // With a failover account free (US-015) it is not held at all: the
    // orchestrator launches it there.
    const until = this.hold.waitingUntil(pinnedClaudeAccountId(this.db, session));
    if (until !== null) {
      this.enqueueSession(session);
      throw new BuildError(429, 'usage_limit_hold', queuedForHoldMessage(session, until));
    }

    if (this.freeSlots() <= 0) return this.toView(this.enqueueSession(session));
    return this.toView(await this.launch(session));
  }

  /**
   * "Leave queue": one click that takes a waiting session back to plain
   * `ready`. Nothing has been spawned for it yet, so there is nothing to
   * unwind — it simply stops being next.
   */
  dequeue(sessionId: string): BuildView {
    const session = this.requireSession(sessionId);
    if (!removeQueuedBuild(this.db, 'session', session.id)) {
      throw new BuildError(
        409,
        'session_not_queued',
        `"${session.name}" is not waiting for a build slot.`,
      );
    }

    logger.info('session left the build queue', { session: session.id, name: session.name });
    return this.toView(getSession(this.db, session.id) ?? session);
  }

  /**
   * Gives every free slot to the head of the queue.
   *
   * Called whenever a run ends — that is what "starts automatically when a slot
   * frees" means — and from the scheduler's tick, which is what picks the queue
   * up again after a restart: `queued_at` is in the database, so the order
   * survives even though nothing about this loop does.
   *
   * Serialised on a single promise chain: two slots freeing at the same moment
   * must not be offered to the same session.
   */
  pump(): Promise<void> {
    this.draining = this.draining
      // Never let one failed pass poison the chain, and never reject: callers
      // fire this and forget it.
      .catch(() => undefined)
      .then(() => this.drain())
      .catch((cause: unknown) => {
        logger.warn('could not start the next queued build', { error: describe(cause) });
      });
    return this.draining;
  }

  /** Free build slots right now; zero or negative when the cap is reached. */
  /**
   * Slots free right now. Public because feedback runs (US-021), pull request
   * reviews and conflict fixes (US-005) share the cap: they hold a slot each
   * while they run, and a build must not think the last one is free because
   * the run holding it is not a session.
   *
   * Counted off {@link slotsInUse}, which is also what the stats page shows.
   */
  freeSlots(): number {
    return getMaxConcurrentSessions(this.db, this.config) - this.slotsInUse().length;
  }

  /**
   * Resumes the sessions whose usage-limit hold has run out (US-006). Returns
   * how many were started; called from the scheduler's tick, which is the one
   * thing already looking at the clock on a timer.
   *
   * A held session kept its slot, its container and its place in the story
   * while it waited, so a resume is a continuation: the container is reused if
   * it is still up, nothing about the workspace is touched, and the run picks
   * its own counters back up. Whatever does not fit under the cap — the cap was
   * lowered while the hold was on, or something else took the slots — goes on
   * the FIFO queue in the order it was resumed in, rather than every session
   * starting at once the moment the hour is up.
   */
  async resumeHeld(now: string = nowIso()): Promise<number> {
    // A second refusal during the hold extends it (US-002) without re-parking
    // the sessions that were already `waiting`, so their own expiry can be the
    // stale one. The hold is what the resume is really waiting for — and it is
    // per account (US-014): only a session whose account is still held waits.
    // And a session whose own account is still held need not wait for it once
    // another account can take its work (US-015), so those are resumed before
    // their own expiry — re-evaluated on every tick, as usage changes. Nor
    // does a session parked by a refusal on its failover account: its
    // `waiting_until` is that account's hold, not its own one's. A session
    // pinned to no account was parked on the account the automatic choice
    // gave it, so it goes as soon as the choice has another one to offer.
    const due = new Set(listDueWaitingSessions(this.db, now).map((session) => session.id));
    const at = new Date(now);
    return this.resume(
      this.notHeld(listWaitingSessions(this.db), at).filter((session) => {
        const pinned = pinnedClaudeAccountId(this.db, session);
        return (
          due.has(session.id) ||
          pinned === null ||
          session.failoverClaudeAccountId !== null ||
          this.hold.active(pinned, at)
        );
      }),
    );
  }

  /**
   * Ends the hold early and resumes every held session (US-008): the operator
   * has decided the limit was a false positive, or that it reset sooner than
   * the hour chief-web waits. Returns how many sessions were started.
   *
   * Lifting the hold is part of the operation rather than something the caller
   * does first, because a resume attempted while the hold is still on refuses
   * itself — and because the sessions being brought back are precisely the ones
   * whose own `waiting_until` has not been reached, so nothing else would let
   * them through. Everything after that is the ordinary resume: the cap is
   * respected and the overflow goes on the queue.
   */
  async resumeAllHeld(accountId?: string): Promise<number> {
    if (accountId === undefined) this.hold.clearAll();
    else this.hold.clear(accountId);
    // Every waiting session whose account is free now: with one account
    // cleared, the sessions on another account still held keep waiting.
    const resumed = await this.resume(this.notHeld(listWaitingSessions(this.db)));
    // The hold turned `drain()` into a no-op (US-005), so anything queued while
    // it was on is still sitting there. Held sessions were served their slots
    // first, above; this hands whatever is left to the queue rather than making
    // it wait for the next scheduler tick.
    void this.pump();
    return resumed;
  }

  /**
   * Restarts the loop of every `building` session this process is not running
   * (the server was restarted mid-build). Returns how many were started;
   * called from the scheduler's tick, whose first pass runs at boot.
   *
   * Reconciliation has already failed the sessions whose container went with
   * the restart, so what is left here still has its container and its
   * workspace. Nothing about the run is lost that matters — the statuses are
   * in `prd.md` and the work is in commits — so this is the same continuation
   * a stop and a start would be, minus the operator. The in-flight iteration
   * is the only thing given up: the loop's first act is to reap the agent the
   * last process left behind, and the story is picked again from the file.
   *
   * No cap check: a `building` session never gave its slot back. When its
   * account is held (US-014) and no failover account can take the work
   * (US-015) it is parked instead, exactly as {@link holdOthers} would have
   * done, and resumed with the rest when the hold lifts.
   */
  async resumeOrphaned(): Promise<number> {
    let resumed = 0;
    for (const session of listSessions(this.db, { status: 'building' })) {
      if (this.runs.has(session.id) || this.isStarting('session', session.id)) continue;

      const until = this.hold.waitingUntil(pinnedClaudeAccountId(this.db, session));
      if (until !== null) {
        this.park(session, null, until);
        continue;
      }

      try {
        await this.launch(session);
        resumed += 1;
        logger.info('build restarted after a server restart', {
          session: session.id,
          name: session.name,
        });
      } catch (cause) {
        // Docker is not answering yet, most likely because it is coming up
        // with this server. The session stays `building` and the next tick
        // tries again.
        logger.warn('could not restart a build left by a previous process', {
          session: session.id,
          name: session.name,
          error: describe(cause),
        });
      }
    }
    return resumed;
  }

  /**
   * The sessions that can launch: their effective Claude account is not held
   * (US-014), or a failover account can take their work (US-015).
   */
  private notHeld(sessions: readonly Session[], now: Date = new Date()): Session[] {
    return sessions.filter(
      (session) => this.hold.waitingUntil(pinnedClaudeAccountId(this.db, session), now) === null,
    );
  }

  /** The shared body of both resumes: cap first, queue for the overflow. */
  private async resume(sessions: readonly Session[]): Promise<number> {
    let resumed = 0;
    for (const session of sessions) {
      if (this.runs.has(session.id) || this.isStarting('session', session.id)) continue;

      if (this.resumeSlots() <= 0) {
        this.enqueueSession(session, queuedAfterHoldMessage(session));
        continue;
      }

      try {
        await this.launch(session);
        resumed += 1;
      } catch (cause) {
        // Docker is not answering, or the container could not be brought back
        // up. The session stays `waiting` with its counters intact and the next
        // tick tries again — which is the same catch-up every other part of
        // this service does, and far better than failing a build for an outage
        // that is usually seconds long.
        logger.warn('could not resume a held build', {
          session: session.id,
          name: session.name,
          error: describe(cause),
        });
      }
    }
    return resumed;
  }

  /**
   * Slots a held session may resume into.
   *
   * A `waiting` session is already counted against the cap (US-003) — it never
   * gave its slot back — so the sessions being resumed must not be counted
   * against a cap they are already inside. Only what is actually working is:
   * `reviewing` is in here for the same reason it is an active build (US-002),
   * because the review it names is an agent running right now — and so is
   * `deciding` (decisions US-001), whose agent is alive and waiting rather
   * than working, but is in the pool either way.
   */
  private resumeSlots(): number {
    const max = getMaxConcurrentSessions(this.db, this.config);
    return (
      max -
      (countSessionsByStatus(this.db, 'building') +
        countSessionsByStatus(this.db, 'deciding') +
        countSessionsByStatus(this.db, 'reviewing') +
        this.starting.size +
        countActivePrRuns(this.db) +
        countActivePrReviews(this.db) +
        countActivePrConflictFixes(this.db))
    );
  }

  private async drain(): Promise<void> {
    for (;;) {
      // A free slot is no use to an entry whose account is held (US-005,
      // per account since US-014). Such entries keep their order and their
      // place; the first entry on an account that can work takes the slot,
      // and the pump that runs when a hold lifts serves the rest.
      if (this.hold.allHeld()) return;
      if (this.freeSlots() <= 0) return;

      const next = this.queue().find(
        (entry) => !this.isBusy(entry) && !this.isHeld(entry) && !this.isWaiting(entry),
      );
      if (next === undefined) return;

      const starter = this.starters.get(next.kind);
      if (starter === undefined) {
        // Nothing here knows how to start this kind — an entry left by a newer
        // version, or a service that was not wired up. It must not sit at the
        // head with the whole queue behind it, so it goes.
        removeBuildQueueEntry(this.db, next.id);
        logger.warn('queued entry has no way to be started, so it left the queue', {
          kind: next.kind,
          ref: next.refId,
        });
        continue;
      }

      if (starter.exists?.(next) === false) {
        // The session was deleted, or the pull request closed, while it
        // waited. There is nobody left to tell.
        removeBuildQueueEntry(this.db, next.id);
        logger.info('queued entry no longer exists, so it left the queue', {
          kind: next.kind,
          ref: next.refId,
        });
        continue;
      }

      // Out of the queue *before* it is started, so no start — however it goes
      // — can leave this entry at the head a second time.
      removeBuildQueueEntry(this.db, next.id);
      try {
        await starter.start(next);
      } catch (cause) {
        const message = describe(cause);
        logger.warn('a queued entry could not be started, so it left the queue', {
          kind: next.kind,
          ref: next.refId,
          error: message,
        });
        // Somewhere the operator will actually see it — for a session, on the
        // session itself.
        starter.onFailed?.(next, message);
      }
    }
  }

  /**
   * True when the account the entry would launch on is held (US-014) and no
   * failover account can take it instead (US-015).
   */
  private isHeld(entry: BuildQueueEntry): boolean {
    const starter = this.starters.get(entry.kind);
    if (starter?.accountId === undefined) return this.hold.allHeld();
    return this.hold.waitingUntil(starter.accountId(entry)) !== null;
  }

  /** True while the entry waits for something of its own, such as its parent. */
  private isWaiting(entry: BuildQueueEntry): boolean {
    return this.starters.get(entry.kind)?.waiting?.(entry) === true;
  }

  /** True when the entry's work is already starting or running here. */
  private isBusy(entry: BuildQueueEntry): boolean {
    if (this.isStarting(entry.kind, entry.refId)) return true;
    return this.starters.get(entry.kind)?.isRunning?.(entry) === true;
  }

  /** Everything that has to be true before a session can be built at all. */
  private assertStartable(session: Session): void {
    // `failed` is startable too, and that is the "Retry" of the session page:
    // a run that stopped because the agent stalled, the PRD broke or the
    // delivery failed leaves everything it did commit in place, so starting
    // again resumes from the PRD rather than redoing anything.
    if (session.status !== 'ready' && session.status !== 'failed') {
      throw new BuildError(
        409,
        'session_not_ready',
        `Only a ready or failed session can be built; "${session.name}" is ${session.status}.`,
      );
    }
    if (!isCloned(this.config, session.id)) {
      throw new BuildError(
        409,
        'session_not_cloned',
        `"${session.name}" has no clone yet, so there is nothing to build in. Run setup first.`,
      );
    }

    const stories = listStories(this.db, session.id);
    if (selectNextStory(stories) === null) {
      throw new BuildError(
        409,
        stories.length === 0 ? 'session_has_no_stories' : 'session_already_complete',
        stories.length === 0
          ? `"${session.name}" has no stories. Mark it ready again to re-read its PRD.`
          : `Every story of "${session.name}" is already done.`,
      );
    }
  }

  /**
   * Puts the session in the FIFO queue. Idempotent: a session already waiting
   * keeps its original `queued_at`, so pressing the button twice — or a
   * scheduler that fires the same session again — never sends it to the back.
   *
   * The schedule is spent here just as it is on a real start (US-017): the
   * session *did* start, in the only sense the operator asked for, and a
   * timestamp left behind would fire it a second time.
   */
  private enqueueSession(session: Session, note?: string, parent: Session | null = null): Session {
    const entry = this.enqueue('session', session.id);
    const queued =
      updateSession(this.db, session.id, {
        status: 'ready',
        scheduledStartAt: null,
        // A retry that only got as far as the queue has still left `failed`
        // behind, so the stage of that failure goes with it (US-019).
        failureStage: null,
        // A held session queued instead of resumed is no longer waiting on the
        // clock, it is waiting for a slot (US-006).
        waitingUntil: null,
        ...(note === undefined ? {} : { lastError: note }),
      }) ?? session;
    logger.info(parent === null ? 'build queued: the concurrency cap is reached' : 'build queued: it waits for its parent to be built', {
      session: session.id,
      name: session.name,
      ...(parent === null ? {} : { parent: parent.id, parentName: parent.name, parentStatus: parent.status }),
      queuedAt: entry.queuedAt,
      position: buildQueuePosition(this.db, 'session', session.id),
      maxConcurrentBuilds: getMaxConcurrentSessions(this.db, this.config),
    });
    return queued;
  }

  /** Brings the container up and puts the session into `building`. */
  private async launch(session: Session): Promise<Session> {
    // A run parked on a usage-limit hold is continued rather than restarted
    // (US-006): the counters it left behind are picked up here, whether the
    // resume came straight from the scheduler's tick or by way of the queue.
    // Taken before anything can throw, so a failed launch cannot leave a stale
    // set of counters for the next one.
    const parked = this.parked.get(session.id) ?? null;
    this.parked.delete(session.id);
    const startedSlot = this.claimStart('session', session.id);
    try {
      let container: SessionContainerView;
      try {
        container = await this.containers.start(session, { agentWork: true });
      } catch (cause) {
        throw new BuildError(
          502,
          'session_container_unavailable',
          `The session container could not be started: ${describe(cause)}`,
        );
      }

      // A session that builds after another one starts from that one's branch
      // (docs/sessions.md#building-after-another-session). Done before it is
      // `building`, so a branch git refuses to move is a failed start that
      // leaves the session where it was, never a build on the wrong base.
      if (this.stacking !== null) {
        try {
          session = await this.stacking.prepare(session, container.id);
        } catch (cause) {
          throw new BuildError(
            409,
            'stack_failed',
            `"${session.name}" could not start from the branch of the session it builds after: ${describe(cause)}`,
          );
        }
      }

      const stories = listStories(this.db, session.id);
      // It has a slot now, so it is not waiting for one — whether it came off
      // the queue or never joined it.
      removeQueuedBuild(this.db, 'session', session.id);
      // A schedule is spent the moment its session starts building, however
      // that happened (US-017): the scheduler fired it, or someone pressed the
      // button early. Clearing it here — the one place `building` is entered —
      // is what stops a session that is later stopped or failed from starting
      // itself again from a timestamp that has long passed. The queue entry
      // goes the same way: the session is no longer waiting for a slot, it has
      // one.
      const building =
        updateSession(this.db, session.id, {
          status: 'building',
          lastError: null,
          // Whatever the last run failed at is history the moment this one
          // starts; leaving the stage behind would have the UI offering a
          // retry for a failure that is being retried right now.
          failureStage: null,
          scheduledStartAt: null,
          // Whether this is a resume or a fresh start, the session is working
          // again and is not waiting for anything (US-006).
          waitingUntil: null,
        }) ?? session;
      const state: RunState = {
        containerId: container.id,
        iteration: parked?.iteration ?? 0,
        attempts: parked?.attempts ?? 0,
        storyId: parked?.storyId ?? null,
        maxIterations: parked?.maxIterations ?? iterationCap(remainingStories(stories)),
        startedAt: parked?.startedAt ?? nowIso(),
        stopping: false,
        planned: false,
        storyAttempts: new Map(parked?.storyAttempts ?? []),
        phases: new Map(),
        blocked: [],
        holdUntil: null,
        wake: () => undefined,
        accountId: this.containerAccount(session, container),
        movedFrom: null,
        moved: () => undefined,
        finished: Promise.resolve(),
      };
      this.runs.set(session.id, state);
      state.finished = this.runLoop(session.id, state).finally(() => {
        // Only ever forget *this* run: a session started again in the meantime
        // has its own state in the map.
        if (this.runs.get(session.id) === state) this.runs.delete(session.id);
        // The slot this run held is free now. Detached on purpose: "Stop
        // build" awaits `finished`, and it must not also wait for the next
        // session's container to come up.
        void this.pump();
      });

      logger.info(parked === null ? 'build started' : 'build resumed after the usage-limit hold', {
        session: session.id,
        name: session.name,
        container: container.id,
        account: state.accountId,
        stories: stories.length,
        iteration: state.iteration,
        story: state.storyId,
        attempts: state.attempts,
        maxIterations: state.maxIterations,
      });
      return building;
    } finally {
      startedSlot();
    }
  }

  /**
   * "Stop build": signals the running agent and waits for the loop to unwind,
   * leaving the session `ready`. Everything already committed stays committed,
   * and the statuses in `prd.md` are whatever the last finished iteration
   * wrote — a stopped build resumes rather than restarts.
   *
   * A session parked on Claude's usage limit stops the same way (US-009). Its
   * loop has already unwound, so there is nothing to signal: it is the row that
   * is stopped, which is what the operator who does not want to wait out the
   * hold on this particular session is asking for.
   */
  async stop(sessionId: string): Promise<BuildView> {
    const session = this.requireSession(sessionId);
    const state = this.runs.get(sessionId);

    if (state === undefined) {
      if (!STOPPABLE_STATUSES.includes(session.status)) {
        throw new BuildError(
          409,
          'session_not_building',
          `Only a building session can be stopped; "${session.name}" is ${session.status}.`,
        );
      }
      // `building` with no loop behind it: this server was restarted while the
      // session was running. `waiting` never has one — the loop unwound when
      // the hold parked it — and a `deciding` session only reaches this with
      // its agent gone, so its question goes with the run. Returning any of
      // them to `ready` is the whole of "stop", and it frees the slot it was
      // counted against.
      this.decisions?.abandon(session.id);
      const idle = this.returnToReady(session);
      void this.pump();
      return this.toView(idle);
    }

    state.stopping = true;
    try {
      // A blocked agent is signalled like any other: it is waiting inside its
      // own process, and the stop is what the operator wants instead of the
      // answer. The row goes with it when the iteration unwinds.
      await this.runner.stop(sessionId, state.containerId);
    } catch (cause) {
      logger.warn('could not signal the build agent', {
        session: sessionId,
        error: describe(cause),
      });
    }
    await settle(state.finished, this.config.buildStopTimeoutMs);
    // SIGTERM is a request, and `settle` gives up on it after the stop timeout
    // whether or not it was honoured. An agent that outlasted both is the same
    // orphan a timed-out iteration leaves behind — the session is about to go
    // back to `ready` and be startable again, so it cannot be left holding the
    // workspace. Nothing to reap is the normal case, and costs one exec.
    await this.runner.reap(sessionId, state.containerId);

    const stopped = getSession(this.db, sessionId) ?? session;
    logger.info('build stopped', { session: sessionId, iterations: state.iteration });
    return this.toView(
      STOPPABLE_STATUSES.includes(stopped.status) ? this.returnToReady(stopped) : stopped,
    );
  }

  /** Resolves when the session's loop has unwound; immediately if none runs. */
  whenIdle(sessionId: string): Promise<void> {
    return this.runs.get(sessionId)?.finished ?? Promise.resolve();
  }

  private async runLoop(sessionId: string, state: RunState): Promise<void> {
    // A server that was restarted mid-iteration left its agent running: the
    // container outlives the process that was watching it, and nothing on the
    // way back up signals what it holds. Sweeping the session's pid files
    // before the first iteration is what keeps that agent from meeting the one
    // this run is about to start. It costs one exec per run, and on the usual
    // path there is nothing to find. The session-wide glob takes every story
    // agent's pid file too (async stories US-011).
    await this.runner.reap(sessionId, state.containerId);
    await this.recoverStories(sessionId, state);

    for (;;) {
      const session = getSession(this.db, sessionId);
      // A session that was deleted, or moved out of `building` by something
      // else, is not this loop's business any more.
      if (session === null) return;
      if (state.stopping) {
        this.returnToReady(session);
        return;
      }
      // Another session was refused while this one was between iterations
      // (US-005). Nothing is in flight, so there is nothing to reap: the run
      // carries on on another account when one can take it, and otherwise
      // parks on the same expiry as the session that hit the wall.
      if (state.holdUntil !== null && !this.moveOrPark(session, state, state.holdUntil)) return;
      if (session.status !== 'building') return;

      let snapshot: PrdSnapshot;
      try {
        snapshot = this.readPrd(session);
      } catch (cause) {
        this.fail(session, 'prd', `The PRD could not be read: ${describe(cause)}`);
        return;
      }
      if (!snapshot.synced) {
        this.fail(session, 'prd', prdBrokenMessage(snapshot));
        return;
      }

      const story = this.nextStory(session, snapshot.stories);
      if (story === null) {
        await this.handOff(session, snapshot.stories);
        return;
      }

      // Before any story agent starts, and once per run (async stories
      // US-005). Back to the top afterwards: the analysis took a while, and
      // the stop, the hold and the PRD are all checked again from scratch.
      if (!state.planned) {
        state.planned = true;
        if (!(await this.planDependencies(session, snapshot, state))) return;
        continue;
      }

      // Several stories at once (async stories US-009): a scheduler of its own
      // takes the run from here, and the loop below stays exactly as it was.
      if (this.runsInParallel(session)) {
        await this.runParallel(sessionId, state);
        return;
      }

      if (state.iteration >= state.maxIterations) {
        this.fail(
          session,
          'agent',
          `The build was stopped after ${String(state.maxIterations)} iterations with ` +
            `${String(remainingStories(snapshot.stories))} of ${String(snapshot.stories.length)} ` +
            `stories still outstanding (currently ${story.storyId}). That is more than one and a ` +
            'half passes over the PRD, so the loop is not converging.',
        );
        return;
      }

      if (state.storyId !== story.storyId) {
        state.storyId = story.storyId;
        state.attempts = 0;
      }
      state.iteration += 1;

      let keepGoing: boolean;
      try {
        keepGoing = await this.iterate(session, story, snapshot, state);
      } catch (cause) {
        // The exec this run was in was killed to put the session on the hold
        // (US-005), so whatever it threw on the way out describes our own
        // signal rather than a broken build. Move it, or park it.
        if (state.holdUntil !== null) {
          if (state.stopping || !this.canMove(session, state)) {
            this.park(session, state, state.holdUntil);
            return;
          }
          // Whatever the killed exec left running must not meet the next agent.
          await this.runner.reap(sessionId, state.containerId);
          if (!this.moveOrPark(session, state, state.holdUntil)) return;
          continue;
        }
        this.fail(
          session,
          'agent',
          `Iteration ${String(state.iteration)} (${story.storyId}) could not be run: ${describe(cause)}`,
        );
        return;
      }
      if (!keepGoing) return;
    }
  }

  /**
   * Clears what a parallel run left behind when it did not unwind (async
   * stories US-011): the server was restarted under it, or the session was
   * failed at the restart while one of its stories waited on a question and is
   * now being retried. Runs in front of every run, after the sweep and before
   * anything starts, whatever the limit is now — a limit lowered to 1 after a
   * failed parallel run is exactly when an operator retries.
   *
   * A run that unwound normally leaves nothing to find: every attempt removes
   * its own worktree, and a merged story's goes with the merge. So whatever is
   * here belongs to a run that is gone. A half-done merge in the clone is
   * aborted; every worktree and `chief-story/<session>/*` branch is removed,
   * and the work committed only there with it. The stories that were running
   * go back to `todo`, and the questions they had open are closed as
   * abandoned — the agents that asked them are not coming back. Merged stories
   * stay `done`, and the build continues with its stored plan.
   */
  private async recoverStories(sessionId: string, state: RunState): Promise<void> {
    const session = getSession(this.db, sessionId);
    if (session === null || this.runner.recoverStoryWorkspaces === undefined) return;

    const recovery = await this.runner.recoverStoryWorkspaces(state.containerId, session.name);
    const found = recovery.abortedMerge || recovery.worktrees.length > 0 || recovery.branches.length > 0;
    // Only a parallel run leaves anything to find. A sequential story that was
    // `in-progress` is still in progress in the clone itself, and carries on.
    const reset = found
      ? listStories(this.db, sessionId).filter((story) => story.status === 'in-progress' && story.mergeSha === null)
      : [];
    for (const story of reset) updateStory(this.db, sessionId, story.storyId, { status: 'todo' });
    // Nothing of this session runs yet, so every open question is one whose
    // agent is gone, whichever story it was for.
    this.decisions?.abandon(sessionId);

    if (recovery.error !== null) {
      logger.warn('could not clear everything a previous run left in the clone', {
        session: sessionId,
        error: recovery.error,
      });
    }
    if (!found && recovery.error === null) return;

    logger.info('cleared what a previous run left behind', {
      session: sessionId,
      abortedMerge: recovery.abortedMerge,
      worktrees: recovery.worktrees,
      branches: recovery.branches,
      reset: reset.map((story) => story.storyId),
    });
    const log = this.logs.begin(session, ANALYSIS_ITERATION, null);
    log.write(recoveryLines(recovery, reset).map((line) => `${line}\n`).join(''));
    log.end(recovery.error === null ? 0 : 1);
  }

  /**
   * The story the loop runs next. Every pass of the loop asks again, after
   * every merge included (async stories US-007). A session with a limit above
   * 1 and a stored dependency plan asks the scheduler's rule (US-004) with the
   * one place this loop has, so a story never starts before what it depends on
   * is merged; without a plan, or when the rule finds nothing, it is the
   * sequential pick.
   */
  private nextStory(session: Session, stories: readonly Story[]): Story | null {
    const fallback = selectNextStory(stories);
    if (fallback === null) return null;
    const limit = (getSession(this.db, session.id) ?? session).maxParallelStories;
    if (limit <= 1 || getDependencyPlanOrigin(this.db, session.id).source === null) return fallback;
    return selectRunnableStories(stories, getDependencyPlan(this.db, session.id), [], [], 1)[0] ?? fallback;
  }

  /**
   * Whether this run schedules its stories side by side (async stories
   * US-009): a limit above 1, read fresh, and a runner that can both make a
   * story's worktree and merge it back. Without the merge a finished story
   * would never reach the session's `prd.md`, and the scheduler would start it
   * again forever.
   */
  private runsInParallel(session: Session): boolean {
    const limit = (getSession(this.db, session.id) ?? session).maxParallelStories;
    return limit > 1 && this.runner.addStoryWorktree !== undefined && this.runner.mergeStory !== undefined;
  }

  /**
   * The parallel scheduler (async stories US-009).
   *
   * Keeps up to `maxParallelStories` story agents busy, each in its own
   * worktree, and asks {@link selectRunnableStories} again every time one of
   * them comes back — finished and merged, or not. It is still one run, so the
   * session takes one build slot however many agents it has going.
   *
   * Every attempt counts once against the run's iteration cap, and a failed
   * one only against its own story's retries. An attempt never changes the
   * session's status itself: it reports what happened, and this method alone
   * decides how the run ends. A run that has to end — retries used up, the cap
   * reached, a broken PRD — starts nothing more and lets the agents already
   * running finish and merge first; a stop or a usage-limit hold signals them
   * all. Either way it only ends once every attempt has unwound, so no agent
   * and no worktree outlives it.
   *
   * A story whose agent asks the operator something (US-010) waits on its own:
   * the session is `deciding`, the others carry on, and the waiting story does
   * not count toward the limit until its question is closed. A story that has
   * used up its retries is **blocked**: it is the run's ending, so nothing new
   * starts — its dependents included — and the session fails once the agents
   * still running have finished and been merged.
   */
  private async runParallel(sessionId: string, state: RunState): Promise<void> {
    const active = new Map<string, Promise<{ readonly storyId: string; readonly outcome: StoryOutcome }>>();
    /** Why the run fails once the attempts still running are done; the first reason wins. */
    let ending: { readonly stage: FailureStage; readonly message: string } | null = null;
    /** This run's own agent was refused, so the other sessions are held too. */
    let refused = false;
    const blocked = state.blocked;
    // A question opened or closed resolves this, so the scheduler looks again
    // even though no attempt has come back (US-010).
    const nextWake = (): Promise<null> =>
      new Promise<null>((resolve) => {
        state.wake = () => resolve(null);
      });
    let woken = nextWake();

    try {
      for (;;) {
        const session = getSession(this.db, sessionId);
        // `deciding` is still building (US-010): one story waits, the rest go on.
        const live = session !== null && (session.status === 'building' || session.status === 'deciding');
        const winding = session === null || state.stopping || state.holdUntil !== null || !live;

        if (session !== null && !winding && ending === null) {
          const started = await this.startRunnable(session, state, active, blocked);
          if (started.ending !== null) ending = started.ending;
          if (started.handOff !== null && active.size === 0) {
            await this.handOff(session, started.handOff);
            return;
          }
        }

        if (active.size === 0) {
          if (session === null) return;
          // Every agent is off the held account: the run carries on on another
          // one when it can (its iterations were given back as they came in),
          // after taking the account's other builds off it too.
          const held = state.holdUntil;
          if (held !== null && live && !state.stopping) {
            const from = state.accountId;
            const to = this.moveTarget(session, state);
            if (to !== null) {
              this.move(session, state, to, false);
              if (refused) await this.holdOthers(sessionId, from, held);
              refused = false;
              continue;
            }
          }
          if (state.stopping) {
            this.returnToReady(session);
          } else if (state.holdUntil !== null) {
            this.park(session, state, state.holdUntil, false);
          } else if (live && ending !== null) {
            this.fail(session, ending.stage, ending.message);
          } else if (live) {
            // Nothing running, nothing that may start, and the PRD not done:
            // the only way here is a plan that waits on something that cannot
            // happen. Failing says so; looping would spin.
            this.fail(session, 'agent', 'No story can be started: every remaining story waits on another one.');
          }
          if (refused && state.holdUntil !== null) await this.holdOthers(sessionId, state.accountId, state.holdUntil);
          return;
        }

        const next = await Promise.race([...active.values(), woken]);
        if (next === null) {
          // A question opened or closed: nothing came back, but what may start did.
          woken = nextWake();
          continue;
        }
        const { storyId, outcome } = next;
        active.delete(storyId);
        state.phases.delete(storyId);
        const current = getSession(this.db, sessionId) ?? session;
        if (current === null) continue;
        const story = listStories(this.db, sessionId).find((candidate) => candidate.storyId === storyId);

        switch (outcome.code) {
          case 'merged': {
            state.storyAttempts.delete(storyId);
            await this.completion.push(current);
            const stories = listStories(this.db, sessionId);
            this.events?.publish({
              kind: 'build.story_done',
              sessionId,
              name: current.name,
              storyId,
              done: stories.filter((candidate) => candidate.status === 'done').length,
              total: stories.length,
            });
            break;
          }
          case 'progress':
            state.storyAttempts.set(storyId, 0);
            break;
          case 'failed': {
            const attempts = (state.storyAttempts.get(storyId) ?? 0) + 1;
            state.storyAttempts.set(storyId, attempts);
            if (attempts > MAX_RETRIES && story !== undefined) {
              // Blocked (US-010): nothing new starts, its dependents least of
              // all; the agents still running finish and are merged first.
              blocked.push(storyId);
              logger.warn('story blocked: its retries are used up; finishing the running stories first', {
                session: sessionId,
                story: storyId,
                attempt: attempts,
                running: [...active.keys()],
              });
              ending ??= {
                stage: 'agent',
                message:
                  outcome.mergeFailed === null
                    ? stalledMessage(story, attempts, outcome.result)
                    : mergeFailedMessage(story, attempts, outcome.mergeFailed),
              };
            } else {
              logger.warn(
                outcome.mergeFailed !== null
                  ? 'finished story could not be merged; retrying'
                  : outcome.result.timedOut
                    ? 'build iteration ran out of time; retrying'
                    : 'build iteration produced nothing; retrying',
                { session: sessionId, story: storyId, attempt: attempts, remainingRetries: MAX_RETRIES - attempts + 1 },
              );
            }
            break;
          }
          case 'held':
            // The attempt armed the hold; every other agent of the session comes
            // off the account now, the same way "Stop build" takes them off.
            refused = true;
            state.iteration -= 1;
            await this.signalAll(sessionId, state);
            // As "Stop build" does: the stop timeout to unwind, then a reap for
            // whatever did not take the hint.
            await settle(
              Promise.all(active.values()).then(() => undefined),
              this.config.buildStopTimeoutMs,
            );
            await this.runner.reap(sessionId, state.containerId);
            break;
          case 'interrupted':
            // Stopped or held from outside: nothing was judged, so nothing was spent.
            state.iteration -= 1;
            break;
          case 'fatal':
            ending ??= { stage: outcome.stage, message: outcome.message };
            break;
        }
      }
    } finally {
      state.wake = () => undefined;
    }
  }

  /**
   * Starts every story the plan allows right now, one after the other, so two
   * worktrees are never being added at the same moment. Returns the stories
   * when the PRD is finished, and why the run must end when it has to.
   */
  private async startRunnable(
    session: Session,
    state: RunState,
    active: Map<string, Promise<{ readonly storyId: string; readonly outcome: StoryOutcome }>>,
    blocked: readonly string[],
  ): Promise<{
    readonly handOff: readonly Story[] | null;
    readonly ending: { readonly stage: FailureStage; readonly message: string } | null;
  }> {
    let snapshot: PrdSnapshot;
    try {
      snapshot = this.readParallelPrd(session, [...active.keys()]);
    } catch (cause) {
      return { handOff: null, ending: { stage: 'prd', message: `The PRD could not be read: ${describe(cause)}` } };
    }
    if (!snapshot.synced) return { handOff: null, ending: { stage: 'prd', message: prdBrokenMessage(snapshot) } };
    if (remainingStories(snapshot.stories) === 0) return { handOff: snapshot.stories, ending: null };

    // Read fresh for every pass, so a limit changed mid-build applies from the
    // next story started (US-001); nothing already running is touched.
    const limit = (getSession(this.db, session.id) ?? session).maxParallelStories;
    // A story waiting on the operator holds no place (US-010): it is running,
    // but it is not one of the stories counted against the limit.
    const asking = new Set(this.decisions?.waitingStories(session.id) ?? []);
    const running = [...active.keys()];
    let runnable = selectRunnableStories(
      snapshot.stories,
      getDependencyPlan(this.db, session.id),
      running.filter((storyId) => !asking.has(storyId)),
      running.filter((storyId) => asking.has(storyId)),
      limit,
      blocked,
    );
    // Nothing running and nothing the plan allows: a plan that no longer fits
    // the PRD must not stall the build, so the sequential pick goes instead.
    if (runnable.length === 0 && active.size === 0) {
      const next = selectNextStory(snapshot.stories);
      if (next !== null) runnable = [next];
    }

    for (const story of runnable) {
      if (state.stopping || state.holdUntil !== null) break;
      if (state.iteration >= state.maxIterations) {
        return {
          handOff: null,
          ending: {
            stage: 'agent',
            message:
              `The build was stopped after ${String(state.maxIterations)} iterations with ` +
              `${String(remainingStories(snapshot.stories))} of ${String(snapshot.stories.length)} ` +
              `stories still outstanding (next ${story.storyId}). That is more than one and a ` +
              'half passes over the PRD, so the loop is not converging.',
          },
        };
      }
      state.iteration += 1;
      const iteration = state.iteration;
      const attempts = state.storyAttempts.get(story.storyId) ?? 0;
      state.storyId = story.storyId;
      state.attempts = attempts;

      let prepared: PreparedAttempt;
      try {
        prepared = await this.prepareAttempt(session, story, iteration, attempts + 1, state);
      } catch (cause) {
        updateStory(this.db, session.id, story.storyId, { status: 'todo' });
        await this.runner.removeStoryWorktree?.(state.containerId, session.name, story.storyId);
        return {
          handOff: null,
          ending: {
            stage: 'agent',
            message: `Iteration ${String(iteration)} (${story.storyId}) could not be run: ${describe(cause)}`,
          },
        };
      }
      state.phases.set(story.storyId, 'running');
      active.set(
        story.storyId,
        this.attemptStory(session, story, snapshot, state, prepared).then((outcome) => ({
          storyId: story.storyId,
          outcome,
        })),
      );
    }
    return { handOff: null, ending: null };
  }

  /**
   * Re-reads the clone's `prd.md` for the parallel scheduler. The clone never
   * carries a running story's `in-progress` (only its worktree does), so the
   * sync would put the rows of the running stories back to what the clone
   * says; they are marked again here.
   */
  private readParallelPrd(session: Session, running: readonly string[]): PrdSnapshot {
    const snapshot = this.readPrd(session);
    if (!snapshot.synced || running.length === 0) return snapshot;
    const stories = snapshot.stories.map((story) => {
      if (!running.includes(story.storyId) || story.status === 'done') return story;
      updateStory(this.db, session.id, story.storyId, { status: 'in-progress' });
      return { ...story, status: 'in-progress' as const };
    });
    return { ...snapshot, stories };
  }

  /** Signals every agent of the session, story and resolution agents alike. */
  private async signalAll(sessionId: string, state: RunState): Promise<void> {
    try {
      // Without a story id the signal covers the session's whole pid glob,
      // which every story's and every resolution agent's file is under.
      await this.runner.stop(sessionId, state.containerId);
    } catch (cause) {
      logger.warn('could not signal the build agents', { session: sessionId, error: describe(cause) });
    }
  }

  /**
   * Brings the session's container up for an agent and notes where it runs:
   * the container may have moved to another account on the way (a failover,
   * or the automatic choice), and a refusal must hold the account the agent
   * was actually on.
   */
  private async startForAgent(session: Session, state: RunState, othersRunning = false): Promise<void> {
    const container = await this.containers.start(session, { agentWork: true, othersRunning });
    state.containerId = container.id;
    state.accountId = this.containerAccount(session, container);
    // The move took: a later hold on this account may move the run again.
    if (state.accountId !== state.movedFrom) state.movedFrom = null;
  }

  /**
   * The account a container just started for agent work mounts: its label,
   * else what the orchestrator recorded on the session row.
   */
  private containerAccount(session: Session, container: SessionContainerView): string | null {
    return container.accountId ?? runningClaudeAccountId(this.db, getSession(this.db, session.id) ?? session);
  }

  /** The worktree, the mark and HEAD of one story attempt, before its agent runs. */
  private async prepareAttempt(
    session: Session,
    story: Story,
    iteration: number,
    attempt: number,
    state: RunState,
  ): Promise<PreparedAttempt> {
    // Sibling stories still running (or merging) in the container keep it on
    // its account: moving it would kill them.
    await this.startForAgent(session, state, state.phases.size > 0);
    const containerId = state.containerId;
    const workspace = await this.storyWorkspace(session, story, containerId, attempt);
    const before = this.markInProgress(session, story, workspace.prdFile);
    const headBefore = await this.runner.headSha(containerId, workspace.story?.workingDir);
    logger.info('build iteration started', {
      session: session.id,
      iteration,
      maxIterations: state.maxIterations,
      story: story.storyId,
      attempt,
    });
    return { iteration, containerId, workspace, before, headBefore };
  }

  /**
   * One story attempt of a parallel run, from its agent to its merge. It
   * reports what happened and leaves the session's status alone; every ending
   * but `merged` removes its worktree and puts the story's row back to `todo`.
   */
  private async attemptStory(
    session: Session,
    story: Story,
    snapshot: PrdSnapshot,
    state: RunState,
    prepared: PreparedAttempt,
  ): Promise<StoryOutcome> {
    const { iteration, containerId, workspace } = prepared;
    const storyId = story.storyId;
    const giveUp = async (): Promise<void> => {
      await this.abandonWorktree(session, { containerId }, workspace);
      updateStory(this.db, session.id, storyId, { status: 'todo' });
    };

    // Stories running at once write into one log: every line says whose it is (US-012).
    const log = storyPrefixedWriter(this.logs.begin(session, iteration, storyId), storyId);
    const buildModel = getBuildModel(this.db);
    const advisor = advisorFor(this.db);
    if (advisor.dropped !== null) log.write(`${advisor.dropped}\n`);
    const effort = effortFor(this.db, getSession(this.db, session.id) ?? session);
    if (effort !== null) log.write(`Thinking effort: ${effort.level} (${effort.source})\n`);
    // A test story (docs/testing.md) gets its Docker daemon and browser here,
    // and a budget long enough to bring a dev environment up.
    const testRun = await this.prepareTestRun(session, story, containerId, workspace.story?.workingDir, log);
    const timeoutMs = testTimeout(getAgentTimeoutMs(this.db, this.config), testRun);
    // Asking works per story (US-010): a config and an ask directory of the
    // story's own, and a clock that stops while only this agent waits.
    const deadline = this.decisions === null ? null : new ExecDeadline(timeoutMs);
    const mcpConfigFile =
      (await this.decisions?.prepare(session.id, containerId, storyId, testRun?.mcpServers)) ?? null;
    let agentEnded = false;

    let result: AgentResult;
    try {
      result = await this.runner.run({
        sessionId: session.id,
        containerId,
        iteration,
        prompt: agentPrompt({
          sessionName: session.name,
          story: promptStory(story, snapshot.parsed),
          timeoutMs,
          prd: snapshot.parsed,
          progress: this.readProgress(session, workspace.progressFile),
          canAsk: mcpConfigFile !== null,
          worktree:
            workspace.story === null || workspace.branch === null
              ? null
              : { dir: workspace.story.workingDir, branch: workspace.branch },
          testSection: testRun?.prompt(mcpConfigFile !== null) ?? null,
        }),
        timeoutMs,
        model: buildModel,
        advisor: advisor.model,
        effort: effort?.level ?? null,
        mcpConfigFile,
        deadline,
        story: workspace.story,
        env: testRun?.env ?? null,
        onOutput: (text) => log.write(text),
        onToolCall: (call) => {
          if (call.name !== ASK_OPERATOR_TOOL) return;
          void this.asked(
            session,
            story,
            state,
            {
              containerId,
              iteration,
              askDir: storyAskDir(storyId),
              onClosed: () => state.wake(),
              ended: () => agentEnded,
            },
            deadline,
            log,
          );
        },
      });
    } catch (cause) {
      // Only this story's question goes with it; its siblings' still stand.
      agentEnded = true;
      this.decisions?.abandon(session.id, storyId);
      await this.finishTestRun(session, story, testRun, log);
      log.end(null);
      await giveUp();
      if (state.stopping || state.holdUntil !== null) return { code: 'interrupted' };
      return {
        code: 'fatal',
        stage: 'agent',
        message: `Iteration ${String(iteration)} (${storyId}) could not be run: ${describe(cause)}`,
      };
    }

    agentEnded = true;
    this.decisions?.abandon(session.id, storyId);
    await this.finishTestRun(session, story, testRun, log);

    // Held while this agent ran — by another session, or by a sibling story
    // that was refused — and so signalled: its output is not evidence.
    if (state.holdUntil !== null) {
      log.write(`\n${this.holdLine(session, state, state.holdUntil)}\n`);
      log.end(result.exitCode);
      await this.runner.reap(session.id, containerId, storyId);
      await giveUp();
      return { code: 'interrupted' };
    }
    if (isUsageLimitRefusal(result)) {
      // Set before anything is awaited, so no sibling arms a second hour.
      const until = this.hold.arm(state.accountId);
      state.holdUntil = until;
      log.write(`\n${this.holdLine(session, state, until)}\n`);
      log.end(result.exitCode);
      await this.runner.reap(session.id, containerId, storyId);
      await giveUp();
      return { code: 'held' };
    }

    const exitCode = result.timedOut ? null : result.exitCode;
    try {
      if (result.timedOut) await this.runner.reap(session.id, containerId, storyId);
      const headAfter = await this.runner.headSha(containerId, workspace.story?.workingDir);
      const after = this.readWorktreePrd(session, workspace.prdFile);
      if (!after.synced) {
        await giveUp();
        return { code: 'fatal', stage: 'prd', message: prdBrokenMessage(after) };
      }
      const updated = after.stories.find((candidate) => candidate.storyId === storyId) ?? null;
      const change = classifyIteration(prepared.before, updated?.status ?? null, prepared.headBefore, headAfter, result.timedOut);
      if (change.commitSha !== null && updated !== null) {
        updateStory(this.db, session.id, storyId, { commitSha: change.commitSha });
      }

      let mergeFailed: string | null = null;
      if (updated?.status === 'done') {
        state.phases.set(storyId, 'merging');
        const merged = await this.merger.merge(session, containerId, {
          storyId,
          title: story.title,
          description: promptStory(story, snapshot.parsed).description,
          iteration,
          commitSha: change.commitSha ?? story.commitSha,
          prdFile: workspace.prdFile,
          progressFile: workspace.progressFile,
          progressStart: workspace.progressStart,
          log,
          interrupted: () => state.stopping || state.holdUntil !== null,
        });
        if (merged.code === 'merged') return { code: 'merged' };
        state.phases.set(storyId, 'running');
        await giveUp();
        if (merged.code === 'held') {
          // The resolution agent was refused: a hold, like a refused story.
          if (state.holdUntil === null) {
            state.holdUntil = this.hold.arm(state.accountId);
            log.write(`\n${this.holdLine(session, state, state.holdUntil)}\n`);
            return { code: 'held' };
          }
          return { code: 'interrupted' };
        }
        mergeFailed = merged.reason;
      } else {
        await giveUp();
      }

      logger.info('build iteration finished', {
        session: session.id,
        iteration,
        story: storyId,
        status: updated?.status ?? 'gone',
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        commit: change.commitSha,
        stalled: change.stalled,
        mergeFailed,
      });
      // A stopped or held run is not judged: it goes to `ready` or `waiting`.
      if (state.stopping || state.holdUntil !== null) return { code: 'interrupted' };
      if (!change.stalled && mergeFailed === null) return { code: 'progress' };
      return { code: 'failed', result, mergeFailed };
    } catch (cause) {
      await giveUp();
      if (state.stopping || state.holdUntil !== null) return { code: 'interrupted' };
      return {
        code: 'fatal',
        stage: 'agent',
        message: `Iteration ${String(iteration)} (${storyId}) could not be finished: ${describe(cause)}`,
      };
    } finally {
      log.end(exitCode);
    }
  }

  /** One iteration. Returns false when the loop must not continue. */
  private async iterate(
    session: Session,
    story: Story,
    snapshot: PrdSnapshot,
    state: RunState,
  ): Promise<boolean> {
    await this.startForAgent(session, state);

    // chief marks the story in-progress before invoking the agent, and so does
    // this: the status the loop leaves behind is what the *next* read is
    // compared against, so the loop can never mistake its own write for work.
    //
    // A parallel session's story runs in a worktree of its own (async stories
    // US-006), so everything below — the mark, HEAD, the prompt's paths, the
    // read-back — is that worktree's rather than the clone's.
    const workspace = await this.storyWorkspace(session, story, state.containerId, state.attempts + 1);
    const before = this.markInProgress(session, story, workspace.prdFile);
    const headBefore = await this.runner.headSha(state.containerId, workspace.story?.workingDir);

    logger.info('build iteration started', {
      session: session.id,
      iteration: state.iteration,
      maxIterations: state.maxIterations,
      story: story.storyId,
      attempt: state.attempts + 1,
    });

    // Everything the agent prints goes to the log before it goes anywhere
    // else: the file in the workspace is the record, and whoever is watching
    // the session page is reading over its shoulder.
    const log = this.logs.begin(session, state.iteration, story.storyId);
    // The model and its advisor are read here, one line above the launch, so a
    // settings change lands at the next story rather than at the next restart
    // (US-005) — and so the pair the rules are applied to is the pair that is
    // actually about to be used (US-007).
    const buildModel = getBuildModel(this.db);
    const advisor = advisorFor(this.db);
    if (advisor.dropped !== null) log.write(`${advisor.dropped}\n`);
    // The effort is resolved on the same line and from a fresh read of the
    // session row, so an effort changed mid-build lands at the next iteration.
    const effort = effortFor(this.db, getSession(this.db, session.id) ?? session);
    if (effort !== null) log.write(`Thinking effort: ${effort.level} (${effort.source})\n`);
    // A test story (docs/testing.md) gets its Docker daemon and browser here,
    // and a budget long enough to bring a dev environment up.
    const testRun = await this.prepareTestRun(session, story, state.containerId, workspace.story?.workingDir, log);
    // Read per iteration, so a timeout changed on the settings page applies to
    // the next one without a restart (US-019). The agent is told the same
    // number it is held to: it is the only one of the two that can decide not
    // to start a full-suite run with four minutes left.
    const timeoutMs = testTimeout(getAgentTimeoutMs(this.db, this.config), testRun);
    // The budget as a clock that can be stopped (decisions US-004): the time
    // the agent spends waiting for an answer is not time it spent working, so
    // it is not charged to the iteration. Without a watcher there is nothing
    // that could pause it and the plain timeout is used instead.
    const deadline = this.decisions === null ? null : new ExecDeadline(timeoutMs);
    // Written one line above the launch, like the model and the effort: the
    // file carries the answer timeout, and a `null` here is an iteration that
    // simply has no way to ask.
    const mcpConfigFile =
      (await this.decisions?.prepare(session.id, state.containerId, undefined, testRun?.mcpServers)) ?? null;
    let result: AgentResult;
    try {
      result = await this.runner.run({
        sessionId: session.id,
        containerId: state.containerId,
        iteration: state.iteration,
        prompt: agentPrompt({
          sessionName: session.name,
          story: promptStory(story, snapshot.parsed),
          timeoutMs,
          prd: snapshot.parsed,
          progress: this.readProgress(session, workspace.progressFile),
          canAsk: mcpConfigFile !== null,
          worktree:
            workspace.story === null || workspace.branch === null
              ? null
              : { dir: workspace.story.workingDir, branch: workspace.branch },
          testSection: testRun?.prompt(mcpConfigFile !== null) ?? null,
        }),
        timeoutMs,
        model: buildModel,
        advisor: advisor.model,
        effort: effort?.level ?? null,
        mcpConfigFile,
        deadline,
        story: workspace.story,
        env: testRun?.env ?? null,
        onOutput: (text) => log.write(text),
        onToolCall: (call) => {
          if (call.name !== ASK_OPERATOR_TOOL) return;
          // Detached on purpose: this runs on the output stream, and finding
          // the request file is an exec into the container. The agent is
          // already blocked on its answer file, so nothing is racing us.
          void this.asked(
            session,
            story,
            state,
            { containerId: state.containerId, iteration: state.iteration },
            deadline,
            log,
          );
        },
      });
    } catch (cause) {
      // The question dies with the iteration that asked it, however that
      // iteration ended (decisions US-007).
      this.decisions?.abandon(session.id);
      await this.finishTestRun(session, story, testRun, log);
      log.end(null);
      await this.abandonWorktree(session, state, workspace);
      throw cause;
    }
    this.decisions?.abandon(session.id);
    await this.finishTestRun(session, story, testRun, log);

    // The hold went up under this iteration because *another* session was
    // refused (US-005), and the agent was signalled off the machine to make
    // that true. Handled before the refusal check for the same reason it is
    // handled before classification: the output belongs to an exec we killed,
    // so it is not evidence of anything — least of all of a second limit hit,
    // which would push the shared expiry another hour into the future.
    if (state.holdUntil !== null) {
      const held = state.holdUntil;
      // Decided once, here, so the log line and what the run does agree.
      const to = state.stopping ? null : this.moveTarget(session, state);
      log.write(`\n${to === null ? holdMessage(held) : movedMessage(held)}\n`);
      log.end(result.exitCode);
      await this.runner.reap(session.id, state.containerId, workspace.story?.storyId);
      await this.abandonWorktree(session, state, workspace);
      if (state.stopping) {
        this.returnToReady(session);
        return false;
      }
      if (to !== null) {
        this.move(session, state, to);
        return true;
      }
      this.park(session, state, held);
      return false;
    }

    // Asked before anything is classified, because there is nothing to
    // classify (US-004): the agent did not fail to do the work, it was never
    // allowed to start it. `classifyIteration` would see no commit and no
    // status change, call the iteration stalled and spend one of the story's
    // two retries on a wall the session cannot climb — and two more iterations
    // would hit it within seconds. So the run moves to another account and
    // tries the same story again there straight away, or, with no account to
    // move to, is parked on the hold and picks the story up when it lifts.
    if (isUsageLimitRefusal(result)) {
      const from = state.accountId;
      const until = this.hold.arm(from);
      const to = state.stopping ? null : this.moveTarget(session, state);
      // Inside this iteration's own markers, so the per-iteration history
      // explains the gap rather than showing a section that stops mid-air.
      log.write(`\n${to === null ? holdMessage(until) : movedMessage(until)}\n`);
      log.end(result.exitCode);

      // The same reasoning as the timeout path: the loop is walking away from
      // this exec, and whatever the CLI left behind in the container must not
      // still be holding the workspace when the session resumes into it.
      await this.runner.reap(session.id, state.containerId, workspace.story?.storyId);
      await this.abandonWorktree(session, state, workspace);

      // "Stop build" pressed while the refused iteration was in flight still
      // wins — the hold is armed either way, because the limit is on the
      // account rather than on this session, but the session goes back to
      // `ready` rather than waiting for an hour nobody asked it to wait.
      const moved = !state.stopping && to !== null;
      if (state.stopping) this.returnToReady(session);
      else if (to !== null) this.move(session, state, to);
      else this.park(session, state, until);

      // The limit belongs to the account, not to this session, so every other
      // run on that account is about to be refused for the same reason
      // (US-005, US-014). They come off the agent now, on this expiry, rather
      // than each discovering the wall for itself — and move with it when
      // they can; runs on other accounts carry on.
      await this.holdOthers(session.id, from, until);
      return moved;
    }

    // A worktree's section stays open until its merge is done, so the merge's
    // lines land under the story that caused them (US-007).
    const exitCode = result.timedOut ? null : result.exitCode;
    if (workspace.story === null) log.end(exitCode);
    try {
      const description = promptStory(story, snapshot.parsed).description;
      return await this.settle(session, story, description, state, result, workspace, before, headBefore, log);
    } finally {
      log.end(exitCode);
    }
  }

  /** Judges a finished agent run and records what it did; see {@link iterate}. */
  private async settle(
    session: Session,
    story: Story,
    description: string,
    state: RunState,
    result: AgentResult,
    workspace: StoryWorkspace,
    before: StoryStatus,
    headBefore: string | null,
    log: BuildLogWriter,
  ): Promise<boolean> {
    // A timed-out iteration is abandoned, not stopped: all a timeout can do is
    // close chief-web's end of the exec stream, and the Engine API has no way
    // to kill an exec — so the agent, and every test run, database server and
    // stray process it started, is still going, in this container, with this
    // workspace under it. Reaping it here is what stops the retry from exec-ing
    // a second agent into a working tree the first one is still editing: two
    // agents in one clone is a collision neither can win, and the loop reads
    // the resulting standoff as three attempts that changed nothing.
    //
    // It happens before HEAD and the PRD are read back, so what the iteration
    // is judged on is a workspace nothing is still writing to.
    if (result.timedOut) await this.runner.reap(session.id, state.containerId, workspace.story?.storyId);

    // The bookkeeping happens even when the operator pressed "Stop build"
    // while this iteration was running: the agent may well have committed the
    // story before it was signalled, and that has to be recorded before the
    // run unwinds or the work loses its commit.
    const headAfter = await this.runner.headSha(state.containerId, workspace.story?.workingDir);
    let after = workspace.story === null ? this.readPrd(session) : this.readWorktreePrd(session, workspace.prdFile);
    const updated = after.stories.find((candidate) => candidate.storyId === story.storyId) ?? null;
    const change = classifyIteration(
      before,
      updated?.status ?? null,
      headBefore,
      headAfter,
      result.timedOut,
    );
    if (change.commitSha !== null && updated !== null) {
      updateStory(this.db, session.id, story.storyId, { commitSha: change.commitSha });
    }

    // A story its worktree calls done is merged into the session branch
    // straight away (US-007), before the push and before the stop check, for
    // the same reason the push comes first: finished work is never left on a
    // branch that a stop or the next attempt would delete. The merge removes
    // the worktree; a runner that cannot merge leaves it where it is.
    let finished = updated?.status === 'done';
    let mergeFailed: string | null = null;
    if (finished && workspace.story !== null && this.runner.mergeStory !== undefined) {
      const merged = await this.merger.merge(session, state.containerId, {
        storyId: story.storyId,
        title: story.title,
        description,
        iteration: state.iteration,
        commitSha: change.commitSha ?? story.commitSha,
        prdFile: workspace.prdFile,
        progressFile: workspace.progressFile,
        progressStart: workspace.progressStart,
        log,
      });
      if (merged.code === 'merged') {
        after = this.readPrd(session);
      } else {
        finished = false;
        // The story goes back to `todo` (US-008): its row was marked
        // in-progress, and the clone's `prd.md`, which no worktree ever writes,
        // still says what it said before the attempt.
        updateStory(this.db, session.id, story.storyId, { status: 'todo' });
        after = this.readPrd(session);
        if (merged.code === 'held') {
          // The conflict-resolution agent hit the usage limit: the same hold as
          // a refused story iteration, and no attempt of the story is spent.
          await this.abandonWorktree(session, state, workspace);
          const from = state.accountId;
          const until = this.hold.arm(from);
          const to = state.stopping ? null : this.moveTarget(session, state);
          log.write(`\n${to === null ? holdMessage(until) : movedMessage(until)}\n`);
          const moved = !state.stopping && to !== null;
          if (state.stopping) this.returnToReady(session);
          else if (to !== null) this.move(session, state, to);
          else this.park(session, state, until);
          await this.holdOthers(session.id, from, until);
          return moved;
        }
        mergeFailed = merged.reason;
      }
    }
    // Any other ending abandons this attempt, and a retry starts afresh.
    if (!finished) await this.abandonWorktree(session, state, workspace);

    // A story the agent finished is pushed straight away, so what `origin` has
    // is never more than one story behind what the container has — including
    // when the operator stops the build a moment later, which is why this comes
    // before the stop check rather than after it.
    if (finished) {
      await this.completion.push(session);
      const stories = listStories(this.db, session.id);
      this.events?.publish({
        kind: 'build.story_done',
        sessionId: session.id,
        name: session.name,
        storyId: story.storyId,
        done: stories.filter((candidate) => candidate.status === 'done').length,
        total: stories.length,
      });
    }

    if (state.stopping) {
      this.returnToReady(session);
      return false;
    }
    // A PRD chief-web can no longer read is the end of the run: it is the only
    // record of which stories are done, so continuing would be guesswork.
    if (!after.synced) {
      this.fail(session, 'prd', prdBrokenMessage(after));
      return false;
    }

    logger.info('build iteration finished', {
      session: session.id,
      iteration: state.iteration,
      story: story.storyId,
      status: updated?.status ?? 'gone',
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      commit: change.commitSha,
      stalled: change.stalled,
      mergeFailed,
    });

    // A merge that did not go through is a failed attempt like a stalled one:
    // the story goes back to the session's `todo`, and its next attempt starts
    // from the updated session branch — whether the merge conflicted and the
    // resolution agent could not fix it (US-008), or git refused it outright.
    if (!change.stalled && mergeFailed === null) {
      state.attempts = 0;
      return true;
    }

    state.attempts += 1;
    if (state.attempts > MAX_RETRIES) {
      this.fail(
        session,
        'agent',
        mergeFailed === null
          ? stalledMessage(story, state.attempts, result)
          : mergeFailedMessage(story, state.attempts, mergeFailed),
      );
      return false;
    }
    logger.warn(
      mergeFailed !== null
        ? 'finished story could not be merged; retrying'
        : change.timedOut
        ? 'build iteration ran out of time; retrying'
        : 'build iteration produced nothing; retrying',
      {
        session: session.id,
        story: story.storyId,
        attempt: state.attempts,
        remainingRetries: MAX_RETRIES - state.attempts + 1,
      },
    );
    return true;
  }

  /**
   * Settles the run's dependency plan before any story agent starts (async
   * stories US-005). Returns false when the loop must not continue: the
   * analysis was stopped, or put the session on the usage-limit hold.
   *
   * With a limit of 1, or one story left, there is nothing to run side by
   * side and nothing happens. A stored plan made for exactly the stories in
   * `prd.md` is reused, so a resumed build does not pay for the analysis
   * twice. Otherwise one headless `claude -p` reads the PRD and answers with
   * JSON — and whatever goes wrong with that, short of a stop or a hold, ends
   * in the sequential fallback rather than in a failed build.
   */
  private async planDependencies(session: Session, snapshot: PrdSnapshot, state: RunState): Promise<boolean> {
    const fresh = getSession(this.db, session.id) ?? session;
    if (fresh.maxParallelStories <= 1 || remainingStories(snapshot.stories) <= 1) return true;

    const storyIds = snapshot.stories.map((candidate) => candidate.storyId).sort();
    const origin = getDependencyPlanOrigin(this.db, session.id);
    const storedIds = getDependencyPlanStoryIds(this.db, session.id);
    if (origin.source !== null && storedIds !== null && sameIds(storedIds, storyIds)) {
      const log = this.logs.begin(session, ANALYSIS_ITERATION, null);
      log.write(
        `${planHeadline(origin.source, origin.reason)}\n` +
          '(stored when this build first started; the stories in prd.md have not changed)\n' +
          describePlan(snapshot.stories, getDependencyPlan(this.db, session.id)).map((line) => `${line}\n`).join(''),
      );
      log.end(0);
      return true;
    }

    await this.startForAgent(session, state);
    const log = this.logs.begin(session, ANALYSIS_ITERATION, null);
    logger.info('dependency analysis started', {
      session: session.id,
      stories: storyIds.length,
      reanalysis: origin.source !== null,
    });
    if (origin.source !== null) {
      log.write('The stories in prd.md changed since the stored plan was made, so it is worked out again.\n');
    }

    let prd: string;
    try {
      prd = fs.readFileSync(sessionPrdFile(this.config, session), 'utf8');
    } catch (cause) {
      this.storePlan(session, snapshot, log, null, `prd.md could not be read: ${describe(cause)}`);
      log.end(null);
      return true;
    }

    const before = (await this.runner.workspaceStatus?.(state.containerId)) ?? null;
    let result: AgentResult | null = null;
    let failure: string | null = null;
    try {
      result = await this.runner.run({
        sessionId: session.id,
        containerId: state.containerId,
        iteration: ANALYSIS_ITERATION,
        prompt: dependencyAnalysisPrompt({
          sessionName: session.name,
          prd,
          storyIds: snapshot.stories.map((candidate) => candidate.storyId),
        }),
        timeoutMs: DEPENDENCY_ANALYSIS_TIMEOUT_MS,
        model: getBuildModel(this.db),
        mcpConfigFile: null,
        deadline: null,
        onOutput: (text) => log.write(text),
      });
    } catch (cause) {
      failure = `the analysis agent could not be run: ${describe(cause)}`;
    }

    // Something else took the run off the agent while it was analysing: a
    // hold armed by another session, the operator's stop, or this agent's own
    // refusal. None of those is an answer, so no plan is stored — a fallback
    // stored here would be reused by the resume for the rest of the build.
    const refused = result !== null && isUsageLimitRefusal(result);
    const interrupted = state.holdUntil !== null || state.stopping || refused;
    if (interrupted || result?.timedOut === true) await this.runner.reap(session.id, state.containerId);
    await this.discardAnalysisChanges(session, state, before, log);

    // A run that moves to another account analyses again there: `planned` is
    // put back, so the loop's next pass starts the analysis over.
    if (state.holdUntil !== null) {
      const held = state.holdUntil;
      const to = state.stopping ? null : this.moveTarget(session, state);
      log.write(`\n${to === null ? holdMessage(held) : movedMessage(held)}\n`);
      log.end(result?.exitCode ?? null);
      if (state.stopping) {
        this.returnToReady(session);
        return false;
      }
      if (to !== null) {
        this.move(session, state, to, false);
        state.planned = false;
        return true;
      }
      this.park(session, state, held, false);
      return false;
    }
    if (refused) {
      const from = state.accountId;
      const until = this.hold.arm(from);
      const to = state.stopping ? null : this.moveTarget(session, state);
      log.write(`\n${to === null ? holdMessage(until) : movedMessage(until)}\n`);
      log.end(result?.exitCode ?? null);
      const moved = !state.stopping && to !== null;
      if (state.stopping) this.returnToReady(session);
      else if (to !== null) {
        this.move(session, state, to, false);
        state.planned = false;
      } else this.park(session, state, until, false);
      await this.holdOthers(session.id, from, until);
      return moved;
    }
    if (state.stopping) {
      log.end(result?.exitCode ?? null);
      this.returnToReady(session);
      return false;
    }

    if (result !== null && failure === null) {
      if (result.timedOut) {
        failure = `the analysis timed out after ${String(DEPENDENCY_ANALYSIS_TIMEOUT_MS / 60_000)} minutes`;
      } else if (result.exitCode !== 0) {
        failure = `the analysis agent exited with code ${String(result.exitCode)}`;
      }
    }
    let raw: RawPlan | null = null;
    if (failure === null && result !== null) {
      const answer = parseDependencyAnswer(result.output);
      if (answer.raw === null) failure = answer.error;
      else raw = answer.raw;
    }
    this.storePlan(session, snapshot, log, raw, failure);
    log.end(result?.timedOut === true ? null : (result?.exitCode ?? null));
    return true;
  }

  /**
   * The analysis agent is told not to change anything; this is what makes
   * that true. Only a change *it* made is undone: the clone is compared with
   * how it was before the agent started.
   */
  private async discardAnalysisChanges(
    session: Session,
    state: RunState,
    before: string | null,
    log: { write(text: string): void },
  ): Promise<void> {
    if (before === null || this.runner.workspaceStatus === undefined) return;
    const after = await this.runner.workspaceStatus(state.containerId);
    if (after === null || after === before) return;
    logger.warn('the dependency analysis changed the clone; restoring it', { session: session.id });
    log.write('\nThe analysis agent changed files it was told to leave alone; they were thrown away.\n');
    await this.runner.restoreWorkspace?.(state.containerId);
  }

  /**
   * Stores the agent's plan, or the sequential fallback when `failure` says
   * why there is none or `normalizePlan` rejects it, and writes it to the log.
   */
  private storePlan(
    session: Session,
    snapshot: PrdSnapshot,
    log: { write(text: string): void },
    raw: RawPlan | null,
    failure: string | null,
  ): void {
    const storyIds = snapshot.stories.map((candidate) => candidate.storyId);
    let plan = sequentialPlan(snapshot.stories);
    let reason = failure;
    if (raw !== null && failure === null) {
      const normalized = normalizePlan(snapshot.stories, raw);
      plan = normalized.plan;
      reason = normalized.fallbackReason;
    }
    const source = reason === null ? 'agent' : 'fallback';
    replaceDependencyPlan(this.db, session.id, plan, source, reason, storyIds);
    logger.info('dependency plan stored', { session: session.id, source, reason });
    log.write(
      `\n${planHeadline(source, reason)}\n` +
        describePlan(snapshot.stories, plan).map((line) => `${line}\n`).join(''),
    );
  }

  /**
   * The iteration asked the operator something (decisions US-004).
   *
   * Everything that matters here is in {@link DecisionWatcher.asked}; what is
   * left is the log, which is the only place an operator who is not on the
   * session page will see the question. It goes inside the iteration's own
   * markers, exactly as a usage-limit hold does, so the per-iteration history
   * explains the gap instead of showing a section that stops mid-air.
   */
  private async asked(
    session: Session,
    story: Story,
    state: RunState,
    at: {
      readonly containerId: string;
      readonly iteration: number;
      /** A story agent of a parallel run asks from a directory of its own (US-010). */
      readonly askDir?: string;
      readonly onClosed?: () => void;
      /** True once the attempt that asked is over (US-010). */
      readonly ended?: () => boolean;
    },
    deadline: ExecDeadline | null,
    log: { write(text: string): void },
  ): Promise<void> {
    try {
      const decision = await this.decisions?.asked({
        session,
        containerId: at.containerId,
        storyId: story.storyId,
        iteration: at.iteration,
        deadline,
        stopped: () => state.stopping || state.holdUntil !== null || at.ended?.() === true,
        ...(at.askDir === undefined ? {} : { askDir: at.askDir }),
        ...(at.onClosed === undefined ? {} : { onClosed: at.onClosed }),
      });
      if (decision === null || decision === undefined) return;
      log.write(`\n${decisionMessage(decision)}\n`);
      // The story waits now and no longer counts toward the limit (US-010).
      state.wake();
    } catch (cause) {
      // A question that could not be taken down is not a failed build: the
      // agent's own wait runs out and it carries on with its best guess.
      logger.warn('could not take down the build agent’s question', {
        session: session.id,
        error: describe(cause),
      });
    }
  }

  private async handOff(session: Session, stories: readonly Story[]): Promise<void> {
    logger.info('build complete: every story is done', {
      session: session.id,
      name: session.name,
      stories: stories.length,
    });
    this.events?.publish({ kind: 'build.finished', sessionId: session.id, name: session.name, stories: stories.length });
    // Every story is merged, the test story included: the images it pulled
    // are not needed again. Never throws.
    await this.testRuns?.discard(session.id);
    await this.completion.complete(session, stories);
  }

  /**
   * A test story's extras (docs/testing.md), or `null` for any other story,
   * or when there is nothing to give them. Never throws: a test that could
   * not be prepared still runs, as an ordinary story would.
   */
  private async prepareTestRun(
    session: Session,
    story: Story,
    containerId: string,
    workingDir: string | undefined,
    log: Pick<BuildLogWriter, 'write'>,
  ): Promise<PreparedTestRun | null> {
    if (this.testRuns === null || !isTestStory(story.storyId)) return null;
    try {
      return await this.testRuns.prepare({
        session,
        story,
        containerId,
        workingDir: workingDir ?? CONTAINER_REPO_DIR,
        write: (text) => log.write(text),
      });
    } catch (cause) {
      log.write(`Could not prepare the test environment: ${describe(cause)}\n`);
      logger.warn('could not prepare a test story', { session: session.id, story: story.storyId, error: describe(cause) });
      return null;
    }
  }

  /** Tears a test story's environment down and stores its report. Never throws. */
  private async finishTestRun(
    session: Session,
    story: Story,
    prepared: PreparedTestRun | null,
    log: Pick<BuildLogWriter, 'write'>,
  ): Promise<void> {
    if (prepared === null || this.testRuns === null) return;
    try {
      await this.testRuns.finish({ session, story, prepared, write: (text) => log.write(text) });
    } catch (cause) {
      logger.warn('could not finish a test story', { session: session.id, story: story.storyId, error: describe(cause) });
    }
  }

  /**
   * Writes `**Status:** in-progress` into `prd.md` and the row, and returns the
   * status the story now has as far as the loop is concerned. A file that
   * cannot be written leaves the story where it was — the comparison after the
   * iteration has to be against reality, not against an intention.
   */
  private markInProgress(
    session: Session,
    story: Story,
    file: string = sessionPrdFile(this.config, session),
  ): StoryStatus {
    let content: string;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch (cause) {
      logger.warn('could not read the PRD to mark a story in progress', {
        session: session.id,
        story: story.storyId,
        error: describe(cause),
      });
      return story.status;
    }

    const result = setStoryStatus(content, story.storyId, 'in-progress');
    if (result.missing.length > 0) return story.status;
    if (result.changed) {
      try {
        // Written in place, so the file keeps the ownership the runner needs:
        // the server is root in Docker and a fresh file would be root's.
        fs.writeFileSync(file, result.content);
      } catch (cause) {
        logger.warn('could not mark a story in progress', {
          session: session.id,
          story: story.storyId,
          error: describe(cause),
        });
        return story.status;
      }
    }
    updateStory(this.db, session.id, story.storyId, { status: 'in-progress' });
    return 'in-progress';
  }

  /** Re-reads `prd.md` and syncs the `stories` table with what it now says. */
  private readPrd(session: Session): PrdSnapshot {
    const document = readPrdDocument(sessionPrdFile(this.config, session), prdPathFor(session.name));
    if (document.parsed === null || !document.status.parses) {
      return {
        stories: listStories(this.db, session.id),
        parsed: document.parsed,
        status: document.status,
        synced: false,
      };
    }
    return {
      stories: syncStories(this.db, session.id, document.parsed.stories.map(storyInputOf)),
      parsed: document.parsed,
      status: document.status,
      synced: true,
    };
  }

  /**
   * A story worktree's `prd.md` as its agent left it (async stories US-006).
   *
   * Unlike {@link readPrd} it does not sync the `stories` table: the worktree
   * speaks for its own story only, and what it says reaches the session's PRD
   * through the merge (US-007). The rows are the table's, each carrying the
   * status the worktree gives it; a story the worktree no longer has is left
   * out, exactly as a synced read would drop it.
   */
  private readWorktreePrd(session: Session, file: string): PrdSnapshot {
    const document = readPrdDocument(file, prdPathFor(session.name));
    const rows = listStories(this.db, session.id);
    if (document.parsed === null || !document.status.parses) {
      return { stories: rows, parsed: document.parsed, status: document.status, synced: false };
    }
    const statuses = new Map(document.parsed.stories.map((parsed) => [parsed.id, parsed.status]));
    const stories: Story[] = [];
    for (const row of rows) {
      const status = statuses.get(row.storyId);
      if (status !== undefined) stories.push({ ...row, status });
    }
    return { stories, parsed: document.parsed, status: document.status, synced: true };
  }

  /**
   * Where this attempt at `story` works (async stories US-006).
   *
   * A session that may run more than one story at a time gives every story a
   * worktree of its own, created fresh off the session branch's HEAD — so the
   * limit is read from a fresh row, like every other per-iteration setting. A
   * limit of 1, or a runner that cannot make worktrees, works in the clone.
   */
  private async storyWorkspace(
    session: Session,
    story: Story,
    containerId: string,
    attempt: number,
  ): Promise<StoryWorkspace> {
    const clone: StoryWorkspace = {
      story: null,
      branch: null,
      prdFile: sessionPrdFile(this.config, session),
      progressFile: sessionProgressFile(this.config, session),
      progressStart: '',
    };
    const limit = (getSession(this.db, session.id) ?? session).maxParallelStories;
    if (limit <= 1 || this.runner.addStoryWorktree === undefined) return clone;

    // Read before the add copies it, so the merge knows which lines are the
    // story's own; nothing else writes the clone's copy in between.
    const progressStart = this.readProgress(session) ?? '';
    await this.runner.addStoryWorktree(containerId, session.name, story.storyId);
    const workingDir = storyWorktreeDir(story.storyId);
    // `/workspace` in the container is the session's workspace on the data
    // volume, so the worktree's files can be read from here directly.
    const hostDir = path.join(
      sessionWorkspaceDir(this.config, session.id),
      path.posix.relative(RUNNER_WORKSPACE_DIR, workingDir),
    );
    return {
      story: { storyId: story.storyId, attempt, workingDir },
      branch: storyBranch(session.name, story.storyId),
      prdFile: path.join(hostDir, prdPathFor(session.name)),
      progressFile: path.join(hostDir, progressPathFor(session.name)),
      progressStart,
    };
  }

  /**
   * Removes an abandoned attempt's worktree and story branch (async stories
   * US-006); nothing for an attempt that ran in the clone. Never throws.
   */
  private async abandonWorktree(
    session: Session,
    state: Pick<RunState, 'containerId'>,
    workspace: StoryWorkspace,
  ): Promise<void> {
    if (workspace.story === null) return;
    await this.runner.removeStoryWorktree?.(state.containerId, session.name, workspace.story.storyId);
  }

  /** The accumulated learnings, read from the data volume; `null` if absent. */
  private readProgress(
    session: Session,
    file: string = sessionProgressFile(this.config, session),
  ): string | null {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }

  /**
   * Every way this loop ends in `failed` goes through here, so the stage a
   * retry dispatches on is recorded next to the sentence the operator reads
   * (US-019).
   */
  private fail(session: Session, stage: FailureStage, message: string): Session {
    logger.warn('build failed', {
      session: session.id,
      name: session.name,
      stage,
      error: message,
    });
    this.events?.publish({ kind: 'build.failed', sessionId: session.id, name: session.name, message });
    return failSession(this.db, session.id, stage, message) ?? session;
  }

  /**
   * Puts every building session on the hold because something that is not a
   * build hit the limit (US-007).
   *
   * A PR-feedback pass runs the same agent against the same account, so its
   * refusal is the same outage {@link holdOthers} exists for — the only
   * difference is that there is no refused session of its own to skip.
   */
  async holdAll(accountId: string | null, until: string): Promise<void> {
    await this.holdOthers(null, accountId, until);
  }


  /**
   * Puts every *other* building session on the same hold (US-005).
   *
   * One account, one limit: the moment one session is refused, the rest are
   * running into the same wall a few seconds behind. Left alone they would each
   * spend their own retries discovering it, and three sessions would produce
   * three stalled stories out of one outage.
   *
   * Sessions are parked one at a time and each is fully unwound first — its
   * agent signalled, its loop given the stop timeout to finish its own
   * bookkeeping, and then reaped whether or not it took the hint — because a
   * session that goes `waiting` is one the operator can resume, and resuming
   * into a container where the last agent is still editing the workspace is the
   * collision the reap exists to prevent.
   *
   * A `building` session with no loop behind it — this server was restarted
   * under it — is parked too. There is no exec to reap, and leaving it
   * `building` would have it counted as working while nothing is.
   */
  private async holdOthers(
    refusedId: string | null,
    accountId: string | null,
    until: string,
  ): Promise<void> {
    for (const session of listSessions(this.db, { status: 'building' })) {
      if (session.id === refusedId) continue;
      const state = this.runs.get(session.id);
      const account = state?.accountId ?? runningClaudeAccountId(this.db, session);
      if (account !== accountId) continue;
      // Already on its way off this account: it moved, and is taking the
      // account's other builds off it itself. Waiting for it here would have
      // two builds refused at once each waiting for the other.
      if (state !== undefined && state.movedFrom === accountId) continue;
      if (state === undefined) {
        this.park(session, null, until);
        continue;
      }
      await this.holdRun(session, state, until);
    }
  }

  /**
   * Takes one live run off the agent on its held account (US-005): the loop
   * then carries on on another account when one can take it, and parks on
   * `until` otherwise.
   */
  private async holdRun(session: Session, state: RunState, until: string): Promise<void> {
    state.holdUntil = until;
    // The container the agent is in now: a run that moves is in another one
    // by the time a late reap would come, and that one must be left alone.
    const containerId = state.containerId;
    // Chained, so a second hold on the same run hears the move as well.
    const before = state.moved;
    const moved = new Promise<void>((resolve) => {
      state.moved = () => {
        before();
        resolve();
      };
    });
    try {
      await this.runner.stop(session.id, containerId);
    } catch (cause) {
      logger.warn('could not signal a build agent for the usage-limit hold', {
        session: session.id,
        error: describe(cause),
      });
    }
    // The loop moves or parks itself when it sees `holdUntil`; this is only
    // how long we are prepared to wait for it to get there.
    await settle(Promise.race([state.finished, moved]), this.config.buildStopTimeoutMs);
    // It moved on, and reaped its own agent on the way out.
    if (state.holdUntil === null) return;
    await this.runner.reap(session.id, containerId);

    // Normally the loop has already parked it. A run that outlasted the stop
    // timeout has not, and must not be left `building` on a held account.
    const current = getSession(this.db, session.id) ?? session;
    if (current.status === 'building' && state.holdUntil !== null) this.park(current, state, until);
  }

  /**
   * The account a running build can carry on on now that the account under it
   * is held, or `null` when it has to wait: no other account can take the work
   * right now (the same rule a launch follows, `UsageLimitHold.route`), or the
   * run already moved off this account once and its container stayed there.
   */
  private moveTarget(session: Session, state: RunState): string | null {
    const from = state.accountId;
    if (from === null || state.movedFrom === from) return null;
    const current = getSession(this.db, session.id) ?? session;
    const route = this.hold.route(pinnedClaudeAccountId(this.db, current), new Date(), from);
    if (route.waitingUntil !== null || route.accountId === null || route.accountId === from) return null;
    return route.accountId;
  }

  /** Whether the run would move rather than park; see {@link moveTarget}. */
  private canMove(session: Session, state: RunState): boolean {
    return this.moveTarget(session, state) !== null;
  }

  /**
   * Carries the run on on another account instead of parking it. The session
   * stays `building`; the iteration the hold cut short is given back, as a
   * park gives it back, and the story keeps its attempts. Nothing is
   * recreated here: the next agent launch puts the container on `to`.
   */
  private move(session: Session, state: RunState, to: string, redo = true): void {
    if (redo) state.iteration -= 1;
    logger.info('build carries on on another claude account: its own hit the usage limit', {
      session: session.id,
      name: session.name,
      from: state.accountId,
      to,
      story: state.storyId,
      until: state.holdUntil,
    });
    state.movedFrom = state.accountId;
    state.holdUntil = null;
    state.moved();
    state.moved = () => undefined;
  }

  /**
   * {@link move} when the run can, {@link park} when it cannot. Returns true
   * when the run carries on.
   */
  private moveOrPark(session: Session, state: RunState, until: string, redo = true): boolean {
    const to = this.moveTarget(session, state);
    if (to === null) {
      this.park(session, state, until, redo);
      return false;
    }
    this.move(session, state, to, redo);
    return true;
  }

  /**
   * The line a story's log gets when the hold takes its agent off: whether the
   * build moves on or waits is decided once every agent of the run is off, so
   * this says what would happen now.
   */
  private holdLine(session: Session, state: RunState, until: string): string {
    return this.canMove(session, state) ? movedMessage(until) : holdMessage(until);
  }

  /**
   * Parks the run on the usage-limit hold: `waiting` until `until`, container
   * and all (US-004).
   *
   * The refused iteration is given back to the cap — it produced nothing, and a
   * limit the operator cannot control must not eat into the run's budget — and
   * the story's attempt count is left exactly where it stood, so the session
   * resumes on the same story with the same retries in hand. `prd.md` is not
   * touched either: the story keeps the status it has, `in-progress` included.
   *
   * Nothing is torn down. The container stays up, which is what lets the resume
   * continue rather than restart, and is why a `waiting` session goes on
   * counting against the concurrency cap (US-003).
   */
  private park(session: Session, state: RunState | null, until: string, redo = true): Session {
    if (state !== null) {
      // The iteration the hold interrupted is run again; the dependency
      // analysis (async stories US-005) was never one, so it costs nothing.
      if (redo) state.iteration -= 1;
      // Kept for the resume (US-006), which continues this run rather than
      // starting a new one. The `RunState` is dropped the moment the loop
      // unwinds, so this is the only thing that remembers where it got to.
      this.parked.set(session.id, {
        iteration: state.iteration,
        attempts: state.attempts,
        storyId: state.storyId,
        maxIterations: state.maxIterations,
        startedAt: state.startedAt,
        storyAttempts: new Map(state.storyAttempts),
      });
    }
    logger.warn('build held: the agent was refused for Claude’s usage limit', {
      session: session.id,
      name: session.name,
      story: state?.storyId ?? null,
      attempts: state?.attempts ?? 0,
      until,
    });
    this.events?.publish({ kind: 'build.waiting', sessionId: session.id, name: session.name, until });
    return (
      updateSession(this.db, session.id, {
        status: 'waiting',
        waitingUntil: until,
        // Not a failure, so no stage: this is a pause with a sentence on it,
        // and the session page reads that sentence rather than an error.
        lastError: holdMessage(until),
        failureStage: null,
      }) ?? session
    );
  }

  /**
   * Ends the run without failing it. The PRD is re-read first: an agent that
   * was signalled mid-story may still have finished the previous one, and the
   * file — not the row the loop wrote before starting it — is the truth about
   * what is done.
   *
   * A session parked on the usage-limit hold ends here too (US-009): stopping
   * it is the operator saying they do not want it back when the hold lifts, so
   * the expiry, the message the park wrote and the counters the resume would
   * have continued from all go with it. What was committed stays committed,
   * exactly as for a build stopped mid-iteration.
   */
  private returnToReady(session: Session): Session {
    if (!STOPPABLE_STATUSES.includes(session.status)) return session;
    try {
      this.readPrd(session);
    } catch (cause) {
      logger.warn('could not re-read the PRD while stopping the build', {
        session: session.id,
        error: describe(cause),
      });
    }
    this.parked.delete(session.id);
    return (
      updateSession(this.db, session.id, {
        status: 'ready',
        failureStage: null,
        waitingUntil: null,
        // The hold's sentence is the park's own bookkeeping and would read as a
        // standing complaint on a session that is now plainly ready; anything a
        // *building* session was carrying is left where it is.
        ...(session.status === 'waiting' ? { lastError: null } : {}),
      }) ?? session
    );
  }

  private requireSession(sessionId: string): Session {
    const session = getSession(this.db, sessionId);
    if (session === null) {
      throw new BuildError(404, 'session_not_found', 'No such session.');
    }
    return session;
  }

  private toView(session: Session): BuildView {
    const state = this.runs.get(session.id);
    const stories = listStories(this.db, session.id);
    const origin = getDependencyPlanOrigin(this.db, session.id);
    const document = readPrdDocument(
      sessionPrdFile(this.config, session),
      prdPathFor(session.name),
    );
    return {
      sessionId: session.id,
      sessionName: session.name,
      status: session.status,
      running: state !== undefined,
      iteration: state?.iteration ?? 0,
      maxIterations: state?.maxIterations ?? iterationCap(remainingStories(stories)),
      currentStoryId: state?.storyId ?? null,
      attempts: state?.attempts ?? 0,
      stories,
      prd: document.status,
      lastError: session.lastError,
      failureStage: session.failureStage,
      agentTimeoutMs: getAgentTimeoutMs(this.db, this.config),
      buildModel: getBuildModel(this.db),
      startedAt: state?.startedAt ?? null,
      queued: getQueuedBuild(this.db, 'session', session.id) !== null,
      queuePosition: buildQueuePosition(this.db, 'session', session.id),
      waitingForParent: waitingFor(awaitedParent(this.db, session)),
      activeBuilds: this.slotsInUse().length,
      maxConcurrentBuilds: getMaxConcurrentSessions(this.db, this.config),
      ...this.decisionViews(session),
      decisionTimeoutMs: this.decisions?.timeoutMs ?? null,
      storyPlan: this.storyPlanViews(session, state, stories),
      planSource: origin.source,
      planReason: origin.reason,
    };
  }

  /**
   * Where each story stands (async stories US-012). The row says `done`; the
   * run says blocked, running or merging; the decision watcher says which
   * story waits on the operator; and the plan says whether what is left may
   * start. A dependency that is not a story of the PRD counts as met, as it
   * does for {@link selectRunnableStories}.
   */
  private storyPlanViews(session: Session, state: RunState | undefined, stories: readonly Story[]): StoryPlanView[] {
    const plan = getDependencyPlan(this.db, session.id);
    const deciding = new Set(state === undefined ? [] : (this.decisions?.waitingStories(session.id) ?? []));
    const done = new Set(stories.filter((story) => story.status === 'done').map((story) => story.storyId));
    const known = new Set(stories.map((story) => story.storyId));
    return stories.map((story) => {
      const dependsOn = plan.get(story.storyId) ?? [];
      const phase = state?.phases.get(story.storyId);
      const standing: StoryPlanState =
        story.status === 'done'
          ? 'done'
          : state?.blocked.includes(story.storyId) === true
            ? 'blocked'
            : deciding.has(story.storyId)
              ? 'deciding'
              : phase !== undefined
                ? phase
                : // The sequential loop keeps no phases: its one story is the current one.
                  state !== undefined &&
                    state.phases.size === 0 &&
                    state.storyId === story.storyId &&
                    story.status === 'in-progress'
                  ? 'running'
                  : dependsOn.some((id) => known.has(id) && !done.has(id))
                    ? 'waiting on dependencies'
                    : 'ready';
      const attempts =
        state === undefined
          ? 0
          : (state.storyAttempts.get(story.storyId) ?? (state.storyId === story.storyId ? state.attempts : 0));
      return { storyId: story.storyId, dependsOn, state: standing, attempts };
    });
  }

  /**
   * The question this session is waiting on (decisions US-005).
   *
   * `waiting` is the difference between a question and a record of one: a row
   * whose agent has gone — the server was restarted under it — is still shown,
   * because what was asked is worth reading, but the page offers no answer box
   * for it. The expiry is computed rather than stored: it is the moment the
   * agent's own wait runs out, and that is `asked_at` plus the timeout both
   * ends were given.
   */
  private decisionViews(session: Session): { decision: DecisionView | null; decisions: DecisionView[] } {
    const decisions = (this.decisions?.openAll(session.id) ?? []).map((open) => this.decisionView(open));
    return { decision: decisions.at(-1) ?? null, decisions };
  }

  private decisionView(open: Decision): DecisionView {
    const waiting = this.decisions?.isPending(open.id) === true;
    const timeoutMs = this.decisions?.timeoutMs ?? null;
    return {
      id: open.id,
      question: open.question,
      options: open.options,
      context: open.context,
      recommendation: open.recommendation,
      storyId: open.storyId,
      askedAt: open.askedAt,
      waitingUntil:
        waiting && timeoutMs !== null ? new Date(Date.parse(open.askedAt) + timeoutMs).toISOString() : null,
      waiting,
    };
  }

  /**
   * "Answer": the operator's decision, written into the container the blocked
   * agent is reading, and onto the row (decisions US-006).
   *
   * Refused rather than silently dropped when there is nothing waiting: an
   * answer typed into a question whose agent has gone would read as accepted
   * and change nothing.
   */
  async answerDecision(sessionId: string, answer: string, decisionId?: string): Promise<BuildView> {
    const session = this.requireSession(sessionId);
    if (this.decisions === null) {
      throw new BuildError(409, 'decisions_unavailable', 'This server cannot relay answers to a build agent.');
    }
    const text = answer.trim();
    if (text === '') {
      throw new BuildError(400, 'decision_answer_empty', 'Write the decision before sending it.');
    }
    if (text.length > MAX_DECISION_ANSWER_CHARS) {
      throw new BuildError(
        400,
        'decision_answer_too_long',
        `Keep the answer under ${String(MAX_DECISION_ANSWER_CHARS)} characters; it is a decision, not a document.`,
      );
    }
    if (decisionId === undefined ? !this.decisions.isWaiting(sessionId) : !this.decisions.isPending(decisionId)) {
      throw new BuildError(
        409,
        'decision_not_open',
        `"${session.name}" is not waiting for a decision any more.`,
      );
    }

    let answered: Decision | null;
    try {
      answered = await this.decisions.answer(sessionId, text, decisionId);
    } catch (cause) {
      throw new BuildError(502, 'decision_answer_failed', describe(cause));
    }
    if (answered === null) {
      throw new BuildError(
        409,
        'decision_not_open',
        `"${session.name}" is not waiting for a decision any more.`,
      );
    }
    return this.toView(getSession(this.db, sessionId) ?? session);
  }
}

export function createBuildService(
  config: Config,
  db: Database,
  containers: SessionContainers,
  runner: AgentRunner,
  completion: BuildCompletion = new MarkSessionFinished(db),
  logs: BuildLogs = new NullBuildLogs(),
  hold: UsageLimitHold = new UsageLimitHold(db),
  events: VoiceEventSink | null = null,
  decisions: DecisionWatcher | null = null,
  testRuns: TestRunHooks | null = null,
  stacking: BuildStacking | null = null,
): BuildService {
  return new BuildService(config, db, containers, runner, completion, logs, hold, events, decisions, testRuns, stacking);
}

/** The parent a session waits for, as the build view shows it. */
function waitingFor(parent: Session | null): BuildView['waitingForParent'] {
  return parent === null ? null : { id: parent.id, name: parent.name, status: parent.status };
}

/**
 * The story as the prompt needs it: the row knows its id, title and priority,
 * but only the parsed PRD has the description and the acceptance criteria the
 * agent is actually asked to satisfy.
 */
function promptStory(story: Story, parsed: ParsedPrd | null): PrdStory {
  const fromFile = parsed?.stories.find((candidate) => candidate.id === story.storyId);
  return (
    fromFile ?? {
      id: story.storyId,
      title: story.title,
      description: '',
      priority: story.priority,
      status: story.status,
      acceptanceCriteria: [],
      line: 0,
    }
  );
}

/**
 * The one sentence the log, the session and the operator all read about a
 * hold. It names the limit and the moment work resumes, because those are the
 * two things someone looking at a paused build wants to know.
 */
/** The advisor an iteration launches with, and what became of the stored one. */
interface AdvisorChoice {
  /** What goes on the argv; `null` passes no `--advisor` at all. */
  readonly model: AdvisorModel | null;
  /** The log line owed to the operator, or `null` when nothing was dropped. */
  readonly dropped: string | null;
}

/**
 * The advisor the iteration launches with, dropping one the CLI would refuse
 * (US-007).
 *
 * The settings page cannot save a model the CLI refuses as an advisor
 * (US-006), but a row can outlive the rule that rejected it: a value saved
 * before Haiku was excluded, or a family dropped from a later runner image.
 * That does not degrade an iteration — `--advisor` is validated at launch, so
 * the CLI exits 1 before the agent does any work, and the story burns a retry
 * on a wall it cannot climb. Dropping the advisor costs the run a second
 * opinion; keeping it costs the run the iteration, so the check is made once
 * more here, against the value about to be used.
 *
 * An advisor weaker than the build model is *not* one of those cases and is
 * not dropped: the CLI warns on stderr — `"sonnet" cannot advise
 * "claude-opus-5" … The advisor will not be used for the main model.` — and
 * runs the iteration to completion. The warning lands in the build log like
 * any other stderr line, which is the operator's cue to change the pair.
 *
 * Nothing is repaired in the database: the operator's saved intent stays where
 * they put it, and the log says why it was not honoured this time.
 */
function advisorFor(db: Database): AdvisorChoice {
  const stored = getStoredAdvisorModel(db);
  if (stored === null) return { model: null, dropped: null };

  if (!isAdvisorModel(stored)) {
    return {
      model: null,
      dropped:
        `chief-web: running this iteration without an advisor — Claude Code does not accept ${stored} ` +
        `as one, and would refuse to start rather than run without it. Choose ${ADVISOR_MODELS.join(' or ')} ` +
        'on the settings page.',
    };
  }
  return { model: stored, dropped: null };
}

/**
 * The question, in the live log (decisions US-004).
 *
 * Whoever is watching the log is watching it because they want to know what
 * the agent is doing, and this is the one thing it is doing that it needs them
 * for. The options and the recommendation go in too: the answer can be typed
 * into the card on the session page without reading anything else.
 */
function decisionMessage(decision: Decision): string {
  const options =
    decision.options.length === 0
      ? ''
      : `\nOptions: ${decision.options.map((option, index) => `(${String(index + 1)}) ${option}`).join(' ')}`;
  const recommendation = decision.recommendation === null ? '' : `\nIt would choose: ${decision.recommendation}`;
  return (
    `[chief-web] The agent is waiting for your decision: ${decision.question}${options}${recommendation}\n` +
    'Answer it on the session page. Nothing is lost while it waits: the iteration’s clock is stopped, ' +
    'and the agent carries on with the most conservative option if nobody answers.'
  );
}

/** The pid file and log section of the dependency analysis: before iteration 1. */
const ANALYSIS_ITERATION = 0;

/** The analysis agent's own fixed budget (async stories US-005). */
export const DEPENDENCY_ANALYSIS_TIMEOUT_MS = 30 * 60_000;

/** A test story's budget: the iteration timeout, but never less than {@link TEST_STORY_MIN_TIMEOUT_MS}. */
function testTimeout(timeoutMs: number, testRun: PreparedTestRun | null): number {
  return testRun === null ? timeoutMs : Math.max(timeoutMs, TEST_STORY_MIN_TIMEOUT_MS);
}

/** The build log's account of what a run cleared before it started (async stories US-011). */
function recoveryLines(recovery: StoryWorkspaceRecovery, reset: readonly Story[]): string[] {
  const lines = ['Recovered what the previous run left behind:'];
  if (recovery.abortedMerge) lines.push('- aborted the story merge that was in progress in the clone');
  if (recovery.worktrees.length > 0) lines.push(`- removed the worktrees of ${recovery.worktrees.join(', ')}`);
  if (recovery.branches.length > 0) lines.push(`- deleted ${recovery.branches.join(', ')}`);
  if (reset.length > 0) {
    lines.push(
      `- back to todo, starting again from the session branch: ${reset.map((story) => story.storyId).join(', ')}`,
    );
  }
  if (recovery.error !== null) lines.push(`- not everything could be cleared: ${recovery.error}`);
  return lines;
}

/** `Dependency plan: agent`, or `Dependency plan: fallback (<reason>)`. */
function planHeadline(source: DependencyPlanSource, reason: string | null): string {
  return source === 'agent' ? 'Dependency plan: agent' : `Dependency plan: fallback (${reason ?? 'no reason given'})`;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function holdMessage(until: string): string {
  return (
    'Claude’s usage limit was reached, so this build is held until ' +
    `${until}. No retry and no iteration were spent on it: the session resumes ` +
    'on the same story by itself once the hold lifts.'
  );
}

/** What a build's log says when the hold moves it to another account instead. */
function movedMessage(until: string): string {
  return (
    'Claude’s usage limit was reached on this account, which is held until ' +
    `${until}. No retry and no iteration were spent on it: the build carries on ` +
    'with the same story on another account.'
  );
}

/**
 * What a session is told when it asks to build during a hold (US-005).
 *
 * It names the moment work resumes, because the session is not being refused
 * so much as deferred: it is in the queue, and the pump starts it there.
 */
function queuedForHoldMessage(session: Session, until: string): string {
  return (
    'Claude’s usage limit was reached, so no build can be started until ' +
    `${until}. "${session.name}" has been put in the build queue instead and ` +
    'starts by itself once the hold lifts.'
  );
}

/**
 * What a held session is told when the hold lifts but there is no slot for it
 * (US-006): it is not being held any more, it is queued, and it keeps its place.
 */
function queuedAfterHoldMessage(session: Session): string {
  return (
    'Claude’s usage limit has lifted, but every build slot is taken, so ' +
    `"${session.name}" is in the build queue and resumes on the story it was on ` +
    'as soon as a slot frees.'
  );
}

function prdBrokenMessage(snapshot: PrdSnapshot): string {
  const errors = snapshot.status.errors
    .map((error) => (error.line > 0 ? `line ${String(error.line)}: ${error.message}` : error.message))
    .join('; ');
  return (
    `${snapshot.status.path} can no longer be read, so the build cannot tell which stories are ` +
    `done. Fix the file and start the build again${errors === '' ? '.' : ` — ${errors}`}`
  );
}

function stalledMessage(story: Story, attempts: number, result: AgentResult): string {
  const how = result.timedOut
    ? 'the agent was still running after its time limit and was cut short (the limit is on the ' +
      'settings page)'
    : `the agent exited with code ${String(result.exitCode ?? 'unknown')}`;
  const tail = result.output.trim();
  return (
    `${story.storyId} ("${story.title}") made no progress in ${String(attempts)} attempts: ` +
    `no commit was made and its status in prd.md did not change. On the last attempt ${how}.` +
    (tail === '' ? '' : `\n\n${tail}`)
  );
}

/** The failure of a story whose last attempt finished but could not be merged (US-008). */
function mergeFailedMessage(story: Story, attempts: number, reason: string): string {
  return (
    `${story.storyId} ("${story.title}") could not be finished in ${String(attempts)} attempts. ` +
    `On the last attempt the story was done in its worktree, but ${reason}.`
  );
}

/** Waits for `promise`, but never longer than `timeoutMs`. */
async function settle(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([promise, guard]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
