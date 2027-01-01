import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createRepository,
  createSession,
  type Database,
  deleteSession,
  getSession,
  IN_MEMORY,
  openDatabase,
  type Session,
  type SessionStatus,
  setSetting,
  updateSession,
} from '../db/index.js';
import { GithubApiError, type PullRequestMergeability } from '../lib/github.js';
import type { OpenPullRequest } from '../lib/github-review.js';
import type { FixNowResult, PrConflictFixView } from '../prconflicts/index.js';
import {
  type RepositoryMergeJobView,
  RepositoryMergeJobs,
  type RepositoryMergeError,
  type RepositoryMergeOptions,
  RepositoryMergeService,
} from './index.js';

type State = Partial<PullRequestMergeability>;

const SLUG = 'acme/demo';
const CONFLICT: State = { mergeable: 'conflicted', mergeableState: 'dirty' };
const refused = (code: string, reason: string): FixNowResult => ({ ok: false, code, reason });

/** One repository whose GitHub and conflict fixer are stubs that write down, in `log`, what is asked of them. */
class World {
  readonly db: Database = openDatabase(IN_MEMORY);
  readonly repositoryId = createRepository(this.db, {
    name: 'demo',
    sshUrl: 'git@github.com:acme/demo.git',
    githubSlug: SLUG,
  }).id;
  readonly pulls: OpenPullRequest[] = [];
  /** What GitHub says about a pull request now; open and clean on main by default. */
  readonly states = new Map<number, State>();
  readonly mergeFailures = new Map<number, Error>();
  readonly releaseFailures = new Map<string, string>();
  readonly log: string[] = [];
  /** The job's phases, each once in a row. */
  readonly phases: string[] = [];
  /** What asking for a fix does; by default it resolves the conflict. */
  onFix: (number: number) => FixNowResult = (number) => {
    this.states.set(number, {});
    return this.fixed(number, { status: 'succeeded' });
  };
  onRead: (number: number) => void = () => undefined;
  onRelease: () => void = () => undefined;
  onLook: () => void = () => undefined;
  private readonly fixes = new Map<number, PrConflictFixView>();
  readonly jobs: RepositoryMergeJobs;

  constructor(options: RepositoryMergeOptions = {}) {
    setSetting(this.db, 'github_token', 'ghp_test');
    this.jobs = new RepositoryMergeJobs(
      this.db,
      new RepositoryMergeService(this.db, {
        list: () =>
          Promise.resolve([{ slug: SLUG, pullRequests: this.pulls, error: null, message: null, truncated: false }]),
      }),
      {
        mergeability: (_token, _slug, number) => {
          this.note();
          this.log.push(`read ${String(number)}`);
          this.onRead(number);
          return Promise.resolve({
            number,
            state: 'open',
            mergeable: 'clean',
            mergeableState: 'clean',
            headSha: 'head',
            baseSha: 'base',
            headRef: 'chief/x',
            baseRef: 'main',
            body: '',
            ...this.states.get(number),
          });
        },
        merge: (_token, _slug, number, method) => {
          this.note();
          const failure = this.mergeFailures.get(number);
          if (failure !== undefined) return Promise.reject(failure);
          this.log.push(`merge ${String(number)} ${method}`);
          return Promise.resolve();
        },
      },
      {
        release: (session) => {
          this.note();
          this.log.push(`release ${session.name}`);
          this.onRelease();
          return Promise.resolve(this.releaseFailures.get(session.name) ?? null);
        },
      },
      {
        fixNow: (repositoryId, number) => {
          assert.equal(repositoryId, this.repositoryId);
          this.note();
          this.log.push(`fix ${String(number)}`);
          return Promise.resolve(this.onFix(number));
        },
      },
      {
        find: (_repositoryId, number) => {
          this.note();
          this.onLook();
          return this.fixes.get(number) ?? null;
        },
      },
      { pollMs: 1, waitMs: 5_000, ...options },
    );
  }

