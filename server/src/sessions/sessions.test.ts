import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { addClaudeAccount } from '../claude/index.js';
import { type Config, loadConfig } from '../config.js';
import {
  createRepository,
  createSession,
  type Database,
  getSession,
  IN_MEMORY,
  openDatabase,
  type Repository,
  updateSession,
} from '../db/index.js';
import { type ExecScript, FakeDockerDaemon, type FakeExec } from '../docker/fake-daemon.js';
import { DockerApi, type ExecOutput, type ExecSpec } from '../docker/index.js';
import {
  sessionContainerName,
  SessionOrchestrator,
  sessionRepoDir,
  sessionWorkspaceDir,
} from '../orchestrator/index.js';
import { parsePrd, prdPathFor, readPrdStatus } from '../prd/index.js';
import { updateAppSettings } from '../settings/index.js';
import { writePrivateKey } from '../ssh/index.js';
import {
  CONTAINER_REPO_DIR,
  runSessionSetup,
  type SessionExecutor,
  SessionError,
  type SessionLifecycle,
  sessionPrdFile,
  SessionService,
  setupExecSpec,
  setupScript,
  type SetupStep,
} from './index.js';

const PRIVATE_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----';

const INPUT = {
  repoUrl: 'git@github.com:acme/demo.git',
  baseBranch: 'develop',
  featureBranch: 'chief/add-login',
  timeoutMs: 1000,
};

/** Records what each step was asked to run and answers with a canned result. */
class StubExecutor implements SessionExecutor {
  readonly calls: ExecSpec[] = [];

  constructor(private readonly answers: Partial<ExecOutput>[]) {}

  runExec(_container: string, spec: ExecSpec): Promise<ExecOutput> {
    this.calls.push(spec);
    const answer = this.answers[this.calls.length - 1] ?? {};
    return Promise.resolve({
      exitCode: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      ...answer,
    });
  }

  /** Which of the three setup steps produced call `index`. */
  step(index: number): SetupStep | null {
    const script = this.calls[index]?.cmd[2];
    const steps: SetupStep[] = ['check-branch', 'clone', 'branch'];
    return steps.find((candidate) => setupScript(candidate) === script) ?? null;
  }
}

/** `git ls-remote --exit-code` reports "no such ref" with exit code 2. */
const NO_REMOTE_BRANCH = { exitCode: 2 };

describe('session setup commands', () => {
  it('passes every value through the environment, never into the script', () => {
    const spec = setupExecSpec(setupScript('clone'), {
      ...INPUT,
      // A URL that would be catastrophic if the shell ever expanded it.
      repoUrl: 'git@github.com:acme/demo.git; rm -rf /',
    });

    assert.deepEqual(spec.cmd.slice(0, 2), ['/bin/sh', '-c']);
    assert.equal(spec.cmd[2], setupScript('clone'));
    assert.ok(spec.env?.includes('CHIEF_REPO_URL=git@github.com:acme/demo.git; rm -rf /'));
    assert.ok(spec.env?.includes('CHIEF_FEATURE_BRANCH=chief/add-login'));
    assert.ok(spec.env?.includes(`CHIEF_REPO_DIR=${CONTAINER_REPO_DIR}`));
    // The script only ever references the variables.
    assert.ok(!setupScript('clone').includes('acme'));
  });

  it('clones the base branch and creates the feature branch', async () => {
    const exec = new StubExecutor([NO_REMOTE_BRANCH, {}, { stdout: 'chief/add-login\n' }]);

    const result = await runSessionSetup(exec, 'container-1', INPUT);

    assert.equal(result.ok, true);
    assert.equal(result.code, 'ok');
    assert.deepEqual([exec.step(0), exec.step(1), exec.step(2)], [
      'check-branch',
      'clone',
      'branch',
    ]);
  });

  it('refuses to reuse a feature branch that already exists on origin', async () => {
    const exec = new StubExecutor([{ exitCode: 0, stdout: 'abc123\trefs/heads/chief/add-login\n' }]);

    const result = await runSessionSetup(exec, 'container-1', INPUT);

    assert.equal(result.ok, false);
    assert.equal(result.code, 'feature_branch_exists');
    assert.match(result.message, /already exists on origin/);
    assert.match(result.message, /never reuses or force-pushes/);
    // Nothing was cloned: the check is the first thing that runs.
    assert.equal(exec.calls.length, 1);
  });

  it('surfaces git stderr when the clone fails', async () => {
    const stderr = "fatal: Remote branch nope not found in upstream origin\n";
    const exec = new StubExecutor([NO_REMOTE_BRANCH, { exitCode: 128, stderr }]);

    const result = await runSessionSetup(exec, 'container-1', INPUT);

    assert.equal(result.ok, false);
    assert.equal(result.code, 'clone_failed');
    assert.equal(result.stderr, stderr.trim());
    assert.equal(exec.calls.length, 2);
  });

  it('reports an unreachable remote from the branch check', async () => {
    const exec = new StubExecutor([
      { exitCode: 128, stderr: 'git@github.com: Permission denied (publickey).' },
    ]);

    const result = await runSessionSetup(exec, 'container-1', INPUT);

    assert.equal(result.code, 'remote_unreachable');
    assert.match(result.stderr, /Permission denied/);
  });

  it('reports which step ran out of time', async () => {
    const exec = new StubExecutor([NO_REMOTE_BRANCH, { timedOut: true, exitCode: null }]);

    const result = await runSessionSetup(exec, 'container-1', INPUT);

    assert.equal(result.code, 'setup_timed_out');
    assert.match(result.message, /"clone" step/);
  });
});

