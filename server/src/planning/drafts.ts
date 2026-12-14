import fs from 'node:fs';

import type { AgentResult, AgentRunner } from '../build/runner.js';
import type { Config } from '../config.js';
import {
  addPlanningQuestions,
  answerPlanningQuestion,
  createPlanningDraft,
  type Database,
  dismissOpenPlanningQuestions,
  getPlanningDraft,
  getRepository,
  getSession,
  interruptRunningPlanningDrafts,
  listOpenPlanningQuestions,
  listPlanningDraftsByState,
  listPlanningQuestions,
  type PlanningDraft,
  type PlanningDraftState,
  type PlanningQuestion,
  type Session,
  updatePlanningDraft,
} from '../db/index.js';
import { isUsageLimitRefusal } from '../limits/detect.js';
import { logger } from '../lib/logger.js';
import { prdPathFor, prdSummary, readPrdStatus } from '../prd/index.js';
import { isCloned, type SessionContainers, sessionPrdFile } from '../sessions/index.js';
import {
  effortFor,
  getPlanningMaxConcurrentDrafts,
  getPlanningModel,
  getTestInRunningApp,
  pinnedClaudeAccountId,
  runningClaudeAccountId,
} from '../settings/index.js';

import {
  type AnsweredQuestion,
  answersPrompt,
  type DraftPromptInput,
  draftPlanningPrompt,
  MAX_DRAFT_ANSWER_CHARS,
  parseDraftQuestions,
  restartedDraftPrompt,
  revisePrompt,
} from './draft-prompts.js';
import { MAX_CONTEXT_LENGTH } from './prompts.js';
import { buildsAfterOf } from './parent.js';
import { PlanningError, type VoiceAgentLock } from './service.js';

/**
 * Headless planning drafts (headless planning A2).
 *
 * A pending session is planned without a terminal: a one-shot `claude -p` in
 * the session's container researches the code, writes `prd.md` on its best
 * assumptions and ends with the questions it could not settle. Those become
 * cards on the session page; the operator's answers resume the same Claude
 * conversation, which updates the PRD and either asks again or is done. The
 * build is still started by the operator's own "Mark ready".
 *
 * ## State is the row
 *
 * `planning_drafts` says where each draft stands and holds the prompt its
 * next run is to be sent, so nothing here is lost with the process: a draft
 * left `drafting` by a restart is `interrupted` on boot and offered a retry,
 * and a retry sends exactly the prompt that was cut off. The in-memory map is
 * only what is running right now, which is what the concurrency cap counts.
 *
 * ## One conversation per session
 *
 * A draft refuses to start while the planning terminal or a voice agent is
 * live, and both refuse while a draft is queued or running — two `claude`
 * processes writing the same `prd.md` is the one thing this must never do.
 */

/** One run's budget: research plus a whole PRD, but not a whole afternoon. */
export const DRAFT_TIMEOUT_MS = 20 * 60_000;

/** How often held drafts are looked at again, and the queue pumped. */
const TICK_MS = 60_000;

/**
 * The pid file and log section of a draft run. A pending session never
 * builds, so the dependency analysis's iteration 0 is free.
 */
const DRAFT_ITERATION = 0;

/** What a resumed run says when its conversation is not in this container. */
const LOST_CONVERSATION = /no conversation found/i;

/** How much of a failed run's output is kept as its error. */
const ERROR_TAIL_CHARS = 1200;

/** The states in which a planner is, or is about to be, at work. */
const ACTIVE_STATES: readonly PlanningDraftState[] = ['queued', 'drafting'];

/** The draft as the session page reads it. */
export interface PlanningDraftView {
  readonly state: PlanningDraftState;
  readonly round: number;
  readonly lastError: string | null;
  readonly startedAt: string;
  readonly updatedAt: string;
  /** Every question of the draft: the open ones, and the history of the others. */
  readonly questions: readonly PlanningQuestion[];
  /** The PRD's `## TL;DR`: what will be built, in a few sentences. `null` without one. */
  readonly summary: string | null;
}