  private note(): void {
    const phase = this.jobs.latest(this.repositoryId)?.current?.phase;
    if (phase !== undefined && this.phases.at(-1) !== phase) this.phases.push(phase);
  }

  pull(number: number, overrides: Partial<OpenPullRequest> = {}): void {
    this.pulls.push({
      number,
      title: `Pull ${String(number)}`,
      url: `https://github.com/acme/demo/pull/${String(number)}`,
      headRef: `chief/pull-${String(number)}`,
      headSha: 'head',
      headSlug: SLUG,
      baseRef: 'main',
      fromFork: false,
      draft: false,
      authorLogin: 'octocat',
      updatedAt: '2026-12-23T00:00:00Z',
      ...overrides,
    });
  }

  session(number: number, name: string, parent?: Session): Session {
    const created = createSession(this.db, {
      repositoryId: this.repositoryId,
      name,
      baseBranch: 'main',
      prTargetBranch: 'main',
      parentSessionId: parent?.id ?? null,
    });
    this.pull(number, {
      headRef: created.featureBranch,
      ...(parent === undefined ? {} : { draft: true, baseRef: parent.featureBranch }),
    });
    const updated = updateSession(this.db, created.id, {
      status: 'pr-open',
      prUrl: `https://github.com/acme/demo/pull/${String(number)}`,
      stackedOn: parent?.featureBranch ?? null,
    });
    assert.ok(updated);
    return updated;
  }

  /** Puts a conflict fix of a pull request in place, as the answer to asking for one. */
  fixed(number: number, overrides: Partial<PrConflictFixView>): FixNowResult {
    this.fixes.set(number, {
      id: `fix-${String(number)}`,
      repositoryId: this.repositoryId,
      prNumber: number,
      prUrl: '',
      prTitle: '',
      headBranch: 'chief/x',
      baseBranch: 'main',
      status: 'running',
      running: false,
      phase: null,
      attempts: 1,
      failureStage: null,
      failureStageLabel: null,
      lastError: null,
      mergeSha: null,
      startedAt: null,
      finishedAt: null,
      ...overrides,
    });
    return { ok: true, prNumber: number, headBranch: 'chief/x', baseBranch: 'main' };
  }

  start(numbers = this.pulls.map((pull) => pull.number)): Promise<RepositoryMergeJobView> {
    return this.jobs.start(this.repositoryId, 'squash', numbers);
  }

  async run(numbers?: number[]): Promise<RepositoryMergeJobView> {
    const { id } = await this.start(numbers);
    await this.jobs.whenIdle(id);
    const view = this.jobs.job(id);
    assert.ok(view);
    assert.equal(view.running, false);
    assert.equal(view.current, null);
    assert.ok(view.finishedAt);
    return view;
  }

  stop(): void {
    this.jobs.stop(this.jobs.latest(this.repositoryId)?.id ?? '');
  }

  status(session: Session): SessionStatus | undefined {
    return getSession(this.db, session.id)?.status;
  }

  count(line: string): number {
    return this.log.filter((entry) => entry === line).length;
  }
}

const numbers = (entries: readonly { number: number }[]): number[] => entries.map((entry) => entry.number);
const reasons = (view: RepositoryMergeJobView): [number, string][] =>
  view.skipped.map((entry) => [entry.number, entry.reason]);

