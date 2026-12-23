import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createRepository,
  createSession,
  type Database,
  getSession,
  IN_MEMORY,
  openDatabase,
  type Session,
  type SessionStatus,
  setSetting,
  updateSession,
} from '../db/index.js';
import { GithubApiError, type MergeMethod, type PullRequestMergeability } from '../lib/github.js';
import { type StackMergeGithub, StackMergeError, StackMergeService } from './merge.js';

class FakeGithub implements StackMergeGithub {
  readonly merges: { number: number; method: MergeMethod; sha: string }[] = [];
  /** What the mergeability read answers per pull request number; clean on main by default. */
  readonly states = new Map<number, Partial<PullRequestMergeability>>();
  /** Failures the next merges of a pull request throw, in order. */
  readonly refusals = new Map<number, Error[]>();

  mergeability(_token: string, _slug: string, number: number): Promise<PullRequestMergeability> {
    return Promise.resolve({
      number,
      state: 'open',
      mergeable: 'clean',
      mergeableState: 'clean',
      headSha: `sha-${String(number)}`,
      baseSha: 'base',
      headRef: 'chief/x',
      baseRef: 'main',
      body: '',
      ...this.states.get(number),
    });
  }

  merge(_token: string, _slug: string, number: number, method: MergeMethod, sha: string): Promise<void> {
    const failure = this.refusals.get(number)?.shift();
    if (failure !== undefined) return Promise.reject(failure);
    this.merges.push({ number, method, sha });
    return Promise.resolve();
  }
}

class World {
  readonly db: Database = openDatabase(IN_MEMORY);
  readonly repositoryId: string;
  readonly github = new FakeGithub();
  readonly releases: string[] = [];
  /** Why a release fails, per session name. */
  readonly releaseFailures = new Map<string, string>();
  readonly service: StackMergeService;
  private next = 1;

  constructor() {
    this.repositoryId = createRepository(this.db, {
      name: 'demo',
      sshUrl: 'git@github.com:acme/demo.git',
      githubSlug: 'acme/demo',
    }).id;
    setSetting(this.db, 'github_token', 'ghp_test');
    this.service = new StackMergeService(
      this.db,
      {
        release: (session: Session) => {
          this.releases.push(session.name);
          return Promise.resolve(this.releaseFailures.get(session.name) ?? null);
        },
      },
      this.github,
      { pollMs: 1, waitMs: 200 },
    );
  }

  /** A session with a pull request numbered in creation order, unless it has not got one. */
  session(name: string, status: SessionStatus, parent: Session | null = null): Session {
    const created = createSession(this.db, {
      repositoryId: this.repositoryId,
      name,
      baseBranch: 'main',
      prTargetBranch: 'main',
      parentSessionId: parent?.id ?? null,
    });
    const number = this.next++;
    const prUrl = ['pr-open', 'reviewing', 'fixing', 'finished'].includes(status)
      ? `https://github.com/acme/demo/pull/${String(number)}`
      : null;
    return updateSession(this.db, created.id, { status, prUrl, stackedOn: parent === null ? null : parent.featureBranch }) ?? created;
  }

  status(session: Session): SessionStatus | undefined {
    return getSession(this.db, session.id)?.status;
  }

  async merge(root: Session, method: MergeMethod = 'squash'): Promise<ReturnType<StackMergeService['job']>> {
    const started = this.service.start(root.id, method);
    const id = started.merge?.id ?? root.id;
    await this.service.whenIdle(id);
    return this.service.job(id);
  }
}

describe('stacks', () => {
  it('lists a session and everything that builds after it, parents first', () => {
    const w = new World();
    const parent = w.session('parent', 'pr-open');
    const child = w.session('child', 'pr-open', parent);
    w.session('grandchild', 'building', child);
    w.session('alone', 'pr-open');

    const stacks = w.service.stacks();

    assert.equal(stacks.length, 1);
    assert.equal(stacks[0]?.rootSessionId, parent.id);
    assert.deepEqual(
      stacks[0]?.sessions.map((member) => [member.name, member.depth, member.prNumber]),
      [
        ['parent', 0, 1],
        ['child', 1, 2],
        ['grandchild', 2, null],
      ],
    );
  });

  it('starts the stack after a parent that is merged already', () => {
    const w = new World();
    const parent = w.session('parent', 'merged');
    const child = w.session('child', 'pr-open', parent);
    w.session('grandchild', 'pr-open', child);

    assert.deepEqual(w.service.stacks().map((stack) => stack.rootSessionId), [child.id]);
  });
});

