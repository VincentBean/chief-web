import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GithubApiError, type MergeMethod, type PullRequestMergeability } from './github.js';
import { type MergeGithub, type MergeOutcome, type MergeWaitPhase, mergeWhenReady, type MergeWhenReadyInput } from './merge-when-ready.js';

type Read = Partial<PullRequestMergeability> | Error;

const CHECKS_PENDING = 'GitHub returned HTTP 405: Required status check "ci" is expected.';

/** Answers the reads and merges it is given in order; the last read repeats. */
class FakeGithub implements MergeGithub {
  readonly merges: { number: number; method: MergeMethod; sha: string }[] = [];
  reads = 0;

  constructor(
    private readonly states: readonly Read[],
    private readonly refusals: Error[] = [],
  ) {}

  mergeability(_token: string, _slug: string, number: number): Promise<PullRequestMergeability> {
    const state = this.states[Math.min(this.reads, this.states.length - 1)] ?? {};
    this.reads += 1;
    if (state instanceof Error) return Promise.reject(state);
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
      ...state,
    });
  }

  merge(_token: string, _slug: string, number: number, method: MergeMethod, sha: string): Promise<void> {
    const failure = this.refusals.shift();
    if (failure !== undefined) return Promise.reject(failure);
    this.merges.push({ number, method, sha });
    return Promise.resolve();
  }
}

async function run(
  github: FakeGithub,
  options: Partial<MergeWhenReadyInput> = {},
): Promise<{ outcome: MergeOutcome; phases: MergeWaitPhase[] }> {
  const phases: MergeWaitPhase[] = [];
  const outcome = await mergeWhenReady(github, {
    token: 'ghp_test',
    slug: 'acme/demo',
    number: 7,
    label: '#7',
    baseBranch: 'main',
    method: 'squash',
    pollMs: 1,
    waitMs: 60_000,
    onPhase: (phase) => phases.push(phase),
    ...options,
  });
  return { outcome, phases };
}

describe('merging a pull request once GitHub will', () => {
  it('merges a clean one at once', async () => {
    const github = new FakeGithub([{}]);

    const { outcome, phases } = await run(github, { method: 'rebase' });

    assert.deepEqual(outcome, { kind: 'merged', message: '#7 is merged.' });
    assert.deepEqual(github.merges, [{ number: 7, method: 'rebase', sha: 'head' }]);
    assert.deepEqual(phases, [{ phase: 'merging' }]);
  });

  it('waits for GitHub to decide, for the draft to be lifted and for the base to move, reporting each', async () => {
    const github = new FakeGithub([{ mergeable: 'unknown' }, { mergeableState: 'draft' }, { baseRef: 'chief/parent' }, {}]);

    const { outcome, phases } = await run(github);

    assert.equal(outcome.kind, 'merged');
    assert.deepEqual(phases, [
      { phase: 'waiting', waitingOn: 'GitHub has not decided whether it can be merged yet.' },
      { phase: 'waiting', waitingOn: 'It is still a draft on GitHub.' },
      { phase: 'waiting', waitingOn: 'It still targets "chief/parent".' },
      { phase: 'merging' },
    ]);
  });

  it('merges only at the head it looked at last', async () => {
    const github = new FakeGithub(
      [{ headSha: 'old' }, { headSha: 'new' }],
      [new GithubApiError('github_error', 'GitHub returned HTTP 409: Head branch was modified.', 409)],
    );

    const { outcome, phases } = await run(github);

    assert.equal(outcome.kind, 'merged');
    assert.deepEqual(github.merges, [{ number: 7, method: 'squash', sha: 'new' }]);
    assert.deepEqual(phases, [
      { phase: 'merging' },
      { phase: 'waiting', waitingOn: 'GitHub returned HTTP 409: Head branch was modified.' },
      { phase: 'merging' },
    ]);
  });

  it('answers a conflict without trying to merge', async () => {
    const github = new FakeGithub([{ mergeable: 'conflicted', mergeableState: 'dirty' }]);

    const { outcome, phases } = await run(github);

    assert.deepEqual(outcome, { kind: 'conflicted', message: '#7 conflicts with "main".' });
    assert.deepEqual(github.merges, []);
    assert.deepEqual(phases, []);
  });

  it('answers a refusal that waiting will not change at once', async () => {
    const detail = 'GitHub returned HTTP 405: At least 1 approving review is required.';
    const github = new FakeGithub([{}], [new GithubApiError('github_error', detail, 405)]);

    const { outcome } = await run(github);

    assert.deepEqual(outcome, { kind: 'refused', message: `GitHub will not merge #7: ${detail}` });
    assert.equal(github.reads, 1);
  });

  it('answers any other failed merge call as refused', async () => {
    const github = new FakeGithub([{}], [new GithubApiError('github_error', 'GitHub returned HTTP 403: Forbidden', 403)]);

    const { outcome } = await run(github);

    assert.deepEqual(outcome, { kind: 'refused', message: '#7 could not be merged: GitHub returned HTTP 403: Forbidden' });
    assert.equal(github.reads, 1);
  });

  it('gives up after the wait with what GitHub said last', async () => {
    const github = new FakeGithub([{}], [new GithubApiError('github_error', CHECKS_PENDING, 405)]);

    const { outcome } = await run(github, { waitMs: 0 });

    assert.deepEqual(outcome, { kind: 'timed-out', message: `GitHub would not merge #7 within 0 minutes: ${CHECKS_PENDING}` });
    assert.deepEqual(github.merges, []);
  });

  it('answers a pull request it cannot read', async () => {
    const github = new FakeGithub([new Error('GitHub returned HTTP 404: Not Found')]);

    const { outcome } = await run(github);

    assert.deepEqual(outcome, { kind: 'unreadable', message: '#7 could not be read: GitHub returned HTTP 404: Not Found' });
  });
});