interface Fixture {
  readonly config: Config;
  readonly daemon: FakeDockerDaemon;
  readonly db: Database;
  readonly repository: Repository;
  readonly service: SessionService;
  /** Replaces the git commands the session container would run. */
  script(handler: (exec: FakeExec) => ExecScript): void;
}

const fixtures: { db: Database; daemon: FakeDockerDaemon; dataDir: string }[] = [];

after(async () => {
  for (const created of fixtures) {
    created.db.close();
    await created.daemon.close();
    fs.rmSync(created.dataDir, { recursive: true, force: true });
  }
});

/**
 * The real service, orchestrator and Docker client, talking to a fake daemon
 * over a real socket — only the git commands themselves are scripted.
 */
async function fixture(
  options: { withKey?: boolean; lifecycle?: SessionLifecycle } = {},
): Promise<Fixture> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-sessions-'));
  const daemon = await FakeDockerDaemon.start();
  const config = loadConfig({ DATA_DIR: dataDir, DOCKER_SOCKET: daemon.socketPath });
  fs.mkdirSync(config.workspacesDir, { recursive: true });
  fs.mkdirSync(config.sshKeysDir, { recursive: true });

  const db = openDatabase(IN_MEMORY);
  // Containers mount a Claude account's directory; with none, nothing starts.
  addClaudeAccount(config, db);
  const repository = createRepository(db, {
    name: 'demo',
    sshUrl: 'git@github.com:acme/demo.git',
    githubSlug: 'acme/demo',
    defaultBaseBranch: 'develop',
  });
  if (options.withKey !== false) writePrivateKey(config, repository.id, PRIVATE_KEY);

  const docker = new DockerApi(daemon.socketPath);
  const service = new SessionService(
    config,
    db,
    new SessionOrchestrator(config, db, docker),
    docker,
    options.lifecycle ?? {},
  );

  fixtures.push({ db, daemon, dataDir });
  return {
    config,
    daemon,
    db,
    repository,
    service,
    script(handler) {
      daemon.onExec = handler;
    },
  };
}

/** A container that clones: it creates the working copy the server looks for. */
function successfulGit(config: Config, sessionId: string): (exec: FakeExec) => ExecScript {
  return (exec) => {
    const script = exec.cmd[2] ?? '';
    if (script === setupScript('check-branch')) return { exitCode: 2 };
    if (script === setupScript('clone')) {
      fs.mkdirSync(path.join(sessionRepoDir(config, sessionId), '.git'), { recursive: true });
      return { stderr: "Cloning into '/workspace/repo'...\n" };
    }
    return { stdout: 'chief/add-login\n' };
  };
}

