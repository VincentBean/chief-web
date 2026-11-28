import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createApp } from '../app.js';
import { createAuthService } from '../auth/index.js';
import type { AgentInvocation, AgentResult, AgentRunner } from '../build/index.js';
import { addClaudeAccount } from '../claude/index.js';
import { type Config, loadConfig } from '../config.js';
import {
  closeDatabase,
  createRepository,
  createSession,
  type Database,
  featureBranchFor,
  IN_MEMORY,
  openDatabase,
  type Session,
} from '../db/index.js';
import { sessionRepoDir } from '../orchestrator/index.js';
import { PlanningDraftService, PlanningService, type PlanningTerminals } from '../planning/index.js';
import { prdPathFor } from '../prd/index.js';
import type { SessionContainers } from '../sessions/index.js';
import type { PlanningPayload } from './planning.js';

const PASSWORD = 'correct horse battery staple';
const PRD = '# PRD: Login\n\n### US-001: Add the form\n**Status:** todo\n\n- [ ] Ships\n';
const QUESTION = {
  question: 'Should a failed login lock the account?',
  options: ['A. Yes', 'B. No'],
  recommendation: 'A. Yes',
};

interface ErrorBody {
  error: string;
}

/** Writes the PRD and answers with the next scripted reply; `{"questions": []}` once the script runs out. */
class ScriptedRunner implements AgentRunner {
  readonly replies: string[] = [];
  readonly prompts: string[] = [];

  constructor(private readonly prdFile: () => string) {}

  run(invocation: AgentInvocation): Promise<AgentResult> {
    this.prompts.push(invocation.prompt);
    fs.mkdirSync(path.dirname(this.prdFile()), { recursive: true });
    fs.writeFileSync(this.prdFile(), PRD);
    const result = this.replies.shift() ?? '{"questions": []}';
    invocation.onRawOutput?.(
      `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-1' })}\n${JSON.stringify({ type: 'result', result, is_error: false, session_id: 'claude-1' })}\n`,
    );
    return Promise.resolve({ exitCode: 0, output: result, timedOut: false });
  }

  stop(): Promise<void> {
    return Promise.resolve();
  }

  reap(): Promise<void> {
    return Promise.resolve();
  }

  headSha(): Promise<string | null> {
    return Promise.resolve(null);
  }
}

const terminals: PlanningTerminals = {
  create: () => Promise.reject(new Error('no terminal in these tests')),
  get: () => undefined,
  remove: () => Promise.resolve(false),
};

describe('headless planning api (headless planning A4)', () => {
  let baseUrl: string;
  let config: Config;
  let cookie: string;
  let dataDir: string;
  let db: Database;
  let server: http.Server;
  let session: Session;
  let runner: ScriptedRunner;
  let drafts: PlanningDraftService;

  const call = (method: string, url: string, body?: unknown): Promise<Response> =>
    fetch(`${baseUrl}${url}`, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const planningOf = async (): Promise<PlanningPayload> =>
    (await (await call('GET', `/api/sessions/${session.id}/planning`)).json()) as PlanningPayload;
  /** Lets the draft's run finish. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-web-drafts-api-'));
    config = loadConfig({ CHIEF_WEB_PASSWORD: PASSWORD, DATA_DIR: dataDir });
    db = openDatabase(IN_MEMORY);
    addClaudeAccount(config, db);
    const repository = createRepository(db, {
      name: 'demo',
      sshUrl: 'git@github.com:acme/demo.git',
      githubSlug: 'acme/demo',
      defaultBaseBranch: 'main',
    });
    session = createSession(db, {
      repositoryId: repository.id,
      name: 'add-login',
      baseBranch: 'main',
      prTargetBranch: 'main',
      featureBranch: featureBranchFor('add-login'),
      status: 'pending',
      scheduledStartAt: null,
    });
    fs.mkdirSync(path.join(sessionRepoDir(config, session.id), '.git'), { recursive: true });

    const containers: SessionContainers = {
      start: () => Promise.resolve({ id: 'container-1', name: 'c', running: true, state: 'running' }),
      remove: () => Promise.resolve(),
    };
    runner = new ScriptedRunner(() => path.join(sessionRepoDir(config, session.id), prdPathFor(session.name)));
    drafts = new PlanningDraftService(config, db, containers, runner);

    const app = createApp(config, createAuthService(config, db), db, {
      runCommand: () =>
        Promise.resolve({ code: 0, stdout: '{"loggedIn": true, "authMethod": "claude.ai"}', stderr: '', timedOut: false }),
      planning: new PlanningService(config, db, terminals, containers),
      planningDrafts: drafts,
    });
    server = await new Promise<http.Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
  });

  after(async () => {
    drafts.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase(db);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('reports no draft before one is asked for', async () => {
    assert.equal((await planningOf()).draft, null);
  });

  it('drafts, shows the questions, takes the answers and finishes', async () => {
    runner.replies.push(`Done.\n${JSON.stringify({ questions: [QUESTION] })}`);

    const started = await call('POST', `/api/sessions/${session.id}/planning/draft`, { context: 'A login screen.' });
    assert.equal(started.status, 201);
    assert.ok(((await started.json()) as PlanningPayload).draft);
    await settle();

    const asked = await planningOf();
    assert.equal(asked.draft?.state, 'questions');
    const open = asked.draft?.questions.filter((question) => question.status === 'open') ?? [];
    assert.equal(open.length, 1);
    assert.equal(open[0]?.recommendation, 'A. Yes');

    const listed = (await (await call('GET', `/api/sessions/${session.id}`)).json()) as { planningDraft: unknown };
    assert.deepEqual(listed.planningDraft, { state: 'questions', openQuestions: 1 });

    const invalid = await call('POST', `/api/sessions/${session.id}/planning/answers`, { answers: 'B' });
    assert.equal(invalid.status, 400);
    assert.equal(((await invalid.json()) as ErrorBody).error, 'invalid_answers');

    const answered = await call('POST', `/api/sessions/${session.id}/planning/answers`, {
      answers: [{ questionId: open[0]?.id, answer: 'B. No' }],
      note: 'Keep it small.',
    });
    assert.equal(answered.status, 200);
    await settle();

    const done = await planningOf();
    assert.equal(done.draft?.state, 'done');
    assert.equal(done.draft?.questions[0]?.answer, 'B. No');
    assert.match(runner.prompts.at(-1) ?? '', /B\. No[\s\S]*Keep it small\./);
  });

  it('refuses what the draft is not in a state for', async () => {
    const answers = await call('POST', `/api/sessions/${session.id}/planning/answers`, {
      answers: [{ questionId: 'gone', answer: 'B. No' }],
    });
    assert.equal(answers.status, 409);
    assert.equal(((await answers.json()) as ErrorBody).error, 'draft_not_waiting');

    const retry = await call('POST', `/api/sessions/${session.id}/planning/draft/retry`);
    assert.equal(retry.status, 409);
    assert.equal(((await retry.json()) as ErrorBody).error, 'draft_not_retryable');

    const empty = await call('POST', `/api/sessions/${session.id}/planning/revise`, { note: '  ' });
    assert.equal(empty.status, 400);
  });

  it('sends a change request to the finished draft', async () => {
    const revised = await call('POST', `/api/sessions/${session.id}/planning/revise`, { note: 'Split US-001.' });

    assert.equal(revised.status, 200);
    await settle();
    assert.match(runner.prompts.at(-1) ?? '', /Split US-001\./);
    assert.equal((await planningOf()).draft?.state, 'done');
  });
});
