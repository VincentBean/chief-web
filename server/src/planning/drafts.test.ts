import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import type { AgentInvocation, AgentResult, AgentRunner } from '../build/index.js';
import { type Config, loadConfig } from '../config.js';
import {
  closeDatabase,
  createRepository,
  createSession,
  type Database,
  featureBranchFor,
  getPlanningDraft,
  IN_MEMORY,
  listOpenPlanningQuestions,
  openDatabase,
  type Session,
  setSetting,
  updatePlanningDraft,
} from '../db/index.js';
import { sessionRepoDir } from '../orchestrator/index.js';
import { prdPathFor } from '../prd/index.js';
import type { SessionContainers } from '../sessions/index.js';

import { PlanningDraftService, StreamReader } from './drafts.js';
import { PlanningError } from './service.js';

const VALID_PRD = '# PRD: Login\n\n### US-001: Add the form\n**Status:** todo\n\n- [ ] Ships\n';

const QUESTIONS = JSON.stringify({
  questions: [
    {
      question: 'Should a failed login lock the account?',
      context: 'There is no lockout today.',
      options: ['A. Yes, after five tries', 'B. No'],
      recommendation: 'A. Yes, after five tries',
    },
  ],
});

/** One scripted run: what the stream says, and what lands on disk. */
interface Turn {
  readonly result?: string;
  readonly sessionId?: string;
  readonly isError?: boolean;
  readonly exitCode?: number | null;
  readonly timedOut?: boolean;
  readonly output?: string;
  readonly prd?: string;
  /** Held until released, to observe a run in flight. */
  readonly gate?: Promise<void>;
}

class ScriptedRunner implements AgentRunner {
  readonly invocations: AgentInvocation[] = [];
  readonly reaped: string[] = [];
  readonly turns: Turn[] = [];

  constructor(private readonly prdFile: () => string) {}

  async run(invocation: AgentInvocation): Promise<AgentResult> {
    this.invocations.push(invocation);
    const turn = this.turns.shift() ?? { result: '{"questions": []}', prd: VALID_PRD };
    if (turn.gate !== undefined) await turn.gate;
    if (turn.prd !== undefined) {
      fs.mkdirSync(path.dirname(this.prdFile()), { recursive: true });
      fs.writeFileSync(this.prdFile(), turn.prd);
    }
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: turn.sessionId ?? 'claude-1' }),
      ...(turn.result === undefined
        ? []
        : [JSON.stringify({ type: 'result', result: turn.result, is_error: turn.isError === true, session_id: turn.sessionId ?? 'claude-1' })]),
    ];
    // Split mid-line, as a pipe would.
    const raw = `${lines.join('\n')}\n`;
    invocation.onRawOutput?.(raw.slice(0, 7));
    invocation.onRawOutput?.(raw.slice(7));
    return {
      exitCode: turn.exitCode === undefined ? 0 : turn.exitCode,
      output: turn.output ?? turn.result ?? '',
      timedOut: turn.timedOut === true,
    };
  }

  stop(): Promise<void> {
    return Promise.resolve();
  }

  reap(sessionId: string): Promise<void> {
    this.reaped.push(sessionId);
    return Promise.resolve();
  }

  headSha(): Promise<string | null> {
    return Promise.resolve(null);
  }
}

class FakeHold {
  until: string | null = null;
  readonly armed: (string | null)[] = [];

  waitingUntil(): string | null {
    return this.until;
  }

  arm(accountId: string | null): string {
    this.armed.push(accountId);
    this.until = '2026-11-28T12:00:00.000Z';
    return this.until;
  }
}

