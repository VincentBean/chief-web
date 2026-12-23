import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createApp } from '../app.js';
import { createAuthService } from '../auth/index.js';
import { addClaudeAccount } from '../claude/index.js';
import { loadConfig } from '../config.js';
import {
  closeDatabase,
  createRepository,
  createSession,
  type Database,
  deleteSetting,
  IN_MEMORY,
  listSessions,
  openDatabase,
  type Session,
  setSetting,
  updateSession,
} from '../db/index.js';
import type { ConflictScan } from '../prconflicts/index.js';
import type { RepositoryMergeJobView, RepositoryMergePlan } from '../repositorymerge/index.js';

const PASSWORD = 'correct horse battery staple';
const SLUG = 'acme/demo';

interface Pull {
  readonly headRef: string;
  readonly baseRef: string;
  readonly draft: boolean;
}

/** GitHub over HTTP, so that the routes run on the services `createApp` wires. */
class FakeGithub {
  readonly pulls = new Map<number, Pull>();
  readonly merges: { number: number; method: string }[] = [];
  /** Holds back the answer about one pull request, which keeps a merge running. */
  private readonly held: (() => void)[] = [];
  private holding = false;
  /** Runs before the listing is answered. */
  onList: () => Promise<void> = () => Promise.resolve();
  readonly server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => void this.answer(req, res, Buffer.concat(chunks).toString('utf8')));
  });

  hold(): void {
    this.holding = true;
  }

  release(): void {
    this.holding = false;
    for (const answer of this.held.splice(0)) answer();
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse, body: string): Promise<void> {
    const send = (value: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const target = (req.url ?? '').split('?')[0] ?? '';
    if (target === `/repos/${SLUG}/pulls`) {
      await this.onList();
      send([...this.pulls].map(([number, pull]) => this.body(number, pull)));
      return;
    }
    const match = /\/pulls\/(\d+)(\/merge)?$/.exec(target);
    const number = Number(match?.[1]);
    const pull = this.pulls.get(number);
    if (pull === undefined) {
      send({ message: 'Not Found' }, 404);
      return;
    }
    if (match?.[2] !== undefined && req.method === 'PUT') {
      this.merges.push({ number, method: (JSON.parse(body) as { merge_method: string }).merge_method });
      send({ merged: true });
      return;
    }
    if (this.holding) await new Promise<void>((resolve) => this.held.push(resolve));
    send(this.body(number, pull));
  }

  private body(number: number, pull: Pull): unknown {
    return {
      number,
      title: `Pull ${String(number)}`,
      html_url: `https://github.com/${SLUG}/pull/${String(number)}`,
      state: 'open',
      merged: false,
      draft: pull.draft,
      mergeable: true,
      mergeable_state: 'clean',
      head: { ref: pull.headRef, sha: `sha-${String(number)}`, repo: { full_name: SLUG } },
      base: { ref: pull.baseRef, sha: 'base' },
      user: { login: 'octocat' },
      updated_at: '2026-12-23T00:00:00Z',
    };
  }
}

const idleScan: ConflictScan = {
  start: () => undefined,
  stop: () => undefined,
  tick: () => Promise.resolve(0),
  fixNow: () => Promise.resolve({ ok: false, code: 'no_fixer', reason: 'stub' }),
  conflicted: () => null,
};

interface Answer<T> {
  readonly status: number;
  readonly body: T;
}