describe('session service', () => {
  it('creates a pending session, spawns its container and clones the repository', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    f.script(successfulGit(f.config, created));

    const { session, setup } = await f.service.setup(created);

    assert.equal(setup.ok, true);
    assert.equal(session.status, 'pending');
    assert.equal(session.featureBranch, 'chief/add-login');
    assert.equal(session.baseBranch, 'develop');
    assert.equal(session.lastError, null);
    assert.equal(session.cloned, true);

    // The container is labelled for this session and still running.
    const container = f.daemon
      .listContainers()
      .find((candidate) => candidate.name === sessionContainerName({ id: created, name: 'add-login' }));
    assert.ok(container, 'the session container should exist');
    assert.equal(container.running, true);
    assert.equal(session.containerId, container.id);
  });

  it('defaults the base branch to the repository and derives the feature branch', async () => {
    const f = await fixture();
    f.script(() => ({ exitCode: 2 }));

    const { session } = await f.service.create({
      repositoryId: f.repository.id,
      name: 'add_search',
      prTargetBranch: 'develop',
      scheduledStartAt: '2026-09-01T08:30:00.000Z',
    });

    assert.equal(session.baseBranch, 'develop');
    assert.equal(session.featureBranch, 'chief/add_search');
    assert.equal(session.prTargetBranch, 'develop');
    assert.equal(session.scheduledStartAt, '2026-09-01T08:30:00.000Z');
  });

  it('keeps the session pending with git stderr when the branch is taken', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    f.script((exec) =>
      (exec.cmd[2] ?? '') === setupScript('check-branch')
        ? { exitCode: 0, stdout: 'abc123\trefs/heads/chief/add-login\n' }
        : { exitCode: 1, stderr: 'should not run' },
    );

    const { session, setup } = await f.service.setup(created);

    assert.equal(setup.ok, false);
    assert.equal(setup.code, 'feature_branch_exists');
    assert.equal(session.status, 'pending');
    assert.equal(session.cloned, false);
    assert.match(session.lastError ?? '', /already exists on origin/);
    // A setup failure is not a `failed` session and has no failure stage: the
    // session stays pending with "Retry setup" (US-010, US-019).
    assert.equal(session.failureStage, null);
    assert.equal(getSession(f.db, created)?.failureStage, null);
    // The container of a failed setup is not left behind.
    assert.equal(f.daemon.listContainers().length, 0);
    assert.equal(getSession(f.db, created)?.containerId, null);
  });

  it('retries setup on the same session and succeeds the second time', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    f.script(() => ({ exitCode: 128, stderr: 'ssh: connect to host github.com port 22: timed out' }));

    const first = await f.service.setup(created);
    assert.equal(first.setup.ok, false);
    assert.match(first.session.lastError ?? '', /Could not read the branches/);

    f.script(successfulGit(f.config, created));
    const second = await f.service.setup(created);

    assert.equal(second.setup.ok, true);
    assert.equal(second.session.lastError, null);
    assert.equal(second.session.cloned, true);
  });

  it('runs one setup at a time for a session', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    f.script(successfulGit(f.config, created));

    const [a, b] = await Promise.all([f.service.setup(created), f.service.setup(created)]);

    assert.equal(a.setup.ok, true);
    assert.equal(b.setup.ok, true);
    // Three git commands, not six.
    assert.equal(f.daemon.execs().length, 3);
  });

  it('refuses a duplicate session name in the same repository', async () => {
    const f = await fixture();
    f.script(() => ({ exitCode: 2 }));
    await f.service.create({
      repositoryId: f.repository.id,
      name: 'add-login',
      prTargetBranch: 'main',
    });

    await assert.rejects(
      () =>
        f.service.create({
          repositoryId: f.repository.id,
          name: 'add-login',
          prTargetBranch: 'main',
        }),
      (error: unknown) =>
        error instanceof SessionError && error.status === 409 && error.code === 'session_name_taken',
    );
  });

  it('refuses a repository with no private key on the data volume', async () => {
    const f = await fixture({ withKey: false });

    await assert.rejects(
      () =>
        f.service.create({
          repositoryId: f.repository.id,
          name: 'add-login',
          prTargetBranch: 'main',
        }),
      (error: unknown) =>
        error instanceof SessionError && error.code === 'repository_key_missing',
    );
    assert.equal(f.service.list().length, 0);
  });

  it('refuses to set up a session that is no longer pending', async () => {
    const f = await fixture();
    const created = createSession(f.db, {
      repositoryId: f.repository.id,
      name: 'building-one',
      baseBranch: 'develop',
      prTargetBranch: 'main',
      status: 'building',
    }).id;

    await assert.rejects(
      () => f.service.setup(created),
      (error: unknown) =>
        error instanceof SessionError && error.status === 409 && error.code === 'session_not_pending',
    );
  });
});

