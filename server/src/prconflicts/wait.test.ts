import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { PrConflictFixView } from './fix.js';
import type { FixNowResult } from './service.js';
import { type ConflictFixResult, type ConflictFixWaitOptions, fixConflictsAndWait } from './wait.js';

const STARTED: FixNowResult = { ok: true, prNumber: 7, headBranch: 'chief/x', baseBranch: 'main' };

const refusal = (code: string, reason = `refused: ${code}`): FixNowResult => ({ ok: false, code, reason });

const view = (overrides: Partial<PrConflictFixView> = {}): PrConflictFixView => ({
  id: 'fix-1',
  repositoryId: 'repo',
  prNumber: 7,
  prUrl: 'https://github.com/acme/demo/pull/7',
  prTitle: 'Demo',
  headBranch: 'chief/x',
  baseBranch: 'main',
  status: 'running',
  running: true,
  phase: 'resolving',
  attempts: 1,
  failureStage: null,
  failureStageLabel: null,
  lastError: null,
  mergeSha: null,
  startedAt: null,
  finishedAt: null,
  ...overrides,
});

const SUCCEEDED = view({ status: 'succeeded', running: false, phase: null, mergeSha: 'merge-sha' });

/** Answers from two scripts, one entry per call; the last entry repeats. */
class World {
  starts = 0;
  looks = 0;

  constructor(
    private readonly answers: readonly FixNowResult[],
    private readonly views: readonly (PrConflictFixView | null)[] = [],
  ) {}

  run(waitMs = 5_000, options: ConflictFixWaitOptions = {}): Promise<ConflictFixResult> {
    return fixConflictsAndWait(
      {
        fixNow: (repositoryId, prNumber) => {
          assert.deepEqual([repositoryId, prNumber], ['repo', 7]);
          return Promise.resolve(at(this.answers, this.starts++));
        },
      },
      {
        find: (repositoryId, prNumber) => {
          assert.deepEqual([repositoryId, prNumber], ['repo', 7]);
          return at(this.views, this.looks++);
        },
      },
      'repo',
      7,
      { pollMs: 1, waitMs, ...options },
    );
  }
}

function at<T>(script: readonly T[], index: number): T {
  assert.ok(script.length > 0, 'nothing was scripted for this call');
  return script[Math.min(index, script.length - 1)] as T;
}

describe('fixing a conflict and waiting for the result', () => {
  it('follows the fix it started until it is resolved', async () => {
    // Succeeded but still cleaning up is not over yet.
    const w = new World([STARTED], [view(), view(), view({ status: 'succeeded' }), SUCCEEDED]);

    const result = await w.run();

    assert.equal(result.outcome, 'resolved');
    assert.ok(result.outcome === 'resolved' && result.fixed);
    assert.equal(result.mergeSha, 'merge-sha');
    assert.equal(w.starts, 1);
    assert.equal(w.looks, 4);
  });

  it('reports a failed fix with the stage it failed at', async () => {
    const lastError = 'Not resolved after 3 attempts.\n\nAttempt 1 failed.\n\nAttempt 2 failed.';
    const w = new World(
      [STARTED],
      [
        view(),
        view({
          status: 'failed',
          running: false,
          failureStage: 'verify',
          failureStageLabel: 'verifying the resolution',
          lastError,
        }),
      ],
    );

    assert.deepEqual(await w.run(), {
      outcome: 'failed',
      stage: 'verify',
      message: 'The conflict fix of #7 failed at verifying the resolution: Not resolved after 3 attempts.',
      detail: lastError,
    });
  });

  it('follows a fix that is already running instead of refusing', async () => {
    const w = new World([refusal('fix_already_active')], [view(), SUCCEEDED]);

    assert.equal((await w.run()).outcome, 'resolved');
    assert.equal(w.starts, 1);
  });

  for (const code of ['no_free_slot', 'mergeability_unknown', 'run_already_active']) {
    it(`tries again on ${code} until the fix can start`, async () => {
      const w = new World([refusal(code), refusal(code), STARTED], [SUCCEEDED]);

      assert.equal((await w.run()).outcome, 'resolved');
      assert.equal(w.starts, 3);
    });
  }

  it('gives up waiting for a slot once the wait is over', async () => {
    const w = new World([refusal('no_free_slot', 'Every build slot is in use.')]);

    const result = await w.run(20);

    assert.ok(result.outcome === 'timed-out');
    assert.equal(result.code, 'no_free_slot');
    assert.match(result.message, /Every build slot is in use\./);
    assert.ok(w.starts > 1);
    assert.equal(w.looks, 0);
  });

  it('does not cut a running fix off when the wait to start is over', async () => {
    const w = new World([STARTED], [...Array.from({ length: 10 }, () => view()), SUCCEEDED]);

    assert.equal((await w.run(0)).outcome, 'resolved');
  });

  it('counts a pull request without conflicts as resolved, with nothing pushed', async () => {
    const w = new World([refusal('no_conflicts', '#7 has no merge conflicts.')]);

    assert.deepEqual(await w.run(), {
      outcome: 'resolved',
      fixed: false,
      mergeSha: null,
      message: '#7 has no merge conflicts.',
    });
  });

  for (const code of ['usage_limit_hold', 'github_token_missing', 'pull_request_not_open']) {
    it(`ends at once on ${code}, with the refusal’s message`, async () => {
      const w = new World([refusal(code, 'Why not.')]);

      assert.deepEqual(await w.run(), { outcome: 'refused', code, message: 'Why not.' });
      assert.equal(w.starts, 1);
    });
  }

  it('never calls a fix whose row is gone resolved', async () => {
    // What an abandoned run and one stopped by the usage limit both leave.
    const w = new World([STARTED], [view(), null]);

    const result = await w.run();

    assert.equal(result.outcome, 'dropped');
    assert.match(result.message, /branch moved .* usage limit/);
  });

  it('starts nothing any more once it is stopped while waiting for a slot', async () => {
    const stop = new AbortController();
    const w = new World([refusal('no_free_slot'), STARTED], [SUCCEEDED]);

    const result = await w.run(5_000, { pollMs: 60_000, signal: stop.signal, onProgress: () => stop.abort() });

    assert.equal(result.outcome, 'stopped');
    assert.equal(w.starts, 1);
  });

  it('stops following a running fix when it is told not to keep waiting', async () => {
    const w = new World([STARTED], [view()]);

    const result = await w.run(5_000, { keepWaiting: () => Promise.resolve(w.looks < 3) });

    assert.equal(result.outcome, 'stopped');
    assert.equal(w.looks, 3);
  });

  it('tells why it cannot start yet and what the fix is doing', async () => {
    const said: string[] = [];
    const w = new World([refusal('no_free_slot', 'No slot.'), STARTED], [view(), view({ phase: 'pushing', attempts: 2 }), SUCCEEDED]);

    await w.run(5_000, { onProgress: (message) => said.push(message) });

    assert.deepEqual(said, [
      'No slot.',
      'Conflict fix, attempt 1: Claude Code is resolving the conflicts.',
      'Conflict fix, attempt 2: pushing the resolution.',
    ]);
  });

  it('does not follow a running row that nothing drives', async () => {
    const w = new World([refusal('fix_already_active')], [view({ running: false, phase: null })]);

    assert.equal((await w.run()).outcome, 'failed');
  });
});
