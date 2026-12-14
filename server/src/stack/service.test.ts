import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { loadConfig } from '../config.js';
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
import type { ExecOutput, ExecSpec } from '../docker/index.js';
import { PUSH_SCRIPT } from '../delivery/push.js';
import type { PullRequestWithBase } from '../lib/github.js';
import type { SessionContainers, SessionExecutor } from '../sessions/index.js';
import { CATCH_UP_CONFLICT_EXIT, CATCH_UP_SCRIPT, STACK_SCRIPT } from './git.js';
import {
  awaitedParent,
  draftHeldFor,
  isBuilt,
  needsCatchUp,
  pullRequestBase,
  stackTarget,
  wouldCycle,
} from './rules.js';
import { type StackGithub, StackError, StackService } from './service.js';

const OK: ExecOutput = { exitCode: 0, stdout: '', stderr: '', timedOut: false };

class World {
  readonly db: Database = openDatabase(IN_MEMORY);
  readonly repositoryId: string;
  readonly execs: ExecSpec[] = [];
  /** What each script answers with, by script. */
  readonly answers = new Map<string, ExecOutput>();
  readonly github = new FakeGithub();
  readonly service: StackService;

  constructor() {
    this.repositoryId = createRepository(this.db, {
      name: 'demo',
      sshUrl: 'git@github.com:acme/demo.git',
      githubSlug: 'acme/demo',
    }).id;
    setSetting(this.db, 'github_token', 'ghp_test');
    const containers: SessionContainers = {
      start: () => Promise.resolve({ id: 'container-1', name: 'c', running: true, state: 'running' }),
      remove: () => Promise.resolve(),
    };
    const exec: SessionExecutor = {
      runExec: (_container: string, spec: ExecSpec): Promise<ExecOutput> => {
        this.execs.push(spec);
        return Promise.resolve(this.answers.get(spec.cmd[2] ?? '') ?? OK);
      },
    };
    this.service = new StackService(loadConfig({}), this.db, containers, exec, this.github);
  }

  session(name: string, patch: Partial<Pick<Session, 'status' | 'parentSessionId' | 'stackedOn' | 'prUrl'>> = {}): Session {
    const created = createSession(this.db, {
      repositoryId: this.repositoryId,
      name,
      baseBranch: 'main',
      prTargetBranch: 'main',
      parentSessionId: patch.parentSessionId ?? null,
    });
    return updateSession(this.db, created.id, patch) ?? created;
  }

  reload(session: Session): Session {
    return getSession(this.db, session.id) ?? (undefined as never);
  }

  scripts(): string[] {
    return this.execs.map((spec) => spec.cmd[2] ?? '');
  }
}

class FakeGithub implements StackGithub {
  pr: PullRequestWithBase = {
    number: 8,
    url: 'https://github.com/acme/demo/pull/8',
    state: 'open',
    nodeId: 'PR_8',
    draft: true,
    baseRef: 'chief/parent',
  };
  readonly bases: string[] = [];
  readonly ready: string[] = [];
  failure: Error | null = null;

  pullRequest(): Promise<PullRequestWithBase> {
    return this.failure === null ? Promise.resolve(this.pr) : Promise.reject(this.failure);
  }

  setBase(_token: string, _slug: string, _number: number, base: string): Promise<void> {
    this.bases.push(base);
    return Promise.resolve();
  }

  markReady(_token: string, id: string): ReturnType<StackGithub['markReady']> {
    this.ready.push(id);
    return Promise.resolve({ isDraft: false, alreadyReady: false });
  }
}