const READY_PRD = `# PRD: Login

### US-001: Add the form
**Status:** todo
**Priority:** 1
**Description:** As a user, I want a login form.

- [ ] The form has an email and a password field

### US-002: Rate limit it
**Status:** done
**Priority:** 2

- [x] Five attempts per minute
`;

/** Writes a PRD where the session's clone keeps it, creating the directory. */
function writePrd(f: Fixture, sessionId: string, name: string, content: string): void {
  const file = sessionPrdFile(f.config, { id: sessionId, name });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/**
 * A feedback session's PRD as the voice feedback planning prompt asks for it
 * (US-011): a `## Feedback` section with paths, numbered steps, expected and
 * observed, and screenshots linked relative to the PRD.
 */
const FEEDBACK_PRD = `# PRD: Keep the billing total when switching plans

## Introduction

Switching from the monthly to the yearly plan shows a total of €0,00 until the page is reloaded.

## Feedback

> The billing page shows €0,00 after I change the plan. See "Invoices" too.

**Pages visited:**
- /settings/billing
- /settings/billing/invoices

**Reproduction steps:**
1. Log in and open /settings/billing
2. Click **Change plan** and pick **Yearly**
3. Confirm the dialog

**Expected:** the total reads €120,00 per year.

**Observed:** the total reads €0,00 until the page is reloaded; the invoices list is unaffected.

![The billing page after switching to yearly, total €0,00](screenshots/billing-total-zero-after-yearly.png)
![The same page after a reload](screenshots/billing-total-after-reload.png)

See [the plan dialog](screenshots/change-plan-dialog.png) for the confirmation step.

## User Stories

### US-001: Recalculate the total when the plan changes
**Status:** todo
**Priority:** 1
**Description:** As a customer, I want the total to follow the plan I pick so that I know what I pay.

**Acceptance Criteria:**
- [ ] Switching to yearly shows the yearly total without a reload
- [ ] Typecheck passes

### US-002: Cover the switch with a test
**Status:** todo
**Priority:** 2
**Description:** As a developer, I want a regression test for the plan switch.

**Acceptance Criteria:**
- [ ] A test switches plans and asserts the total
`;

describe('session readiness', () => {
  it('parses a feedback PRD with reproduction steps and screenshot links (voice feedback US-011)', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    writePrd(f, created, 'add-login', FEEDBACK_PRD);
    const prdFile = sessionPrdFile(f.config, { id: created, name: 'add-login' });
    const screenshot = path.join(path.dirname(prdFile), 'screenshots', 'billing-total-zero-after-yearly.png');
    fs.mkdirSync(path.dirname(screenshot), { recursive: true });
    fs.writeFileSync(screenshot, 'png');

    // The PRD indicator: what the planning panel and the voice agent read.
    const status = readPrdStatus(prdFile, prdPathFor('add-login'));
    assert.equal(status.exists, true);
    assert.equal(status.parses, true);
    assert.equal(status.storyCount, 2);
    assert.deepEqual(status.errors, []);

    // mark_ready (the button and the voice tool both call this).
    const result = await f.service.markReady(created);

    assert.equal(result.ok, true);
    assert.equal(result.session.status, 'ready');
    assert.deepEqual(
      result.stories.map((story) => [story.storyId, story.title, story.priority, story.status]),
      [
        ['US-001', 'Recalculate the total when the plan changes', 1, 'todo'],
        ['US-002', 'Cover the switch with a test', 2, 'todo'],
      ],
    );
    // Nothing from the Feedback section — steps, links, images — became a criterion.
    assert.deepEqual(
      parsePrd(FEEDBACK_PRD).stories.map((story) => story.acceptanceCriteria.map((criterion) => criterion.text)),
      [
        ['Switching to yearly shows the yearly total without a reload', 'Typecheck passes'],
        ['A test switches plans and asserts the total'],
      ],
    );
    assert.equal(fs.existsSync(screenshot), true);
  });

  it('marks a pending session ready and syncs its stories', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    writePrd(f, created, 'add-login', READY_PRD);

    const result = await f.service.markReady(created);

    assert.equal(result.ok, true);
    assert.equal(result.session.status, 'ready');
    assert.equal(getSession(f.db, created)?.status, 'ready');
    assert.deepEqual(
      result.stories.map((story) => [story.storyId, story.title, story.priority, story.status]),
      [
        ['US-001', 'Add the form', 1, 'todo'],
        ['US-002', 'Rate limit it', 2, 'done'],
      ],
    );
    assert.deepEqual(f.service.stories(created), [...result.stories]);
  });

  it('keeps a session pending and reports where the PRD is broken', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    writePrd(f, created, 'add-login', '### US-001: First\n**Status:** nearly\n\n- [ ] Ships\n');

    const result = await f.service.markReady(created);

    assert.equal(result.ok, false);
    assert.equal(result.session.status, 'pending');
    assert.equal(getSession(f.db, created)?.status, 'pending');
    assert.equal(result.stories.length, 0);
    assert.equal(result.prd.errors.length, 1);
    assert.equal(result.prd.errors[0]?.line, 2);
    assert.match(result.prd.errors[0]?.message ?? '', /unknown status "nearly"/);
  });

  it('explains that there is no PRD to read yet', async () => {
    const f = await fixture();
    const created = createSessionRow(f);

    const result = await f.service.markReady(created);

    assert.equal(result.ok, false);
    assert.equal(result.prd.exists, false);
    assert.equal(result.prd.path, '.chief/prds/add-login/prd.md');
    assert.match(result.prd.errors[0]?.message ?? '', /does not exist yet/);
  });

  it('refuses to mark a session that is not pending', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    writePrd(f, created, 'add-login', READY_PRD);
    await f.service.markReady(created);

    await assert.rejects(
      () => f.service.markReady(created),
      (error: unknown) =>
        error instanceof SessionError && error.status === 409 && error.code === 'session_not_pending',
    );
  });

  it('goes back to planning and re-syncs the stories on the way in again', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    writePrd(f, created, 'add-login', READY_PRD);
    await f.service.markReady(created);

    const back = f.service.backToPlanning(created);
    assert.equal(back.session.status, 'pending');
    // The last good list survives the trip; nothing is lost by re-planning.
    assert.equal(back.stories.length, 2);

    // The agent drops a story and renames another, then it is marked ready again.
    writePrd(
      f,
      created,
      'add-login',
      '### US-001: Add the login form\n**Status:** in-progress\n**Priority:** 1\n\n- [ ] Ships\n',
    );
    const again = await f.service.markReady(created);

    assert.equal(again.ok, true);
    assert.deepEqual(
      again.stories.map((story) => [story.storyId, story.title, story.status]),
      [['US-001', 'Add the login form', 'in-progress']],
    );
  });

  it('refuses to send a pending session back to planning', async () => {
    const f = await fixture();
    const created = createSessionRow(f);

    assert.throws(
      () => f.service.backToPlanning(created),
      (error: unknown) =>
        error instanceof SessionError && error.status === 409 && error.code === 'session_not_ready',
    );
  });

  it('reports an unknown session as a 404', async () => {
    const f = await fixture();

    await assert.rejects(
      () => f.service.markReady('nope'),
      (error: unknown) => error instanceof SessionError && error.status === 404,
    );
    assert.throws(
      () => f.service.stories('nope'),
      (error: unknown) => error instanceof SessionError && error.status === 404,
    );
  });
});