describe('a pull request that is merged or closed meanwhile', () => {
  for (const [state, kind] of [['merged', 'already-merged'], ['closed', 'closed']] as const) {
    it(`ends the wait at once when it is ${state}, with the option on`, async () => {
      const github = new FakeGithub([{ mergeable: 'unknown' }, { mergeable: 'unknown', state }]);

      const { outcome } = await run(github, { endWhenClosed: true });

      assert.equal(outcome.kind, kind);
      assert.equal(github.reads, 2);
      assert.deepEqual(github.merges, []);
    });
  }

  it('is waited for by default', async () => {
    const github = new FakeGithub([{ mergeable: 'unknown', state: 'merged' }]);

    assert.equal((await run(github, { waitMs: 0 })).outcome.kind, 'timed-out');
  });
});

describe('stopping the wait', () => {
  it('ends a pause at once', async () => {
    const stop = new AbortController();
    const github = new FakeGithub([{ mergeable: 'unknown' }]);

    const { outcome } = await run(github, { pollMs: 60_000, signal: stop.signal, onPhase: () => setImmediate(() => stop.abort()) });

    assert.equal(outcome.kind, 'stopped');
    assert.equal(github.reads, 1);
  });

  it('does not merge what was being read when it was stopped', async () => {
    const stop = new AbortController();
    const github = new FakeGithub([{}]);

    const running = run(github, { signal: stop.signal });
    stop.abort();

    assert.equal((await running).outcome.kind, 'stopped');
    assert.equal(github.reads, 1);
    assert.deepEqual(github.merges, []);
  });
});

describe('a pull request GitHub calls unstable', () => {
  const unstable = { mergeableState: 'unstable' };

  it('is merged at once by default', async () => {
    const github = new FakeGithub([unstable]);

    const { outcome } = await run(github);

    assert.equal(outcome.kind, 'merged');
    assert.equal(github.reads, 1);
  });

  it('is waited for with the option on, and merged once its checks pass', async () => {
    const github = new FakeGithub([unstable, unstable, {}]);

    const { outcome, phases } = await run(github, { waitWhileUnstable: true });

    assert.equal(outcome.kind, 'merged');
    assert.equal(github.reads, 3);
    const waiting = { phase: 'waiting', waitingOn: 'Its checks are failing or still running.' };
    assert.deepEqual(phases, [waiting, waiting, { phase: 'merging' }]);
  });

  it('is given up on after the same wait when its checks stay red', async () => {
    const github = new FakeGithub([unstable]);

    const { outcome } = await run(github, { waitWhileUnstable: true, waitMs: 20 });

    assert.equal(outcome.kind, 'timed-out');
    assert.match(outcome.message, /Its checks are failing or still running\.$/);
    assert.ok(github.reads > 1);
    assert.deepEqual(github.merges, []);
  });
});
