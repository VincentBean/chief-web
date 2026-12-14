import { type FormEvent, lazy, Suspense, useEffect, useRef, useState } from 'react';

import { AccountPicker } from '../AccountPicker.tsx';
import {
  answerDecision,
  answerPlanningDraft,
  ApiError,
  backToPlanning,
  type Build,
  claudeAccountName,
  clearUsageLimitHold,
  type Decision,
  deleteSession,
  EFFORT_LEVELS,
  type EffortLevel,
  type FailureStage,
  failureStageLabel,
  isDeliveryStage,
  fetchBuild,
  fetchPlanning,
  fetchPrd,
  fetchTestReport,
  fetchSession,
  fetchSettings,
  leaveQueue,
  markSessionReady,
  MAX_PARALLEL_STORIES,
  MIN_PARALLEL_STORIES,
  type Planning,
  type PlanningDraft,
  type PlanningQuestion,
  recurringTaskPath,
  type PrdParseError,
  type PrdStatus,
  retryDelivery,
  retryPlanningDraft,
  retrySession,
  retrySessionSetup,
  revisePlanningDraft,
  type Session as SessionData,
  type SessionPrd,
  setSessionClaudeAccount,
  setSessionCodeReview,
  setSessionEffort,
  setSessionMaxParallelStories,
  setSessionOpenPullRequest,
  setSessionParent,
  sessionPath,
  setSessionSchedule,
  startBuild,
  startPlanning,
  startPlanningDraft,
  stopBuild,
  stopPlanning,
  type Story,
  type StoredTestReport,
  type TestOutcome,
  type TestReport,
  testScreenshotUrl,
  type StoryPlan,
  type StoryPlanState,
} from '../api.ts';
import { BuildLog } from '../BuildLog.tsx';
import { ConfirmDialog } from '../ConfirmDialog.tsx';
import { describeError, isCleanRun, isEnded, redirectIfUnauthorised, useAppData } from '../data.tsx';
import { Icon } from '../Icon.tsx';
import { Link, navigate, sessionIdFromPath, useLocation } from '../router.tsx';
import { countdown, fromLocalParts, localTime, normaliseTime, startsIn, toLocalInputParts } from '../schedule.ts';
import type { PaneStatus, TerminalPaneHandle } from '../TerminalPane.tsx';
import { useToast } from '../toast.tsx';
import { Badge, Facts, FeedbackBadge, Notice, PageHeader, Panel, PlaneBadge, Progress, SESSION_TONE, SideColumn, Skeleton, STORY_TONE, StatusBadge, type Tone } from '../ui.tsx';
import { useCall } from '../voice/CallProvider.tsx';
import { DeletionWarning } from './Sessions.tsx';

/** How often the PRD indicator, the terminal's state and the build are re-read. */
const POLL_MS = 3000;

// xterm.js is the largest dependency in the bundle and only matters once
// planning actually starts, so it stays in its own chunk.
const TerminalPane = lazy(() =>
  import('../TerminalPane.tsx').then((module) => ({ default: module.TerminalPane })),
);

type Busy =
  | 'start'
  | 'draft'
  | 'stop'
  | 'ready'
  | 'planning'
  | 'build'
  | 'stop-build'
  | 'answer'
  | 'discuss'
  | 'resume-hold'
  | 'leave-queue'
  | 'delivery'
  | 'retry'
  | 'setup'
  | 'schedule'
  | 'code-review'
  | 'open-pull-request'
  | 'delete'
  | null;

/**
 * One session: where it is in its life, the one thing to do next, and the
 * detail behind it. The page is built around the stage the session is in —
 * planning shows the terminal, building shows the loop and its log — so the
 * operator never scrolls past cards for stages that are over or not yet due.
 */