describe('session scheduling', () => {
  it('sets, changes and clears the schedule of a pending session', async () => {
    const f = await fixture();
    const created = createSessionRow(f);

    // Dated well ahead: a schedule in the past is a *missed* one, so a literal
    // near today turns this test red the day it goes by.
    const scheduled = f.service.setSchedule(created, '2099-09-01T02:00:00.000Z');
    assert.equal(scheduled.scheduledStartAt, '2099-09-01T02:00:00.000Z');
    assert.equal(scheduled.scheduleMissed, false);

    const moved = f.service.setSchedule(created, '2099-09-02T02:00:00.000Z');
    assert.equal(moved.scheduledStartAt, '2099-09-02T02:00:00.000Z');

    assert.equal(f.service.setSchedule(created, null).scheduledStartAt, null);
    assert.equal(getSession(f.db, created)?.scheduledStartAt, null);
  });

  it('reports a schedule the session slept through as missed', async () => {
    const f = await fixture();
    const created = createSessionRow(f);

    const view = f.service.setSchedule(created, '2020-01-01T00:00:00.000Z');
    assert.equal(view.scheduleMissed, true);
    // Only a pending session can miss one: a ready session is the scheduler's.
    writePrd(f, created, 'add-login', READY_PRD);
    const ready = await f.service.markReady(created);
    assert.equal(ready.session.scheduleMissed, false);
  });

  it('still schedules a ready session, but not a building one', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    writePrd(f, created, 'add-login', READY_PRD);
    await f.service.markReady(created);

    assert.equal(
      f.service.setSchedule(created, '2026-09-01T02:00:00.000Z').scheduledStartAt,
      '2026-09-01T02:00:00.000Z',
    );

    updateSession(f.db, created, { status: 'building' });
    assert.throws(
      () => f.service.setSchedule(created, '2026-09-01T02:00:00.000Z'),
      (error: unknown) =>
        error instanceof SessionError &&
        error.status === 409 &&
        error.code === 'session_not_schedulable',
    );
  });

  it('starts a missed schedule the moment the session is marked ready', async () => {
    const fired: string[] = [];
    const f = await fixture({
      lifecycle: {
        scheduler: {
          fire: (sessionId: string): Promise<boolean> => {
            fired.push(sessionId);
            updateSession(f.db, sessionId, { status: 'building', scheduledStartAt: null });
            return Promise.resolve(true);
          },
        },
      },
    });
    const created = createSessionRow(f);
    writePrd(f, created, 'add-login', READY_PRD);
    f.service.setSchedule(created, '2020-01-01T00:00:00.000Z');

    const result = await f.service.markReady(created);

    assert.equal(result.ok, true);
    assert.equal(result.started, true);
    assert.deepEqual(fired, [created]);
    assert.equal(result.session.status, 'building');
    assert.equal(result.stories.length, 2);
  });

  it('leaves a schedule that is still in the future to the scheduler', async () => {
    const fired: string[] = [];
    const f = await fixture({
      lifecycle: {
        scheduler: {
          fire: (sessionId: string): Promise<boolean> => {
            fired.push(sessionId);
            return Promise.resolve(true);
          },
        },
      },
    });
    const created = createSessionRow(f);
    writePrd(f, created, 'add-login', READY_PRD);
    f.service.setSchedule(created, '2999-01-01T00:00:00.000Z');

    const result = await f.service.markReady(created);

    assert.equal(result.started, false);
    assert.deepEqual(fired, []);
    assert.equal(result.session.status, 'ready');
    assert.equal(result.session.scheduledStartAt, '2999-01-01T00:00:00.000Z');
  });
});

