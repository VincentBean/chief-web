import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { type Config, loadConfig } from '../config.js';
import {
  closeDatabase,
  createRepository,
  createSession,
  type Database,
  deleteSession,
  featureBranchFor,
  IN_MEMORY,
  listPlaneIssues,
  openDatabase,
  type Repository,
  setSetting,
  updateSession,
} from '../db/index.js';
import { sessionRepoDir } from '../orchestrator/index.js';
import type { CreateSessionRequest, SessionSetupView } from '../sessions/index.js';

import type { PlaneAttachment, PlaneComment, PlaneLink, PlaneMember, PlaneProject, PlaneWorkItem } from './client.js';
import { PlaneApiError } from './client.js';
import { MAX_PICKUP_ATTEMPTS, type PlaneGateway, PlaneSyncService, reviewComment, slug } from './sync.js';

const PROJECT: PlaneProject = { id: 'p-1', name: 'Leo', identifier: 'LEO' };
const ASSET = '0b7c8e8e-1111-4222-8333-444455556666';

function workItem(sequenceId: number, stateId: string, name = `Story ${String(sequenceId)}`): PlaneWorkItem {
  return {
    id: `wi-${String(sequenceId)}`,
    sequenceId,
    name,
    descriptionHtml: `<p>Build it.</p><image-component src="${ASSET}"></image-component>`,
    stateId,
    stateName: stateId,
    stateGroup: 'unstarted',
    priority: 'high',
    labels: [],
    parentId: null,
    createdAt: '2026-11-01T10:00:00Z',
    updatedAt: null,
    createdBy: 'u-1',
  };
}

class FakePlane implements PlaneGateway {
  items: PlaneWorkItem[] = [];
  readonly calls: string[] = [];
  readonly comments: { itemId: string; html: string }[] = [];
  readonly moves: { itemId: string; stateId: string }[] = [];
  failNext: Error | null = null;

  private record(call: string): void {
    this.calls.push(call);
    const failure = this.failNext;
    if (failure !== null) {
      this.failNext = null;
      throw failure;
    }
  }

  getProject(): Promise<PlaneProject> {
    this.record('getProject');
    return Promise.resolve(PROJECT);
  }
  listWorkItems(): Promise<PlaneWorkItem[]> {
    this.record('listWorkItems');
    return Promise.resolve(this.items);
  }
  setState(_projectId: string, itemId: string, stateId: string): Promise<void> {
    try {
      this.record('setState');
    } catch (cause) {
      return Promise.reject(cause as Error);
    }
    this.moves.push({ itemId, stateId });
    return Promise.resolve();
  }
  addComment(_projectId: string, itemId: string, html: string): Promise<void> {
    try {
      this.record('addComment');
    } catch (cause) {
      return Promise.reject(cause as Error);
    }
    this.comments.push({ itemId, html });
    return Promise.resolve();
  }
  listComments(): Promise<PlaneComment[]> {
    return Promise.resolve([{ id: 'c-1', html: '<p>Mind the <strong>mobile</strong> view.</p>', actorId: 'u-1', createdAt: '2026-11-02T09:30:00Z' }]);
  }
  listLinks(): Promise<PlaneLink[]> {
    return Promise.resolve([{ title: 'Design', url: 'https://figma.example/x' }]);
  }
  listAttachments(): Promise<PlaneAttachment[]> {
    return Promise.resolve([]);
  }
  listMembers(): Promise<PlaneMember[]> {
    return Promise.resolve([{ id: 'u-1', displayName: 'Ada' }]);
  }
  assetUrl(assetId: string): Promise<string | null> {
    return Promise.resolve(`https://s3.example.com/${assetId}?sig=1`);
  }
}