describe('stack rules', () => {
  it('counts a parent as built once its branch is pushed with every story done', () => {
    const built: SessionStatus[] = ['reviewing', 'fixing', 'pr-open', 'merged', 'finished'];
    const notBuilt: SessionStatus[] = ['pending', 'ready', 'building', 'waiting', 'deciding', 'failed'];
    for (const status of built) assert.equal(isBuilt({ status }), true, status);
    for (const status of notBuilt) assert.equal(isBuilt({ status }), false, status);
  });

  it('makes a session wait for an unbuilt parent until its own build has started', () => {
    const w = new World();
    const parent = w.session('parent', { status: 'building' });
    const child = w.session('child', { status: 'ready', parentSessionId: parent.id });

    assert.equal(awaitedParent(w.db, child)?.id, parent.id);
    updateSession(w.db, parent.id, { status: 'pr-open' });
    assert.equal(awaitedParent(w.db, child), null);
    // Once stacked, a failed parent never holds a retry back.
    updateSession(w.db, parent.id, { status: 'failed' });
    assert.equal(awaitedParent(w.db, { ...child, stackedOn: 'chief/parent' }), null);
    assert.equal(awaitedParent(w.db, w.session('alone')), null);
  });

  it("stacks onto the parent's branch, or the base branch once the parent is merged", () => {
    const w = new World();
    const parent = w.session('parent', { status: 'pr-open' });
    const child = w.session('child', { parentSessionId: parent.id });

    assert.equal(stackTarget(w.db, child), 'chief/parent');
    updateSession(w.db, parent.id, { status: 'merged' });
    assert.equal(stackTarget(w.db, child), 'main');
    assert.equal(stackTarget(w.db, { ...child, stackedOn: 'chief/parent' }), null);
  });

  it('holds the draft and targets the parent branch until the parent is merged', () => {
    const w = new World();
    const parent = w.session('parent', { status: 'pr-open' });
    const child = w.session('child', { parentSessionId: parent.id, stackedOn: 'chief/parent' });

    assert.equal(draftHeldFor(w.db, child)?.id, parent.id);
    assert.equal(pullRequestBase(w.db, child), 'chief/parent');
    assert.equal(needsCatchUp(w.db, child), false);

    updateSession(w.db, parent.id, { status: 'merged' });
    assert.equal(draftHeldFor(w.db, child), null);
    assert.equal(pullRequestBase(w.db, child), 'main');
    assert.equal(needsCatchUp(w.db, child), true);
    assert.equal(needsCatchUp(w.db, { ...child, stackedOn: 'main' }), false);
  });

  it('lets go of a branch whose parent link was removed', () => {
    const w = new World();
    const child = w.session('child', { stackedOn: 'chief/parent' });
    assert.equal(draftHeldFor(w.db, child), null);
    assert.equal(needsCatchUp(w.db, child), true);
  });

  it('spots a loop of parents', () => {
    const w = new World();
    const a = w.session('a');
    const b = w.session('b', { parentSessionId: a.id });
    const c = w.session('c', { parentSessionId: b.id });
    assert.equal(wouldCycle(w.db, a.id, c.id), true);
    assert.equal(wouldCycle(w.db, a.id, a.id), true);
    assert.equal(wouldCycle(w.db, c.id, a.id), false);
  });
});

describe('StackService.prepare', () => {
  it("puts the branch on top of the parent's and records it", async () => {
    const w = new World();
    const parent = w.session('parent', { status: 'pr-open' });
    const child = w.session('child', { status: 'ready', parentSessionId: parent.id });

    const prepared = await w.service.prepare(child, 'container-1');

    assert.deepEqual(w.scripts(), [STACK_SCRIPT]);
    assert.ok(w.execs[0]?.env?.includes('CHIEF_ONTO_BRANCH=chief/parent'));
    assert.ok(w.execs[0]?.env?.includes('CHIEF_FEATURE_BRANCH=chief/child'));
    assert.equal(prepared.stackedOn, 'chief/parent');
    assert.equal(w.reload(child).stackedOn, 'chief/parent');
  });

  it('does nothing for a session without a parent, or one already stacked', async () => {
    const w = new World();
    await w.service.prepare(w.session('alone'), 'container-1');
    await w.service.prepare(w.session('done', { parentSessionId: w.session('p').id, stackedOn: 'chief/p' }), 'container-1');
    assert.deepEqual(w.execs, []);
  });

  it('throws and records nothing when git refuses', async () => {
    const w = new World();
    const parent = w.session('parent', { status: 'pr-open' });
    const child = w.session('child', { parentSessionId: parent.id });
    w.answers.set(STACK_SCRIPT, { exitCode: 1, stdout: '', stderr: 'CONFLICT (content)', timedOut: false });

    await assert.rejects(w.service.prepare(child, 'container-1'), (error: unknown) => {
      assert.ok(error instanceof StackError);
      assert.match(error.message, /could not be put on top of "chief\/parent"/);
      assert.match(error.message, /CONFLICT/);
      return true;
    });
    assert.equal(w.reload(child).stackedOn, null);
  });
});