export function Session() {
  const { pathname } = useLocation();
  const id = sessionIdFromPath(pathname);
  const { refresh } = useAppData();
  const toast = useToast();
  const [session, setSession] = useState<SessionData | null>(null);
  const [planning, setPlanning] = useState<Planning | null>(null);
  const [build, setBuild] = useState<Build | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  /** Why the last "Mark ready" was refused; cleared by the next attempt. */
  const [readyErrors, setReadyErrors] = useState<readonly PrdParseError[] | null>(null);
  const [confirming, setConfirming] = useState<'delete' | 'resume' | 'ready-missed' | 'planning-voice' | null>(null);
  /** What the planning terminal was to start with while its voice agent is being confirmed away. */
  const [planningContext, setPlanningContext] = useState('');
  const [setupStderr, setSetupStderr] = useState<string | null>(null);
  /** Below `lg` the details and settings column folds away, leaving the terminal the screen. */
  const [asideOpen, setAsideOpen] = useState(false);

  useEffect(() => {
    if (id === null) {
      setLoadError('That is not a session URL.');
      return;
    }
    const controller = new AbortController();
    const load = (): void => {
      Promise.all([
        fetchSession(id, controller.signal),
        fetchPlanning(id, controller.signal),
        fetchBuild(id, controller.signal),
      ])
        .then(([loadedSession, loadedPlanning, loadedBuild]) => {
          setSession(loadedSession);
          setPlanning(loadedPlanning);
          setBuild(loadedBuild);
          setLoadError(null);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          if (redirectIfUnauthorised(error)) return;
          setLoadError(describeError(error));
        });
    };
    load();
    // The PRD is written by an agent in another process, so the only way this
    // page can show it appearing is to keep looking.
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, POLL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [id]);

  if (loadError !== null) {
    return (
      <div className="page page--narrow">
        <PageHeader back={{ href: '/sessions', label: 'Sessions' }} title={session?.name ?? 'Session'} />
        <Notice kind="error">Could not load this session: {loadError}</Notice>
      </div>
    );
  }

  if (id === null || session === null || planning === null || build === null) {
    return (
      <div className="page">
        <PageHeader back={{ href: '/sessions', label: 'Sessions' }} title="Session" />
        <div className="panel">
          <div className="panel__body">
            <Skeleton lines={5} />
          </div>
        </div>
      </div>
    );
  }

  /** Runs an action, applies its result, and tells the operator how it went. */
  const run = (kind: NonNullable<Busy>, action: () => Promise<string | null>): void => {
    setBusy(kind);
    action()
      .then((message) => {
        if (message !== null) toast.ok(message);
        void refresh();
      })
      .catch((cause: unknown) => toast.error(describeError(cause)))
      .finally(() => setBusy(null));
  };

  const applyStatus = (status: SessionData['status'], prUrl?: string | null): void => {
    setSession((current) => (current === null ? current : { ...current, status, prUrl: prUrl ?? current.prUrl }));
    setBuild((current) => (current === null ? current : { ...current, status }));
  };

  const onStartPlanning = (context: string, stopVoiceAgent = false): void =>
    run('start', async () => {
      let next: Planning;
      try {
        next = await startPlanning(id, context, { stopVoiceAgent });
      } catch (cause) {
        // A voice agent has the session (voice US-025): ask before closing it.
        if (!(cause instanceof ApiError && cause.code === 'session_in_voice_call')) throw cause;
        setPlanningContext(context);
        setConfirming('planning-voice');
        return null;
      }
      setPlanning(next);
      return next.mode === 'edit'
        ? `Planning resumed with chief’s edit prompt for ${next.prd.path}.`
        : `Planning started. Claude will write ${next.prd.path}.`;
    });

  const onDraft = (context: string): void =>
    run('draft', async () => {
      setPlanning(await startPlanningDraft(id, context));
      return 'Drafting started. Claude researches the code and writes the PRD; its open questions appear here.';
    });

  const onAnswerDraft = (answers: { questionId: string; answer: string }[], note: string): void =>
    run('draft', async () => {
      setPlanning(await answerPlanningDraft(id, answers, note));
      return 'Answers sent. Claude is updating the PRD.';
    });

  const onReviseDraft = (note: string): void =>
    run('draft', async () => {
      setPlanning(await revisePlanningDraft(id, note));
      return 'Changes sent. Claude is updating the PRD.';
    });

  const onRetryDraft = (): void =>
    run('draft', async () => {
      setPlanning(await retryPlanningDraft(id));
      return 'Drafting again, from where it stopped.';
    });

  const onStopPlanning = (): void =>
    run('stop', async () => {
      setPlanning(await stopPlanning(id));
      return null;
    });

  const onMarkReady = (): void =>
    run('ready', async () => {
      const result = await markSessionReady(id);
      setSession(result.session);
      setBuild((current) => (current === null ? current : { ...current, stories: result.stories }));
      setReadyErrors(result.ok ? null : result.prd.errors);
      if (!result.ok) throw new Error(`${result.prd.path} cannot be used yet; the problems are listed on the page.`);
      const synced = `Ready: ${String(result.stories.length)} ${result.stories.length === 1 ? 'story' : 'stories'} from ${result.prd.path}.`;
      if (!result.started) return synced;
      return result.session.queuePosition === null
        ? `${synced} Its missed schedule was honoured, so the build has started.`
        : `${synced} Its missed schedule was honoured; it is queued (#${String(result.session.queuePosition)}).`;
    });

  const onSchedule = (at: string | null): void =>
    run('schedule', async () => {
      const next = await setSessionSchedule(id, at);
      setSession(next);
      return next.scheduledStartAt === null
        ? 'Schedule cleared. This session starts when you say so.'
        : `Scheduled for ${localTime(next.scheduledStartAt)} (${startsIn(next.scheduledStartAt)}).`;
    });

  const onCodeReview = (codeReview: boolean): void =>
    run('code-review', async () => {
      const next = await setSessionCodeReview(id, codeReview);
      setSession(next);
      return next.codeReview
        ? 'Code review on: the pull request is reviewed as soon as it is opened.'
        : 'Code review off: the pull request is opened without one.';
    });

  const onOpenPullRequest = (openPullRequest: boolean): void =>
    run('open-pull-request', async () => {
      const next = await setSessionOpenPullRequest(id, openPullRequest);
      setSession(next);
      return next.openPullRequest
        ? 'Pull request on: a pull request is opened after the branch is pushed.'
        : 'Pull request off: the branch is pushed without a pull request.';
    });

  const onBackToPlanning = (): void =>
    run('planning', async () => {
      const result = await backToPlanning(id);
      setSession(result.session);
      setBuild((current) => (current === null ? current : { ...current, stories: result.stories }));
      setReadyErrors(null);
      return 'Back to planning. Edit the PRD and mark it ready again.';
    });

  const onStartBuild = (): void =>
    run('build', async () => {
      const next = await startBuild(id);
      setBuild(next);
      applyStatus(next.status);
      if (next.waitingForParent !== null) {
        return `Waiting for ${next.waitingForParent.name} to be built. It starts by itself then, from that session's branch.`;
      }
      return next.queued
        ? `Queued (#${String(next.queuePosition ?? 1)}): ${String(next.activeBuilds)} of ${String(next.maxConcurrentBuilds)} build slots are in use.`
        : `Build started: up to ${String(next.maxIterations)} iterations, one story at a time.`;
    });

  const onStopBuild = (): void =>
    run('stop-build', async () => {
      const next = await stopBuild(id);
      setBuild(next);
      applyStatus(next.status);
      return 'Build stopped. Everything already committed is kept.';
    });

  const onAnswerDecision = (decisionId: string, answer: string): void =>
    run('answer', async () => {
      const next = await answerDecision(id, answer, decisionId);
      setBuild(next);
      applyStatus(next.status);
      // The discussion was about a question that is now settled, and its
      // `claude` is a second process in the build's own container.
      if (planning.mode === 'decide' && planning.terminalId !== null) setPlanning(await stopPlanning(id));
      return 'Sent. The agent has your decision and is building again.';
    });

  const onDiscussDecision = (): void =>
    run('discuss', async () => {
      const next = await startPlanning(id, undefined, { intent: 'decide' });
      setPlanning(next);
      return 'Opened a read-only Claude on the question. It changes nothing; the decision is still yours to send.';
    });

  const onCloseDiscussion = (): void =>
    run('stop', async () => {
      setPlanning(await stopPlanning(id));
      return null;
    });

  const onResumeNow = (): void =>
    run('resume-hold', async () => {
      const { resumed } = await clearUsageLimitHold();
      return `Hold lifted. ${String(resumed)} ${resumed === 1 ? 'session is' : 'sessions are'} building again; the rest are queued.`;
    });

  const onLeaveQueue = (): void =>
    run('leave-queue', async () => {
      const next = await leaveQueue(id);
      setBuild(next);
      applyStatus(next.status);
      return 'Left the build queue. Nothing was started, so nothing was lost.';
    });

  const onRetryDelivery = (): void =>
    run('delivery', async () => {
      const result = await retryDelivery(id);
      applyStatus(result.status, result.prUrl);
      if (!result.ok) throw new Error(result.message);
      return result.message;
    });

  const onRetry = (): void =>
    run('retry', async () => {
      const result = await retrySession(id);
      setSession((current) =>
        current === null
          ? current
          : { ...current, status: result.status, prUrl: result.prUrl ?? current.prUrl, failureStage: result.ok ? null : current.failureStage },
      );
      setBuild((current) => result.build ?? (current === null ? current : { ...current, status: result.status }));
      if (!result.ok) throw new Error(result.message);
      return result.message;
    });

  const onRetrySetup = (): void =>
    run('setup', async () => {
      const result = await retrySessionSetup(id);
      setSession(result.session);
      setSetupStderr(result.setup.stderr === '' ? null : result.setup.stderr);
      if (!result.setup.ok) throw new Error(result.setup.message);
      return `${result.session.name} is cloned; planning can start.`;
    });

  const onDelete = (): void =>
    run('delete', async () => {
      await deleteSession(id);
      navigate('/sessions');
      return `Deleted ${session.name}. Nothing on the remote changed.`;
    });

  const status = session.status;
  const stories = build.stories;
  const testStory = stories.find((story) => TEST_STORY.test(story.storyId));
  const done = stories.filter((story) => story.status === 'done').length;
  const complete = stories.length > 0 && done === stories.length;
  const retryIsDelivery = isDeliveryStage(build.failureStage) || (build.failureStage === null && complete);
  // A scheduled run that committed nothing: it finished on purpose without a
  // pull request, so there is nothing to retry and nothing missing.
  const cleanRun = isCleanRun(session);
  // Pull request turned off: the branch was pushed and that is the delivery.
  // There is deliberately no way to open a pull request afterwards.
  const pushedOnly = status === 'finished' && session.prUrl === null && session.pushedOnly;

  // The one primary action per state, and the secondary ones beside it.
  const actions = (
    <>
      {status === 'pending' && (
        <button
          type="button"
          className={planning.prd.parses ? 'button button--primary' : 'button'}
          onClick={() => (session.scheduleMissed ? setConfirming('ready-missed') : onMarkReady())}
          disabled={busy !== null || !planning.prd.parses}
          title={planning.prd.exists ? (planning.prd.parses ? 'Parse the PRD and make the session buildable' : 'The PRD does not parse yet') : 'No PRD has been written yet'}
        >
          <Icon name="check" />
          {busy === 'ready' ? 'Checking the PRD…' : 'Mark ready'}
        </button>
      )}
      {status === 'ready' && !build.queued && (
        <>
          <button type="button" className="button button--primary" onClick={onStartBuild} disabled={busy !== null}>
            <Icon name="play" />
            {busy === 'build' ? 'Starting…' : 'Start build'}
          </button>
          <button type="button" className="button" onClick={onBackToPlanning} disabled={busy !== null}>
            {busy === 'planning' ? 'Reopening…' : 'Back to planning'}
          </button>
        </>
      )}
      {build.queued && (
        <button type="button" className="button" onClick={onLeaveQueue} disabled={busy !== null}>
          {busy === 'leave-queue' ? 'Leaving…' : 'Leave queue'}
        </button>
      )}
      {status === 'waiting' && (
        <button type="button" className="button button--primary" onClick={() => setConfirming('resume')} disabled={busy !== null}>
          <Icon name="play" />
          {busy === 'resume-hold' ? 'Resuming…' : 'Resume now'}
        </button>
      )}
      {(status === 'building' || status === 'waiting' || status === 'deciding') && (
        <button type="button" className="button" onClick={onStopBuild} disabled={busy !== null}>
          <Icon name="stop" />
          {busy === 'stop-build' ? 'Stopping…' : 'Stop build'}
        </button>
      )}
      {status === 'failed' && !build.queued && (
        <button type="button" className="button button--primary" onClick={onRetry} disabled={busy !== null}>
          <Icon name="sync" />
          {busy === 'retry' ? 'Retrying…' : retryIsDelivery ? (session.openPullRequest ? 'Retry push & PR' : 'Retry push') : 'Retry build'}
        </button>
      )}
      {isEnded(session) && session.prUrl !== null && (
        <a className="button button--primary" href={session.prUrl} target="_blank" rel="noreferrer">
          <Icon name="git-pull-request" />
          {status === 'merged' ? 'Open merged pull request' : 'Open pull request'}
          <Icon name="link-external" />
        </a>
      )}
      {status === 'finished' && session.prUrl === null && complete && !cleanRun && session.openPullRequest && (
        <button type="button" className="button button--primary" onClick={onRetryDelivery} disabled={busy !== null}>
          <Icon name="sync" />
          {busy === 'delivery' ? 'Retrying…' : 'Retry push & PR'}
        </button>
      )}
      {status !== 'pending' && session.cloned && <VoiceSessionButton sessionId={session.id} label="Ask about this session" />}
      <button
        type="button"
        className="button button--quiet button--danger button--icon"
        onClick={() => setConfirming('delete')}
        disabled={busy !== null}
        aria-label="Delete session"
        title="Delete session"
      >
        <Icon name="trash" />
      </button>
    </>
  );

  return (
    <div className="page">
      <PageHeader
        back={{ href: '/sessions', label: 'Sessions' }}
        eyebrow={
          <span className="crumbs">
            <Icon name="repo" />
            {session.repositoryName}
            <span className="crumbs__sep">/</span>
            <Icon name="git-branch" />
            <span className="mono">{session.featureBranch}</span>
            <span className="muted mono"> → {session.prTargetBranch}</span>
          </span>
        }
        title={
          <>
            {session.name} <StatusBadge session={session} />
            <FeedbackBadge session={session} />
            <PlaneBadge session={session} />
            {build.waitingForParent !== null ? (
              <Badge tone="wait">after {build.waitingForParent.name}</Badge>
            ) : (
              build.queued && <Badge tone="wait">queued #{build.queuePosition ?? 1}</Badge>
            )}
          </>
        }
        actions={actions}
      />

      <Stages session={session} build={build} prd={planning.prd} />

      {status === 'failed' && (
        <FailurePanel error={session.lastError} stage={session.failureStage} stories={stories} retryIsDelivery={retryIsDelivery} />
      )}
      {/* One card per open question: stories running in parallel can each be waiting on one (async stories US-010). */}
      {build.decisions.map((decision) => (
        <DecisionPanel
          key={decision.id}
          decision={decision}
          // "Discuss this" opens a Claude on the newest question, so only its card offers it.
          discussable={decision.id === build.decision?.id}
          planning={planning}
          busy={busy}
          onAnswer={(answer) => onAnswerDecision(decision.id, answer)}
          onDiscuss={onDiscussDecision}
          onCloseDiscussion={onCloseDiscussion}
        />
      ))}
      {status === 'waiting' && <HoldPanel until={session.waitingUntil} />}
      {(status === 'reviewing' || status === 'fixing') && <DraftPanel status={status} prUrl={session.prUrl} />}
      {cleanRun && (
        <Notice kind="ok">
          <strong>Nothing to deliver.</strong> This scheduled run committed nothing on{' '}
          <span className="mono">{session.featureBranch}</span>, so the branch was not pushed and no pull request was
          opened. The run counts as clean.
        </Notice>
      )}
      {pushedOnly && (
        <Notice kind="ok">
          <strong>Branch pushed.</strong> Pull request is off for this session, so{' '}
          <span className="mono">{session.featureBranch}</span> was pushed and no pull request was opened.
        </Notice>
      )}
      {session.scheduleMissed && (
        <Notice kind="warn">
          <strong>Missed its scheduled start.</strong> The session was still being planned at{' '}
          {localTime(session.scheduledStartAt ?? '')}, so nothing ran. Marking it ready starts the build immediately; clear
          the schedule first if you would rather not.
        </Notice>
      )}
      {status === 'building' && !build.running && (
        <Notice kind="warn">
          The server was restarted while this session was building. Its build restarts by itself within a minute; stop
          the build if you would rather it did not.
        </Notice>
      )}
      {session.lastError !== null && status !== 'failed' && status !== 'waiting' && status !== 'deciding' && (
        <Notice kind="error">{session.lastError}</Notice>
      )}
      {!session.cloned && (
        <Notice kind="error">
          <strong>The clone did not finish,</strong> so there is no workspace to plan in.{' '}
          <button type="button" className="link link--button" onClick={onRetrySetup} disabled={busy !== null}>
            {busy === 'setup' ? 'Retrying…' : 'Retry setup'}
          </button>
          {setupStderr !== null && <pre className="output">{setupStderr}</pre>}
        </Notice>
      )}

      <div className="grid grid--main-aside">
        <div className="stack">
          {session.feedback !== null && <FeedbackPanel feedback={session.feedback} />}
          {status === 'pending' && planning.draft !== null && (
            <PlanningDraftPanel
              sessionId={session.id}
              draft={planning.draft}
              planning={planning}
              busy={busy}
              onAnswer={onAnswerDraft}
              onRevise={onReviseDraft}
              onRetry={onRetryDraft}
              onContinueInTerminal={() => onStartPlanning('')}
            />
          )}
          {/* With a draft, the terminal only appears once the operator carries the draft on in it. */}
          {status === 'pending' && (planning.draft === null || planning.terminalId !== null) && (
            <PlanningPanel
              sessionId={session.id}
              planning={planning}
              cloned={session.cloned}
              busy={busy}
              onStart={onStartPlanning}
              onStop={onStopPlanning}
              onDraft={planning.draft === null ? onDraft : null}
            />
          )}
          {readyErrors !== null && readyErrors.length > 0 && <PrdErrors errors={readyErrors} title="Mark ready was refused" />}
          {status !== 'pending' && (
            <Panel
              title={status === 'building' ? 'Build' : 'Stories'}
              icon={status === 'building' ? 'pulse' : 'tasklist'}
              meta={<span className="panel__meta mono">{done}/{stories.length} done</span>}
            >
              {status === 'building' && (
                <div className="build-facts">
                  <div className="build-fact">
                    <span className="build-fact__label">Iteration</span>
                    <span className="build-fact__value">
                      {build.iteration}
                      <span className="muted"> / {build.maxIterations}</span>
                    </span>
                  </div>
                  <div className="build-fact">
                    <span className="build-fact__label">Attempt</span>
                    <span className="build-fact__value">{build.attempts + 1}<span className="muted"> / 3</span></span>
                  </div>
                  <div className="build-fact">
                    <span className="build-fact__label">Time limit</span>
                    <span className="build-fact__value">{Math.round(build.agentTimeoutMs / 60000)}<span className="muted"> min</span></span>
                  </div>
                  <div className="build-fact">
                    <span className="build-fact__label">Slots</span>
                    <span className="build-fact__value">{build.activeBuilds}<span className="muted"> / {build.maxConcurrentBuilds}</span></span>
                  </div>
                </div>
              )}
              {build.waitingForParent !== null && (
                <p className="muted">
                  This session builds after{' '}
                  <Link className="link" href={sessionPath(build.waitingForParent.id)}>
                    {build.waitingForParent.name}
                  </Link>
                  , which is {build.waitingForParent.status}. It starts by itself once that one is built, from its branch;
                  nothing has been spawned for it yet.
                </p>
              )}
              {build.queued && build.waitingForParent === null && (
                <p className="muted">
                  Every build slot is taken ({build.activeBuilds} of {build.maxConcurrentBuilds}), so this session is #{build.queuePosition ?? 1} in
                  the queue. It starts on its own when one frees; nothing has been spawned for it yet.
                </p>
              )}
              {status === 'ready' && !build.queued && (
                <p className="muted">
                  Starting the build runs one headless Claude per story, lowest priority first. A story counts as done only when{' '}
                  <code className="mono">{build.prd.path}</code> says so.
                </p>
              )}
              <Progress done={done} total={stories.length} tone={isEnded(session) ? SESSION_TONE[status] : status === 'failed' ? 'danger' : 'active'} label="Stories done" />
              {/* A session that builds one story at a time shows the list as it always has (async stories US-012). */}
              {session.maxParallelStories > 1 && <PlanLine build={build} limit={session.maxParallelStories} />}
              <StoryList
                stories={stories}
                currentStoryId={status === 'building' ? build.currentStoryId : null}
                plan={session.maxParallelStories > 1 ? build.storyPlan : null}
              />
            </Panel>
          )}
          {status !== 'pending' && testStory !== undefined && (
            <TestReportPanel
              sessionId={session.id}
              // Re-read whenever the test story or the session moves on: a new attempt writes a new report.
              version={`${status}:${testStory.status}:${testStory.updatedAt}`}
            />
          )}
        </div>

        <SideColumn label="Details and settings" open={asideOpen} onToggle={setAsideOpen}>
          <Panel title="Details" icon="info">
            <Facts
              items={[
                { label: 'Repository', value: session.repositoryName },
                { label: 'Branch', value: session.featureBranch, mono: true },
                { label: 'Base', value: session.baseBranch, mono: true },
                { label: 'PR into', value: session.prTargetBranch, mono: true },
                { label: 'Workspace', value: session.cloned ? 'cloned' : 'not cloned' },
                ...(session.recurringTaskId !== null
                  ? [
                      {
                        label: 'Recurring task',
                        value: (
                          <Link className="link" href={recurringTaskPath(session.recurringTaskId)}>
                            {session.recurringTaskName ?? 'the task that ran this'}
                          </Link>
                        ),
                      },
                    ]
                  : []),
                { label: 'Pull request', value: session.openPullRequest ? 'on' : 'off' },
                ...(pushedOnly ? [{ label: 'Pushed branch', value: session.featureBranch, mono: true }] : []),
                ...(session.prUrl !== null
                  ? [{ label: 'Pull request link', value: <a className="link" href={session.prUrl} target="_blank" rel="noreferrer">{session.prUrl.replace(/^https?:\/\/(www\.)?github\.com\//, '')}</a> }]
                  : []),
                { label: 'Created', value: localTime(session.createdAt) },
                { label: 'Updated', value: localTime(session.updatedAt) },
              ]}
            />
          </Panel>

          <PrdPanel prd={planning.prd} />

          <SchedulePanel session={session} busy={busy} onSave={onSchedule} />

          <OpenPullRequestPanel session={session} busy={busy} onToggle={onOpenPullRequest} />

          <CodeReviewPanel session={session} busy={busy} onToggle={onCodeReview} />

          <EffortPanel session={session} onSaved={setSession} />

          <ParallelStoriesPanel session={session} onSaved={setSession} />

          <ParentPanel session={session} onSaved={setSession} />

          <AccountPanel session={session} onSaved={setSession} />
        </SideColumn>
      </div>

      {status !== 'pending' && <BuildLog sessionId={id} building={status === 'building'} />}

      <ConfirmDialog
        open={confirming === 'delete'}
        title={`Delete ${session.name}?`}
        confirmLabel="Delete session"
        busyLabel="Deleting…"
        danger
        busy={busy === 'delete'}
        onConfirm={() => {
          setConfirming(null);
          onDelete();
        }}
        onCancel={() => setConfirming(null)}
      >
        <DeletionWarning session={session} />
      </ConfirmDialog>

      <ConfirmDialog
        open={confirming === 'resume'}
        title="Resume every held session?"
        confirmLabel="Resume all"
        busyLabel="Resuming…"
        busy={busy === 'resume-hold'}
        onConfirm={() => {
          setConfirming(null);
          onResumeNow();
        }}
        onCancel={() => setConfirming(null)}
      >
        <p>
          <strong>This resumes every waiting session, not only this one.</strong> The usage limit is on the Claude
          account the whole server shares, so there is one hold; lifting it starts every held session, as many as the
          build-slot cap allows, with the rest going on the queue in the order they were held.
        </p>
        <p>
          If the limit has in fact not lifted, the first agent to ask is refused again and a fresh hour begins. Nothing is
          lost either way: a refused iteration commits nothing and costs no story.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={confirming === 'planning-voice'}
        title="Continue in the terminal?"
        confirmLabel="Close it and open the terminal"
        busyLabel="Opening…"
        busy={busy === 'start'}
        onConfirm={() => {
          setConfirming(null);
          onStartPlanning(planningContext, true);
        }}
        onCancel={() => setConfirming(null)}
      >
        <p>
          The voice call has this session&rsquo;s agent open. Closing it moves the call back to chief, and the terminal
          picks up the same planning conversation, so you can go on by typing.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={confirming === 'ready-missed'}
        title="Mark ready and start now?"
        confirmLabel="Mark ready and build"
        busyLabel="Checking…"
        busy={busy === 'ready'}
        onConfirm={() => {
          setConfirming(null);
          onMarkReady();
        }}
        onCancel={() => setConfirming(null)}
      >
        <p>
          This session missed its scheduled start at {localTime(session.scheduledStartAt ?? '')} because it was still
          being planned. Marking it ready parses the PRD and <strong>starts the build immediately</strong>.
        </p>
        <p>Cancel and clear the schedule first if you would rather start it by hand.</p>
      </ConfirmDialog>
    </div>
  );
}

/* --------------------------------------------------------------- stages */

type StageKey = 'plan' | 'ready' | 'build' | 'deliver';

/**
 * Where the session is, as four steps. A failed session marks the step it
 * failed at rather than adding a fifth, because "failed" is not a stage of
 * its own — it is a stage that did not finish.
 */
function Stages({ session, build, prd }: { readonly session: SessionData; readonly build: Build; readonly prd: PrdStatus }) {
  const status = session.status;
  const failedAt: StageKey | null =
    status !== 'failed' ? null : isDeliveryStage(session.failureStage) ? 'deliver' : 'build';
  // `reviewing` and `fixing` are the delivery running, not the build: the
  // stories are all done and the pull request is open as a draft (US-007).
  const delivering = status === 'reviewing' || status === 'fixing';
  const current: StageKey =
    status === 'pending'
      ? 'plan'
      : status === 'ready'
        ? 'ready'
        : isEnded(session) || delivering
          ? 'deliver'
          : (failedAt ?? 'build');
  const order: StageKey[] = ['plan', 'ready', 'build', 'deliver'];
  const index = order.indexOf(current);
  const done = build.stories.filter((s) => s.status === 'done').length;

  const detail: Record<StageKey, string> = {
    plan: !prd.exists ? 'no PRD yet' : prd.parses ? `${String(prd.storyCount)} ${prd.storyCount === 1 ? 'story' : 'stories'}` : 'PRD does not parse',
    ready: build.waitingForParent !== null
      ? `after ${build.waitingForParent.name}`
      : build.queued
        ? `queued #${String(build.queuePosition ?? 1)}`
        : session.scheduledStartAt !== null && status === 'ready' ? startsIn(session.scheduledStartAt) : '',
    build:
      status === 'building'
        ? `story ${String(done + 1)} of ${String(build.stories.length)}`
        : status === 'waiting'
          ? 'on hold'
          : status === 'deciding'
            ? 'waiting for your decision'
            : build.stories.length > 0
            ? `${String(done)}/${String(build.stories.length)} done`
            : '',
    deliver:
      status === 'reviewing'
        ? 'draft, code review running'
        : status === 'fixing'
          ? 'draft, fixing review feedback'
          : status === 'merged'
            ? 'pull request merged'
            : session.prUrl !== null
              ? 'pull request open'
              : status === 'finished'
                ? isCleanRun(session)
                  ? 'nothing to deliver'
                  : session.pushedOnly
                    ? 'branch pushed, pull request off'
                    : 'no pull request'
                : '',
  };
  const labels: Record<StageKey, string> = { plan: 'Plan', ready: 'Ready', build: 'Build', deliver: 'Pull request' };

  return (
    <ol className="stages" aria-label="Progress">
      {order.map((stage, i) => {
        const state = failedAt === stage ? 'failed' : i < index || (stage === 'deliver' && isEnded(session)) ? 'done' : i === index ? 'current' : 'todo';
        return (
          <li
            className={`stage stage--${state}`}
            key={stage}
            aria-current={state === 'current' ? 'step' : undefined}
            data-voice-target={stage === 'plan' ? 'prd' : undefined}
          >
            <span className="stage__marker">
              {state === 'done' ? <Icon name="check" /> : state === 'failed' ? <Icon name="x" /> : i + 1}
            </span>
            <span className="stage__text">
              <span className="stage__label">{labels[stage]}</span>
              {detail[stage] !== '' && <span className="stage__detail">{detail[stage]}</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/* ------------------------------------------------------------- planning */

/**
 * Hands the session to its voice agent: **Talk it through** plans a pending
 * session (voice US-019), **Ask about this session** asks about any other
 * (voice US-025). A call already running moves its focus here; otherwise a
 * new one opens on the session. Synchronous in the click, which the call's
 * audio needs.
 */
function VoiceSessionButton({ sessionId, label }: { readonly sessionId: string; readonly label: 'Talk it through' | 'Ask about this session' }) {
  const call = useCall();
  if (!call.enabled) return null;
  const live = call.status === 'live';
  const joining = call.status === 'connecting' || call.status === 'reconnecting';
  const talking = (live || joining) && call.focusedOn.kind === 'session' && call.focusedOn.sessionId === sessionId;
  const planning = label === 'Talk it through';

  const onClick = (): void => {
    if (live) {
      call.focus({ sessionId });
      call.open();
    } else {
      call.start({ focus: { kind: 'session', sessionId } });
    }
  };

  return (
    <button
      type="button"
      className="button"
      onClick={onClick}
      disabled={talking || joining}
      title={
        talking
          ? 'The call is talking to this session'
          : planning
            ? 'Plan this session by voice with its own agent'
            : 'Ask its own agent about this session by voice; it reads, it does not edit'
      }
    >
      <Icon name="comment" />
      {talking ? (planning ? 'Talking it through' : 'Talking about it') : label}
    </button>
  );
}

/**
 * What the session was started from: shown verbatim, above planning, because
 * planning (and the PRD's `## Feedback` section) works from exactly this text.
 */
function FeedbackPanel({ feedback }: { readonly feedback: string }) {
  return (
    <Panel title="Feedback" icon="comment">
      <p className="feedback-text">{feedback}</p>
    </Panel>
  );
}

function PlanningPanel({
  sessionId,
  planning,
  cloned,
  busy,
  onStart,
  onStop,
  onDraft,
}: {
  readonly sessionId: string;
  readonly planning: Planning;
  readonly cloned: boolean;
  readonly busy: Busy;
  readonly onStart: (context: string) => void;
  readonly onStop: () => void;
  /** "Draft it for me"; `null` once the session has a draft, which has its own panel. */
  readonly onDraft: ((context: string) => void) | null;
}) {
  const [context, setContext] = useState('');
  /** Kept apart from `planning.terminalId` so the pane survives an exit. */
  const [attached, setAttached] = useState<string | null>(planning.terminalId);
  const [closed, setClosed] = useState<string | null>(null);

  // A terminal the server still knows about (a reload, or another tab) is
  // attached to straight away; one the operator closed here is not.
  useEffect(() => {
    if (planning.terminalId !== null && planning.terminalId !== closed) setAttached(planning.terminalId);
    if (planning.terminalId === null && !planning.running) setAttached((current) => (current === closed ? null : current));
  }, [planning.terminalId, planning.running, closed]);

  const resume = planning.nextMode === 'edit' || planning.terminalId !== null;
  // A headless draft writes a new PRD from what it is told, so it is offered
  // only before anything has been planned.
  const canDraft = onDraft !== null && attached === null && planning.terminalId === null && planning.nextMode === 'create';

  const toast = useToast();
  const pane = useRef<TerminalPaneHandle>(null);
  const [paneStatus, setPaneStatus] = useState<PaneStatus>('connecting');
  const canAsk = planning.running && paneStatus === 'connected';

  // Focus goes back to the terminal either way, so the operator can keep
  // typing without clicking into it first.
  const ask = (question: string) => {
    const sent = pane.current?.send(question) ?? false;
    if (!sent) toast.error('Not connected to the planning terminal.');
    pane.current?.focus();
  };

  return (
    <Panel
      title="Planning"
      icon="terminal"
      meta={
        <Badge tone={planning.running ? 'active' : 'neutral'} pulse={planning.running}>
          {planning.running ? 'running' : planning.terminalId === null ? 'not started' : 'exited'}
        </Badge>
      }
      actions={
        <>
          {canDraft && (
            <button
              type="button"
              className="button button--primary"
              onClick={() => onDraft(context.trim())}
              disabled={busy !== null || !cloned || context.trim() === ''}
              title={context.trim() === '' ? 'Say what to build first' : undefined}
            >
              <Icon name="zap" />
              {busy === 'draft' ? 'Starting…' : 'Draft it for me'}
            </button>
          )}
          {!planning.running && (
            <button
              type="button"
              className={attached === null && !canDraft ? 'button button--primary' : 'button'}
              onClick={() => onStart(context.trim())}
              disabled={busy !== null || !cloned}
            >
              <Icon name="play" />
              {busy === 'start' ? 'Starting…' : resume ? 'Resume planning' : 'Start planning'}
            </button>
          )}
          {!planning.running && cloned && <VoiceSessionButton sessionId={sessionId} label="Talk it through" />}
          {planning.terminalId !== null && (
            <button
              type="button"
              className="button button--quiet"
              onClick={() => {
                setClosed(attached);
                setAttached(null);
                onStop();
              }}
              disabled={busy !== null}
            >
              {busy === 'stop' ? 'Closing…' : 'Close terminal'}
            </button>
          )}
        </>
      }
    >
      {attached === null && planning.nextMode === 'create' && (
        <div className="field">
          <label className="field__label" htmlFor="planning-context">
            What do you want to build?
          </label>
          <textarea
            id="planning-context"
            className="field__input"
            rows={3}
            value={context}
            onChange={(event) => setContext(event.target.value)}
            placeholder="A login screen with email and password, rate limited…"
          />
          <p className="field__hint">
            {canDraft
              ? 'Draft it for me: Claude reads the code, writes the whole PRD on its own and comes back with only the questions it could not settle, as cards on this page. Start planning instead opens a terminal where it interviews you first.'
              : 'Optional. Passed to Claude as the starting context; it interviews you before writing the PRD either way.'}
          </p>
        </div>
      )}

      {attached === null && planning.terminalId === null && planning.nextMode === 'edit' && (
        <p className="muted">
          A PRD exists. Resuming starts Claude with chief’s edit prompt in <code className="mono">{planning.cwd}</code>, so the
          existing file is changed rather than rewritten.
        </p>
      )}

      {planning.terminalId !== null && !planning.running && (
        <p className="muted">
          The planning process has exited{planning.exitCode === null ? '' : ` with code ${String(planning.exitCode)}`}.{' '}
          {planning.prd.exists ? 'Resume to edit the PRD it wrote, or mark the session ready.' : 'No PRD was written; resuming starts the questions again.'}
        </p>
      )}

      {attached !== null && (
        <Suspense fallback={<Skeleton lines={6} />}>
          {planning.questions.length > 0 && (
            <div className="field">
              <div className="quick-questions">
                {planning.questions.map((question, index) => (
                  <button
                    // Questions may repeat, so the text alone is no key.
                    key={`${String(index)}:${question}`}
                    type="button"
                    className="button button--small"
                    onClick={() => ask(question)}
                    disabled={!canAsk}
                  >
                    {question}
                  </button>
                ))}
              </div>
              <p className="field__hint">Sends the question to Claude as if you typed it.</p>
            </div>
          )}
          <TerminalPane ref={pane} terminalId={attached} size="tall" onStatus={setPaneStatus} />
        </Suspense>
      )}

      {attached === null && planning.terminalId === null && (
        <p className="field__hint">
          An interactive Claude in this session’s own container, started with chief’s PRD prompt in{' '}
          <code className="mono">{planning.cwd}</code>. The conversation lives on the server, so reloading this page rejoins
          it.
        </p>
      )}
    </Panel>
  );
}

/* ------------------------------------------------------------ planning draft */

const DRAFT_BADGE: Record<PlanningDraft['state'], { tone: Tone; label: string }> = {
  queued: { tone: 'wait', label: 'queued' },
  drafting: { tone: 'active', label: 'drafting' },
  questions: { tone: 'wait', label: 'needs answers' },
  done: { tone: 'ready', label: 'draft complete' },
  failed: { tone: 'danger', label: 'failed' },
  interrupted: { tone: 'danger', label: 'interrupted' },
  held: { tone: 'wait', label: 'usage limit' },
};

/** "3 min" since a moment, for the drafting line; the page's poll keeps it moving. */
function since(iso: string): string {
  const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  return minutes < 1 ? 'under a minute' : `${String(minutes)} min`;
}

/**
 * The headless planner's draft (headless planning A5): what it is doing, the
 * questions it could not settle as cards, and the PRD once nothing is open.
 * The terminal is not part of it; "Continue in terminal" opens one on the
 * same conversation for an operator who would rather type.
 */
function PlanningDraftPanel({
  sessionId,
  draft,
  planning,
  busy,
  onAnswer,
  onRevise,
  onRetry,
  onContinueInTerminal,
}: {
  readonly sessionId: string;
  readonly draft: PlanningDraft;
  readonly planning: Planning;
  readonly busy: Busy;
  readonly onAnswer: (answers: { questionId: string; answer: string }[], note: string) => void;
  readonly onRevise: (note: string) => void;
  readonly onRetry: () => void;
  readonly onContinueInTerminal: () => void;
}) {
  const open = draft.questions.filter((question) => question.status === 'open');
  const decided = draft.questions.filter((question) => question.status === 'answered');
  const running = draft.state === 'queued' || draft.state === 'drafting';
  // Only a live terminal holds the conversation; an exited one leaves the cards free.
  const inTerminal = planning.running;
  const retryable = draft.state === 'failed' || draft.state === 'interrupted' || draft.state === 'held';
  const badge = DRAFT_BADGE[draft.state];

  return (
    <Panel
      title="Planning draft"
      icon="zap"
      meta={
        <Badge tone={badge.tone} pulse={draft.state === 'drafting'}>
          {draft.state === 'questions' ? `${String(open.length)} ${open.length === 1 ? 'question' : 'questions'}` : badge.label}
        </Badge>
      }
      actions={
        <>
          {retryable && (
            <button type="button" className="button button--primary" onClick={onRetry} disabled={busy !== null || inTerminal}>
              <Icon name="sync" />
              {busy === 'draft' ? 'Retrying…' : 'Retry'}
            </button>
          )}
          {/* Once a terminal exists its own panel resumes it. */}
          {!running && planning.terminalId === null && planning.canStart === 'plan' && (
            <button type="button" className="button button--quiet" onClick={onContinueInTerminal} disabled={busy !== null}>
              <Icon name="terminal" />
              {busy === 'start' ? 'Opening…' : 'Continue in terminal'}
            </button>
          )}
        </>
      }
    >
      {draft.summary !== null && (
        <section className="draft-summary" aria-label="What will get built">
          <h3 className="draft-summary__title">What will get built</h3>
          <p className="draft-summary__text">{draft.summary}</p>
        </section>
      )}
      {draft.state === 'queued' && (
        <p className="muted">Every planning slot is taken, so this draft waits for one. It starts on its own.</p>
      )}
      {draft.state === 'drafting' && (
        <Notice kind="info">
          <strong>{draft.round === 0 ? 'Claude is reading the code and writing the PRD.' : 'Claude is updating the PRD.'}</strong>{' '}
          Running for {since(draft.updatedAt)}. Its open questions appear here when it is done; you can leave this page.
        </Notice>
      )}
      {draft.state === 'failed' && (
        <Notice kind="error">
          <strong>The draft did not finish.</strong> {draft.lastError ?? 'Claude stopped without saying why.'} Retry carries
          on with the same conversation.
        </Notice>
      )}
      {draft.state === 'interrupted' && (
        <Notice kind="warn">
          <strong>chief-web restarted while Claude was drafting.</strong> Retry carries on with the same conversation, so
          the work it had done is kept.
        </Notice>
      )}
      {draft.state === 'held' && (
        <Notice kind="warn">
          <strong>The Claude account hit its usage limit.</strong> The draft runs again on its own once the limit lifts, or
          retry now on another account.
        </Notice>
      )}
      {draft.state !== 'failed' && draft.lastError !== null && <Notice kind="warn">{draft.lastError}</Notice>}

      {inTerminal && (
        <Notice kind="info">
          This draft is carried on in the terminal below. Answer there, or close the terminal to answer the cards here.
        </Notice>
      )}

      {draft.state === 'questions' && open.length > 0 && (
        <DraftQuestions
          // A new round is a new set of cards, with fresh choices.
          key={open.map((question) => question.id).join(',')}
          questions={open}
          disabled={busy !== null || inTerminal}
          sending={busy === 'draft'}
          onSend={onAnswer}
        />
      )}

      {draft.state === 'done' && (
        <>
          <p className="muted">
            Nothing is left open. Read the draft below, then mark the session ready, or ask for changes first.
          </p>
          <DraftPrdPreview sessionId={sessionId} version={`${draft.updatedAt}|${planning.prd.updatedAt ?? ''}`} />
          <ReviseForm disabled={busy !== null || inTerminal} sending={busy === 'draft'} onSend={onRevise} />
        </>
      )}

      {decided.length > 0 && (
        <details className="disclosure">
          <summary className="disclosure__summary">
            <Icon name="chevron-right" />
            Decided ({decided.length})
          </summary>
          <div className="disclosure__body">
            <ul className="draft-decided">
              {decided.map((question) => (
                <li key={question.id}>
                  <strong>{question.question}</strong>
                  <div className="draft-decided__answer">{question.answer}</div>
                </li>
              ))}
            </ul>
          </div>
        </details>
      )}
    </Panel>
  );
}

/** What the operator picked for one card: an option, or their own words. */
interface CardChoice {
  readonly option: number | 'other';
  readonly other: string;
}

function initialChoice(question: PlanningQuestion): CardChoice {
  const recommended = question.recommendation === null ? -1 : question.options.indexOf(question.recommendation);
  return recommended >= 0 ? { option: recommended, other: '' } : { option: 'other', other: '' };
}

function recommendedChoice(question: PlanningQuestion, current: CardChoice): CardChoice {
  if (question.recommendation === null) return current;
  const index = question.options.indexOf(question.recommendation);
  return index >= 0 ? { option: index, other: current.other } : { option: 'other', other: question.recommendation };
}

function choiceAnswer(question: PlanningQuestion, choice: CardChoice): string {
  return choice.option === 'other' ? choice.other.trim() : (question.options[choice.option] ?? '');
}

/** One round of open questions, sent together: the planner resumes once, on all of them. */
function DraftQuestions({
  questions,
  disabled,
  sending,
  onSend,
}: {
  readonly questions: readonly PlanningQuestion[];
  readonly disabled: boolean;
  readonly sending: boolean;
  readonly onSend: (answers: { questionId: string; answer: string }[], note: string) => void;
}) {
  const [choices, setChoices] = useState<Record<string, CardChoice>>(() =>
    Object.fromEntries(questions.map((question) => [question.id, initialChoice(question)])),
  );
  const [note, setNote] = useState('');

  const choiceFor = (question: PlanningQuestion): CardChoice => choices[question.id] ?? initialChoice(question);
  const answers = questions.map((question) => ({ questionId: question.id, answer: choiceAnswer(question, choiceFor(question)) }));
  const missing = answers.filter((entry) => entry.answer === '').length;
  const anyRecommendation = questions.some((question) => question.recommendation !== null);

  const choose = (question: PlanningQuestion, choice: CardChoice): void =>
    setChoices((current) => ({ ...current, [question.id]: choice }));

  const useRecommendations = (): void =>
    setChoices((current) =>
      Object.fromEntries(questions.map((question) => [question.id, recommendedChoice(question, current[question.id] ?? initialChoice(question))])),
    );

  const send = (event: FormEvent): void => {
    event.preventDefault();
    if (!disabled && missing === 0) onSend(answers, note.trim());
  };

  return (
    <form className="draft-questions" onSubmit={send}>
      <p className="muted">
        Claude wrote the whole PRD and went with its recommendation wherever it was unsure; each card below is one of
        those assumptions. Change what you disagree with and send them together.
      </p>
      {questions.map((question, index) => (
        <QuestionCard
          key={question.id}
          number={index + 1}
          question={question}
          choice={choiceFor(question)}
          disabled={disabled}
          onChoose={(choice) => choose(question, choice)}
        />
      ))}
      <div className="field">
        <label className="field__label" htmlFor="draft-note">
          Anything else?
        </label>
        <textarea
          id="draft-note"
          className="field__input"
          rows={2}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="Optional. Goes to Claude with the answers: “Keep the first version small”, “US-003 is out of scope”…"
          disabled={disabled}
        />
      </div>
      <div className="field__actions">
        <button type="submit" className="button button--primary" disabled={disabled || missing > 0}>
          <Icon name="check" />
          {sending ? 'Sending…' : 'Send answers'}
        </button>
        {anyRecommendation && (
          <button type="button" className="button" onClick={useRecommendations} disabled={disabled}>
            Use all recommendations
          </button>
        )}
        {missing > 0 && (
          <span className="field__hint">
            {missing} {missing === 1 ? 'question still needs' : 'questions still need'} an answer.
          </span>
        )}
      </div>
    </form>
  );
}

function QuestionCard({
  number,
  question,
  choice,
  disabled,
  onChoose,
}: {
  readonly number: number;
  readonly question: PlanningQuestion;
  readonly choice: CardChoice;
  readonly disabled: boolean;
  readonly onChoose: (choice: CardChoice) => void;
}) {
  const name = `draft-question-${question.id}`;
  const freeText = question.options.length === 0;
  return (
    <fieldset className="draft-question" disabled={disabled}>
      <legend className="draft-question__title">
        {number}. {question.question}
      </legend>
      {question.context !== null && <p className="muted">{question.context}</p>}
      {!freeText && (
        <div className="draft-question__options" role="radiogroup">
          {question.options.map((option, index) => (
            <label className="radio" key={`${String(index)}:${option}`}>
              <input
                type="radio"
                name={name}
                checked={choice.option === index}
                onChange={() => onChoose({ option: index, other: choice.other })}
              />
              <span>
                {option} {option === question.recommendation && <Badge tone="ready">recommended</Badge>}
              </span>
            </label>
          ))}
          <label className="radio">
            <input type="radio" name={name} checked={choice.option === 'other'} onChange={() => onChoose({ option: 'other', other: choice.other })} />
            <span>Something else</span>
          </label>
        </div>
      )}
      {(freeText || choice.option === 'other') && (
        <textarea
          className="field__input"
          rows={2}
          aria-label={`Your answer to question ${String(number)}`}
          value={choice.other}
          onChange={(event) => onChoose({ option: 'other', other: event.target.value })}
          placeholder={freeText && question.recommendation !== null ? question.recommendation : 'Your answer, in your own words.'}
        />
      )}
      {freeText && question.recommendation !== null && (
        <p className="field__hint">
          <strong>It would go with:</strong> {question.recommendation}{' '}
          {choice.other.trim() === '' && (
            <button type="button" className="link link--button" onClick={() => onChoose({ option: 'other', other: question.recommendation ?? '' })}>
              Use this
            </button>
          )}
        </p>
      )}
    </fieldset>
  );
}

function ReviseForm({
  disabled,
  sending,
  onSend,
}: {
  readonly disabled: boolean;
  readonly sending: boolean;
  readonly onSend: (note: string) => void;
}) {
  const [note, setNote] = useState('');
  const send = (event: FormEvent): void => {
    event.preventDefault();
    if (!disabled && note.trim() !== '') onSend(note.trim());
  };
  return (
    <form className="field" onSubmit={send}>
      <label className="field__label" htmlFor="draft-revise">
        Request changes
      </label>
      <textarea
        id="draft-revise"
        className="field__input"
        rows={3}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        placeholder="Split US-002 in two, and leave the admin screen for a later session."
        disabled={disabled}
      />
      <div className="field__actions">
        <button type="submit" className="button" disabled={disabled || note.trim() === ''}>
          <Icon name="pencil" />
          {sending ? 'Sending…' : 'Send changes'}
        </button>
      </div>
    </form>
  );
}

/** chief-web's test story (docs/testing.md); the server's `isTestStory`. */
const TEST_STORY = /^TEST-\d+$/i;

const TEST_OUTCOME: Record<TestOutcome, { label: string; tone: Tone }> = {
  passed: { label: 'passed', tone: 'done' },
  failed: { label: 'failed', tone: 'danger' },
  not_possible: { label: 'could not be tested', tone: 'wait' },
};

const CHECK_TONE: Record<TestReport['checks'][number]['result'], Tone> = {
  passed: 'done',
  failed: 'danger',
  skipped: 'neutral',
};

/** What the test story found in the running app, with its screenshots. */
function TestReportPanel({ sessionId, version }: { readonly sessionId: string; readonly version: string }) {
  const [stored, setStored] = useState<StoredTestReport | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchTestReport(sessionId, controller.signal)
      .then((loaded) => {
        setStored(loaded);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        if (redirectIfUnauthorised(cause)) return;
        setError(describeError(cause));
      });
    return () => controller.abort();
  }, [sessionId, version]);

  const outcome = stored === null || stored === undefined ? null : TEST_OUTCOME[stored.outcome];
  return (
    <Panel
      title="Test in the running app"
      icon="check-circle"
      meta={outcome === null ? undefined : <Badge tone={outcome.tone}>{outcome.label}</Badge>}
    >
      {error !== null && <Notice kind="error">Could not load the test report: {error}</Notice>}
      {error === null && stored === undefined && <Skeleton lines={3} />}
      {error === null && stored === null && (
        <p className="muted">
          No report yet. The test story runs after every other story is done: it starts the app, tries the change in a
          browser, fixes what it finds broken and reports here with screenshots.
        </p>
      )}
      {stored !== null && stored !== undefined && <TestReportBody sessionId={sessionId} stored={stored} />}
    </Panel>
  );
}

function TestReportBody({ sessionId, stored }: { readonly sessionId: string; readonly stored: StoredTestReport }) {
  const { report } = stored;
  return (
    <div className="stack">
      <p>{report.summary}</p>
      <Facts
        items={[
          { label: 'Story', value: `${stored.storyId}, attempt ${String(stored.attempt)}`, mono: true },
          { label: 'Reported', value: localTime(stored.reportedAt) },
          ...(report.environment === null ? [] : [{ label: 'Started with', value: report.environment }]),
        ]}
      />
      {report.checks.length > 0 && (
        <ul className="test-report__checks">
          {report.checks.map((check, index) => (
            <li className="test-report__check" key={`${String(index)}-${check.name}`}>
              <span className="test-report__check-head">
                <Badge tone={CHECK_TONE[check.result]}>{check.result}</Badge>
                <strong>{check.name}</strong>
              </span>
              {check.details !== null && <span className="test-report__details">{check.details}</span>}
            </li>
          ))}
        </ul>
      )}
      {report.fixes.length > 0 && (
        <div className="stack">
          <strong>Fixed while testing</strong>
          <ul>
            {report.fixes.map((fix, index) => (
              <li key={`${String(index)}-${fix}`}>{fix}</li>
            ))}
          </ul>
        </div>
      )}
      {report.screenshots.length > 0 && (
        <div className="test-report__shots">
          {report.screenshots.map((shot) => {
            const url = testScreenshotUrl(sessionId, shot.file);
            return (
              <figure className="test-report__shot" key={shot.file}>
                <a href={url} target="_blank" rel="noreferrer">
                  <img src={url} alt={shot.caption ?? shot.file} loading="lazy" />
                </a>
                <figcaption>{shot.caption ?? shot.file}</figcaption>
              </figure>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** The drafted PRD as stories, re-read whenever the draft or the file changes. */
function DraftPrdPreview({ sessionId, version }: { readonly sessionId: string; readonly version: string }) {
  const [prd, setPrd] = useState<SessionPrd | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchPrd(sessionId, controller.signal)
      .then((loaded) => {
        setPrd(loaded);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        if (redirectIfUnauthorised(cause)) return;
        setError(describeError(cause));
      });
    return () => controller.abort();
  }, [sessionId, version]);

  if (error !== null) return <Notice kind="error">Could not load the PRD: {error}</Notice>;
  if (prd === null) return <Skeleton lines={4} />;
  if (!prd.status.exists) return <Notice kind="warn">The planner finished, but no PRD was written.</Notice>;

  return (
    <div className="stack">
      {prd.project !== null && <strong>{prd.project}</strong>}
      {prd.description !== null && <p className="muted">{prd.description}</p>}
      {!prd.status.parses && <PrdErrors errors={prd.status.errors} />}
      {prd.stories.map((story) => (
        <div className="draft-prd__story" key={story.id}>
          <span>
            <span className="mono muted">{story.id}</span> <strong>{story.title}</strong>
          </span>
          {story.description !== '' && <span className="muted">{story.description}</span>}
          {story.acceptanceCriteria.length > 0 && (
            <details className="disclosure">
              <summary className="disclosure__summary">
                <Icon name="chevron-right" />
                {story.acceptanceCriteria.length} acceptance {story.acceptanceCriteria.length === 1 ? 'criterion' : 'criteria'}
              </summary>
              <ul className="disclosure__body">
                {story.acceptanceCriteria.map((criterion, index) => (
                  <li key={`${String(index)}:${criterion.text}`}>{criterion.text}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      ))}
      {prd.openQuestions.length > 0 && (
        <Notice kind="warn">
          The PRD still lists {prd.openQuestions.length} open {prd.openQuestions.length === 1 ? 'question' : 'questions'} under{' '}
          <code className="mono">## Open Questions</code>.
        </Notice>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ PRD */

function PrdPanel({ prd }: { readonly prd: PrdStatus }) {
  const state = !prd.exists ? 'missing' : prd.parses ? 'ok' : 'broken';
  return (
    <Panel
      title="PRD"
      icon="file"
      meta={
        <Badge tone={state === 'ok' ? 'ready' : state === 'broken' ? 'danger' : 'neutral'}>
          {state === 'missing' ? 'not written' : state === 'ok' ? 'parses' : 'does not parse'}
        </Badge>
      }
    >
      <Facts
        items={[
          { label: 'File', value: prd.path, mono: true },
          ...(prd.exists
            ? [
                { label: 'Stories', value: prd.storyCount },
                { label: 'Open questions', value: prd.openQuestions },
                { label: 'Written', value: prd.updatedAt === null ? 'unknown' : localTime(prd.updatedAt) },
              ]
            : []),
        ]}
      />
      {!prd.exists && <p className="field__hint">Claude writes it during planning; this updates on its own as soon as the file appears.</p>}
      {prd.exists && !prd.parses && <PrdErrors errors={prd.errors} />}
    </Panel>
  );
}

function PrdErrors({ errors, title }: { readonly errors: readonly PrdParseError[]; readonly title?: string }) {
  return (
    <div className="prd-errors" role="alert">
      {title !== undefined && <p className="prd-errors__title">{title}</p>}
      <ul className="prd-errors__list">
        {errors.map((error) => (
          <li key={`${String(error.line)}-${error.message}`}>
            {error.line > 0 && <span className="mono muted">line {error.line} · </span>}
            {error.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

/* --------------------------------------------------------------- stories */

/**
 * What the parallel scheduler is doing (async stories US-012): how many of the
 * session's places are taken, how many stories wait on the operator, and
 * where the dependency plan came from. Nothing until a plan exists.
 */
function PlanLine({ build, limit }: { readonly build: Build; readonly limit: number }) {
  if (build.planSource === null) return null;
  if (build.planSource === 'fallback') {
    return (
      <p className="plan-line muted">
        plan: sequential fallback — {build.planReason ?? 'no reason given'}
      </p>
    );
  }
  const running = build.storyPlan.filter((story) => story.state === 'running' || story.state === 'merging').length;
  const waiting = build.storyPlan.filter((story) => story.state === 'deciding').length;
  return (
    <p className="plan-line muted">
      Running {running} of {limit}
      {waiting > 0 && ` · ${String(waiting)} waiting on you`} · plan by agent
    </p>
  );
}

const STORY_PLAN_TONE: Record<StoryPlanState, Tone> = {
  'waiting on dependencies': 'neutral',
  ready: 'ready',
  running: 'active',
  merging: 'active',
  deciding: 'wait',
  blocked: 'danger',
  done: 'done',
};

function StoryList({
  stories,
  currentStoryId,
  plan,
}: {
  readonly stories: readonly Story[];
  readonly currentStoryId: string | null;
  /** Each story's place in a parallel build; null builds one at a time, as before. */
  readonly plan: readonly StoryPlan[] | null;
}) {
  if (stories.length === 0) return <p className="muted">No stories parsed yet.</p>;
  const planned = new Map((plan ?? []).map((entry) => [entry.storyId, entry]));
  return (
    <ol className="stories">
      {stories.map((story) => {
        const entry = plan === null ? undefined : planned.get(story.storyId);
        const current = entry === undefined ? story.storyId === currentStoryId : entry.state === 'running' || entry.state === 'merging';
        return (
          <li className={`story${current ? ' story--current' : ''} story--${STORY_TONE[story.status]}`} key={story.storyId}>
            <span className="story__marker">
              {story.status === 'done' ? <Icon name="check" /> : current ? <span className="dot dot--active dot--pulse" /> : <span className="dot dot--neutral" />}
            </span>
            <span className="story__id mono">{story.storyId}</span>
            <span className="story__title">
              {story.title}
              {current && entry === undefined && <span className="story__now"> · running now</span>}
              {entry !== undefined && entry.dependsOn.length > 0 && (
                <span className="story__deps">Depends on {entry.dependsOn.join(', ')}</span>
              )}
            </span>
            <span className="story__aside mono">
              {entry !== undefined && (
                <Badge tone={STORY_PLAN_TONE[entry.state]} pulse={entry.state === 'running'}>
                  {entry.state}
                  {entry.attempts > 0 && ` · attempt ${String(entry.attempts + 1)}`}
                </Badge>
              )}{' '}
              {story.commitSha === null ? <span className="muted">P{story.priority}</span> : story.commitSha.slice(0, 7)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/* --------------------------------------------------------------- failure */

function FailurePanel({
  error,
  stage,
  stories,
  retryIsDelivery,
}: {
  readonly error: string | null;
  readonly stage: FailureStage | null;
  readonly stories: readonly Story[];
  readonly retryIsDelivery: boolean;
}) {
  const outstanding = stories.filter((story) => story.status !== 'done').length;
  return (
    <Panel
      title={stage === null ? 'This session failed' : `Failed at ${failureStageLabel(stage)}`}
      icon="x-circle"
      tone="danger"
    >
      {error === null ? (
        <p className="muted">No reason was recorded. The agent log below is the next place to look.</p>
      ) : (
        <pre className="output output--wrap">{error}</pre>
      )}
      <p className="field__hint">
        {stage === 'review'
          ? 'Every story is committed and the pull request is open, so nothing is rebuilt and nothing is pushed again: the retry re-runs only the code review.'
          : retryIsDelivery
            ? 'Every story is committed, so nothing is rebuilt: the retry re-runs only the push and the pull request, and adopts an existing pull request for this branch rather than opening a second one.'
            : stage === 'container_lost'
              ? `The workspace is on the data volume, not in the container that was lost. The retry starts a fresh container on the same clone and resumes at the first story that is not done${outstanding === 0 ? '.' : ` (${String(outstanding)} left).`}`
              : `Nothing committed is lost. The retry resumes from the PRD: every story already marked done is skipped${outstanding === 0 ? '.' : `, so ${String(outstanding)} ${outstanding === 1 ? 'is' : 'are'} left to run.`}`}
      </p>
    </Panel>
  );
}

/* -------------------------------------------------------------- decision */

/**
 * The question the build agent stopped to ask (decisions US-010).
 *
 * It sits above everything else on the page, because while it stands nothing
 * else on the page is going to change: the agent is alive in its container
 * with the story half-built, holding its build slot, waiting. Two ways out,
 * and the card is built around the fact that most questions only need the
 * first: type the decision and send it, or open a read-only Claude on the
 * question and work it out first.
 *
 * What the card is careful about is the difference between a question and the
 * record of one. Once the agent has gone — a restart, a stopped build — the
 * row is still worth reading and there is nothing left to answer, so the form
 * goes and the reason takes its place.
 */
function DecisionPanel({
  decision,
  discussable,
  planning,
  busy,
  onAnswer,
  onDiscuss,
  onCloseDiscussion,
}: {
  readonly decision: Decision;
  readonly discussable: boolean;
  readonly planning: Planning;
  readonly busy: Busy;
  readonly onAnswer: (answer: string) => void;
  readonly onDiscuss: () => void;
  readonly onCloseDiscussion: () => void;
}) {
  const [answer, setAnswer] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);
  const [now, setNow] = useState(() => Date.now());
  // Its own second-by-second timer, like the hold's: the deadline is the one
  // thing on this card that moves on its own.
  useEffect(() => {
    if (decision.waitingUntil === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [decision.waitingUntil]);

  // A fresh question gets a fresh box: the draft belongs to the question it
  // was being typed into, not to the panel.
  useEffect(() => {
    setAnswer('');
  }, [decision.id]);

  const discussing = discussable && planning.mode === 'decide' && planning.terminalId !== null;
  const expired = decision.waitingUntil !== null && new Date(decision.waitingUntil).getTime() <= now;
  const canSend = decision.waiting && !expired && answer.trim() !== '' && busy === null;

  const send = (event: FormEvent): void => {
    event.preventDefault();
    if (canSend) onAnswer(answer.trim());
  };

  /** Puts an option in the box rather than sending it: it is a draft, not a vote. */
  const choose = (option: string): void => {
    setAnswer(option);
    box.current?.focus();
  };

  return (
    <Panel
      title={decision.storyId === null ? 'Needs your decision' : `${decision.storyId} needs your decision`}
      icon="comment"
      tone="warn"
      meta={
        decision.waitingUntil !== null && !expired ? (
          <span className="panel__meta mono hold-clock" title="How long the agent waits before carrying on without you">
            {countdown(decision.waitingUntil, now)}
          </span>
        ) : (
          <Badge tone={decision.waiting ? 'wait' : 'neutral'}>{decision.waiting ? 'waiting' : 'no longer waiting'}</Badge>
        )
      }
      actions={
        discussing ? (
          <button type="button" className="button button--quiet" onClick={onCloseDiscussion} disabled={busy !== null}>
            {busy === 'stop' ? 'Closing…' : 'Close discussion'}
          </button>
        ) : (
          decision.waiting &&
          discussable && (
            <button type="button" className="button" onClick={onDiscuss} disabled={busy !== null}>
              <Icon name="terminal" />
              {busy === 'discuss' ? 'Opening…' : 'Discuss this'}
            </button>
          )
        )
      }
    >
      <p className="decision__question">{decision.question}</p>

      {decision.context !== null && <p className="muted">{decision.context}</p>}

      {decision.options.length > 0 && (
        <div className="field">
          <span className="field__label">What it offered</span>
          <div className="quick-questions">
            {decision.options.map((option, index) => (
              <button
                // Options are free text and may repeat, so the text alone is no key.
                key={`${String(index)}:${option}`}
                type="button"
                className="button button--small"
                onClick={() => choose(option)}
                disabled={!decision.waiting || busy !== null}
              >
                {option}
              </button>
            ))}
          </div>
          <p className="field__hint">Puts the option in the box below; say why, or change it, before you send.</p>
        </div>
      )}

      {decision.recommendation !== null && (
        <p className="field__hint">
          <strong>It would choose:</strong> {decision.recommendation}
        </p>
      )}

      {decision.waiting ? (
        <form className="field" onSubmit={send}>
          <label className="field__label" htmlFor={`decision-answer-${decision.id}`}>
            Your decision
          </label>
          <textarea
            ref={box}
            id={`decision-answer-${decision.id}`}
            className="field__input"
            rows={3}
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            placeholder="Keep the old sync API as a deprecated shim for one release, and say so in the PRD."
          />
          <div className="field__actions">
            <button type="submit" className="button button--primary" disabled={!canSend}>
              <Icon name="check" />
              {busy === 'answer' ? 'Sending…' : 'Send decision'}
            </button>
          </div>
          <p className="field__hint">
            It goes to the agent as you wrote it, and the build carries on from where it stopped —{' '}
            {decision.storyId === null ? 'the story it was on' : decision.storyId} keeps the iteration and the retries it
            had. Nothing is lost while it waits: the iteration’s clock is stopped. If nobody answers, the agent takes the
            most conservative option, writes the question into the PRD’s open questions and finishes the story on that
            basis.
          </p>
        </form>
      ) : (
        <Notice kind="info">
          <strong>Nothing is waiting for this answer any more.</strong> The agent that asked it has gone — the build was
          stopped, or chief-web restarted under it — so the question is a record of what it wanted to know. Retrying the
          build starts a fresh iteration, which can ask again if it still needs to.
        </Notice>
      )}

      {discussing && (
        <Suspense fallback={<Skeleton lines={6} />}>
          <TerminalPane terminalId={planning.terminalId ?? ''} size="tall" />
        </Suspense>
      )}
    </Panel>
  );
}

/* ------------------------------------------------------------------ hold */

function HoldPanel({ until }: { readonly until: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  // Its own timer rather than the page's poll: this is the one number on the
  // page whose whole job is to keep moving.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);
  const due = until !== null && new Date(until).getTime() <= now;
  return (
    <Panel
      title="Paused on Claude’s usage limit"
      icon="clock"
      tone="warn"
      meta={until !== null && !due && <span className="panel__meta mono hold-clock">{countdown(until, now)}</span>}
    >
      <p>
        {until === null
          ? 'This session is held until Claude will take work again. It keeps its build slot and starts itself when the hold lifts; nothing has been lost.'
          : due
            ? 'The hold has expired: this session goes back to building at the next check, within a minute. Everything it had committed is still committed.'
            : `The build is paused, not stuck. It carries on by itself at ${localTime(until)}, on the same story, in the same container, with everything already committed.`}
      </p>
      <p className="field__hint">
        The wait is an hour from the refusal, because the refusal does not say how much of the rolling window is left. If you
        know the limit has lifted, “Resume now” puts every held session back to work. “Stop build” returns this one to
        ready and keeps every commit.
      </p>
    </Panel>
  );
}

/* -------------------------------------------------------------- schedule */

function SchedulePanel({
  session,
  busy,
  onSave,
}: {
  readonly session: SessionData;
  readonly busy: Busy;
  readonly onSave: (at: string | null) => void;
}) {
  const schedulable = session.status === 'pending' || session.status === 'ready';
  const stored = (at: string | null): { day: string; time: string } => (at === null ? { day: '', time: '' } : toLocalInputParts(at));
  const [value, setValue] = useState(stored(session.scheduledStartAt));
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The stored value the field was last synced with, so a poll cannot fight typing. */
  const [known, setKnown] = useState(session.scheduledStartAt);
  if (known !== session.scheduledStartAt) {
    setKnown(session.scheduledStartAt);
    setValue(stored(session.scheduledStartAt));
  }

  if (!schedulable && session.scheduledStartAt === null) return null;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const at = fromLocalParts(value.day, value.time);
    if (at === null) {
      setError(value.day === '' ? 'Pick a day as well as a time.' : 'Write the time as HH:mm on a 24-hour clock, such as 07:30.');
      return;
    }
    setError(null);
    setEditing(false);
    onSave(at);
  };

  const scheduled = session.scheduledStartAt;
  return (
    <Panel
      title="Schedule"
      icon="calendar"
      meta={
        scheduled !== null && (
          <Badge tone={session.scheduleMissed ? 'danger' : 'wait'}>{session.scheduleMissed ? 'missed' : startsIn(scheduled)}</Badge>
        )
      }
      actions={
        schedulable &&
        !editing && (
          <button type="button" className="button button--small button--quiet" onClick={() => setEditing(true)} disabled={busy !== null}>
            <Icon name="pencil" />
            {scheduled === null ? 'Set' : 'Change'}
          </button>
        )
      }
    >
      {!editing && (
        <p className={scheduled === null ? 'muted' : undefined}>
          {scheduled === null
            ? 'Starts when you press “Start build”.'
            : `Builds at ${localTime(scheduled)}.${schedulable ? '' : ` The schedule cannot change once a session is ${session.status}.`}`}
        </p>
      )}
      {editing && (
        <form className="form form--tight" onSubmit={submit}>
          <div className="field__pair">
            <input
              className="field__input"
              type="date"
              value={value.day}
              onChange={(event) => setValue({ ...value, day: event.target.value })}
              aria-label="Day the build starts"
              autoFocus
            />
            <input
              className="field__input field__input--narrow"
              type="text"
              inputMode="numeric"
              placeholder="HH:mm"
              maxLength={5}
              value={value.time}
              onChange={(event) => setValue({ ...value, time: event.target.value })}
              onBlur={() => {
                const tidy = normaliseTime(value.time);
                if (tidy !== null) setValue({ ...value, time: tidy });
              }}
              aria-label="Time the build starts, 24-hour clock"
              aria-invalid={value.time !== '' && normaliseTime(value.time) === null}
            />
          </div>
          <p className="field__hint">
            Your timezone, 24-hour clock. The session has to be ready by then; a schedule that passes while it is still being
            planned is missed. If every build slot is taken, it queues.
          </p>
          {error !== null && <Notice kind="error">{error}</Notice>}
          <div className="field__actions">
            <button type="submit" className="button button--small button--primary" disabled={busy !== null}>
              {busy === 'schedule' ? 'Saving…' : 'Save'}
            </button>
            {scheduled !== null && (
              <button
                type="button"
                className="button button--small button--quiet"
                onClick={() => {
                  setEditing(false);
                  setValue({ day: '', time: '' });
                  onSave(null);
                }}
                disabled={busy !== null}
              >
                Clear schedule
              </button>
            )}
            <button type="button" className="button button--small button--quiet" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </Panel>
  );
}


/**
 * Where a session in the draft chain has got to (US-007).
 *
 * The pull request exists from the start of this, which is why the panel
 * always links to it — it is a draft, so nobody can merge it by accident, and
 * reading along while the review runs is the point of opening it early.
 */
function DraftPanel({ status, prUrl }: { readonly status: 'reviewing' | 'fixing'; readonly prUrl: string | null }) {
  return (
    <Panel
      title={status === 'reviewing' ? 'Reviewing the draft pull request' : 'Fixing the review feedback'}
      icon="comment"
      meta={<Badge tone="review">draft</Badge>}
    >
      <p>
        {status === 'reviewing'
          ? 'Every story is done and the pull request is open as a draft. The code review is running on it now; the pull request is marked ready for review once the review — and any feedback run it starts — is over.'
          : 'The code review found things to fix, so a feedback run is answering its comments on the draft. The pull request is marked ready for review as soon as that run is over.'}
      </p>
      {prUrl !== null && (
        <p className="field__hint">
          <a href={prUrl} target="_blank" rel="noreferrer">
            Follow along on GitHub <Icon name="link-external" />
          </a>
        </p>
      )}
    </Panel>
  );
}

/* ---------------------------------------------------------- pull request */

/**
 * Why the pull-request flag is frozen, per status — the mirror of the
 * server's guard (US-008). A session with a pull request URL is frozen too.
 */
const OPEN_PULL_REQUEST_LOCKED: Partial<Record<SessionData['status'], string>> = {
  reviewing: 'the pull request is open and the review is running.',
  fixing: 'the pull request is open and its review feedback is being fixed.',
  finished: 'this session has finished, so its delivery is over.',
  'pr-open': 'the pull request is already open.',
  merged: 'the pull request has already been merged.',
};

/**
 * Whether delivery opens a pull request after pushing the branch (US-008).
 * Changeable until the pull request exists, so a failed pull request can be
 * given up on and the session retried as a push only.
 */
function OpenPullRequestPanel({
  session,
  busy,
  onToggle,
}: {
  readonly session: SessionData;
  readonly busy: Busy;
  readonly onToggle: (openPullRequest: boolean) => void;
}) {
  const locked =
    OPEN_PULL_REQUEST_LOCKED[session.status] ??
    (session.prUrl === null ? undefined : 'the pull request has already been opened.');
  return (
    <Panel
      title="Pull request"
      icon="git-pull-request"
      meta={
        <Badge tone={session.openPullRequest ? 'ready' : 'neutral'}>{session.openPullRequest ? 'on' : 'off'}</Badge>
      }
    >
      <label className="checkbox">
        <input
          type="checkbox"
          checked={session.openPullRequest}
          disabled={locked !== undefined || busy !== null}
          onChange={(event) => onToggle(event.target.checked)}
        />
        Open pull request
      </label>
      <p className="field__hint">
        {locked !== undefined
          ? `The pull request can no longer be turned ${session.openPullRequest ? 'off' : 'on'}: ${locked}`
          : 'When this is off, the feature branch is still pushed but no pull request is opened.'}
      </p>
    </Panel>
  );
}

/* ----------------------------------------------------------- code review */

/**
 * Why the flag is frozen, per status — the mirror of the server's own guard
 * (US-007). A status that is missing here is one the toggle still works in.
 */
const CODE_REVIEW_LOCKED: Partial<Record<SessionData['status'], string>> = {
  reviewing: 'the pull request is open as a draft and the review is running.',
  fixing: 'the pull request is open as a draft and its review feedback is being fixed.',
  finished: 'this session has finished, so its pull request has already been opened.',
  'pr-open': 'the pull request is already open and any review of it has run.',
  merged: 'the pull request has already been merged.',
};

/**
 * Whether this session's pull request is reviewed automatically (US-005).
 * Changeable right up to the moment the pull request is opened, because that
 * is when the flag decides something; every status from there on refuses the
 * toggle server-side too (US-007).
 */
function CodeReviewPanel({
  session,
  busy,
  onToggle,
}: {
  readonly session: SessionData;
  readonly busy: Busy;
  readonly onToggle: (codeReview: boolean) => void;
}) {
  const locked = CODE_REVIEW_LOCKED[session.status];
  return (
    <Panel
      title="Code review"
      icon="comment"
      meta={<Badge tone={session.codeReview ? 'ready' : 'neutral'}>{session.codeReview ? 'on' : 'off'}</Badge>}
    >
      <label className="checkbox">
        <input
          type="checkbox"
          checked={session.codeReview}
          disabled={locked !== undefined || busy !== null}
          onChange={(event) => onToggle(event.target.checked)}
        />
        Review this session’s pull request
      </label>
      <p className="field__hint">
        {locked !== undefined
          ? `The review can no longer be turned ${session.codeReview ? 'off' : 'on'}: ${locked}`
          : 'The review runs automatically after the pull request is created and posts its comments to GitHub.'}
      </p>
    </Panel>
  );
}

/* ------------------------------------------------------- thinking effort */

/**
 * Why the effort is frozen, per status — the mirror of the server's
 * `EFFORT_LOCKED` (US-005): no agent runs for these sessions again.
 */
const EFFORT_LOCKED: Partial<Record<SessionData['status'], string>> = {
  finished: 'this session has finished, so no agent will run for it again.',
  merged: 'the pull request has been merged, so no agent will run for this session again.',
};

/**
 * The thinking effort this session's planning and build run at (US-008). The
 * select saves on change; the badge shows what actually applies — the
 * session's own level, else the Settings default, else Claude Code's own.
 */
function EffortPanel({
  session,
  onSaved,
}: {
  readonly session: SessionData;
  readonly onSaved: (session: SessionData) => void;
}) {
  /** `undefined` while the Settings default is loading or could not be read; `null` when there is none. */
  const [defaultEffort, setDefaultEffort] = useState<EffortLevel | null | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchSettings(controller.signal)
      .then((settings) => setDefaultEffort(settings.defaultEffort))
      .catch(() => {
        // Without the default the badge just says "default"; nothing to report.
      });
    return () => controller.abort();
  }, []);

  const locked = EFFORT_LOCKED[session.status];
  const effective = session.effort ?? (defaultEffort === undefined ? 'default' : (defaultEffort ?? 'CLI default'));

  const onChange = (value: EffortLevel | ''): void => {
    const effort = value === '' ? null : value;
    setSaving(true);
    setMessage(null);
    setError(null);
    setSessionEffort(session.id, effort)
      .then((next) => {
        onSaved(next);
        setMessage(
          next.effort === null
            ? 'Saved: this session now follows the default from Settings.'
            : `Saved: this session now runs at ${next.effort} effort.`,
        );
      })
      .catch((cause: unknown) => {
        if (redirectIfUnauthorised(cause)) return;
        setError(describeError(cause));
      })
      .finally(() => setSaving(false));
  };

  return (
    <Panel title="Thinking effort" icon="zap" meta={<Badge tone={session.effort === null ? 'neutral' : 'ready'}>{effective}</Badge>}>
      <div className="field">
        <label className="field__label" htmlFor="session-page-effort">
          Effort for planning and build
        </label>
        <select
          id="session-page-effort"
          className="field__input"
          value={session.effort ?? ''}
          disabled={locked !== undefined || saving}
          onChange={(event) => onChange(event.target.value as EffortLevel | '')}
        >
          <option value="">
            {defaultEffort === undefined ? 'Default' : `Default (${defaultEffort ?? 'CLI default'})`}
          </option>
          {EFFORT_LEVELS.map((level) => (
            <option key={level} value={level}>
              {level}
            </option>
          ))}
        </select>
        <p className="field__hint">
          {locked !== undefined
            ? `The effort can no longer be changed: ${locked}`
            : session.effort === null
              ? 'Following the default from Settings.'
              : 'Set for this session; choose Default to follow the setting on the Settings page again.'}
          {locked === undefined && session.status === 'building'
            ? ' A build is running: a change applies from its next iteration.'
            : ''}
        </p>
      </div>
      {message !== null && <Notice kind="ok">{message}</Notice>}
      {error !== null && <Notice kind="error">{error}</Notice>}
    </Panel>
  );
}

/* ------------------------------------------------------ parallel stories */

/**
 * Why the parallel-story limit is frozen, per status — the mirror of the
 * server's `MAX_PARALLEL_STORIES_LOCKED` (async stories US-001): past the
 * story loop no story runs for the session again.
 */
const MAX_PARALLEL_STORIES_LOCKED: Partial<Record<SessionData['status'], string>> = {
  reviewing: 'its stories are built and the review is running.',
  fixing: 'its stories are built and the review feedback is being fixed.',
  finished: 'this session has finished, so no story will run for it again.',
  'pr-open': 'its stories are built and its pull request is open.',
  merged: 'its pull request has already been merged.',
};

/**
 * How many of this session's stories may build at the same time (async
 * stories US-002). The number saves when the field loses focus or on Enter;
 * a value the server refuses is reported as a toast and the field goes back
 * to the saved value.
 */
function ParallelStoriesPanel({
  session,
  onSaved,
}: {
  readonly session: SessionData;
  readonly onSaved: (session: SessionData) => void;
}) {
  const toast = useToast();
  const saved = session.maxParallelStories;
  /** What is typed, kept as text so the field can be cleared while editing. */
  const [draft, setDraft] = useState(String(saved));
  const [saving, setSaving] = useState(false);

  // A poll or another tab can change the saved value under the field.
  useEffect(() => setDraft(String(saved)), [saved]);

  const locked = MAX_PARALLEL_STORIES_LOCKED[session.status];

  const save = (): void => {
    if (saving) return;
    const trimmed = draft.trim();
    // Clearing the field is not a value: put the saved one back.
    if (trimmed === '' || Number(trimmed) === saved) {
      setDraft(String(saved));
      return;
    }
    setSaving(true);
    setSessionMaxParallelStories(session.id, Number(trimmed))
      .then((next) => {
        onSaved(next);
        setDraft(String(next.maxParallelStories));
        toast.ok(
          next.maxParallelStories === 1
            ? 'Saved: this session now builds one story after another.'
            : `Saved: up to ${next.maxParallelStories} stories of this session may build at the same time.`,
        );
      })
      .catch((cause: unknown) => {
        if (redirectIfUnauthorised(cause)) return;
        setDraft(String(saved));
        toast.error(describeError(cause));
      })
      .finally(() => setSaving(false));
  };

  return (
    <Panel title="Parallel stories" icon="tasklist" meta={<Badge tone={saved === 1 ? 'neutral' : 'ready'}>{saved === 1 ? '1 at a time' : `up to ${saved}`}</Badge>}>
      <form
        className="field"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <label className="field__label" htmlFor="session-page-max-parallel-stories">
          Stories building at once
        </label>
        <input
          id="session-page-max-parallel-stories"
          className="field__input"
          type="number"
          min={MIN_PARALLEL_STORIES}
          max={MAX_PARALLEL_STORIES}
          step={1}
          value={draft}
          disabled={locked !== undefined || saving}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={save}
        />
        <p className="field__hint">
          {locked !== undefined
            ? `The limit can no longer be changed: ${locked}`
            : 'How many stories may build at the same time. 1 builds one story after another.'}
          {locked === undefined && session.status === 'building'
            ? ' A build is running: a change applies from the next story it starts.'
            : ''}
        </p>
      </form>
    </Panel>
  );
}

/* --------------------------------------------------------- claude account */

/**
 * The Claude account this session's containers mount (multiple accounts
 * US-012). The picker saves on change and shares the effort's lock: once no
 * agent runs for the session again, its account no longer matters. The badge
 * names the account the session actually runs on.
 */
function AccountPanel({
  session,
  onSaved,
}: {
  readonly session: SessionData;
  readonly onSaved: (session: SessionData) => void;
}) {
  const { claude, stats } = useAppData();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const locked = EFFORT_LOCKED[session.status];
  const nameOf = (id: string): string => {
    const account = claude?.accounts.find((candidate) => candidate.id === id);
    return account === undefined ? `Account ${id.slice(0, 8)}` : claudeAccountName(account);
  };

  const failover = session.failoverClaudeAccountId ?? null;
  const effective = session.effectiveClaudeAccountId;
  const runningOn = failover ?? effective;
  const heldUntil =
    failover !== null && effective !== null
      ? (stats?.accounts.find((account) => account.id === effective)?.holdUntil ?? null)
      : null;

  const onChange = (claudeAccountId: string | null): void => {
    const hadContainer = session.containerId !== null;
    setSaving(true);
    setError(null);
    setSessionClaudeAccount(session.id, claudeAccountId)
      .then((next) => {
        onSaved(next);
        const name = next.automaticClaudeAccount
          ? 'an automatically chosen account'
          : next.effectiveClaudeAccountId === null
            ? 'the default account'
            : nameOf(next.effectiveClaudeAccountId);
        toast.ok(
          hadContainer
            ? `Saved: ${name} is used from the next agent run; the current container is restarted first.`
            : `Saved: this session now runs on ${name}.`,
        );
      })
      .catch((cause: unknown) => {
        if (redirectIfUnauthorised(cause)) return;
        setError(describeError(cause));
      })
      .finally(() => setSaving(false));
  };

  return (
    <Panel
      title="Claude account"
      icon="key"
      meta={
        runningOn === null ? (
          session.automaticClaudeAccount ? <Badge>automatic</Badge> : <Badge tone="danger">no account</Badge>
        ) : (
          <Badge tone={failover !== null ? 'wait' : session.claudeAccountId === null ? 'neutral' : 'ready'}>{nameOf(runningOn)}</Badge>
        )
      }
    >
      <div className="field">
        <label className="field__label" htmlFor="session-page-claude-account">
          Account for planning and build
        </label>
        <AccountPicker
          id="session-page-claude-account"
          value={session.claudeAccountId}
          onChange={onChange}
          accounts={claude?.accounts ?? []}
          defaultAccountId={claude?.defaultAccountId ?? null}
          disabled={locked !== undefined || saving || claude === null}
        />
        <p className="field__hint">
          {locked !== undefined
            ? `The account can no longer be changed: ${locked}`
            : session.automaticClaudeAccount
              ? runningOn === null
                ? 'Chosen automatically at the next agent run: the account with the most room.'
                : `Chosen automatically: running on ${nameOf(runningOn)} until its 5-hour window is nearly used up.`
              : session.claudeAccountId === null
                ? 'Following the default account from Settings.'
                : claude?.defaultIsExplicit === false
                  ? 'Set for this session; choose Automatic to let chief-web pick the account again.'
                  : 'Set for this session; choose Default to follow the default account from Settings again.'}
        </p>
      </div>
      {failover !== null && effective !== null && (
        <p className="muted">
          Running on {nameOf(failover)} while {nameOf(effective)} is on hold
          {heldUntil === null ? '.' : ` until ${localTime(heldUntil)}.`}
        </p>
      )}
      {error !== null && <Notice kind="error">{error}</Notice>}
    </Panel>
  );
}

/**
 * "Builds after" (docs/sessions.md#building-after-another-session): the
 * session this one builds after, and the ones that build after it. A parent
 * can be chosen until the first build starts; it can be removed until the pull
 * request is merged.
 */
function ParentPanel({
  session,
  onSaved,
}: {
  readonly session: SessionData;
  readonly onSaved: (session: SessionData) => void;
}) {
  const toast = useToast();
  const { sessions, refresh } = useAppData();
  const [saving, setSaving] = useState(false);
  const parent = session.parent;
  const editable = session.stackedOn === null && (session.status === 'pending' || session.status === 'ready');
  // Its own descendants cannot become its parent: that would be a loop.
  const descendants = new Set<string>();
  const collect = (id: string): void => {
    for (const candidate of sessions ?? []) {
      if (candidate.parent?.id === id && !descendants.has(candidate.id)) {
        descendants.add(candidate.id);
        collect(candidate.id);
      }
    }
  };
  collect(session.id);
  const choices = (sessions ?? []).filter(
    (candidate) =>
      candidate.repositoryId === session.repositoryId &&
      candidate.id !== session.id &&
      candidate.status !== 'merged' &&
      !descendants.has(candidate.id),
  );

  const save = (parentSessionId: string | null): void => {
    setSaving(true);
    setSessionParent(session.id, parentSessionId)
      .then((next) => {
        onSaved(next);
        void refresh();
        toast.ok(
          next.parent === null
            ? 'Saved: this session builds on its own.'
            : `Saved: this session builds after ${next.parent.name}.`,
        );
      })
      .catch((cause: unknown) => {
        if (redirectIfUnauthorised(cause)) return;
        toast.error(describeError(cause));
      })
      .finally(() => setSaving(false));
  };

  const state =
    parent === null
      ? null
      : session.waitingForParent
        ? `Starts by itself once ${parent.name} is built (it is ${parent.status} now), from its branch.`
        : session.draftHeldForParent
          ? `Its pull request targets ${parent.featureBranch} and stays a draft until ${parent.name} is merged. Then chief-web merges ${session.prTargetBranch} in, moves it to ${session.prTargetBranch} and marks it ready.`
          : session.stackedOn === parent.featureBranch
            ? `Built on top of ${parent.featureBranch}.`
            : parent.status === 'merged'
              ? `${parent.name} is merged, so this session starts from ${session.baseBranch}.`
              : `Starts once ${parent.name} is built, from its branch. Its pull request stays a draft until that one is merged.`;

  return (
    <Panel
      title="Builds after"
      icon="git-branch"
      meta={parent === null ? <Badge tone="neutral">on its own</Badge> : <StatusBadge session={parent} />}
    >
      {parent !== null && (
        <p>
          <Link className="link link--strong" href={sessionPath(parent.id)}>
            {parent.name}
          </Link>{' '}
          <span className="muted mono">{parent.featureBranch}</span>
        </p>
      )}
      {state !== null && <p className="field__hint">{state}</p>}
      {editable ? (
        <div className="field">
          <label className="field__label" htmlFor="session-page-parent">
            Session to build after
          </label>
          <select
            id="session-page-parent"
            className="field__input"
            value={parent?.id ?? ''}
            disabled={saving || sessions === null}
            onChange={(event) => save(event.target.value === '' ? null : event.target.value)}
          >
            <option value="">Nothing: builds on its own</option>
            {choices.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name} · {candidate.status}
              </option>
            ))}
          </select>
          <p className="field__hint">Can be changed until the build starts.</p>
        </div>
      ) : (
        parent !== null &&
        session.status !== 'merged' && (
          <button type="button" className="button button--small" disabled={saving} onClick={() => save(null)}>
            {saving ? 'Removing…' : 'Build on its own'}
          </button>
        )
      )}
      {session.children.length > 0 && (
        <>
          <p className="field__label">Builds before</p>
          <ul className="rows">
            {session.children.map((child) => (
              <li className="row" key={child.id}>
                <Link className="link" href={sessionPath(child.id)}>
                  {child.name}
                </Link>{' '}
                <StatusBadge session={child} />
              </li>
            ))}
          </ul>
        </>
      )}
      {session.status !== 'merged' && (
        <p>
          <Link className="link" href={`/sessions/new?after=${encodeURIComponent(session.id)}`}>
            New session after this one
          </Link>
        </p>
      )}
    </Panel>
  );
}