describe('merging the pull requests of a repository', () => {
  it('merges them all in order, and releases only one that builds on another session', async () => {
    const w = new World();
    const parent = w.session(2, 'parent');
    const child = w.session(1, 'child', parent);
    w.pull(3);

    const started = await w.start();
    assert.equal(started.running, true);
    assert.equal(started.method, 'squash');
    await w.jobs.whenIdle(started.id);
    const view = w.jobs.latest(w.repositoryId);

    assert.deepEqual(
      w.log.filter((line) => !line.startsWith('read')),
      ['merge 2 squash', 'release child', 'merge 1 squash', 'merge 3 squash'],
    );
    assert.deepEqual(view?.merged[0], {
      number: 2,
      title: 'Pull 2',
      url: 'https://github.com/acme/demo/pull/2',
      conflictsFixed: false,
      elsewhere: false,
    });
    assert.deepEqual(view?.skipped, []);
    assert.deepEqual(view?.remaining, []);
    assert.equal(w.status(parent), 'merged');
    assert.equal(w.status(child), 'merged');
  });

  it('shows the current one, its phase, what is waited on and what is still to come', async () => {
    const w = new World();
    w.pull(1);
    w.pull(2);
    w.states.set(1, { mergeableState: 'unstable' });
    let seen: RepositoryMergeJobView | null = null;
    w.onRead = () => {
      const view = w.jobs.latest(w.repositoryId);
      if (view?.current?.phase !== 'waiting' || seen !== null) return;
      seen = view;
      w.states.set(1, {});
    };

    const view = await w.run();

    assert.deepEqual(numbers(view.merged), [1, 2]);
    const waiting = seen as RepositoryMergeJobView | null;
    assert.equal(waiting?.current?.number, 1);
    assert.equal(waiting.waitingOn, 'Its checks are failing or still running.');
    assert.deepEqual(numbers(waiting.remaining), [2]);
  });

  it('merges only what was confirmed, and says why a confirmed one is left out', async () => {
    const w = new World();
    const parent = w.session(1, 'parent');
    w.session(2, 'child', parent);
    w.pull(3);
    w.pull(4, { draft: true });

    const view = await w.run([2, 3, 4]);

    assert.deepEqual(numbers(view.merged), [3]);
    assert.deepEqual(reasons(view), [
      [4, 'It is a draft.'],
      [2, 'It builds on #1, which was not merged.'],
    ]);
    assert.equal(w.count('release child'), 0);
  });
});

describe('a pull request that conflicts', () => {
  it('is fixed, given a poll for its checks, and merged', async () => {
    const pollMs = 40;
    const w = new World({ pollMs });
    const session = w.session(1, 'one');
    w.states.set(1, CONFLICT);
    let fixedAt = 0;
    let waited = 0;
    const resolve = w.onFix;
    w.onFix = (number) => {
      fixedAt = performance.now();
      return resolve(number);
    };
    w.onRead = () => {
      if (fixedAt > 0 && waited === 0) waited = performance.now() - fixedAt;
    };

    const view = await w.run();

    assert.deepEqual(view.merged.map((entry) => [entry.number, entry.conflictsFixed]), [[1, true]]);
    assert.ok(waited >= pollMs - 2, `looked again after ${String(waited)} ms`);
    assert.deepEqual(w.log, ['read 1', 'read 1', 'fix 1', 'read 1', 'merge 1 squash']);
    assert.deepEqual(w.phases, ['preparing', 'fixing', 'waiting', 'merging']);
    assert.equal(w.status(session), 'merged');
  });

  it('is fixed once more when it conflicts again, and then merged', async () => {
    const w = new World();
    w.pull(1);
    w.states.set(1, CONFLICT);
    const resolve = w.onFix;
    w.onFix = (number) => (w.count('fix 1') < 2 ? w.fixed(number, { status: 'succeeded' }) : resolve(number));

    const view = await w.run();

    assert.deepEqual(numbers(view.merged), [1]);
    assert.equal(w.count('fix 1'), 2);
  });

  it('is skipped when it still conflicts after two fixes', async () => {
    const w = new World();
    w.pull(1);
    w.pull(2);
    w.states.set(1, CONFLICT);
    w.onFix = (number) => w.fixed(number, { status: 'succeeded' });

    const view = await w.run();

    assert.equal(w.count('fix 1'), 2);
    assert.deepEqual(reasons(view), [
      [1, '#1 conflicts with "main". The conflict fixer already had 2 turns at it in this run.'],
    ]);
    assert.deepEqual(numbers(view.merged), [2]);
  });

  it('is skipped when the fix fails, and the next one is merged', async () => {
    const w = new World();
    const session = w.session(1, 'one');
    w.pull(2);
    w.states.set(1, CONFLICT);
    w.onFix = (number) => w.fixed(number, { status: 'failed', lastError: 'Not resolved after 3 attempts.\n\nAttempt 1.' });

    const view = await w.run();

    assert.deepEqual(reasons(view), [[1, 'The conflict fix of #1 failed: Not resolved after 3 attempts.']]);
    assert.equal(w.count('fix 1'), 1);
    assert.deepEqual(numbers(view.merged), [2]);
    assert.equal(w.status(session), 'pr-open');
  });

  it('is skipped when the fixer refuses it', async () => {
    const w = new World();
    w.pull(1);
    w.states.set(1, CONFLICT);
    w.onFix = () => refused('usage_limit_hold', 'Claude’s usage limit was reached.');

    assert.deepEqual(reasons(await w.run()), [[1, 'Claude’s usage limit was reached.']]);
  });

  it('is no longer waited for once somebody merges it during the fix', async () => {
    const w = new World();
    const session = w.session(1, 'one');
    w.states.set(1, CONFLICT);
    w.onFix = (number) => w.fixed(number, { running: true, phase: 'resolving' });
    w.onLook = () => w.states.set(1, { state: 'merged', mergeable: 'unknown' });

    const view = await w.run();

    assert.deepEqual(view.merged.map((entry) => [entry.number, entry.elsewhere]), [[1, true]]);
    assert.equal(w.status(session), 'merged');
  });
});

