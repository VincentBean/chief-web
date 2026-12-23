import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createPrConflictFix,
  createPrReview,
  createPrRun,
  createRepository,
  createSession,
  type Database,
  deleteSetting,
  enqueueBuild,
  IN_MEMORY,
  openDatabase,
  prRefId,
  type Session,
  type SessionStatus,
  setSetting,
  updatePrReview,
  updatePrRun,
  updateSession,
} from '../db/index.js';
import { GithubApiError } from '../lib/github.js';
import type { OpenPullRequest, RepositoryPullRequests } from '../lib/github-review.js';
import { type RepositoryMergeError, type RepositoryMergePlan, RepositoryMergeService } from './index.js';

const SLUG = 'acme/demo';

class World {
  readonly db: Database = openDatabase(IN_MEMORY);
  readonly repositoryId = createRepository(this.db, {
    name: 'demo',
    sshUrl: 'git@github.com:acme/demo.git',
    githubSlug: SLUG,
  }).id;
  readonly pulls: OpenPullRequest[] = [];
  readonly asked: (readonly string[])[] = [];
  answer: () => Promise<RepositoryPullRequests[]> = () => Promise.resolve([this.listing()]);
  readonly service = new RepositoryMergeService(this.db, {
    list: (_token, slugs) => {
      this.asked.push(slugs);
      return this.answer();
    },
  });

  constructor() {
    setSetting(this.db, 'github_token', 'ghp_test');
  }

  listing(overrides: Partial<RepositoryPullRequests> = {}): RepositoryPullRequests {
    return { slug: SLUG, pullRequests: this.pulls, error: null, message: null, truncated: false, ...overrides };
  }

  pull(number: number, headRef: string, overrides: Partial<OpenPullRequest> = {}): void {
    this.pulls.push({
      number,
      title: `Pull ${String(number)}`,
      url: `https://github.com/acme/demo/pull/${String(number)}`,
      headRef,
      headSha: `sha-${String(number)}`,
      headSlug: SLUG,
      baseRef: 'main',
      fromFork: false,
      draft: false,
      authorLogin: 'octocat',
      updatedAt: '2026-12-23T00:00:00Z',
      ...overrides,
    });
  }

  /** A session and the pull request it opened: a draft on the parent's branch while that is unmerged. */
  session(
    number: number,
    name: string,
    options: { status?: SessionStatus; parent?: Session; pull?: Partial<OpenPullRequest> } = {},
  ): Session {
    const { parent } = options;
    const created = createSession(this.db, {
      repositoryId: this.repositoryId,
      name,
      baseBranch: 'main',
      prTargetBranch: 'main',
      parentSessionId: parent?.id ?? null,
    });
    this.pull(number, created.featureBranch, {
      ...(parent === undefined ? {} : { draft: true, baseRef: parent.featureBranch }),
      ...options.pull,
    });
    const updated = updateSession(this.db, created.id, {
      status: options.status ?? 'pr-open',
      prUrl: `https://github.com/acme/demo/pull/${String(number)}`,
      stackedOn: parent?.featureBranch ?? null,
    });
    assert.ok(updated);
    return updated;
  }

  /** What a run or review of a pull request is created from. */
  run(prNumber: number) {
    return {
      repositoryId: this.repositoryId,
      prNumber,
      prUrl: `https://github.com/acme/demo/pull/${String(prNumber)}`,
      prTitle: 'x',
      headBranch: 'chief/x',
      baseBranch: 'main',
    };
  }

  plan(): Promise<RepositoryMergePlan> {
    return this.service.plan(this.repositoryId);
  }
}

const order = (plan: RepositoryMergePlan): number[] => plan.merge.map((entry) => entry.number);
const reasons = (plan: RepositoryMergePlan): [number, string][] =>
  plan.leftOut.map((entry) => [entry.number, entry.reason]);

