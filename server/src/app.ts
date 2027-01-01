import fs from 'node:fs';
import path from 'node:path';

import express, { type Express } from 'express';

import { createAgentRouter } from './agentapi/index.js';
import {
  type AuthService,
  createLoginRateLimiter,
  requireApiAuth,
  requirePageAuth,
} from './auth/index.js';
import {
  type BuildLogStore,
  type BuildService,
  createAgentRunner,
  createBuildLogStore,
  createBuildService,
  DecisionWatcher,
} from './build/index.js';
import {
  type ClaudeService,
  type ClaudeUsageService,
  createClaudeService,
  createClaudeUsageService,
  requireClaudeAuth,
} from './claude/index.js';
import { BrowserService } from './browser/index.js';
import type { Config } from './config.js';
import { type Database, getSession } from './db/index.js';
import {
  createDeliveryService,
  type DeliveryService,
  DescriptionStep,
  ReviewStep,
} from './delivery/index.js';
import { createDescriptionService } from './description/index.js';
import { DockerApi } from './docker/index.js';
import { UsageLimitHold } from './limits/index.js';
import { createSessionOrchestrator, HostPaths, TestEnvironments } from './orchestrator/index.js';
import {
  createPlanningDraftService,
  createPlanningService,
  type PlanningDraftService,
  type PlanningService,
} from './planning/index.js';
import { createRetryService } from './recovery/index.js';
import { createReviewService, GithubReviewPublisher } from './review/index.js';
import { createAgentTokenRouter } from './routes/agent-token.js';
import { createAuthRouter } from './routes/auth.js';
import { createBuildRouter } from './routes/build.js';
import { createClaudeRouter } from './routes/claude.js';
import { createDeliveryRouter } from './routes/delivery.js';
import { createHealthRouter } from './routes/health.js';
import { createLimitsRouter } from './routes/limits.js';
import { createPlanningRouter } from './routes/planning.js';
import {
  type ConflictScan,
  createPrConflictFixService,
  createPrConflictScan,
} from './prconflicts/index.js';
import { createPrSync, type PullRequestSync } from './prsync/index.js';
import { createPrFeedbackService, type PrFeedbackService } from './prfeedback/index.js';
import { createPrReviewService, type PrReviewService } from './prreview/index.js';
import { createPullRequestService, type PullRequestService } from './pullrequests/index.js';
import {
  createSentryClassifier,
  createSentryCompleter,
  createSentryFixer,
  createSentrySync,
  type SentryFixer,
  type SentrySync,
} from './sentry/index.js';
import { createPullRequestsRouter } from './routes/pull-requests.js';
import { createRepositoryMergesRouter } from './routes/repository-merges.js';
import { createRecurringTaskRunner } from './recurringtasks/index.js';
import { createBrowserSavedLogins } from './repositories/index.js';
import {
  createRepositoryMergeJobs,
  createRepositoryMergeService,
  type RepositoryMergeJobs,
} from './repositorymerge/index.js';
import { createRecurringTasksRouter } from './routes/recurring-tasks.js';
import { createRepositoriesRouter } from './routes/repositories.js';
import { createRetryRouter } from './routes/retry.js';
import { createSentryRouter } from './routes/sentry.js';
import { createPlaneRouter } from './routes/plane.js';
import { createPlaneSync, type PlaneSyncService } from './plane/sync.js';
import { createTestReportsRouter } from './routes/test-reports.js';
import { TestRunService } from './testrun/index.js';
import { createSessionsRouter } from './routes/sessions.js';
import { createSettingsRouter } from './routes/settings.js';
import { createVoice, VoiceEventBus, type VoiceServiceDeps } from './voice/index.js';
import { PlanningStates } from './voice/session-agent/planning-state.js';
import { SessionAgentRegistry } from './voice/session-agent/registry.js';
import { GithubVoiceReviews } from './voice/chief/pull-requests.js';
import { createBrowserViewRoute } from './voice/browser-view.js';
import { createStatsRouter } from './routes/stats.js';
import { createTerminalsRouter } from './routes/terminals.js';
import { createScheduler, type SessionScheduler } from './scheduler/index.js';
import { createStackMergeService, createStackService, type StackMergeService } from './stack/index.js';
import { createStacksRouter } from './routes/stacks.js';
import {
  createSessionService,
  type SessionContainers,
  type SessionExecutor,
  type SessionService,
} from './sessions/index.js';
import type { CommandRunner } from './ssh/index.js';
import { createTerminalManager, type TerminalManager } from './terminal/index.js';
import type { WebSocketGateway } from './ws/gateway.js';

