import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  addPlanningQuestions,
  answerPlanningQuestion,
  closeDatabase,
  createPlaneIssue,
  createPlanningDraft,
  createRepository,
  createSession,
  type Database,
  deleteSession,
  dismissOpenPlanningQuestions,
  featureBranchFor,
  findPlaneIssueByWorkItem,
  getPlanningDraft,
  IN_MEMORY,
  interruptRunningPlanningDrafts,
  listOpenPlanningQuestions,
  listPlanningQuestions,
  openDatabase,
  type Session,
  updatePlaneIssue,
  updatePlanningDraft,
} from './index.js';

describe('planning drafts and Plane issues (migration 0037)', () => {
  let db: Database;
  let session: Session;

  beforeEach(() => {
    db = openDatabase(IN_MEMORY);
    const repository = createRepository(db, {
      name: 'demo',
      sshUrl: 'git@github.com:acme/demo.git',
      githubSlug: 'acme/demo',
      defaultBaseBranch: 'main',
    });
    session = createSession(db, {
      repositoryId: repository.id,
      name: 'add-login',
      baseBranch: 'main',
      prTargetBranch: 'main',
      featureBranch: featureBranchFor('add-login'),
      status: 'pending',
      scheduledStartAt: null,
    });
  });

  afterEach(() => {
    closeDatabase(db);
  });

  it('starts a draft over, keeping its origin and setting open questions aside', () => {
    createPlanningDraft(db, session.id, 'first', { context: 'A login.', briefPath: '.chief/prds/add-login/brief/brief.md' });
    updatePlanningDraft(db, session.id, { state: 'questions', round: 1, claudeSessionId: 'claude-1', pendingPrompt: null });
    addPlanningQuestions(db, session.id, 1, [{ question: 'Lock out?', options: ['A. Yes', 'B. No'], recommendation: 'A. Yes' }]);

    const draft = createPlanningDraft(db, session.id, 'again');

    assert.equal(draft.state, 'queued');
    assert.equal(draft.round, 0);
    assert.equal(draft.claudeSessionId, null);
    assert.equal(draft.pendingPrompt, 'again');
    assert.equal(draft.context, null);
    assert.deepEqual(listOpenPlanningQuestions(db, session.id), []);
    assert.equal(listPlanningQuestions(db, session.id)[0]?.status, 'dismissed');
  });

  it('keeps the options in order and answers a question only once', () => {
    createPlanningDraft(db, session.id, 'first');
    const [question] = addPlanningQuestions(db, session.id, 1, [
      { question: 'Lock out?', context: 'None today.', options: ['A. Yes', 'B. No'], recommendation: 'A. Yes' },
    ]);
    assert.ok(question);
    assert.deepEqual(question.options, ['A. Yes', 'B. No']);
    assert.equal(question.context, 'None today.');

    assert.equal(answerPlanningQuestion(db, question.id, 'B. No'), true);
    assert.equal(answerPlanningQuestion(db, question.id, 'A. Yes'), false);
    assert.equal(listPlanningQuestions(db, session.id)[0]?.answer, 'B. No');
    assert.equal(dismissOpenPlanningQuestions(db, session.id), 0);
  });

  it('interrupts only the drafts that were running', () => {
    createPlanningDraft(db, session.id, 'first');
    assert.equal(interruptRunningPlanningDrafts(db), 0, 'a queued draft simply runs again');
    updatePlanningDraft(db, session.id, { state: 'drafting' });

    assert.equal(interruptRunningPlanningDrafts(db), 1);
    assert.equal(getPlanningDraft(db, session.id)?.state, 'interrupted');
  });

  it('deletes a draft with its session, but keeps the Plane issue with its session cleared', () => {
    createPlanningDraft(db, session.id, 'first');
    addPlanningQuestions(db, session.id, 1, [{ question: 'Lock out?' }]);
    const issue = createPlaneIssue(db, { workItemId: 'wi-1', projectId: 'p-1', ref: 'LEO-1', title: 'Login' });
    assert.ok(issue);
    updatePlaneIssue(db, issue.id, { sessionId: session.id });

    deleteSession(db, session.id);

    assert.equal(getPlanningDraft(db, session.id), null);
    assert.deepEqual(listPlanningQuestions(db, session.id), []);
    assert.equal(findPlaneIssueByWorkItem(db, 'wi-1')?.sessionId, null);
  });

  it('tracks a Plane work item only once', () => {
    assert.ok(createPlaneIssue(db, { workItemId: 'wi-1', projectId: 'p-1', ref: 'LEO-1', title: 'Login' }));
    assert.equal(createPlaneIssue(db, { workItemId: 'wi-1', projectId: 'p-1', ref: 'LEO-1', title: 'Login' }), null);
  });
});