export interface StartDraftInput {
  readonly context?: string | null;
  /** The story brief written into the workspace, relative to the clone (Plane B4). */
  readonly briefPath?: string | null;
}

export interface DraftAnswer {
  readonly questionId: string;
  readonly answer: string;
}

/** The other two ways into a session's planning conversation. */
export interface DraftLocks {
  readonly planning?: () => { isTerminalRunning(sessionId: string): boolean } | null;
  readonly voice?: () => VoiceAgentLock | null;
}

/** The slice of `UsageLimitHold` a draft needs. */
export interface DraftHold {
  waitingUntil(accountId: string | null): string | null;
  arm(accountId: string | null): string;
}

/** What one run learned from the stream, besides its exit. */
interface RunOutcome {
  readonly result: AgentResult;
  readonly claudeSessionId: string | null;
  /** The final `result` event's text, or the last assistant text. */
  readonly answer: string | null;
  readonly isError: boolean;
}

export class PlanningDraftService {
  /** Runs in flight by session id. */
  private readonly running = new Map<string, { containerId: string | null; run: Promise<void> }>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: Config,
    private readonly db: Database,
    private readonly containers: SessionContainers,
    private readonly runner: AgentRunner,
    private readonly hold: DraftHold | null = null,
    private readonly locks: DraftLocks = {},
  ) {}

  /** Marks the drafts a previous process left running as interrupted. */
  reconcile(): number {
    const interrupted = interruptRunningPlanningDrafts(this.db);
    if (interrupted > 0) logger.info('planning drafts interrupted by a restart', { drafts: interrupted });
    return interrupted;
  }

  /** Pumps the queue now and then every minute; idempotent. */
  start(): void {
    if (this.timer !== null) return;
    this.pump();
    this.timer = setInterval(() => {
      this.releaseHeld();
      this.pump();
    }, TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** True while a planner is queued for or working on the session. */
  isDrafting(sessionId: string): boolean {
    if (this.running.has(sessionId)) return true;
    const draft = getPlanningDraft(this.db, sessionId);
    return draft !== null && ACTIVE_STATES.includes(draft.state);
  }

  /** The planner's Claude session, for "Continue in terminal". */
  claudeSessionId(sessionId: string): string | null {
    return getPlanningDraft(this.db, sessionId)?.claudeSessionId ?? null;
  }

  view(sessionId: string): PlanningDraftView | null {
    const draft = getPlanningDraft(this.db, sessionId);
    if (draft === null) return null;
    return {
      state: draft.state,
      round: draft.round,
      lastError: draft.lastError,
      startedAt: draft.startedAt,
      updatedAt: draft.updatedAt,
      questions: listPlanningQuestions(this.db, sessionId),
      summary: this.summary(sessionId),
    };
  }

  /** Read off the PRD on every view, so it follows the PRD however it changes. */
  private summary(sessionId: string): string | null {
    const session = getSession(this.db, sessionId);
    if (session === null) return null;
    try {
      return prdSummary(fs.readFileSync(sessionPrdFile(this.config, session), 'utf8'));
    } catch {
      return null;
    }
  }

  /** Starts a session's draft over from the beginning. */
  begin(sessionId: string, input: StartDraftInput = {}): PlanningDraftView {
    const session = this.requireSession(sessionId);
    this.assertCanDraft(session);
    const context = (input.context ?? '').trim();
    if (context.length > MAX_CONTEXT_LENGTH) {
      throw new PlanningError(400, 'context_too_long', `Keep the description under ${String(MAX_CONTEXT_LENGTH)} characters.`);
    }
    const origin = { context: context === '' ? null : context, briefPath: input.briefPath ?? null };
    createPlanningDraft(this.db, session.id, draftPlanningPrompt(this.promptInput(session, origin)), origin);
    logger.info('planning draft queued', { session: session.id, name: session.name, brief: origin.briefPath !== null });
    this.pump();
    return this.requireView(session.id);
  }

  /** One round of answers; every open question must be answered. */
  answer(sessionId: string, answers: readonly DraftAnswer[], note?: string | null): PlanningDraftView {
    const session = this.requireSession(sessionId);
    const draft = this.requireDraft(session);
    if (draft.state !== 'questions') {
      throw new PlanningError(409, 'draft_not_waiting', `The draft of "${session.name}" is not waiting for answers.`);
    }
    this.assertCanDraft(session);

    const open = listOpenPlanningQuestions(this.db, session.id);
    const byId = new Map(answers.map((entry) => [entry.questionId, entry.answer.trim()]));
    for (const question of open) {
      const answer = byId.get(question.id);
      if (answer === undefined || answer === '') {
        throw new PlanningError(400, 'answer_missing', `Answer every open question; "${question.question}" has no answer.`);
      }
      if (answer.length > MAX_DRAFT_ANSWER_CHARS) {
        throw new PlanningError(400, 'answer_too_long', `Keep each answer under ${String(MAX_DRAFT_ANSWER_CHARS)} characters.`);
      }
    }
    for (const id of byId.keys()) {
      if (!open.some((question) => question.id === id)) {
        throw new PlanningError(400, 'question_not_open', 'One of the answers is for a question that is no longer open.');
      }
    }

    const answered: AnsweredQuestion[] = [];
    for (const question of open) {
      const answer = byId.get(question.id) ?? '';
      // A second answer sent at the same moment finds it closed: refuse rather than send both.
      if (!answerPlanningQuestion(this.db, question.id, answer)) {
        throw new PlanningError(409, 'question_not_open', 'These questions were answered already.');
      }
      answered.push({ question: question.question, answer });
    }
    this.queue(session.id, answersPrompt(answered, note));
    return this.requireView(session.id);
  }

  /** "Request changes" on a draft, with whatever is still open set aside. */
  revise(sessionId: string, note: string): PlanningDraftView {
    const session = this.requireSession(sessionId);
    const draft = this.requireDraft(session);
    if (draft.state !== 'done' && draft.state !== 'questions') {
      throw new PlanningError(409, 'draft_not_finished', `The draft of "${session.name}" is not finished yet.`);
    }
    const trimmed = note.trim();
    if (trimmed === '') throw new PlanningError(400, 'note_missing', 'Say what should change.');
    if (trimmed.length > MAX_CONTEXT_LENGTH) {
      throw new PlanningError(400, 'note_too_long', `Keep the request under ${String(MAX_CONTEXT_LENGTH)} characters.`);
    }
    this.assertCanDraft(session);
    dismissOpenPlanningQuestions(this.db, session.id);
    this.queue(session.id, revisePrompt(trimmed));
    return this.requireView(session.id);
  }

  /** Sends a failed, interrupted or held draft's prompt again. */
  retry(sessionId: string): PlanningDraftView {
    const session = this.requireSession(sessionId);
    const draft = this.requireDraft(session);
    if (draft.state !== 'failed' && draft.state !== 'interrupted' && draft.state !== 'held') {
      throw new PlanningError(409, 'draft_not_retryable', `The draft of "${session.name}" has nothing to retry.`);
    }
    this.assertCanDraft(session);
    // A run that failed before it was ever sent still has its prompt; one that
    // has none left is started over rather than resumed with nothing to say.
    if (draft.pendingPrompt === null) {
      return this.begin(session.id, { context: draft.context, briefPath: draft.briefPath });
    }
    this.queue(session.id, draft.pendingPrompt);
    return this.requireView(session.id);
  }

  /** Stops a running planner and forgets its run; for deleting a session. */
  async cancel(sessionId: string): Promise<void> {
    const current = this.running.get(sessionId);
    if (current === undefined) return;
    if (current.containerId !== null) await this.runner.reap(sessionId, current.containerId);
    await current.run.catch(() => undefined);
  }

  /** Starts queued drafts while there is room under the cap. */
  pump(): void {
    const cap = getPlanningMaxConcurrentDrafts(this.db);
    for (const draft of listPlanningDraftsByState(this.db, ['queued'])) {
      if (this.running.size >= cap) return;
      if (this.running.has(draft.sessionId)) continue;
      const entry: { containerId: string | null; run: Promise<void> } = { containerId: null, run: Promise.resolve() };
      this.running.set(draft.sessionId, entry);
      entry.run = this.runDraft(draft.sessionId, entry)
        .catch((cause: unknown) => {
          logger.error('a planning draft run failed unexpectedly', { session: draft.sessionId, error: describe(cause) });
          this.fail(draft.sessionId, `chief-web could not run the planner: ${describe(cause)}`);
        })
        .finally(() => {
          this.running.delete(draft.sessionId);
          this.pump();
        });
    }
  }

  /** Puts held drafts back in the queue once their account may run again. */
  private releaseHeld(): void {
    for (const draft of listPlanningDraftsByState(this.db, ['held'])) {
      const session = getSession(this.db, draft.sessionId);
      if (session === null) continue;
      if (this.hold?.waitingUntil(pinnedClaudeAccountId(this.db, session)) != null) continue;
      updatePlanningDraft(this.db, draft.sessionId, { state: 'queued', lastError: null });
    }
  }

  private queue(sessionId: string, prompt: string): void {
    updatePlanningDraft(this.db, sessionId, { state: 'queued', pendingPrompt: prompt, lastError: null });
    this.pump();
  }

  private async runDraft(sessionId: string, entry: { containerId: string | null }): Promise<void> {
    const draft = getPlanningDraft(this.db, sessionId);
    if (draft === null || draft.state !== 'queued') return;
    const session = getSession(this.db, sessionId);
    if (session === null) return;
    if (session.status !== 'pending') {
      this.fail(sessionId, `"${session.name}" is ${session.status}, so there is nothing to plan any more.`);
      return;
    }
    const prompt = draft.pendingPrompt;
    if (prompt === null) {
      this.fail(sessionId, 'The draft has nothing to send the planner. Start it again.');
      return;
    }
    const until = this.hold?.waitingUntil(pinnedClaudeAccountId(this.db, session)) ?? null;
    if (until !== null) {
      updatePlanningDraft(this.db, sessionId, { state: 'held', lastError: `Claude is on a usage-limit hold until ${until}.` });
      return;
    }
    updatePlanningDraft(this.db, sessionId, { state: 'drafting', lastError: null });

    let container: { id: string; accountId?: string | null };
    try {
      container = await this.containers.start(session, { agentWork: true });
    } catch (cause) {
      this.fail(sessionId, `The session container could not be started: ${describe(cause)}`);
      return;
    }
    entry.containerId = container.id;
    logger.info('planning draft started', {
      session: sessionId,
      name: session.name,
      round: draft.round,
      resumed: draft.claudeSessionId !== null,
    });

    let outcome = await this.invoke(session, container.id, prompt, draft.claudeSessionId);
    if (draft.claudeSessionId !== null && outcome.result.exitCode !== 0 && LOST_CONVERSATION.test(outcome.result.output)) {
      // The conversation lived in another container — another account's — so
      // it is begun again on top of the PRD it already wrote.
      logger.info('planning draft conversation is gone; starting it again on the existing PRD', { session: sessionId });
      const restarted = restartedDraftPrompt(this.promptInput(session, draft), prompt);
      outcome = await this.invoke(session, container.id, restarted, null);
    }

    // Deleted mid-run: the cascade took the row, and there is nobody to tell.
    if (getPlanningDraft(this.db, sessionId) === null) return;
    this.settle(session, draft, outcome, container.accountId ?? null);
  }

  private async invoke(
    session: Session,
    containerId: string,
    prompt: string,
    resumeId: string | null,
  ): Promise<RunOutcome> {
    const stream = new StreamReader();
    const result = await this.runner.run({
      sessionId: session.id,
      containerId,
      iteration: DRAFT_ITERATION,
      prompt,
      timeoutMs: DRAFT_TIMEOUT_MS,
      // Read per run, so a model or effort chosen on the settings page applies to the next round.
      model: getPlanningModel(this.db),
      effort: effortFor(this.db, session)?.level ?? null,
      advisor: null,
      mcpConfigFile: null,
      deadline: null,
      resumeId,
      onRawOutput: (text) => stream.push(text),
    });
    stream.end();
    return { result, claudeSessionId: stream.sessionId, answer: stream.answer, isError: stream.isError };
  }

  /** What one finished run makes of the draft. */
  private settle(session: Session, draft: PlanningDraft, outcome: RunOutcome, accountId: string | null): void {
    const { result } = outcome;
    const claudeSessionId = outcome.claudeSessionId ?? draft.claudeSessionId;

    if (isUsageLimitRefusal(result)) {
      const fresh = getSession(this.db, session.id) ?? session;
      const until = this.hold?.arm(accountId ?? runningClaudeAccountId(this.db, fresh)) ?? null;
      updatePlanningDraft(this.db, session.id, {
        state: 'held',
        claudeSessionId,
        lastError: until === null ? 'Claude refused the run: usage limit reached.' : `Claude is on a usage-limit hold until ${until}.`,
      });
      logger.info('planning draft held by a usage limit', { session: session.id, until });
      return;
    }
    if (result.timedOut) {
      void this.runner.reap(session.id, this.running.get(session.id)?.containerId ?? '');
      this.fail(session.id, `The planner ran past ${String(DRAFT_TIMEOUT_MS / 60_000)} minutes and was stopped.`, claudeSessionId);
      return;
    }
    if (result.exitCode !== 0 || outcome.isError) {
      this.fail(session.id, `The planner exited with an error: ${tail(outcome.answer ?? result.output)}`, claudeSessionId);
      return;
    }

    const questions = parseDraftQuestions(outcome.answer ?? '') ?? parseDraftQuestions(result.output);
    const prd = readPrdStatus(sessionPrdFile(this.config, session), prdPathFor(session.name));
    if (questions === null && !prd.exists) {
      this.fail(session.id, 'The planner finished without writing the PRD or listing its open questions.', claudeSessionId);
      return;
    }

    const round = draft.round + 1;
    if (questions !== null && questions.length > 0) {
      addPlanningQuestions(this.db, session.id, round, questions);
    }
    const state: PlanningDraftState = questions !== null && questions.length > 0 ? 'questions' : 'done';
    updatePlanningDraft(this.db, session.id, {
      state,
      round,
      claudeSessionId,
      pendingPrompt: null,
      lastError: prd.parses ? null : `The PRD does not parse yet: ${prd.errors[0]?.message ?? 'unknown error'}`,
    });
    logger.info('planning draft round finished', {
      session: session.id,
      name: session.name,
      round,
      questions: questions?.length ?? 0,
      prdParses: prd.parses,
    });
  }

  private fail(sessionId: string, message: string, claudeSessionId?: string | null): void {
    if (getPlanningDraft(this.db, sessionId) === null) return;
    updatePlanningDraft(this.db, sessionId, {
      state: 'failed',
      lastError: message,
      ...(claudeSessionId === undefined ? {} : { claudeSessionId }),
    });
    logger.warn('planning draft failed', { session: sessionId, error: message });
  }

  /** The preconditions every way into a new run shares. */
  private assertCanDraft(session: Session): void {
    if (session.status !== 'pending') {
      throw new PlanningError(
        409,
        'session_not_pending',
        `Planning happens while a session is pending; "${session.name}" is ${session.status}.`,
      );
    }
    if (!isCloned(this.config, session.id)) {
      throw new PlanningError(
        409,
        'session_not_cloned',
        `"${session.name}" has no clone yet, so there is nothing to plan against. Run setup first.`,
      );
    }
    if (this.isDrafting(session.id)) {
      throw new PlanningError(409, 'session_drafting', `Claude is already drafting the plan for "${session.name}".`);
    }
    if (this.locks.planning?.()?.isTerminalRunning(session.id) === true) {
      throw new PlanningError(
        409,
        'session_in_planning_terminal',
        `The planning terminal is open for "${session.name}". Close it before drafting headlessly.`,
      );
    }
    if (this.locks.voice?.()?.isAlive(session.id) === true) {
      throw new PlanningError(
        409,
        'session_in_voice_call',
        `"${session.name}" is being planned by voice. Hang up or leave the session agent first.`,
      );
    }
  }

  private promptInput(
    session: Session,
    origin: { readonly context: string | null; readonly briefPath: string | null },
  ): DraftPromptInput {
    const repository = getRepository(this.db, session.repositoryId);
    return {
      sessionName: session.name,
      featureBranch: session.featureBranch,
      repositoryName: repository?.name ?? session.repositoryId,
      context: origin.context ?? undefined,
      feedback: session.feedback,
      briefPath: origin.briefPath,
      testStory: getTestInRunningApp(this.db),
      buildsAfter: buildsAfterOf(this.config, this.db, session),
    };
  }

  private requireSession(sessionId: string): Session {
    const session = getSession(this.db, sessionId);
    if (session === null) throw new PlanningError(404, 'session_not_found', 'No such session.');
    return session;
  }

  private requireDraft(session: Session): PlanningDraft {
    const draft = getPlanningDraft(this.db, session.id);
    if (draft === null) throw new PlanningError(404, 'draft_not_found', `"${session.name}" has no planning draft.`);
    return draft;
  }

  private requireView(sessionId: string): PlanningDraftView {
    return this.view(sessionId) as PlanningDraftView;
  }
}

/**
 * Reads the `stream-json` lines as they arrive: the Claude session id from
 * `system/init` (or any later event), and the final answer from `result`.
 */
export class StreamReader {
  sessionId: string | null = null;
  answer: string | null = null;
  isError = false;
  private lastAssistantText: string | null = null;
  private buffer = '';

  push(text: string): void {
    this.buffer += text;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      this.line(this.buffer.slice(0, newline));
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
    }
  }

  end(): void {
    if (this.buffer.trim() !== '') this.line(this.buffer);
    this.buffer = '';
    if (this.answer === null) this.answer = this.lastAssistantText;
  }

  private line(raw: string): void {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return;
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== 'object' || parsed === null) return;
      event = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof event.session_id === 'string' && event.session_id !== '') this.sessionId = event.session_id;
    if (event.type === 'result') {
      if (typeof event.result === 'string') this.answer = event.result;
      if (event.is_error === true) this.isError = true;
      return;
    }
    if (event.type === 'assistant') {
      const message = event.message as { content?: unknown } | undefined;
      if (!Array.isArray(message?.content)) return;
      const text = message.content
        .filter((block): block is { type: 'text'; text: string } =>
          typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text' &&
          typeof (block as { text?: unknown }).text === 'string')
        .map((block) => block.text)
        .join('');
      if (text.trim() !== '') this.lastAssistantText = text;
    }
  }
}

export function createPlanningDraftService(
  config: Config,
  db: Database,
  containers: SessionContainers,
  runner: AgentRunner,
  hold: DraftHold | null = null,
  locks: DraftLocks = {},
): PlanningDraftService {
  return new PlanningDraftService(config, db, containers, runner, hold, locks);
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= ERROR_TAIL_CHARS ? trimmed : `…${trimmed.slice(-ERROR_TAIL_CHARS)}`;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