describe('the merge order', () => {
  it('is the lowest number first, with or without a session', async () => {
    const w = new World();
    w.session(9, 'nine');
    w.pull(4, 'chief/deleted-session');
    w.session(7, 'seven');

    const plan = await w.plan();

    assert.deepEqual(order(plan), [4, 7, 9]);
    assert.deepEqual(plan.leftOut, []);
    assert.deepEqual(plan.merge[0], {
      number: 4,
      title: 'Pull 4',
      url: 'https://github.com/acme/demo/pull/4',
      headBranch: 'chief/deleted-session',
      targetBranch: 'main',
      sessionId: null,
      parentNumber: null,
    });
    assert.deepEqual(w.asked, [[SLUG]]);
  });

  it('puts a stack of three parents first, even when a child has a lower number', async () => {
    const w = new World();
    const one = w.session(8, 'one');
    const two = w.session(3, 'two', { parent: one });
    w.session(5, 'three', { parent: two });

    const plan = await w.plan();

    assert.deepEqual(
      plan.merge.map((entry) => [entry.number, entry.parentNumber, entry.targetBranch]),
      [
        [8, null, 'main'],
        [3, 8, 'main'],
        [5, 3, 'main'],
      ],
    );
    assert.deepEqual(plan.leftOut, []);
  });

  it('keeps to the numbers between two separate stacks', async () => {
    const w = new World();
    const a = w.session(1, 'a');
    const b = w.session(2, 'b');
    w.session(3, 'b-child', { parent: b });
    w.session(4, 'a-child', { parent: a });

    assert.deepEqual(order(await w.plan()), [1, 2, 3, 4]);
  });
});

describe('what is left out', () => {
  it('only counts other branches and forks', async () => {
    const w = new World();
    w.session(1, 'mine');
    w.pull(2, 'feature/other');
    w.pull(3, 'chief/from-fork', { fromFork: true });

    const plan = await w.plan();

    assert.deepEqual(order(plan), [1]);
    assert.deepEqual(plan.leftOut, []);
    assert.equal(plan.others, 2);
  });

  it('leaves out a draft nothing in the list explains', async () => {
    const w = new World();
    w.session(1, 'draft', { pull: { draft: true } });
    w.pull(2, 'chief/no-session', { draft: true });

    assert.deepEqual(reasons(await w.plan()), [
      [1, 'draft'],
      [2, 'draft'],
    ]);
  });

  it('leaves out a stacked draft whose own delivery did not end well', async () => {
    const w = new World();
    const parent = w.session(1, 'parent');
    w.session(2, 'child', { parent, status: 'failed' });

    const plan = await w.plan();

    assert.deepEqual(order(plan), [1]);
    assert.deepEqual(reasons(plan), [[2, 'draft']]);
  });

  it('says the sync still has to move a draft whose parent is merged', async () => {
    const w = new World();
    const parent = w.session(1, 'parent');
    w.session(2, 'child', { parent });
    updateSession(w.db, parent.id, { status: 'merged' });
    w.pulls.shift();

    const plan = await w.plan();

    assert.deepEqual(reasons(plan), [[2, 'draft']]);
    assert.match(plan.leftOut[0]?.message ?? '', /next pull request sync/);
  });

  for (const status of ['reviewing', 'fixing', 'building', 'waiting', 'deciding'] as const) {
    it(`leaves out a session that is ${status}`, async () => {
      const w = new World();
      w.session(1, 'busy', { status });

      assert.deepEqual(reasons(await w.plan()), [[1, 'busy']]);
    });
  }

  it('leaves out a pull request with a review or feedback run going or queued', async () => {
    const w = new World();
    for (const number of [1, 2, 3, 4]) w.pull(number, `chief/x${String(number)}`);
    updatePrReview(w.db, createPrReview(w.db, w.run(1)).id, { status: 'running' });
    updatePrRun(w.db, createPrRun(w.db, w.run(2)).id, { status: 'running' });
    enqueueBuild(w.db, { kind: 'pr-review', refId: prRefId(w.repositoryId, 3) });
    enqueueBuild(w.db, { kind: 'pr-feedback', refId: prRefId(w.repositoryId, 4) });

    const plan = await w.plan();

    assert.deepEqual(order(plan), []);
    assert.deepEqual(reasons(plan), [
      [1, 'busy'],
      [2, 'busy'],
      [3, 'busy'],
      [4, 'busy'],
    ]);
  });

  it('leaves out a session that is on the build queue', async () => {
    const w = new World();
    const session = w.session(1, 'queued', { status: 'failed' });
    enqueueBuild(w.db, { kind: 'session', refId: session.id });

    assert.deepEqual(reasons(await w.plan()), [[1, 'busy']]);
  });

  it('includes a pull request whose run was stopped, and one whose conflicts are being fixed', async () => {
    const w = new World();
    w.pull(1, 'chief/stopped');
    w.pull(2, 'chief/conflicted');
    createPrReview(w.db, w.run(1)); // Pending without a queue entry: what a stop leaves behind.
    createPrRun(w.db, w.run(1));
    createPrConflictFix(w.db, { ...w.run(2), headSha: 'h', baseSha: 'b' });

    assert.deepEqual(order(await w.plan()), [1, 2]);
  });

  it('leaves out a pull request on another branch than its session is meant for', async () => {
    const w = new World();
    const other = w.session(1, 'other');
    w.session(2, 'moved', { pull: { baseRef: 'develop' } });
    w.session(3, 'not-a-child', { pull: { baseRef: other.featureBranch } });

    const plan = await w.plan();

    assert.deepEqual(order(plan), [1]);
    assert.deepEqual(reasons(plan), [
      [2, 'base'],
      [3, 'base'],
    ]);
  });

  it('leaves out a pull request without a session on another chief/ branch', async () => {
    const w = new World();
    const parent = w.session(1, 'parent');
    w.pull(2, 'chief/orphan', { baseRef: parent.featureBranch });
    w.pull(3, 'chief/release', { baseRef: 'release' });

    const plan = await w.plan();

    assert.deepEqual(order(plan), [1, 3]);
    assert.deepEqual(reasons(plan), [[2, 'base']]);
  });

  it('leaves out everything that builds on one that is left out', async () => {
    const w = new World();
    const one = w.session(1, 'one', { status: 'reviewing' });
    const two = w.session(2, 'two', { parent: one });
    w.session(3, 'three', { parent: two });
    w.session(4, 'alone');

    const plan = await w.plan();

    assert.deepEqual(order(plan), [4]);
    assert.deepEqual(reasons(plan), [
      [1, 'busy'],
      [2, 'parent'],
      [3, 'parent'],
    ]);
    assert.match(plan.leftOut[1]?.message ?? '', /"one"/);
    assert.match(plan.leftOut[2]?.message ?? '', /"two"/);
  });

  it('does not merge the work of an unmerged parent through a child somebody marked ready', async () => {
    const w = new World();
    const parent = w.session(1, 'parent', { pull: { draft: true } });
    w.session(2, 'child', { parent, pull: { draft: false, baseRef: 'main' } });

    assert.deepEqual(reasons(await w.plan()), [
      [1, 'draft'],
      [2, 'parent'],
    ]);
  });

  it('does not take a merged session for the owner of a later pull request on its branch', async () => {
    const w = new World();
    const merged = w.session(1, 'again', { status: 'merged' });
    w.pulls.length = 0;
    w.pull(6, merged.featureBranch);

    assert.equal((await w.plan()).merge[0]?.sessionId, null);
  });
});