describe('session code review', () => {
  it('defaults to off and toggles until the pull request exists', async () => {
    const f = await fixture();
    const created = createSessionRow(f);

    assert.equal(f.service.get(created)?.codeReview, false);
    assert.equal(f.service.setCodeReview(created, true).codeReview, true);
    assert.equal(getSession(f.db, created)?.codeReview, true);
    assert.equal(f.service.setCodeReview(created, false).codeReview, false);

    // The flag stays editable right up to the moment the delivery opens the
    // pull request the flag decides the review of.
    for (const status of ['ready', 'building', 'waiting', 'failed'] as const) {
      updateSession(f.db, created, { status });
      assert.equal(f.service.setCodeReview(created, true).codeReview, true);
      assert.equal(f.service.setCodeReview(created, false).codeReview, false);
    }
  });

  it('refuses to change the flag once the pull request exists (US-007)', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    f.service.setCodeReview(created, true);

    // Every status the delivery reaches with a pull request open: the review
    // chain itself, and the three states after it.
    for (const status of ['finished', 'reviewing', 'fixing', 'pr-open', 'merged'] as const) {
      updateSession(f.db, created, { status });
      assert.throws(
        () => f.service.setCodeReview(created, false),
        (error: unknown) =>
          error instanceof SessionError &&
          error.status === 409 &&
          error.code === 'code_review_locked' &&
          error.message.includes(status === 'finished' ? 'has finished' : 'pull request'),
        `${status} should refuse the toggle`,
      );
      assert.equal(getSession(f.db, created)?.codeReview, true);
    }
  });

  it('creates a session with the flag off while the global default is off', async () => {
    const f = await fixture();
    f.script(() => ({ exitCode: 2 }));

    const { session } = await f.service.create({
      repositoryId: f.repository.id,
      name: 'no-review',
      prTargetBranch: 'main',
    });

    assert.equal(session.codeReview, false);
  });

  it('creates a session with the flag on when the global default is on', async () => {
    const f = await fixture();
    f.script(() => ({ exitCode: 2 }));
    updateAppSettings(f.db, f.config, { codeReviewDefault: true });

    // No `codeReview` in the request: the default is applied server-side, so a
    // session created straight over the API gets it too.
    const { session } = await f.service.create({
      repositoryId: f.repository.id,
      name: 'reviewed',
      prTargetBranch: 'main',
    });

    assert.equal(session.codeReview, true);
    assert.equal(getSession(f.db, session.id)?.codeReview, true);
  });

  it('lets an explicit false on create override a default of on', async () => {
    const f = await fixture();
    f.script(() => ({ exitCode: 2 }));
    updateAppSettings(f.db, f.config, { codeReviewDefault: true });

    const { session } = await f.service.create({
      repositoryId: f.repository.id,
      name: 'opted-out',
      prTargetBranch: 'main',
      codeReview: false,
    });

    assert.equal(session.codeReview, false);
    assert.equal(getSession(f.db, session.id)?.codeReview, false);
  });
});