describe('a pull request that cannot be merged', () => {
  it('is skipped with everything that builds on it, each naming what it builds on', async () => {
    const w = new World();
    const parent = w.session(1, 'parent');
    const child = w.session(2, 'child', parent);
    w.session(3, 'grandchild', child);
    w.pull(4);
    w.mergeFailures.set(1, new GithubApiError('github_error', 'Changes requested.', 405));

    const view = await w.run();

    assert.deepEqual(reasons(view), [
      [1, 'GitHub will not merge #1: Changes requested.'],
      [2, 'It builds on #1, which was not merged.'],
      [3, 'It builds on #2, which was not merged.'],
    ]);
    assert.deepEqual(numbers(view.merged), [4]);
    assert.ok(!w.log.some((line) => line.startsWith('release')));
  });

  it('is skipped when its checks stay red', async () => {
    const w = new World({ waitMs: 20 });
    w.pull(1);
    w.pull(2);
    w.states.set(1, { mergeableState: 'unstable' });

    const view = await w.run();

    assert.match(view.skipped[0]?.reason ?? '', /Its checks are failing or still running\.$/);
    assert.deepEqual(numbers(view.merged), [2]);
  });

  it('is skipped when it cannot be released', async () => {
    const w = new World();
    const parent = w.session(1, 'parent');
    w.session(2, 'child', parent);
    w.releaseFailures.set('child', 'The push was rejected.');

    assert.deepEqual(reasons(await w.run()), [[2, 'It could not be made ready to merge: The push was rejected.']]);
  });

  it('is skipped when chief-web started working on it meanwhile', async () => {
    const w = new World();
    w.pull(1);
    const session = w.session(2, 'two');
    w.onRead = (number) => {
      if (number === 1) updateSession(w.db, session.id, { status: 'reviewing' });
    };

    assert.deepEqual(reasons(await w.run()), [[2, 'Its code review is still running.']]);
  });

  it('is skipped when the session that has to move it was deleted meanwhile', async () => {
    const w = new World();
    const parent = w.session(1, 'parent');
    const child = w.session(2, 'child', parent);
    w.onRead = () => deleteSession(w.db, child.id);

    assert.match(reasons(await w.run())[0]?.[1] ?? '', /^Its session was deleted meanwhile/);
  });

  it('does not end the job when working on it throws', async () => {
    const w = new World();
    const parent = w.session(1, 'parent');
    w.session(2, 'child', parent);
    w.pull(3);
    w.onRelease = () => {
      throw new Error('boom');
    };

    const view = await w.run();

    assert.deepEqual(reasons(view), [[2, 'Merging it stopped unexpectedly: boom']]);
    assert.deepEqual(numbers(view.merged), [1, 3]);
  });
});