describe('a listing that is not complete', () => {
  const failsWith = (code: string, status: number) => (cause: unknown) => {
    const error = cause as RepositoryMergeError;
    assert.equal(error.name, 'RepositoryMergeError');
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  };

  it('is an error when GitHub refused it, could not be reached or gave no answer', async () => {
    const w = new World();
    w.answer = () => Promise.resolve([w.listing({ error: 'github_forbidden', message: 'Rate limited.' })]);
    await assert.rejects(w.plan(), failsWith('github_forbidden', 400));
    await assert.rejects(w.plan(), /Rate limited\./);

    w.answer = () => Promise.reject(new GithubApiError('github_unreachable', 'No route.'));
    await assert.rejects(w.plan(), failsWith('github_unreachable', 502));

    w.answer = () => Promise.resolve([]);
    await assert.rejects(w.plan(), failsWith('github_error', 400));
  });

  it('is marked when it was truncated', async () => {
    const w = new World();
    w.pull(1, 'chief/one');
    assert.equal((await w.plan()).truncated, false);

    w.answer = () => Promise.resolve([w.listing({ truncated: true })]);
    const plan = await w.plan();
    assert.equal(plan.truncated, true);
    assert.deepEqual(order(plan), [1]);
  });

  it('is not asked for without a repository or a token', async () => {
    const w = new World();
    await assert.rejects(w.service.plan('nope'), failsWith('repository_not_found', 404));
    deleteSetting(w.db, 'github_token');
    await assert.rejects(w.plan(), failsWith('github_token_missing', 400));
    assert.deepEqual(w.asked, []);
  });
});
