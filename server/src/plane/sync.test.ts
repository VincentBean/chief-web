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
  saveTestReport,
  setSetting,
  syncStories,
  updateSession,
  updateStory,
} from '../db/index.js';
import { sessionRepoDir } from '../orchestrator/index.js';
import { testRunDirFor } from '../prd/index.js';
import type { CreateSessionRequest, SessionSetupView } from '../sessions/index.js';

import type { PlaneAttachment, PlaneComment, PlaneLink, PlaneMember, PlaneProject, PlaneUpload, PlaneWorkItem } from './client.js';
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
  readonly uploads: { itemId: string; name: string; contentType: string; bytes: number }[] = [];
  uploadAttachment(_projectId: string, itemId: string, file: PlaneUpload): Promise<string> {
    this.uploads.push({ itemId, name: file.name, contentType: file.contentType, bytes: file.data.byteLength });
    return Promise.resolve(`asset-${String(this.uploads.length)}`);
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

  describe('sub-items (docs/plane.md#sub-items)', () => {
    const parent = (): PlaneWorkItem => ({
      ...workItem(263, 'todo', 'Support requests'),
      descriptionHtml: `<p>The whole support feature, in four parts.</p><image-component src="${ASSET}"></image-component>`,
    });
    const sub = (sequenceId: number, stateId = 'todo'): PlaneWorkItem => ({
      ...workItem(sequenceId, stateId, `Support part ${String(sequenceId)}`),
      parentId: 'wi-263',
    });

    it('skips the parent and chains its sub-items in number order', async () => {
      setSetting(db, 'plane_picks_per_tick', '5');
      plane.items = [sub(266), parent(), sub(265), sub(264)];

      // One sub-item per tick: each waits until the one before it is a session.
      await sync.tick();
      assert.deepEqual(created.map((request) => request.name), ['leo-264-support-part-264']);
      assert.equal(created[0]?.parentSessionId, undefined);

      await sync.tick();
      await sync.tick();
      assert.deepEqual(created.map((request) => request.name), [
        'leo-264-support-part-264',
        'leo-265-support-part-265',
        'leo-266-support-part-266',
      ]);
      await sync.tick();
      assert.equal(created.length, 3, 'the parent itself is never picked up');

      const issues = new Map(listPlaneIssues(db).map((issue) => [issue.ref, issue]));
      assert.equal(created[1]?.parentSessionId, issues.get('LEO-264')?.sessionId);
      assert.equal(created[2]?.parentSessionId, issues.get('LEO-265')?.sessionId);

      const sessionId = issues.get('LEO-265')?.sessionId ?? '';
      const brief = fs.readFileSync(
        path.join(sessionRepoDir(config, sessionId), '.chief/prds/leo-265-support-part-265/brief/brief.md'),
        'utf8',
      );
      assert.match(brief, /## Builds after LEO-264: Support part 264\n\nchief-web builds this story after LEO-264, as session leo-264-support-part-264/);
      assert.match(brief, /`chief\/leo-264-support-part-264`/);
      assert.match(brief, /## Part of LEO-263: Support requests/);
      assert.match(brief, /- LEO-264: Support part 264\n- LEO-265: Support part 265 \(this story\)\n- LEO-266: Support part 266/);
      assert.match(brief, /The whole support feature, in four parts\./);
      assert.match(brief, /!\[parent description image 1\]\(images\/parent-description-01\.png\)/);
      const comment = plane.comments.find((entry) => entry.itemId === 'wi-265')?.html ?? '';
      assert.match(comment, /It builds after LEO-264, on top of its branch\./);
    });

    it('holds a sub-item back while an earlier one in the pick-up state failed to become a session', async () => {
      setSetting(db, 'plane_picks_per_tick', '5');
      plane.items = [parent(), sub(264), sub(265)];
      setupFails = true;

      await sync.tick();
      assert.deepEqual(created.map((request) => request.name), ['leo-264-support-part-264']);

      setupFails = false;
      await sync.tick();
      await sync.tick();
      assert.deepEqual(created.map((request) => request.name), [
        'leo-264-support-part-264',
        'leo-264-support-part-264',
        'leo-265-support-part-265',
      ]);
      assert.notEqual(created[2]?.parentSessionId, undefined);
    });

    it('builds after the nearest earlier sub-item chief-web has a session for, and ignores the others', async () => {
      plane.items = [parent(), sub(264, 'backlog'), sub(265)];

      await sync.tick();

      assert.deepEqual(created.map((request) => request.name), ['leo-265-support-part-265']);
      assert.equal(created[0]?.parentSessionId, undefined);
    });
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

  describe('the test report (docs/testing.md)', () => {
    async function pickedUp(): Promise<{ sessionId: string; dir: string }> {
      plane.items = [workItem(1, 'todo')];
      await sync.tick();
      const issue = listPlaneIssues(db)[0];
      const sessionId = issue?.sessionId ?? '';
      syncStories(db, sessionId, [
        { storyId: 'US-001', title: 'Build it', priority: 1, status: 'done' },
        { storyId: 'TEST-001', title: 'Test it', priority: 2, status: 'in-progress' },
      ]);
      const dir = path.join(sessionRepoDir(config, sessionId), testRunDirFor(created[0]?.name ?? ''));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'export.png'), Buffer.from([137, 80, 78, 71, 1, 2, 3]));
      return { sessionId, dir };
    }

    function report(sessionId: string, attempt: number) {
      return saveTestReport(db, {
        sessionId,
        storyId: 'TEST-001',
        attempt,
        report: {
          outcome: 'passed',
          summary: 'Exported <b>unpaid</b> invoices.',
          environment: 'docker compose up -d',
          checks: [{ name: 'Export', result: 'passed', details: null, screenshots: ['export.png'] }],
          fixes: ['Quoted names with commas.'],
          screenshots: [
            { file: 'export.png', caption: 'The export' },
            { file: 'gone.png', caption: null },
          ],
        },
      });
    }

    it('waits for the test story to be done, then attaches the screenshots and posts once', async () => {
      const { sessionId } = await pickedUp();
      const hello = plane.comments.length;
      report(sessionId, 1);

      // An attempt the loop may retry is not news yet.
      await sync.tick();
      assert.equal(plane.comments.length, hello);
      assert.deepEqual(plane.uploads, []);

      updateStory(db, sessionId, 'TEST-001', { status: 'done' });
      updateSession(db, sessionId, { status: 'pr-open', prUrl: 'https://github.com/acme/demo/pull/9' });
      await sync.tick();
      assert.deepEqual(plane.uploads, [{ itemId: 'wi-1', name: 'export.png', contentType: 'image/png', bytes: 7 }]);
      const posted = plane.comments.slice(hello).map((comment) => comment.html);
      assert.equal(posted.length, 2);
      const [testComment, reviewNote] = posted;
      assert.match(testComment ?? '', /everything passed/);
      assert.match(testComment ?? '', /Exported &lt;b&gt;unpaid&lt;\/b&gt; invoices\./);
      assert.match(testComment ?? '', /<image-component src="asset-1"/);
      assert.match(testComment ?? '', /1 screenshot could not be attached: gone\.png/);
      assert.match(testComment ?? '', /Quoted names with commas\./);
      assert.match(testComment ?? '', /chief\.example\/sessions\//);
      assert.match(reviewNote ?? '', /pull request is open/, 'the findings land before the review note');

      await sync.tick();
      assert.equal(plane.comments.length, hello + 2);
      assert.equal(plane.uploads.length, 1);
    });

    it('retries a comment that failed without attaching the screenshots again', async () => {
      const { sessionId } = await pickedUp();
      const hello = plane.comments.length;
      report(sessionId, 1);
      updateStory(db, sessionId, 'TEST-001', { status: 'done' });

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
      assert.equal(plane.comments.length, hello);
      assert.match(listPlaneIssues(db)[0]?.lastError ?? '', /test report.*down/);

      await sync.tick();
      assert.equal(plane.comments.length, hello + 1);
      assert.equal(plane.uploads.length, 1);
      assert.match(plane.comments.at(-1)?.html ?? '', /<image-component src="asset-1"/);
    });

    it('posts the last report of a session that failed, and a new report again', async () => {
      const { sessionId } = await pickedUp();
      const first = report(sessionId, 1);
      updateSession(db, sessionId, { status: 'failed', failureStage: 'agent', lastError: 'checks still fail' });
      await sync.tick();
      assert.ok(plane.comments.some((comment) => /everything passed/.test(comment.html)));
      assert.equal(listPlaneIssues(db)[0]?.testReportPostedFor, first.reportedAt);

      // Retried: a new report is a new comment, with its screenshots uploaded afresh.
      updateSession(db, sessionId, { status: 'building' });
      updateStory(db, sessionId, 'TEST-001', { status: 'done' });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = report(sessionId, 2);
      assert.notEqual(second.reportedAt, first.reportedAt);
      await sync.tick();
      assert.equal(plane.comments.filter((comment) => /everything passed/.test(comment.html)).length, 2);
      assert.equal(plane.uploads.length, 2);
    });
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