describe('a pull request somebody else ended meanwhile', () => {
  it('is noted as merged, and what builds on it still goes', async () => {
    const w = new World();
    const parent = w.session(1, 'parent');
    w.session(2, 'child', parent);
    w.states.set(1, { state: 'merged', mergeable: 'unknown' });

    const view = await w.run();

    assert.deepEqual(view.merged.map((entry) => [entry.number, entry.elsewhere]), [
      [1, true],
      [2, false],
    ]);
    assert.equal(w.status(parent), 'merged');
    assert.equal(w.count('merge 1 squash'), 0);
  });

  it('is noted as closed while it is waited for, and what builds on it is skipped', async () => {
    const w = new World();
    const parent = w.session(1, 'parent');
    w.session(2, 'child', parent);
    w.states.set(1, { mergeable: 'unknown' });
    w.onRead = () => {
      if (w.count('read 1') === 3) w.states.set(1, { state: 'closed', mergeable: 'unknown' });
    };

    const view = await w.run();

    assert.deepEqual(reasons(view), [
      [1, '#1 was closed without merging.'],
      [2, 'It builds on #1, which was not merged.'],
    ]);
    assert.equal(w.count('read 1'), 3);
  });
});

describe('stopping', () => {
  it('ends the job before its next merge, and starting again picks up the rest', async () => {
    const w = new World();
    w.pull(1);
    w.pull(2);
    w.pull(3);
    w.onRead = (number) => {
      if (number === 2) w.stop();
    };

    const view = await w.run();

    assert.equal(view.stopRequested, true);
    assert.deepEqual(numbers(view.merged), [1]);
    assert.deepEqual(numbers(view.remaining), [2, 3]);
    assert.deepEqual(view.skipped, []);
    assert.equal(w.count('merge 2 squash'), 0);

    w.onRead = () => undefined;
    w.pulls.shift();
    const again = await w.run();
    assert.deepEqual(numbers(again.merged), [2, 3]);
    assert.equal(w.jobs.job(view.id), null);
  });

  it('does not wait for the poll to end', async () => {
    const w = new World({ pollMs: 60_000 });
    w.pull(1);
    w.states.set(1, { mergeable: 'unknown' });
    const started = await w.start();
    while (w.jobs.job(started.id)?.current?.phase !== 'waiting') await new Promise(setImmediate);

    w.stop();
    await w.jobs.whenIdle(started.id);

    assert.deepEqual(numbers(w.jobs.job(started.id)?.remaining ?? []), [1]);
  });

  it('leaves a running conflict fix to finish by itself', async () => {
    const w = new World();
    w.pull(1);
    w.states.set(1, CONFLICT);
    w.onFix = (number) => w.fixed(number, { running: true, phase: 'resolving' });
    w.onLook = () => w.stop();

    const view = await w.run();

    assert.equal(w.count('fix 1'), 1);
    assert.deepEqual(numbers(view.remaining), [1]);
    assert.deepEqual(view.skipped, []);
  });

  it('answers null for a job it does not know', () => {
    assert.equal(new World().jobs.stop('nope'), null);
  });
});

describe('starting', () => {
  const refuses = (promise: Promise<unknown>, status: number, code: string): Promise<void> =>
    assert.rejects(promise, (error: RepositoryMergeError) => error.status === status && error.code === code);

  it('refuses an unknown method, nothing to merge, and a second job in the same repository', async () => {
    const w = new World({ pollMs: 60_000 });
    w.pull(1);
    w.states.set(1, { mergeable: 'unknown' });

    await refuses(w.jobs.start(w.repositoryId, 'octopus' as 'merge', [1]), 400, 'invalid_merge_method');
    await refuses(w.start([99]), 400, 'nothing_to_merge');

    const { id } = await w.start();
    await refuses(w.start(), 409, 'repository_merge_running');
    w.stop();
    await w.jobs.whenIdle(id);
  });
});