describe('headless planning drafts (headless planning A2)', () => {
  let dataDir: string;
  let config: Config;
  let db: Database;
  let session: Session;
  let runner: ScriptedRunner;
  let hold: FakeHold;
  let drafts: PlanningDraftService;
  let terminalRunning: boolean;
  let voiceAlive: boolean;
  let seq = 0;

  const containers: SessionContainers = {
    start: () => Promise.resolve({ id: 'container-1', name: 'c', running: true, state: 'running', accountId: 'acct-1' }),
    remove: () => Promise.resolve(),
  };

  const prdFile = (): string => path.join(sessionRepoDir(config, session.id), prdPathFor(session.name));
  const clone = (target: Session = session): void => {
    fs.mkdirSync(path.join(sessionRepoDir(config, target.id), '.git'), { recursive: true });
  };
  /** Lets every queued promise run, the draft runs included. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const makeSession = (name: string): Session => {
    seq += 1;
    const repository = createRepository(db, {
      name: `demo-${String(seq)}`,
      sshUrl: 'git@github.com:acme/demo.git',
      githubSlug: 'acme/demo',
      defaultBaseBranch: 'main',
    });
    return createSession(db, {
      repositoryId: repository.id,
      name,
      baseBranch: 'main',
      prTargetBranch: 'main',
      featureBranch: featureBranchFor(name),
      status: 'pending',
      scheduledStartAt: null,
    });
  };

  before(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-web-drafts-'));
    config = loadConfig({ DATA_DIR: dataDir });
    db = openDatabase(IN_MEMORY);
  });

  after(() => {
    closeDatabase(db);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    fs.rmSync(config.workspacesDir, { recursive: true, force: true });
    fs.mkdirSync(config.workspacesDir, { recursive: true });
    session = makeSession(`add-login-${String(seq + 1)}`);
    runner = new ScriptedRunner(prdFile);
    hold = new FakeHold();
    terminalRunning = false;
    voiceAlive = false;
    drafts = new PlanningDraftService(config, db, containers, runner, hold, {
      planning: () => ({ isTerminalRunning: () => terminalRunning }),
      voice: () => ({ isAlive: () => voiceAlive }),
    });
  });

  it('drafts headlessly, keeps the Claude session id and turns the questions into cards', async () => {
    clone();
    runner.turns.push({ result: `Drafted.\n\n${QUESTIONS}`, prd: VALID_PRD, sessionId: 'claude-abc' });

    drafts.begin(session.id, { context: 'A login screen.' });
    await settle();

    const draft = getPlanningDraft(db, session.id);
    assert.equal(draft?.state, 'questions');
    assert.equal(draft?.round, 1);
    assert.equal(draft?.claudeSessionId, 'claude-abc');
    assert.equal(draft?.pendingPrompt, null);
    assert.equal(runner.invocations[0]?.resumeId, null);
    assert.match(runner.invocations[0]?.prompt ?? '', /A login screen\./);
    assert.match(runner.invocations[0]?.prompt ?? '', /without anyone present/);

    const open = listOpenPlanningQuestions(db, session.id);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.recommendation, 'A. Yes, after five tries');
    assert.equal(drafts.view(session.id)?.questions.length, 1);
    assert.equal(drafts.view(session.id)?.summary, null);
  });

  it('shows the PRD’s TL;DR, read afresh as the PRD changes', async () => {
    clone();
    const withSummary = (text: string) =>
      `# PRD: Login\n\n## TL;DR\n\n${text}\n\n## Introduction\n\nA form.\n\n### US-001: Add the form\n**Status:** todo\n\n- [ ] Ships\n`;
    runner.turns.push({ result: QUESTIONS, prd: withSummary('A login form on the home page.'), sessionId: 'claude-abc' });
    drafts.begin(session.id);
    await settle();
    assert.equal(drafts.view(session.id)?.summary, 'A login form on the home page.');

    const [question] = listOpenPlanningQuestions(db, session.id);
    assert.ok(question);
    runner.turns.push({ result: '{"questions": []}', prd: withSummary('A login form that locks after five tries.'), sessionId: 'claude-abc' });
    drafts.answer(session.id, [{ questionId: question.id, answer: 'A. Yes, after five tries' }]);
    await settle();
    assert.equal(drafts.view(session.id)?.summary, 'A login form that locks after five tries.');
    assert.match(runner.invocations[1]?.prompt ?? '', /## TL;DR/);
  });

  it('resumes the same conversation with the answers, and is done when nothing is open', async () => {
    clone();
    runner.turns.push({ result: QUESTIONS, prd: VALID_PRD, sessionId: 'claude-abc' });
    drafts.begin(session.id);
    await settle();
    const [question] = listOpenPlanningQuestions(db, session.id);
    assert.ok(question);

    runner.turns.push({ result: 'Updated.\n{"questions": []}', prd: VALID_PRD, sessionId: 'claude-abc' });
    drafts.answer(session.id, [{ questionId: question.id, answer: 'B. No' }], 'Keep it simple.');
    await settle();

    const second = runner.invocations[1];
    assert.equal(second?.resumeId, 'claude-abc');
    assert.match(second?.prompt ?? '', /B\. No/);
    assert.match(second?.prompt ?? '', /Keep it simple\./);
    const draft = getPlanningDraft(db, session.id);
    assert.equal(draft?.state, 'done');
    assert.equal(draft?.round, 2);
    assert.deepEqual(listOpenPlanningQuestions(db, session.id), []);
  });

  it('refuses answers that leave an open question unanswered', async () => {
    clone();
    runner.turns.push({ result: QUESTIONS, prd: VALID_PRD });
    drafts.begin(session.id);
    await settle();

    assert.throws(
      () => drafts.answer(session.id, []),
      (error: unknown) => error instanceof PlanningError && error.code === 'answer_missing',
    );
    assert.throws(
      () => drafts.answer(session.id, [{ questionId: 'nope', answer: 'x' }]),
      (error: unknown) => error instanceof PlanningError && error.code === 'answer_missing',
    );
  });

  it('is done without questions when the reply has no JSON but the PRD parses', async () => {
    clone();
    runner.turns.push({ result: 'All written.', prd: VALID_PRD });
    drafts.begin(session.id);
    await settle();

    assert.equal(getPlanningDraft(db, session.id)?.state, 'done');
  });

  it('fails when there is neither a PRD nor a questions list', async () => {
    clone();
    runner.turns.push({ result: 'I could not do it.' });
    drafts.begin(session.id);
    await settle();

    const draft = getPlanningDraft(db, session.id);
    assert.equal(draft?.state, 'failed');
    assert.match(draft?.lastError ?? '', /without writing the PRD/);
  });

  it('holds a draft Claude refused for its usage limit, and retries it once the hold ends', async () => {
    clone();
    runner.turns.push({ exitCode: 1, output: 'Claude AI usage limit reached|1764331200' });
    drafts.begin(session.id);
    await settle();

    let draft = getPlanningDraft(db, session.id);
    assert.equal(draft?.state, 'held');
    assert.deepEqual(hold.armed, ['acct-1']);
    assert.notEqual(draft?.pendingPrompt, null, 'the prompt is kept for the retry');

    hold.until = null;
    drafts.retry(session.id);
    await settle();
    draft = getPlanningDraft(db, session.id);
    assert.equal(draft?.state, 'done');
    assert.equal(runner.invocations.length, 2);
    assert.equal(runner.invocations[1]?.prompt, runner.invocations[0]?.prompt);
  });

  it('does not start a draft while the account is held', async () => {
    clone();
    hold.until = '2026-11-28T12:00:00.000Z';
    drafts.begin(session.id);
    await settle();

    assert.equal(getPlanningDraft(db, session.id)?.state, 'held');
    assert.equal(runner.invocations.length, 0);
  });

  it('fails a run that times out and reaps what it left running', async () => {
    clone();
    runner.turns.push({ timedOut: true, exitCode: null, output: '' });
    drafts.begin(session.id);
    await settle();

    assert.equal(getPlanningDraft(db, session.id)?.state, 'failed');
    assert.deepEqual(runner.reaped, [session.id]);
  });

  it('starts a lost conversation again on top of the existing PRD', async () => {
    clone();
    runner.turns.push({ result: QUESTIONS, prd: VALID_PRD, sessionId: 'claude-old' });
    drafts.begin(session.id);
    await settle();
    const [question] = listOpenPlanningQuestions(db, session.id);
    assert.ok(question);

    runner.turns.push({ exitCode: 1, output: 'No conversation found with session ID: claude-old' });
    runner.turns.push({ result: '{"questions": []}', prd: VALID_PRD, sessionId: 'claude-new' });
    drafts.answer(session.id, [{ questionId: question.id, answer: 'A. Yes, after five tries' }]);
    await settle();

    assert.equal(runner.invocations.length, 3);
    assert.equal(runner.invocations[2]?.resumeId, null);
    assert.match(runner.invocations[2]?.prompt ?? '', /This draft is being continued/);
    assert.match(runner.invocations[2]?.prompt ?? '', /A\. Yes, after five tries/);
    const draft = getPlanningDraft(db, session.id);
    assert.equal(draft?.state, 'done');
    assert.equal(draft?.claudeSessionId, 'claude-new');
  });

  it('runs no more drafts at once than the cap allows', async () => {
    setSetting(db, 'planning_max_concurrent_drafts', '1');
    try {
      clone();
      const other = makeSession(`other-${String(seq)}`);
      clone(other);
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      runner.turns.push({ result: '{"questions": []}', prd: VALID_PRD, gate });

      drafts.begin(session.id);
      drafts.begin(other.id);
      await settle();
      assert.equal(runner.invocations.length, 1);
      assert.equal(getPlanningDraft(db, other.id)?.state, 'queued');
      assert.equal(drafts.isDrafting(other.id), true);

      release();
      await settle();
      assert.equal(runner.invocations.length, 2);
      assert.equal(getPlanningDraft(db, other.id)?.state, 'done');
    } finally {
      setSetting(db, 'planning_max_concurrent_drafts', '2');
    }
  });

  it('refuses to draft beside the planning terminal or a voice agent, or twice', async () => {
    clone();
    terminalRunning = true;
    assert.throws(
      () => drafts.begin(session.id),
      (error: unknown) => error instanceof PlanningError && error.code === 'session_in_planning_terminal',
    );
    terminalRunning = false;
    voiceAlive = true;
    assert.throws(
      () => drafts.begin(session.id),
      (error: unknown) => error instanceof PlanningError && error.code === 'session_in_voice_call',
    );
    voiceAlive = false;

    let release = (): void => undefined;
    runner.turns.push({ result: '{"questions": []}', prd: VALID_PRD, gate: new Promise((resolve) => (release = resolve)) });
    drafts.begin(session.id);
    assert.throws(
      () => drafts.begin(session.id),
      (error: unknown) => error instanceof PlanningError && error.code === 'session_drafting',
    );
    release();
    await settle();
  });

  it('refuses a session that is not cloned or not pending', () => {
    assert.throws(
      () => drafts.begin(session.id),
      (error: unknown) => error instanceof PlanningError && error.code === 'session_not_cloned',
    );
  });

  it('marks a draft a restart cut off as interrupted, and retries it with the same prompt', async () => {
    clone();
    hold.until = '2026-11-28T12:00:00.000Z';
    drafts.begin(session.id);
    await settle();
    updatePlanningDraft(db, session.id, { state: 'drafting' });
    hold.until = null;

    assert.equal(drafts.reconcile(), 1);
    assert.equal(getPlanningDraft(db, session.id)?.state, 'interrupted');

    drafts.retry(session.id);
    await settle();
    assert.equal(getPlanningDraft(db, session.id)?.state, 'done');
  });

  it('asks for changes on a finished draft in the same conversation', async () => {
    clone();
    runner.turns.push({ result: '{"questions": []}', prd: VALID_PRD, sessionId: 'claude-abc' });
    drafts.begin(session.id);
    await settle();

    runner.turns.push({ result: '{"questions": []}', prd: VALID_PRD, sessionId: 'claude-abc' });
    drafts.revise(session.id, 'Split US-001 in two.');
    await settle();

    assert.equal(runner.invocations[1]?.resumeId, 'claude-abc');
    assert.match(runner.invocations[1]?.prompt ?? '', /Split US-001 in two\./);
    assert.equal(getPlanningDraft(db, session.id)?.round, 2);
  });
});

describe('StreamReader', () => {
  it('reads the session id and the final result across split chunks', () => {
    const reader = new StreamReader();
    reader.push('{"type":"system","subtype":"init","sess');
    reader.push('ion_id":"abc"}\n{"type":"assistant","message":{"content":[{"type":"text","text":"Hi"}]}}\n');
    reader.push('{"type":"result","result":"Done.","is_error":false}');
    reader.end();

    assert.equal(reader.sessionId, 'abc');
    assert.equal(reader.answer, 'Done.');
    assert.equal(reader.isError, false);
  });

  it('falls back to the last assistant text when no result arrived', () => {
    const reader = new StreamReader();
    reader.push('not json\n{"type":"assistant","message":{"content":[{"type":"text","text":"Partial"}]}}\n');
    reader.end();

    assert.equal(reader.answer, 'Partial');
  });
});