/** Injected collaborators that tests replace; all optional in production. */
export interface AppDependencies {
  /**
   * How `docker run` is executed for the repository connection test. Defaults
   * to spawning the real Docker CLI.
   */
  readonly runCommand?: CommandRunner;
  /**
   * Live browser terminals (US-007). Passed in by `index.ts` so the same
   * registry backs both the REST routes and the WebSocket gateway; tests point
   * it at a fake Docker daemon.
   */
  readonly terminals?: TerminalManager;
  /**
   * Claude Code authentication (US-008). Defaults to a service that probes the
   * shared credentials volume with a real container.
   */
  readonly claude?: ClaudeService;
  /**
   * Every Claude account's 5-hour and 7-day usage and the sweep that keeps
   * their tokens fresh (multiple accounts US-005). Started here; tests may
   * pass one over a fake usage endpoint.
   */
  readonly claudeUsage?: ClaudeUsageService;
  /**
   * Open pull requests and their review feedback (US-021). Defaults to a
   * service that talks to GitHub; tests pass one built on a stub gateway so
   * they never reach the network.
   */
  readonly pullRequests?: PullRequestService;
  /**
   * Runs that answer a pull request's review feedback (US-021). Defaults to a
   * service driving the shared orchestrator and build cap; tests pass one built
   * on stubs so they never reach Docker or GitHub.
   */
  readonly prFeedback?: PrFeedbackService;
  /**
   * Code reviews started by hand on an open pull request. Defaults to a
   * service driving the shared orchestrator, the session review's pass and the
   * build cap; tests pass one built on stubs.
   */
  readonly prReviews?: PrReviewService;
  /**
   * Session containers (US-009). `index.ts` passes the same orchestrator it
   * reconciles with at startup so both share one Docker client; tests pass a
   * stub and never touch a daemon.
   */
  readonly orchestrator?: SessionContainers;
  /**
   * How commands are run inside a session container (US-010). Defaults to the
   * Engine API client.
   */
  readonly exec?: SessionExecutor;
  /**
   * The planning terminal (US-011). Defaults to a service driving the shared
   * terminal manager and orchestrator; tests pass one built on stubs.
   */
  readonly planning?: PlanningService;
  /**
   * Headless planning drafts (headless planning A2). Defaults to a service on
   * the shared orchestrator, runner and usage-limit hold.
   */
  readonly planningDrafts?: PlanningDraftService;
  /**
   * The Ralph loop (US-013). Defaults to a service that execs `claude -p` in
   * the session container; tests pass one built on a mocked agent runner.
   */
  readonly builds?: BuildService;
  /**
   * Where the build loop's output is written and watched from (US-016).
   * `index.ts` passes the same store the WebSocket gateway serves, so the file
   * on the data volume and the browser see one stream.
   */
  readonly buildLogs?: BuildLogStore;
  /**
   * Push and pull request (US-014). Defaults to a service that pushes from the
   * session container and calls the GitHub REST API with the stored PAT.
   */
  readonly delivery?: DeliveryService;
  /**
   * Scheduled starts (US-017). Defaults to a service polling the database; it
   * is started here, because a schedule has to be honoured whether or not
   * anyone opens the UI. Tests pass one they drive by hand.
   */
  readonly scheduler?: SessionScheduler;
  /**
   * The pull request sync (US-003). Defaults to a service polling GitHub for
   * what became of each `pr-open` session's pull request; tests pass one built
   * on a stub gateway so they never reach the network.
   */
  readonly prSync?: PullRequestSync;
  /**
   * The merge conflict scan (US-003). Defaults to a service polling GitHub for
   * the open `chief/` pull requests that have grown conflicts; tests pass one
   * built on a stub gateway so they never reach the network.
   */
  readonly prConflicts?: ConflictScan;
  /**
   * The Sentry issue poller (US-005). Defaults to a service polling every
   * linked project for its unresolved issues; tests pass one built on a stub
   * gateway so they never reach the network.
   */
  readonly sentrySync?: SentrySync;
  /**
   * What the operator's "Create fix session" button drives (US-006). Defaults
   * to a service that really creates the session; tests pass one built on
   * stubs, because the real one clones the repository.
   */
  readonly sentryFixer?: SentryFixer;
  /**
   * The Plane poller (Plane B4). Defaults to one on the real Plane client and
   * session service; tests pass one built on a stub gateway, because the real
   * one clones the repository and calls Plane.
   */
  readonly planeSync?: PlaneSyncService;
  /**
   * The WebSocket gateway `index.ts` attaches to the HTTP server. Features
   * built here register their socket routes on it (voice US-007: the call
   * socket); without one, only their REST routes exist.
   */
  readonly gateway?: WebSocketGateway;
  /** The voice call's collaborators (voice US-007); tests pass fakes. */
  readonly voice?: VoiceServiceDeps;
}