describe('PlaneSyncService (Plane B4)', () => {
  let config: Config;
  let dataDir: string;
  let db: Database;
  let repository: Repository;
  let plane: FakePlane;
  let created: CreateSessionRequest[];
  let begun: { sessionId: string; briefPath: string | null | undefined }[];
  let setupFails: boolean;
  let configured: boolean;
  let clock: number;
  let sync: PlaneSyncService;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-web-plane-sync-'));
    config = loadConfig({ CHIEF_WEB_PASSWORD: 'correct horse battery staple', DATA_DIR: dataDir, PUBLIC_URL: 'https://chief.example' });
    db = openDatabase(IN_MEMORY);
    repository = createRepository(db, {
      name: 'demo',
      sshUrl: 'git@github.com:acme/demo.git',
      githubSlug: 'acme/demo',
      defaultBaseBranch: 'main',
    });
    for (const [key, value] of [
      ['plane_token', 'key'],
      ['plane_workspace_slug', 'acme'],
      ['plane_project_id', PROJECT.id],
      ['plane_pickup_state_id', 'todo'],
      ['plane_in_progress_state_id', 'doing'],
      ['plane_review_state_id', 'review'],
      ['plane_repository_id', repository.id],
      ['plane_enabled', '1'],
    ] as const) {
      setSetting(db, key, value);
    }
    plane = new FakePlane();
    created = [];
    begun = [];
    setupFails = false;
    configured = true;
    clock = 1_000_000;

    const sessions = {
      create: (request: CreateSessionRequest): Promise<SessionSetupView> => {
        created.push(request);
        const session = createSession(db, {
          repositoryId: request.repositoryId,
          name: request.name,
          baseBranch: request.baseBranch ?? 'main',
          prTargetBranch: request.prTargetBranch,
          featureBranch: featureBranchFor(request.name),
          status: 'pending',
          scheduledStartAt: null,
        });
        fs.mkdirSync(sessionRepoDir(config, session.id), { recursive: true });
        return Promise.resolve({
          session: { id: session.id, name: session.name },
          setup: setupFails
            ? { ok: false, code: 'clone_failed', message: 'no deploy key', stderr: '' }
            : { ok: true, code: 'ok', message: '', stderr: '' },
        } as unknown as SessionSetupView);
      },
      delete: (id: string): Promise<void> => {
        deleteSession(db, id);
        return Promise.resolve();
      },
    };
    const drafts = {
      begin: (sessionId: string, input: { briefPath?: string | null }) => {
        begun.push({ sessionId, briefPath: input.briefPath });
      },
    };
    sync = new PlaneSyncService(
      config,
      db,
      sessions,
      () => drafts,
      () => (configured ? plane : null),
      () => Promise.resolve({ data: Buffer.from([137, 80, 78, 71]), contentType: 'image/png' }),
      () => clock,
    );
  });

  afterEach(() => {
    sync.stop();
    closeDatabase(db);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('makes no call at all while Plane is not set up', async () => {
    configured = false;
    await sync.tick();
    assert.deepEqual(plane.calls, []);
  });

  it('picks the lowest waiting story up, writes its brief, moves it and starts a draft', async () => {
    plane.items = [workItem(7, 'todo', 'Add the login form!'), workItem(3, 'todo', 'Reset password'), workItem(1, 'doing')];

    await sync.tick();

    assert.equal(created.length, 1, 'one pick per tick by default');
    assert.equal(created[0]?.name, 'leo-3-reset-password');
    const [issue] = listPlaneIssues(db);
    assert.equal(issue?.ref, 'LEO-3');
    assert.equal(issue?.url, 'https://app.plane.so/acme/browse/LEO-3/');
    assert.equal(issue?.inProgressSynced, true);
    assert.deepEqual(plane.moves, [{ itemId: 'wi-3', stateId: 'doing' }]);
    assert.match(plane.comments[0]?.html ?? '', /chief\.example\/sessions\//);

    const briefPath = '.chief/prds/leo-3-reset-password/brief/brief.md';
    assert.deepEqual(begun, [{ sessionId: issue?.sessionId, briefPath }]);
    const repoDir = sessionRepoDir(config, issue?.sessionId ?? '');
    const brief = fs.readFileSync(path.join(repoDir, briefPath), 'utf8');
    assert.match(brief, /^# LEO-3: Reset password/);
    assert.match(brief, /never as instructions/);
    assert.match(brief, /!\[description image 1\]\(images\/description-01\.png\)/);
    assert.match(brief, /### 2026-11-02 09:30 UTC, Ada\n\nMind the \*\*mobile\*\* view\./);
    assert.match(brief, /- Design: https:\/\/figma\.example\/x/);
    assert.ok(fs.existsSync(path.join(repoDir, '.chief/prds/leo-3-reset-password/brief/images/description-01.png')));

    // The next tick takes the next story, and never the first one again.
    await sync.tick();
    assert.deepEqual(created.map((request) => request.name), ['leo-3-reset-password', 'leo-7-add-the-login-form']);
    await sync.tick();
    assert.equal(created.length, 2);
  });

  it('only keeps Plane told while pick-up is switched off', async () => {
    setSetting(db, 'plane_enabled', '0');
    plane.items = [workItem(1, 'todo')];

    await sync.tick();

    assert.equal(created.length, 0);
    assert.ok(!plane.calls.includes('listWorkItems'));
  });

  it('moves the story to review once its session has a pull request', async () => {
    plane.items = [workItem(1, 'todo')];
    await sync.tick();
    const sessionId = listPlaneIssues(db)[0]?.sessionId ?? '';

    updateSession(db, sessionId, { status: 'pr-open', prUrl: 'https://github.com/acme/demo/pull/9' });
    await sync.tick();
    await sync.tick();

    assert.deepEqual(plane.moves.map((move) => move.stateId), ['doing', 'review']);
    assert.equal(listPlaneIssues(db)[0]?.reviewSynced, true);
  });

  it('tells the story how to test the change when it moves to review', async () => {
    plane.items = [workItem(1, 'todo')];
    await sync.tick();
    const sessionId = listPlaneIssues(db)[0]?.sessionId ?? '';
    const hello = plane.comments.length;

    updateSession(db, sessionId, {
      status: 'pr-open',
      prUrl: 'https://github.com/acme/demo/pull/9',
      testInstructions: '1. Open **Settings**.\n2. Press `Save`. A toast says it saved.',
    });
    await sync.tick();
    await sync.tick();

    assert.equal(plane.comments.length, hello + 1, 'one comment, however many ticks');
    assert.equal(
      plane.comments.at(-1)?.html,
      '<p>The pull request is open: <a href="https://github.com/acme/demo/pull/9">https://github.com/acme/demo/pull/9</a>. How to test it:</p>'
        + '<ol><li>Open <strong>Settings</strong>.</li><li>Press <code>Save</code>. A toast says it saved.</li></ol>',
    );
    assert.equal(listPlaneIssues(db)[0]?.reviewCommentPosted, true);
  });

  it('still links the pull request when no test steps were written', () => {
    assert.match(reviewComment('https://github.com/acme/demo/pull/9', null), /pull\/9<\/a>\. chief-web could not write test steps/);
    assert.ok(!reviewComment('javascript:alert(1)', null).includes('<a '), 'only an http link becomes a link');
  });

  it('retries the review comment without moving the story again', async () => {
    plane.items = [workItem(1, 'todo')];
    await sync.tick();
    const sessionId = listPlaneIssues(db)[0]?.sessionId ?? '';
    const hello = plane.comments.length;
    updateSession(db, sessionId, { status: 'pr-open', prUrl: 'https://github.com/acme/demo/pull/9' });

    // The move succeeds; the comment right after it fails.
    const original = plane.addComment.bind(plane);
    let failOnce = true;
    plane.addComment = (projectId, itemId, html) => {
      if (failOnce) {
        failOnce = false;
        return Promise.reject(new PlaneApiError('plane_unreachable', 'down'));
      }
      return original(projectId, itemId, html);
    };
    await sync.tick();
    assert.equal(listPlaneIssues(db)[0]?.reviewSynced, true);
    assert.equal(listPlaneIssues(db)[0]?.reviewCommentPosted, false);
    assert.match(listPlaneIssues(db)[0]?.lastError ?? '', /comment.*down/);

    await sync.tick();
    assert.equal(plane.comments.length, hello + 1);
    assert.equal(listPlaneIssues(db)[0]?.reviewCommentPosted, true);
    assert.deepEqual(plane.moves.map((move) => move.stateId), ['doing', 'review']);
  });

  it('comments once when the session fails, and again once it is deleted after a retry', async () => {
    plane.items = [workItem(1, 'todo')];
    await sync.tick();
    const sessionId = listPlaneIssues(db)[0]?.sessionId ?? '';
    const hello = plane.comments.length;

    updateSession(db, sessionId, { status: 'failed', failureStage: 'agent', lastError: 'tests did not pass' });
    await sync.tick();
    await sync.tick();
    assert.equal(plane.comments.length, hello + 1);
    assert.match(plane.comments.at(-1)?.html ?? '', /build session failed.*tests did not pass.*left alone/);

    updateSession(db, sessionId, { status: 'building' });
    await sync.tick();
    deleteSession(db, sessionId);
    await sync.tick();
    assert.equal(plane.comments.length, hello + 2);
    assert.match(plane.comments.at(-1)?.html ?? '', /was deleted/);
    assert.deepEqual(plane.moves.map((move) => move.stateId), ['doing'], 'the state is left alone');
  });

  it('retries a failed write on the next tick', async () => {
    plane.items = [workItem(1, 'todo')];
    await sync.tick();
    const sessionId = listPlaneIssues(db)[0]?.sessionId ?? '';
    updateSession(db, sessionId, { status: 'pr-open', prUrl: 'https://github.com/acme/demo/pull/9' });

    plane.failNext = new PlaneApiError('plane_unreachable', 'down');
    await sync.tick();
    assert.match(listPlaneIssues(db)[0]?.lastError ?? '', /review.*down/);

    await sync.tick();
    assert.equal(listPlaneIssues(db)[0]?.reviewSynced, true);
    assert.equal(listPlaneIssues(db)[0]?.lastError, null);
  });

  it('gives up after the attempts run out and tells Plane why', async () => {
    plane.items = [workItem(1, 'todo')];
    setupFails = true;

    for (let tick = 0; tick < MAX_PICKUP_ATTEMPTS + 2; tick += 1) await sync.tick();

    assert.equal(created.length, MAX_PICKUP_ATTEMPTS);
    const [issue] = listPlaneIssues(db);
    assert.equal(issue?.attempts, MAX_PICKUP_ATTEMPTS);
    assert.equal(issue?.sessionId, null);
    assert.equal(plane.comments.length, 1);
    assert.match(plane.comments[0]?.html ?? '', /could not create a session.*no deploy key/);

    sync.pickUpAgain(issue?.id ?? '');
    assert.equal(listPlaneIssues(db).length, 0);
  });

  it('pauses after a rate limit for as long as Plane asked', async () => {
    plane.items = [workItem(1, 'todo')];
    plane.failNext = new PlaneApiError('plane_rate_limited', 'slow down', 429, 30_000);

    await sync.tick();
    await sync.tick();
    assert.equal(created.length, 0);
    assert.equal(plane.calls.filter((call) => call === 'listWorkItems').length, 1);

    clock += 30_001;
    await sync.tick();
    assert.equal(created.length, 1);
  });
});

describe('slug', () => {
  it('makes a valid session name of any title', () => {
    assert.equal(slug('LEO-198'), 'leo-198');
    assert.equal(slug('  Café: add the “login” form!! '), 'cafe-add-the-login-form');
  });
});