describe('session deletion', () => {
  it('removes the container, the workspace and the row, and leaves the remote alone', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    f.script(successfulGit(f.config, created));
    await f.service.setup(created);
    // A delivered session: the PR link is what deleting must not touch.
    updateSession(f.db, created, { prUrl: 'https://github.com/acme/demo/pull/7' });
    assert.equal(f.daemon.listContainers().length, 1);

    await f.service.delete(created);

    assert.equal(f.daemon.listContainers().length, 0);
    assert.equal(fs.existsSync(sessionWorkspaceDir(f.config, created)), false);
    assert.equal(getSession(f.db, created), null);
    assert.deepEqual(f.service.list(), []);
  });

  it('stops the build loop and the planning terminal before anything is removed', async () => {
    const order: string[] = [];
    const lifecycle: SessionLifecycle = {
      builds: {
        stop(id) {
          order.push(`build:${id}`);
          return Promise.resolve(undefined);
        },
      },
      planning: {
        stop(id) {
          order.push(`planning:${id}`);
          return Promise.resolve(undefined);
        },
      },
    };
    const f = await fixture({ lifecycle });
    const created = createSessionRow(f);
    f.script(successfulGit(f.config, created));
    await f.service.setup(created);
    updateSession(f.db, created, { status: 'building' });

    await f.service.delete(created);

    assert.deepEqual(order, [`build:${created}`, `planning:${created}`]);
    assert.equal(f.daemon.listContainers().length, 0);
    assert.equal(getSession(f.db, created), null);
  });

  it('does not stop a build for a session that is not building', async () => {
    const stopped: string[] = [];
    const f = await fixture({
      lifecycle: {
        builds: {
          stop(id) {
            stopped.push(id);
            return Promise.resolve(undefined);
          },
        },
      },
    });
    const created = createSessionRow(f);
    f.script(successfulGit(f.config, created));
    await f.service.setup(created);

    await f.service.delete(created);

    assert.deepEqual(stopped, []);
  });

  it('deletes anyway when stopping the build is refused', async () => {
    const f = await fixture({
      lifecycle: { builds: { stop: () => Promise.reject(new Error('no loop here')) } },
    });
    const created = createSessionRow(f);
    f.script(successfulGit(f.config, created));
    await f.service.setup(created);
    updateSession(f.db, created, { status: 'building' });

    await f.service.delete(created);

    assert.equal(getSession(f.db, created), null);
  });

  it('keeps everything when the container cannot be removed', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    f.script(successfulGit(f.config, created));
    await f.service.setup(created);
    await f.daemon.close();

    await assert.rejects(
      () => f.service.delete(created),
      (error: unknown) =>
        error instanceof SessionError &&
        error.status === 502 &&
        error.code === 'session_container_unavailable',
    );
    assert.ok(getSession(f.db, created), 'the session row survives');
    assert.equal(fs.existsSync(sessionWorkspaceDir(f.config, created)), true);
  });

  it('reports an unknown session as a 404', async () => {
    const f = await fixture();

    await assert.rejects(
      () => f.service.delete('nope'),
      (error: unknown) => error instanceof SessionError && error.status === 404,
    );
  });
});