describe('repository merges api', () => {
  let github: FakeGithub;
  let server: http.Server;
  let db: Database;
  let dataDir: string;
  let baseUrl: string;
  let cookie: string;
  let repositoryId: string;
  let signedIn: boolean;
  let stackMerging: boolean;

  beforeEach(async () => {
    github = new FakeGithub();
    signedIn = true;
    stackMerging = false;
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'chief-merges-api-'));
    const config = loadConfig({
      CHIEF_WEB_PASSWORD: PASSWORD,
      DATA_DIR: dataDir,
      GITHUB_API_URL: await listen(github.server),
    });
    db = openDatabase(IN_MEMORY);
    addClaudeAccount(config, db);
    repositoryId = createRepository(db, {
      name: 'demo',
      sshUrl: 'git@github.com:acme/demo.git',
      githubSlug: SLUG,
      defaultBaseBranch: 'main',
    }).id;

    const app = createApp(config, createAuthService(config, db), db, {
      prConflicts: idleScan,
      runCommand: () =>
        Promise.resolve({
          code: signedIn ? 0 : 1,
          stdout: JSON.stringify({ loggedIn: signedIn, authMethod: signedIn ? 'claude.ai' : 'none' }),
          stderr: '',
          timedOut: false,
        }),
    });
    server = http.createServer(app);
    baseUrl = await listen(server);
    // After the app: its own pollers find no token on their first tick.
    setSetting(db, 'github_token', 'ghp_test');
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  });

  afterEach(async () => {
    github.release();
    // A stack merge cannot be stopped, and must not outlive the database.
    if (stackMerging) await until(() => listSessions(db).every((session) => session.status === 'merged'));
    for (const each of [server, github.server]) {
      each.closeAllConnections();
      await new Promise((resolve) => each.close(resolve));
    }
    closeDatabase(db);
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function call<T = { error: string; message: string }>(
    method: string,
    target: string,
    body?: unknown,
  ): Promise<Answer<T>> {
    const response = await fetch(`${baseUrl}${target}`, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as T };
  }

  const mergeAll = (id = repositoryId): string => `/api/pull-requests/${id}/merge-all`;
  const pull = (number: number, overrides: Partial<Pull> = {}): void => {
    github.pulls.set(number, { headRef: `chief/pull-${String(number)}`, baseRef: 'main', draft: false, ...overrides });
  };
  const start = async (numbers: number[]): Promise<RepositoryMergeJobView> => {
    const { status, body } = await call<RepositoryMergeJobView>('POST', mergeAll(), { method: 'squash', numbers });
    assert.equal(status, 202);
    return body;
  };
  const finished = async (id: string): Promise<RepositoryMergeJobView> => {
    let view: RepositoryMergeJobView | null = null;
    await until(async () => {
      view = (await call<RepositoryMergeJobView>('GET', `/api/repository-merges/${id}`)).body;
      return !view.running;
    });
    assert.ok(view);
    return view;
  };
  const refuses = async (
    answer: Promise<Answer<{ error: string; message: string }>>,
    status: number,
    code: string,
    message: RegExp,
  ): Promise<void> => {
    const { status: actual, body } = await answer;
    assert.deepEqual([actual, body.error], [status, code]);
    assert.match(body.message, message);
  };

  /** A parent and a session that builds after it, each with a pull request. */
  const stack = (): Session => {
    const member = (number: number, name: string, parent: Session | null): Session => {
      const created = createSession(db, {
        repositoryId,
        name,
        baseBranch: 'main',
        prTargetBranch: 'main',
        parentSessionId: parent?.id ?? null,
      });
      pull(number, { headRef: created.featureBranch });
      const updated = updateSession(db, created.id, {
        status: 'pr-open',
        prUrl: `https://github.com/${SLUG}/pull/${String(number)}`,
      });
      assert.ok(updated);
      return updated;
    };
    const parent = member(1, 'parent', null);
    member(2, 'child', parent);
    return parent;
  };

  const mergeStack = async (parent: Session): Promise<void> => {
    const { status } = await call('POST', `/api/stacks/${parent.id}/merge`, { method: 'squash' });
    assert.equal(status, 202);
    stackMerging = true;
  };

  it('previews, starts and follows a merge of the confirmed pull requests only', async () => {
    pull(1);
    pull(2);
    pull(3, { draft: true });

    const before = await call<{ plan: RepositoryMergePlan; job: unknown }>('GET', mergeAll());
    assert.equal(before.status, 200);
    assert.deepEqual(before.body.plan.merge.map((entry) => entry.number), [1, 2]);
    assert.deepEqual(before.body.plan.leftOut.map((entry) => entry.number), [3]);
    assert.equal(before.body.job, null);

    // Opened after the operator confirmed.
    pull(4);
    const { status, body: job } = await call<RepositoryMergeJobView>('POST', mergeAll(), {
      method: 'rebase',
      numbers: [1, 2],
    });
    assert.equal(status, 202);
    assert.equal(job.repositoryId, repositoryId);
    assert.equal(job.method, 'rebase');

    const view = await finished(job.id);
    assert.deepEqual(view.merged.map((entry) => entry.number), [1, 2]);
    assert.deepEqual(github.merges, [
      { number: 1, method: 'rebase' },
      { number: 2, method: 'rebase' },
    ]);
    const after = await call<{ job: RepositoryMergeJobView }>('GET', mergeAll());
    assert.deepEqual(after.body.job, view);
  });

  it('works the plan out again when it starts', async () => {
    pull(1);
    pull(2);
    await call('GET', mergeAll());
    pull(2, { draft: true });

    const view = await finished((await start([1, 2])).id);

    assert.deepEqual(github.merges.map((entry) => entry.number), [1]);
    assert.deepEqual(view.skipped.map((entry) => entry.number), [2]);
  });

  it('stops a job before its next merge', async () => {
    pull(1);
    github.hold();
    const { id } = await start([1]);

    const stopped = await call<RepositoryMergeJobView>('DELETE', `/api/repository-merges/${id}`);
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.stopRequested, true);

    github.release();
    const view = await finished(id);
    assert.deepEqual(view.remaining.map((entry) => entry.number), [1]);
    assert.deepEqual(github.merges, []);
  });

  it('lists the last job of each repository without asking GitHub', async () => {
    assert.deepEqual((await call('GET', '/api/repository-merges')).body, { merges: [] });
    pull(1);
    github.hold();
    const { id } = await start([1]);
    github.onList = () => Promise.reject(new Error('GitHub was asked for the pull requests.'));

    const running = await call<{ merges: RepositoryMergeJobView[] }>('GET', '/api/repository-merges');
    assert.equal(running.status, 200);
    assert.deepEqual(running.body.merges.map((job) => [job.id, job.running]), [[id, true]]);

    github.release();
    const view = await finished(id);
    assert.deepEqual((await call('GET', '/api/repository-merges')).body, { merges: [view] });
  });

  it('answers 404 for a job it does not know', async () => {
    await refuses(call('GET', '/api/repository-merges/nope'), 404, 'repository_merge_not_found', /No Merge all/);
    await refuses(call('DELETE', '/api/repository-merges/nope'), 404, 'repository_merge_not_found', /No Merge all/);
  });

  it('refuses an unknown repository, to preview and to start', async () => {
    await refuses(call('GET', mergeAll('nope')), 404, 'repository_not_found', /No such repository/);
    const body = { method: 'squash', numbers: [1] };
    await refuses(call('POST', mergeAll('nope'), body), 404, 'repository_not_found', /No such repository/);
  });

  it('refuses an invalid or missing method', async () => {
    pull(1);
    for (const method of ['octopus', undefined, 1]) {
      await refuses(call('POST', mergeAll(), { method, numbers: [1] }), 400, 'invalid_merge_method', /squash, merge, rebase/);
    }
    assert.deepEqual(github.merges, []);
  });

  it('never reads missing or malformed numbers as all of them', async () => {
    pull(1);
    for (const numbers of [undefined, null, 1, ['1'], [1.5], [0]]) {
      await refuses(call('POST', mergeAll(), { method: 'squash', numbers }), 400, 'invalid_pull_request_numbers', /numbers/);
    }
    assert.deepEqual(github.merges, []);
  });

  it('refuses without a GitHub token', async () => {
    deleteSetting(db, 'github_token');
    await refuses(call('GET', mergeAll()), 400, 'github_token_missing', /No GitHub token/);
    const body = { method: 'squash', numbers: [1] };
    await refuses(call('POST', mergeAll(), body), 400, 'github_token_missing', /No GitHub token/);
  });

  it('refuses when nothing confirmed can be merged', async () => {
    pull(1);
    for (const numbers of [[], [99]]) {
      await refuses(call('POST', mergeAll(), { method: 'squash', numbers }), 400, 'nothing_to_merge', /can be merged/);
    }
  });

  it('refuses a second Merge all, and a stack merge, while one runs in the repository', async () => {
    const parent = stack();
    github.hold();
    const { id } = await start([1, 2]);

    const again = call('POST', mergeAll(), { method: 'squash', numbers: [1] });
    await refuses(again, 409, 'repository_merge_running', /already being merged/);
    const stackMerge = call('POST', `/api/stacks/${parent.id}/merge`, { method: 'squash' });
    await refuses(stackMerge, 409, 'repository_merge_running', /Merge all is running/);

    await call('DELETE', `/api/repository-merges/${id}`);
    github.release();
    await finished(id);
    // Over, so no longer in the way.
    await mergeStack(parent);
  });

  it('refuses while a stack merge runs in the repository', async () => {
    const parent = stack();
    github.hold();
    await mergeStack(parent);

    const body = { method: 'squash', numbers: [1, 2] };
    await refuses(call('POST', mergeAll(), body), 409, 'stack_merge_running', /stack of this repository/);
  });

  it('refuses when a stack merge started while the plan was being made', async () => {
    const parent = stack();
    github.hold();
    github.onList = () => mergeStack(parent);

    const body = { method: 'squash', numbers: [1, 2] };
    await refuses(call('POST', mergeAll(), body), 409, 'stack_merge_running', /stack of this repository/);
  });

  it('is behind the Claude guard to start, but not to preview', async () => {
    signedIn = false;
    pull(1);

    const body = { method: 'squash', numbers: [1] };
    await refuses(call('POST', mergeAll(), body), 409, 'claude_not_authenticated', /Claude/);
    assert.equal((await call('GET', mergeAll())).status, 200);
    assert.deepEqual(github.merges, []);
  });

  it('requires the session cookie, and is not part of the agent API', async () => {
    const generated = await call<{ token: string }>('POST', '/api/settings/agent-token');
    const headers = { authorization: `Bearer ${generated.body.token}`, 'content-type': 'application/json' };
    const post = async (target: string): Promise<number> =>
      (await fetch(`${baseUrl}${target}`, { method: 'POST', headers, body: '{"method":"squash","numbers":[1]}' })).status;

    assert.equal(await post(mergeAll()), 401);
    assert.equal(await post(`/api/agent/pull-requests/${repositoryId}/merge-all`), 404);
  });
});

async function listen(server: http.Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 500; tries += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('It took too long.');
}