/**
 * Builds the Express application: the JSON API under `/api`, and the built
 * React frontend as static files with an SPA fallback for client-side routes.
 *
 * Everything is behind the shared password (US-003) except `GET /api/health`,
 * `POST /api/auth/login` and the `/login` page.
 */
export function createApp(
  config: Config,
  auth: AuthService,
  db: Database,
  deps: AppDependencies = {},
): Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const api = express.Router();
  api.use(createHealthRouter());
  api.use(
    createAuthRouter(
      auth,
      createLoginRateLimiter({
        maxAttempts: config.loginAttemptLimit,
        windowMs: config.loginAttemptWindowMs,
      }),
    ),
  );
  // The agent API (send-to-chief US-004) authenticates with the bearer token
  // only, so it sits before the cookie guard and answers every /agent path
  // itself. Its failed attempts are counted apart from sign-in failures.
  api.use(
    '/agent',
    createAgentRouter(
      db,
      createLoginRateLimiter({
        maxAttempts: config.loginAttemptLimit,
        windowMs: config.loginAttemptWindowMs,
      }),
      // Both are built further down; nothing reads them before a request.
      { config, sessions: () => sessions, builds: () => builds, claudeGuard: () => guard },
    ),
  );
  // Guard for every API route added below (and for unknown ones, which must
  // not reveal whether they exist).
  api.use(requireApiAuth(auth));
  // `builds` is created further down, and the settings router only reads it
  // from inside a request — by which point everything below exists. Raising
  // the concurrency cap has to drain the queue there and then (US-001).
  api.use(createSettingsRouter(db, config, { pump: () => void builds.pump() }));
  // Managing the agent API token is cookie-only; the token never authorises it.
  api.use(createAgentTokenRouter(db, config));
  api.use(createRepositoriesRouter(db, config, deps.runCommand));
  // Recurring task definitions (US-003). Database only — nothing here starts a
  // session, which is the scheduler's job (US-004) — so it needs none of the
  // collaborators built below.
  api.use(createRecurringTasksRouter(db));
  const terminals = deps.terminals ?? createTerminalManager(config);
  api.use(createTerminalsRouter(terminals));
  // The client is cheap to construct — nothing is dialled until the first
  // request — so one instance serves the Claude containers, the orchestrator
  // and the setup commands, and either can be replaced independently.
  const docker = new DockerApi(config.dockerSocket);
  const hostPaths = new HostPaths(config, docker);
  // Background ticker (US-005): usage is cached per account and refreshed off
  // the request path, so `/api/stats` and `/api/claude` never wait on it.
  const claudeUsage =
    deps.claudeUsage ?? createClaudeUsageService(config, db, hostPaths, deps.runCommand);
  claudeUsage.start();
  const claude =
    deps.claude ??
    createClaudeService(config, db, terminals, hostPaths, deps.runCommand, claudeUsage);
  api.use(createClaudeRouter(claude));
  claude.start();

  // Mounted ahead of the sessions router so creating a session — and retrying
  // its setup, which spawns the same container — is blocked, with a reason,
  // until Claude Code has been signed in once (US-008).
  const guard = requireClaudeAuth(claude);
  api.post('/sessions', guard);
  api.post('/sessions/:id/setup', guard);
  // Planning *is* an interactive `claude`, so it is blocked by the same guard;
  // so is a build, which is a headless one.
  api.post('/sessions/:id/planning', guard);
  // Every step of a headless draft starts a `claude -p`, answering included:
  // unlike a build's decision, nothing is left running to take the answer.
  api.post('/sessions/:id/planning/draft', guard);
  api.post('/sessions/:id/planning/draft/retry', guard);
  api.post('/sessions/:id/planning/answers', guard);
  api.post('/sessions/:id/planning/revise', guard);
  api.post('/sessions/:id/build', guard);
  // Answering a question is deliberately *not* guarded (decisions US-006): it
  // starts no agent at all — it unblocks one that is already running — and
  // being unable to answer a build you could not have started is a trap.
  // Answering review feedback is a headless `claude` too (US-021). Reading the
  // list and stopping a run are not guarded: being unable to stop something you
  // could not start is a trap.
  api.post('/pull-requests/:repositoryId/:number/run', guard);
  // So is reviewing one by hand.
  api.post('/pull-requests/:repositoryId/:number/review', guard);
  // And so is fixing its merge conflicts from the page’s button.
  api.post('/pull-requests/:repositoryId/:number/conflict-fix', guard);
  // Merge all has the same fixer resolve what conflicts on the way.
  api.post('/pull-requests/:repositoryId/merge-all', guard);

  // Kept separately from `orchestrator` because `SessionContainers` is the
  // narrow two-method view a test may stub, while starting a feedback-run
  // container needs the real thing. A test that stubs the orchestrator and
  // wants runs passes `deps.prFeedback` as well.
  // Background events for the voice call (voice US-015): every service below
  // reports on this one bus, and the voice service speaks what it hears.
  const events = new VoiceEventBus();
  // Claude's usage-limit hold (US-002). The hold is a row on the database, so
  // every instance reads the same one; sharing this one also means a hold that
  // begins is reported on the bus once, whoever armed it. It reads plan usage
  // to pick the failover account for held work (multiple accounts US-015).
  const hold = new UsageLimitHold(db, events, claudeUsage);
  const sessionOrchestrator = createSessionOrchestrator(config, db, docker, hold);
  const orchestrator = deps.orchestrator ?? sessionOrchestrator;
  const exec = deps.exec ?? docker;
  // A window at 100% holds its account until the window resets (US-014).
  claudeUsage.onUsage((accountId, usage) => {
    hold.armForUsage(accountId, usage);
  });
  // Session voice agents (voice US-018) and the planning terminal lock each
  // other out; the thunk lets the registry ask the service built after it.
  const sessionAgents: SessionAgentRegistry = new SessionAgentRegistry({
    config,
    db,
    docker,
    containers: orchestrator,
    hold,
    planning: (): PlanningService => planning,
    drafts: (): PlanningDraftService => drafts,
    // Stopping or reaping an agent stops its session's browser (voice feedback US-012).
    browsers: (): BrowserService => browsers,
  });
  const planning: PlanningService =
    deps.planning ??
    createPlanningService(config, db, terminals, orchestrator, events, {
      isAlive: (sessionId) => sessionAgents.isAlive(sessionId),
      // Starting the terminal after the operator's yes (voice US-025). `voice`
      // is built further down; nothing starts a terminal before it exists.
      stop: (sessionId) => voice.service.handOverToTerminal(sessionId),
    });
  // The headless planner (headless planning A2): a one-shot `claude` per
  // round in the session's own container, locked against the terminal and the
  // voice agent both ways. A draft a restart cut off is marked interrupted
  // first, so the pump below never mistakes it for one still running.
  const drafts: PlanningDraftService =
    deps.planningDrafts ??
    createPlanningDraftService(config, db, orchestrator, createAgentRunner(exec), hold, {
      planning: () => planning,
      voice: () => ({ isAlive: (sessionId: string) => sessionAgents.isAlive(sessionId) }),
    });
  planning.setDrafts(drafts);
  drafts.reconcile();
  drafts.start();
  // Assigned further down: the review chains into this solver (US-011), and the
  // solver needs the build loop's slot cap, which in turn needs the delivery.
  // The thunk below is what breaks that circle — nothing reads it until a
  // review has actually posted findings, by which point all three exist.
  let prFeedback: PrFeedbackService | null = null;
  // What the build loop does with a finished session: push, open the pull
  // request, then review it when the session asked for one (US-009). It is both
  // the loop's completion hand-off and its own endpoint, so a delivery that
  // failed can be retried without rerunning a story.
  // The review pass is one object shared by the delivery's review step and the
  // reviews started by hand on the Pull requests page: same prompt, same model
  // setting, same findings file.
  const reviewer = createReviewService(config, db, orchestrator, createAgentRunner(exec));
  // The functional description of the branch, written just before the pull
  // request is opened (US-003). Its own agent pass, and its own failure mode:
  // whatever it answers, the pull request is opened.
  const describer = createDescriptionService(config, db, orchestrator, exec, createAgentRunner(exec));
  // Sessions built after another one (docs/sessions.md#building-after-another-session):
  // their branch is put on top of the parent's when the build starts, and their
  // draft pull request is released once the parent is merged. One instance is
  // shared by the build launch, the delivery and the PR sync's sweep.
  const stack = createStackService(config, db, orchestrator, exec);
  const delivery =
    deps.delivery ??
    createDeliveryService(
      config,
      db,
      orchestrator,
      exec,
      undefined,
      new ReviewStep(reviewer, new GithubReviewPublisher(config), () => prFeedback),
      new DescriptionStep(describer, db),
      hold,
      events,
      stack,
    );
  const buildLogs = deps.buildLogs ?? createBuildLogStore(config, db);
  // The operator's half of a build agent's `ask_operator` (decisions US-004).
  // It talks to the Docker socket directly, like every other relay to the
  // `chief` MCP server, so it is built on the real client rather than on the
  // narrow executor a test may inject — an install without one simply cannot
  // be asked a question.
  const decisions = new DecisionWatcher({ db, docker, events });
  // A test story's Docker daemon, browser and report (docs/testing.md). The
  // sidecar is started on the real Docker client for the same reason as the
  // decisions above: it is a container of its own, not an exec.
  const testEnvironments = new TestEnvironments(config, docker);
  const testRuns = new TestRunService(config, db, docker, testEnvironments);
  const builds =
    deps.builds ??
    createBuildService(
      config,
      db,
      orchestrator,
      createAgentRunner(exec),
      delivery,
      buildLogs,
      hold,
      events,
      decisions,
      testRuns,
      stack,
    );
  // Recurring tasks (US-004): the scheduler's other due-query. It fires each
  // task into an ordinary session, which means it needs the session service —
  // built further down, because *that* needs the scheduler. The thunk is what
  // breaks the circle; nothing reads it before the first tick, by which point
  // both exist.
  let sessions: SessionService | null = null;
  const recurringRuns = createRecurringTaskRunner(config, db, () => sessions, builds, events);
  // Scheduled starts (US-017). The schedules live in the database, so starting
  // it here — before the first request — is also the catch-up on everything
  // that came due while the stack was down, recurring tasks included.
  const scheduler =
    deps.scheduler ?? createScheduler(config, db, builds, undefined, recurringRuns);
  scheduler.start();
  // The pull request sync (US-003), started for the same reason: a merge that
  // happens overnight has to be noticed whether or not anyone opens the UI,
  // and the first tick is the catch-up on everything that was merged while the
  // stack was down.
  // The orchestrator comes along so a merge can throw the session's container
  // away (US-005); merged work never needs one again.
  const prSync = deps.prSync ?? createPrSync(config, db, orchestrator, undefined, stack);
  prSync.start();
  // The merge conflict scan (US-003), started here for the same reason: a base
  // branch that moves overnight has to be noticed whether or not anyone opens
  // the UI. It only decides which pull requests conflict; what is done about
  // one is the fix pipeline handed to it (US-005).
  // What the scan does about a conflict (US-005): its own container through
  // the same machinery a feedback run uses, one agent on the conflicted files,
  // and a merge commit chief-web makes and pushes itself. It shares the build
  // loop's slot cap, so a fix queues to the next scan rather than
  // oversubscribing the host.
  // Built whether or not the scan is the injected one: the pull requests page
  // reads its rows, and a fixer nobody starts a run on is inert.
  const prConflictFixes = createPrConflictFixService(
    config,
    db,
    sessionOrchestrator,
    exec,
    createAgentRunner(exec),
    builds,
    hold,
    events,
  );
  const prConflicts = deps.prConflicts ?? createPrConflictScan(config, db, prConflictFixes);
  prConflicts.start();
  // The Sentry issue poller (US-005), started here for the same reason as the
  // two above: production errors arrive whether or not anyone is looking, and
  // the first tick is the catch-up on everything that fired while the stack
  // was down. A tick costs nothing at all until a repository is linked to a
  // Sentry project and a token is saved on the settings page.
  // What the poller's `pending` rows are worth (US-006): one cheap agent per
  // issue, in a container of its own holding a checkout of the base branch,
  // asked whether the error can be fixed here at all. Only a yes costs a build
  // session; everything else is closed with an explanation.
  const sentryClassifier = createSentryClassifier(
    config,
    db,
    sessionOrchestrator,
    exec,
    createAgentRunner(exec),
  );
  // And what a "yes" is worth: a proposed fix plan on the row, and there the
  // tick stops. No session is created and no pull request is opened until an
  // operator has approved the plan and asked for the work (US-006); the fixer
  // is wired to that route rather than to this poller.
  // The session service is built here rather than beside its router because
  // the recurring task runner's thunk above resolves to this same one.
  // Deleting a session (US-015) has to unwind whatever is running in its
  // container first, which is why it takes the orchestrator and the executor
  // along with the three services.
  sessions = createSessionService(
    config,
    db,
    orchestrator,
    exec,
    {
      builds,
      planning,
      scheduler,
      drafts,
      testEnvironments,
    },
    events,
  );
  // And how it ends (US-008): a merged pull request marks its issue fixed and
  // resolves it in Sentry, while a session that failed or whose pull request
  // was closed unmerged closes the issue with what happened written on it.
  // And what an approved plan is worth (US-006): the operator picks a batch of
  // approved issues, and this turns the lot into one session, on one branch,
  // behind one pull request. Built here because it needs the session service
  // above; its only caller is the Sentry router further down.
  const sentryFixer = deps.sentryFixer ?? createSentryFixer(config, db, sessions, builds);
  const sentryCompleter = createSentryCompleter(db);
  const sentrySync =
    deps.sentrySync ?? createSentrySync(db, undefined, sentryClassifier, sentryCompleter);
  sentrySync.start();
  // The Plane poller (Plane B4): every story in the pick-up state becomes a
  // session with a headless planning draft, and Plane is told when the story
  // is in progress, in review, or has stopped. Idle until a token and a
  // workspace are saved.
  const planeSync = deps.planeSync ?? createPlaneSync(config, db, sessions, () => drafts);
  planeSync.start();
  // Pull request feedback (US-021). It shares the build loop's slot cap, and
  // since US-004 its queue as well: a pass asked for while every slot is taken
  // waits its turn instead of being refused, whether an operator asked for it
  // or a review that just found something handed it over.
  prFeedback =
    deps.prFeedback ??
    createPrFeedbackService(
      config,
      db,
      sessionOrchestrator,
      exec,
      createAgentRunner(exec),
      builds,
      undefined,
      hold,
      events,
    );
  builds.registerStart('pr-feedback', prFeedback.starter());
  // A code review started by hand on an open pull request: the same pass the
  // delivery runs, in a feedback-run container, handing its findings to the
  // solver above exactly as the delivery's review does.
  const prReviews =
    deps.prReviews ??
    createPrReviewService(
      config,
      db,
      sessionOrchestrator,
      exec,
      createAgentRunner(exec),
      reviewer,
      builds,
      () => prFeedback,
      undefined,
      undefined,
      hold,
      events,
    );
  // A review asked for while every slot is taken waits in the unified queue
  // instead of being refused (US-003); this is how the pump starts it again.
  builds.registerStart('pr-review', prReviews.starter());
  // One instance, so voice chief's snapshot reads the list this router cached.
  const pullRequests = deps.pullRequests ?? createPullRequestService(config, db);
  api.use(
    createPullRequestsRouter(
      pullRequests,
      prFeedback,
      prReviews,
      prConflictFixes,
      // Refresh on the page re-runs the scan (US-003): the half-hour timer is
      // too wide to wait out when an operator is looking at a conflict.
      prConflicts,
    ),
  );
  // "Merge all in order" for a stack of sessions built one after another
  // (docs/sessions.md#merging-a-stack): it releases each pull request the
  // stacked way, through the same stack service, and merges it.
  const stackMerges: StackMergeService = createStackMergeService(config, db, stack, undefined, {
    repositoryMergeRunning: (repositoryId) => repositoryMerges.running(repositoryId),
  });
  api.use(createStacksRouter(stackMerges));
  // "Merge all" for a whole repository, conflicts included. It and a stack
  // merge would merge the same pull requests, so each refuses to start while
  // the other runs in that repository.
  const repositoryMergePlans = createRepositoryMergeService(config, db);
  const repositoryMerges: RepositoryMergeJobs = createRepositoryMergeJobs(
    config,
    db,
    repositoryMergePlans,
    stack,
    prConflicts,
    prConflictFixes,
    undefined,
    { stackMergeRunning: (repositoryId) => stackMerges.running(repositoryId) },
  );
  api.use(createRepositoryMergesRouter(repositoryMergePlans, repositoryMerges));
  // What the poller and the classifier above have made of every issue they
  // have seen (US-009). A read over the database, mounted here
  // rather than beside the settings router so it sits next to the pipeline it
  // reports on.
  api.use(createSentryRouter(db, sentryFixer));
  api.use(createPlaneRouter(db, planeSync));
  api.use(createSessionsRouter(sessions));
  api.use(createTestReportsRouter(config, db));
  api.use(createPlanningRouter(planning, db, drafts));
  api.use(createDeliveryRouter(delivery));
  api.use(createBuildRouter(builds));
  // Claude's usage-limit hold (US-002) and the "Resume now" that ends it early
  // (US-008), on the shared hold built above.
  api.use(createLimitsRouter(db, hold, builds));
  // The overview page's numbers (US-022): aggregates over the database only.
  api.use(createStatsRouter(db, hold, builds, claudeUsage));
  // Voice (voice US-001): the provider checks and the voice picker's proxy;
  // since US-007 also the call socket, on the gateway's cookie check. Built
  // this late because chief (US-008) reads the build pool, the build logs,
  // the pull request list and the usage-limit hold.
  // "Retry" on a failed session (US-019): one endpoint over both recoveries,
  // dispatching on the stage the session failed at. Built ahead of voice,
  // whose chief can retry a session too (voice US-012).
  const retries = createRetryService(db, builds, delivery);
  // The session browsers (voice feedback US-005), started by the session
  // agent's "watch with me" card (US-007) in the session's own container.
  const sessionContainer = async (sessionId: string): Promise<string> => {
    const session = getSession(db, sessionId);
    if (session === null) throw new Error('No such session.');
    return (await orchestrator.start(session)).id;
  };
  // One per session, at most as many as session agents, stopped when idle (US-012).
  const browsers: BrowserService = new BrowserService({
    docker,
    container: sessionContainer,
    maxBrowsers: config.voiceMaxSessionAgents,
    idleMs: config.voiceBrowserIdleMs,
  });
  // A session container that stops takes its browser down first (US-012).
  sessionOrchestrator.onStopping((sessionId) => browsers.stop(sessionId));
  // And its test environment, which shares the container's network namespace
  // and cannot outlive it (docs/testing.md).
  sessionOrchestrator.onStopping((sessionId) => testEnvironments.stop(sessionId));
  const voice = createVoice(config, db, {
    chief: {
      db,
      builds,
      buildLogs,
      pullRequests,
      hold,
      sessions,
      retries,
      prReviews,
      prFeedback,
      prConflicts,
      github: new GithubVoiceReviews(config, db),
      recurringTasks: recurringRuns,
      planning,
      sessionAgents,
      planningStates: new PlanningStates({ db, config, registry: sessionAgents }),
      // Chief relaying an answer to a planning session (voice multi-planning
      // US-012); `voice` is assigned by the time a call runs a tool.
      detachedTurns: { start: (sessionId, message) => voice.service.runDetachedTurn(sessionId, message, { updated: true }) },
    },
    events,
    sessionAgents,
    planning,
    browser: {
      docker,
      container: sessionContainer,
      browsers,
      // A repository's saved logins on the card (voice feedback US-010).
      savedLogins: createBrowserSavedLogins(db),
      stopAll: () => browsers.stopAll(),
    },
    ...deps.voice,
  });
  api.use(voice.router);
  deps.gateway?.register(voice.socketRoute);
  // The live page view of that browser in the call panel (voice feedback US-008).
  deps.gateway?.register(createBrowserViewRoute(browsers, config));
  // Only the half of it that runs an agent needs Claude Code. A session whose
  // *push* or *pull request* failed has nothing left to build, so blocking its
  // retry on credentials it does not use would strand finished work.
  api.post('/sessions/:id/retry', (req, res, next) => {
    let action: string;
    try {
      action = retries.plan(req.params.id).action;
    } catch {
      // Not retryable at all: let the router answer with the real reason.
      next();
      return;
    }
    if (action === 'build') guard(req, res, next);
    else next();
  });
  api.use(createRetryRouter(retries));

  app.use('/api', api);

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  mountFrontend(app, config, auth);

  return app;
}

function mountFrontend(app: Express, config: Config, auth: AuthService): void {
  const indexHtml = path.join(config.webRoot, 'index.html');

  if (!fs.existsSync(indexHtml)) {
    // The frontend has not been built (e.g. `npm run dev -w server` alone).
    // Serve a hint instead of a confusing 404 so the UI URL still responds.
    app.use((_req, res) => {
      res
        .status(503)
        .type('text/plain')
        .send('chief-web frontend is not built. Run `npm run build -w web`.');
    });
    return;
  }

  // Static assets stay public: the login page is served from the same bundle,
  // so gating them would leave an unauthenticated visitor with a blank screen.
  app.use(express.static(config.webRoot, { index: false, maxAge: '1h' }));
  app.use(requirePageAuth(auth));
  app.use((_req, res) => {
    res.sendFile(indexHtml);
  });
}