describe('session story progress', () => {
  it('counts the done stories of every session for the dashboard', async () => {
    const f = await fixture();
    const created = createSessionRow(f);
    writePrd(f, created, 'add-login', READY_PRD);

    assert.deepEqual(f.service.get(created)?.stories, { total: 0, done: 0 });

    await f.service.markReady(created);

    // READY_PRD has US-001 todo and US-002 done.
    assert.deepEqual(f.service.get(created)?.stories, { total: 2, done: 1 });
    assert.deepEqual(f.service.list()[0]?.stories, { total: 2, done: 1 });
  });
});

function createSessionRow(f: Fixture, name = 'add-login'): string {
  return createSession(f.db, {
    repositoryId: f.repository.id,
    name,
    baseBranch: 'develop',
    prTargetBranch: 'main',
  }).id;
}

describe('sessions that build after another one (docs/sessions.md#building-after-another-session)', () => {
  it('shows the parent, the children and what the parent holds back', async () => {
    const f = await fixture();
    const parent = createSessionRow(f, 'support-models');
    const child = createSessionRow(f, 'support-board');
    f.service.setParent(child, parent);

    const childView = f.service.get(child);
    assert.equal(childView?.parent?.name, 'support-models');
    assert.equal(childView?.waitingForParent, true);
    assert.equal(childView?.draftHeldForParent, false);
    assert.deepEqual(f.service.get(parent)?.children.map((link) => link.name), ['support-board']);

    updateSession(f.db, parent, { status: 'pr-open' });
    updateSession(f.db, child, {
      status: 'pr-open',
      stackedOn: 'chief/support-models',
      prUrl: 'https://github.com/acme/demo/pull/9',
    });
    const held = f.service.get(child);
    assert.equal(held?.waitingForParent, false);
    assert.equal(held?.draftHeldForParent, true);
    assert.equal(held?.stackedOn, 'chief/support-models');

    updateSession(f.db, parent, { status: 'merged' });
    assert.equal(f.service.get(child)?.draftHeldForParent, false);
  });

  it('refuses a loop, and a new parent once the build has started, but always lets go', async () => {
    const f = await fixture();
    const first = createSessionRow(f, 'first');
    const second = createSessionRow(f, 'second');
    f.service.setParent(second, first);

    assert.throws(() => f.service.setParent(first, second), { name: 'SessionError', message: /loop/ });
    assert.throws(() => f.service.setParent(first, first), { message: /cannot build after itself/ });

    updateSession(f.db, second, { status: 'building', stackedOn: 'chief/first' });
    assert.throws(() => f.service.setParent(second, first), { message: /already started from its branch/ });
    assert.equal(f.service.setParent(second, null).parent, null);
  });

  it('turns the children of a deleted parent into ordinary sessions', async () => {
    const f = await fixture();
    const parent = createSessionRow(f, 'parent');
    const child = createSessionRow(f, 'child');
    f.service.setParent(child, parent);

    await f.service.delete(parent);

    assert.equal(f.service.get(child)?.parent, null);
    assert.equal(getSession(f.db, child)?.parentSessionId, null);
  });
});