describe('merging a stack', () => {
  it('releases and merges every pull request, parents first', async () => {
    const w = new World();
    const parent = w.session('parent', 'pr-open');
    const child = w.session('child', 'pr-open', parent);
    const grandchild = w.session('grandchild', 'pr-open', child);

    const job = await w.merge(parent, 'merge');

    assert.equal(job?.error, null);
    assert.equal(job?.running, false);
    assert.deepEqual(job?.merged, ['parent', 'child', 'grandchild']);
    assert.deepEqual(w.releases, ['parent', 'child', 'grandchild']);
    assert.deepEqual(w.github.merges, [
      { number: 1, method: 'merge', sha: 'sha-1' },
      { number: 2, method: 'merge', sha: 'sha-2' },
      { number: 3, method: 'merge', sha: 'sha-3' },
    ]);
    for (const session of [parent, child, grandchild]) assert.equal(w.status(session), 'merged');
  });

  it('stops at a conflict and leaves everything after it alone', async () => {
    const w = new World();
    const parent = w.session('parent', 'pr-open');
    const child = w.session('child', 'pr-open', parent);
    const grandchild = w.session('grandchild', 'pr-open', child);
    w.github.states.set(2, { mergeable: 'conflicted' });

    const job = await w.merge(parent);

    assert.deepEqual(job?.merged, ['parent']);
    assert.match(job?.error ?? '', /#2 of "child" conflicts with "main"/);
    assert.equal(w.status(child), 'pr-open');
    assert.equal(w.status(grandchild), 'pr-open');
    assert.deepEqual(w.releases, ['parent', 'child']);
  });

  it('waits while GitHub has not decided, or the checks are still running', async () => {
    const w = new World();
    const parent = w.session('parent', 'pr-open');
    w.session('child', 'pr-open', parent);
    w.github.states.set(1, { mergeable: 'unknown' });
    w.github.refusals.set(2, [new GithubApiError('github_error', 'GitHub returned HTTP 405: Required status check "ci" is expected.', 405)]);
    setTimeout(() => w.github.states.delete(1), 20);

    const job = await w.merge(parent);

    assert.equal(job?.error, null);
    assert.deepEqual(job?.merged, ['parent', 'child']);
  });

  it('gives up after the wait with what GitHub said last', async () => {
    const w = new World();
    const parent = w.session('parent', 'pr-open');
    w.session('child', 'pr-open', parent);
    const pending = new GithubApiError('github_error', 'GitHub returned HTTP 405: Required status check "ci" is expected.', 405);
    w.github.refusals.set(1, Array.from({ length: 1000 }, () => pending));

    const job = await w.merge(parent);

    assert.deepEqual(job?.merged, []);
    assert.match(job?.error ?? '', /would not merge #1 of "parent" within .* Required status check "ci" is expected/);
  });

  it('stops at once when the repository does not allow the method', async () => {
    const w = new World();
    const parent = w.session('parent', 'pr-open');
    w.session('child', 'pr-open', parent);
    w.github.refusals.set(1, [new GithubApiError('github_error', 'GitHub returned HTTP 405: Squash merges are not allowed on this repository.', 405)]);

    const job = await w.merge(parent);

    assert.match(job?.error ?? '', /will not merge #1 of "parent": .*Squash merges are not allowed/);
  });

  it('stops at a session that has no pull request yet, or is still being reviewed', async () => {
    const w = new World();
    const parent = w.session('parent', 'pr-open');
    const child = w.session('child', 'reviewing', parent);
    w.session('grandchild', 'building', child);

    const job = await w.merge(parent);

    assert.deepEqual(job?.merged, ['parent']);
    assert.match(job?.error ?? '', /code review of "child" is still running/);
  });

  it('stops when a pull request cannot be released', async () => {
    const w = new World();
    const parent = w.session('parent', 'pr-open');
    w.session('child', 'pr-open', parent);
    w.releaseFailures.set('child', 'Pushing "chief/child" failed.');

    const job = await w.merge(parent);

    assert.deepEqual(job?.merged, ['parent']);
    assert.match(job?.error ?? '', /"child" could not be made ready to merge: Pushing "chief\/child" failed\./);
  });

  it('counts as running in its repository until its last session is merged', async () => {
    const w = new World();
    const parent = w.session('parent', 'pr-open');
    const child = w.session('child', 'pr-open', parent);
    w.github.states.set(2, { mergeable: 'unknown' });
    assert.equal(w.service.running(w.repositoryId), false);

    w.service.start(parent.id, 'squash');
    while (w.status(parent) !== 'merged') await new Promise((resolve) => setTimeout(resolve, 1));
    // One session is left, which is no stack any more.
    assert.deepEqual(w.service.stacks(), []);
    assert.equal(w.service.running(w.repositoryId), true);
    assert.equal(w.service.running('another'), false);

    w.github.states.delete(2);
    await w.service.whenIdle(parent.id);
    assert.equal(w.status(child), 'merged');
    assert.equal(w.service.running(w.repositoryId), false);
  });

  it('refuses a second merge of the same stack while one runs, and an unknown stack', () => {
    const w = new World();
    const parent = w.session('parent', 'pr-open');
    const child = w.session('child', 'pr-open', parent);
    w.github.states.set(1, { mergeable: 'unknown' });

    w.service.start(parent.id, 'squash');
    assert.throws(() => w.service.start(parent.id, 'squash'), (error: unknown) => {
      assert.ok(error instanceof StackMergeError);
      assert.equal(error.code, 'stack_merge_running');
      return true;
    });
    assert.throws(() => w.service.start(child.id, 'squash'), { name: 'StackMergeError' });
    assert.equal(w.service.stacks()[0]?.merge?.running, true);
  });
});