describe('StackService.release and sweep', () => {
  function delivered(w: World, parentStatus: SessionStatus): { parent: Session; child: Session } {
    const parent = w.session('parent', { status: parentStatus, prUrl: 'https://github.com/acme/demo/pull/7' });
    const child = w.session('child', {
      status: 'pr-open',
      parentSessionId: parent.id,
      stackedOn: 'chief/parent',
      prUrl: 'https://github.com/acme/demo/pull/8',
    });
    return { parent, child };
  }

  it('leaves a draft alone while its parent is unmerged', async () => {
    const w = new World();
    const { child } = delivered(w, 'pr-open');

    assert.equal(await w.service.release(child), null);
    assert.equal(await w.service.sweep(), 0);
    assert.deepEqual(w.execs, []);
    assert.deepEqual(w.github.ready, []);
  });

  it('catches up, moves the pull request to the target and marks it ready once the parent is merged', async () => {
    const w = new World();
    const { child } = delivered(w, 'merged');

    assert.equal(await w.service.sweep(), 1);

    assert.deepEqual(w.scripts(), [CATCH_UP_SCRIPT, PUSH_SCRIPT]);
    assert.deepEqual(w.github.bases, ['main']);
    assert.deepEqual(w.github.ready, ['PR_8']);
    assert.equal(w.reload(child).stackedOn, 'main');
    // Released once: the next sweep has nothing to do.
    assert.equal(await w.service.sweep(), 0);
  });

  it('leaves a conflict to the conflict scan and still moves the pull request', async () => {
    const w = new World();
    const { child } = delivered(w, 'merged');
    w.answers.set(CATCH_UP_SCRIPT, { exitCode: CATCH_UP_CONFLICT_EXIT, stdout: '', stderr: 'CONFLICT', timedOut: false });

    assert.equal(await w.service.sweep(), 1);

    assert.deepEqual(w.scripts(), [CATCH_UP_SCRIPT], 'nothing to push after an aborted merge');
    assert.deepEqual(w.github.bases, ['main']);
    assert.equal(w.reload(child).stackedOn, 'main');
  });

  it('does not set the base GitHub already moved it to', async () => {
    const w = new World();
    delivered(w, 'merged');
    w.github.pr = { ...w.github.pr, baseRef: 'main' };

    await w.service.sweep();

    assert.deepEqual(w.github.bases, []);
    assert.deepEqual(w.github.ready, ['PR_8']);
  });

  it('writes a failed release on the session and tries again on the next sweep', async () => {
    const w = new World();
    const { child } = delivered(w, 'merged');
    w.github.failure = new Error('GitHub is down');

    assert.equal(await w.service.sweep(), 0);
    assert.match(w.reload(child).lastError ?? '', /"parent" was merged, but this pull request could not be released yet: .*GitHub is down/);

    w.github.failure = null;
    assert.equal(await w.service.sweep(), 1);
    assert.equal(w.reload(child).lastError, null);
  });

  it('skips sessions that are still delivering', async () => {
    const w = new World();
    const { child } = delivered(w, 'merged');
    updateSession(w.db, child.id, { status: 'reviewing' });

    assert.equal(await w.service.sweep(), 0);
    assert.deepEqual(w.execs, []);
  });
});
