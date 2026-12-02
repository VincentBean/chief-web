import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import express from 'express';

import {
  closeDatabase,
  createRepository,
  createSession,
  type Database,
  IN_MEMORY,
  openDatabase,
  saveTestReport,
  type Session,
} from '../db/index.js';
import { sessionRepoDir } from '../orchestrator/index.js';
import { testRunDirFor } from '../prd/index.js';
import { createTestReportsRouter } from './test-reports.js';

describe('test report api (docs/testing.md)', () => {
  let dir: string;
  let db: Database;
  let server: http.Server;
  let base: string;
  let tested: Session;
  let untested: Session;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-test-reports-'));
    const config = { workspacesDir: path.join(dir, 'workspaces') };
    db = openDatabase(IN_MEMORY);
    const repository = createRepository(db, { name: 'demo', sshUrl: 'git@github.com:acme/demo.git', githubSlug: 'acme/demo' });
    tested = createSession(db, { name: 'tested', repositoryId: repository.id, baseBranch: 'main', prTargetBranch: 'main' });
    untested = createSession(db, { name: 'untested', repositoryId: repository.id, baseBranch: 'main', prTargetBranch: 'main' });

    const reportDir = path.join(sessionRepoDir(config, tested.id), testRunDirFor(tested.name));
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(path.join(reportDir, 'home.png'), Buffer.from([137, 80, 78, 71]));
    fs.writeFileSync(path.join(reportDir, 'unlisted.png'), Buffer.from([137, 80, 78, 71]));
    // A file outside the report directory that a crafted name would reach.
    fs.writeFileSync(path.join(sessionRepoDir(config, tested.id), 'secret.png'), 'secret');
    saveTestReport(db, {
      sessionId: tested.id,
      storyId: 'TEST-001',
      attempt: 1,
      report: {
        outcome: 'passed',
        summary: 'It works.',
        environment: null,
        checks: [],
        fixes: [],
        screenshots: [
          { file: 'home.png', caption: 'Home' },
          { file: 'missing.png', caption: null },
        ],
      },
    });

    const app = express();
    app.use('/api', createTestReportsRouter(config, db));
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api`;
  });

  after(() => {
    server.close();
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns the report, null for a session never tested, and 404 for no session', async () => {
    const report = (await (await fetch(`${base}/sessions/${tested.id}/test-report`)).json()) as {
      report: { outcome: string; report: { summary: string } };
    };
    assert.equal(report.report.outcome, 'passed');
    assert.equal(report.report.report.summary, 'It works.');
    assert.deepEqual(await (await fetch(`${base}/sessions/${untested.id}/test-report`)).json(), { report: null });
    assert.equal((await fetch(`${base}/sessions/nope/test-report`)).status, 404);
  });

  it('serves a screenshot the report names, as an image', async () => {
    const response = await fetch(`${base}/sessions/${tested.id}/test-report/screenshots/home.png`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [137, 80, 78, 71]);
  });

  it('serves nothing the report does not name, and nothing outside its directory', async () => {
    for (const file of ['unlisted.png', 'missing.png', '..%2Fsecret.png', '..%2F..%2Fsecret.png', 'report.json']) {
      const response = await fetch(`${base}/sessions/${tested.id}/test-report/screenshots/${file}`);
      assert.equal(response.status, 404, file);
    }
    assert.equal((await fetch(`${base}/sessions/${untested.id}/test-report/screenshots/home.png`)).status, 404);
  });
});
