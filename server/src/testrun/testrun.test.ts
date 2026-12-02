import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createRepository, createSession, getTestReport, openDatabase, setSetting, type Database, type Story } from '../db/index.js';
import type { ExecSpec } from '../docker/index.js';
import { sessionRepoDir, type TestEnvStart } from '../orchestrator/index.js';
import { isTestStory, parsePrd, testRunDirFor } from '../prd/index.js';

import { testStoryPrompt } from './prompt.js';
import { isScreenshotName, normalizeTestReport, readTestReport } from './report.js';
import { type TestEnvironmentControl, TestRunService, testBrowserServer } from './service.js';

describe('test report normalisation (docs/testing.md)', () => {
  it('keeps a well-formed report, screenshots the report names first', () => {
    const report = normalizeTestReport(
      {
        outcome: 'passed',
        summary: 'Tried the export.',
        environment: 'docker compose up -d; http://localhost:8080',
        checks: [{ name: 'Export', result: 'passed', details: 'Downloaded.', screenshots: ['export.png'] }],
        fixes: [],
        screenshots: [{ file: 'list.png', caption: 'The list' }],
      },
      ['export.png', 'list.png', 'zz-extra.png'],
    );
    assert.ok(report !== null);
    assert.equal(report.outcome, 'passed');
    assert.deepEqual(report.screenshots, [
      { file: 'list.png', caption: 'The list' },
      { file: 'export.png', caption: 'Export' },
      { file: 'zz-extra.png', caption: null },
    ]);
  });

  it('never names a screenshot that is not a plain file on disk', () => {
    const report = normalizeTestReport(
      {
        outcome: 'passed',
        checks: [{ name: 'X', result: 'passed', screenshots: ['../../etc/passwd.png', '/abs.png', 'gone.png'] }],
        screenshots: ['../escape.png', 'sub/dir.png', 'ok.png', 'ok.png'],
      },
      ['ok.png'],
    );
    assert.deepEqual(report?.screenshots, [{ file: 'ok.png', caption: null }]);
    assert.deepEqual(report?.checks[0]?.screenshots, []);
    assert.equal(isScreenshotName('../x.png'), false);
    assert.equal(isScreenshotName('.hidden.png'), false);
    assert.equal(isScreenshotName('report.json'), false);
    assert.equal(isScreenshotName('Export-Button_2.PNG'), true);
  });

  it('turns a pass with a failed check into a failure, and reads aliases', () => {
    const lying = normalizeTestReport({ outcome: 'passed', checks: [{ name: 'A', result: 'fail' }] }, []);
    assert.equal(lying?.outcome, 'failed');
    assert.equal(lying?.checks[0]?.result, 'failed');
    assert.equal(normalizeTestReport({ outcome: 'Not possible' }, [])?.outcome, 'not_possible');
    assert.equal(normalizeTestReport({ outcome: 'success', checks: [{ name: 'A', result: 'ok' }] }, [])?.outcome, 'passed');
  });

  it('derives a missing outcome from the checks, and fills a missing summary', () => {
    assert.equal(normalizeTestReport({ checks: [{ name: 'A', result: 'failed' }] }, [])?.outcome, 'failed');
    assert.equal(normalizeTestReport({ checks: [{ name: 'A', result: 'passed' }] }, [])?.outcome, 'passed');
    const empty = normalizeTestReport({}, []);
    assert.equal(empty?.outcome, 'not_possible');
    assert.equal(empty?.summary, 'The test agent wrote no summary.');
  });

  it('refuses what is not an object, and clips what is too long', () => {
    assert.equal(normalizeTestReport([], []), null);
    assert.equal(normalizeTestReport('passed', []), null);
    const long = normalizeTestReport({ summary: 'x'.repeat(5000), checks: [{ name: 'A' }] }, []);
    assert.equal(long?.summary.length, 2000);
    assert.equal(long?.checks[0]?.result, 'skipped');
  });

  it('reads report.json and the screenshots next to it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-report-'));
    try {
      assert.equal(readTestReport(dir), null);
      fs.writeFileSync(path.join(dir, 'report.json'), '{ not json');
      assert.equal(readTestReport(dir), null);
      fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ outcome: 'passed', summary: 'ok', checks: [{ name: 'A', result: 'passed' }] }));
      fs.writeFileSync(path.join(dir, 'home.png'), 'png');
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'no');
      assert.deepEqual(readTestReport(dir)?.screenshots, [{ file: 'home.png', caption: null }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the test story prompt (docs/testing.md)', () => {
  const base = { storyId: 'TEST-001', reportDir: '/workspace/repo/.chief/prds/demo/test', workingDir: '/workspace/repo' };

  it('tells the agent about its daemon, its browser and where the report goes', () => {
    const prompt = testStoryPrompt({ ...base, docker: { available: true, host: 'tcp://127.0.0.1:2375' }, browser: true });
    assert.match(prompt, /DOCKER_HOST=tcp:\/\/127\.0\.0\.1:2375/);
    assert.match(prompt, /browser_take_screenshot/);
    assert.match(prompt, /\/workspace\/repo\/\.chief\/prds\/demo\/test\/report\.json/);
    assert.match(prompt, /fix: TEST-001 - /);
    assert.match(prompt, /not_possible/);
  });

  it('says why there is no Docker, and falls back to curl without a browser', () => {
    const prompt = testStoryPrompt({ ...base, docker: { available: false, reason: 'it is switched off' }, browser: false });
    assert.match(prompt, /no Docker daemon for this test: it is switched off/);
    assert.doesNotMatch(prompt, /DOCKER_HOST=/);
    assert.match(prompt, /No browser tools were given/);
  });

  it('launches a headless browser that saves into the report directory', () => {
    const server = testBrowserServer('/workspace/repo/.chief/prds/demo/test') as { command: string; args: string[] };
    assert.equal(server.command, 'playwright-mcp');
    assert.ok(server.args.includes('--headless'));
    assert.equal(server.args[server.args.indexOf('--output-dir') + 1], '/workspace/repo/.chief/prds/demo/test');
    assert.equal(server.args[server.args.indexOf('--executable-path') + 1], '/usr/bin/chromium');
  });
});

describe('the PRD parser and the test story', () => {
  it('parses a TEST-001 heading as a story', () => {
    const parsed = parsePrd(`# PRD: Demo

## Overview
Demo.

## User Stories

### US-001: Build it
**Status:** todo
**Priority:** 1
**Description:** As a user, I want it.

**Acceptance Criteria:**
- [ ] It works

### TEST-001: Test the change in the running app
**Status:** todo
**Priority:** 2
**Description:** As the reviewer, I want it tried.

**Acceptance Criteria:**
- [ ] Every scenario has a screenshot, and the test report is written
`);
    assert.deepEqual(
      parsed.stories.map((story) => story.id),
      ['US-001', 'TEST-001'],
    );
    assert.equal(isTestStory('TEST-001'), true);
    assert.equal(isTestStory('US-001'), false);
  });
});

/** Records what the service asks of the environment. */
class FakeEnvironments implements TestEnvironmentControl {
  calls: string[] = [];
  answer: TestEnvStart = { ok: true, dockerHost: 'tcp://127.0.0.1:2375', version: '29.9.3' };
  start(): Promise<TestEnvStart> {
    this.calls.push('start');
    return Promise.resolve(this.answer);
  }
  stop(): Promise<void> {
    this.calls.push('stop');
    return Promise.resolve();
  }
  discard(): Promise<void> {
    this.calls.push('discard');
    return Promise.resolve();
  }
}

describe('TestRunService (docs/testing.md)', () => {
  let dir: string;
  let db: Database;
  let environments: FakeEnvironments;
  let execs: ExecSpec[];
  let service: TestRunService;
  const config = () => ({ workspacesDir: path.join(dir, 'workspaces') });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-testrun-'));
    db = openDatabase(':memory:');
    environments = new FakeEnvironments();
    execs = [];
    service = new TestRunService(
      config(),
      db,
      {
        runExec: (_container, spec) => {
          execs.push(spec);
          return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
        },
      },
      environments,
    );
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function fixture() {
    const repository = createRepository(db, { name: 'demo', sshUrl: 'git@github.com:acme/demo.git', githubSlug: 'acme/demo' });
    const session = createSession(db, { name: 'demo-session', repositoryId: repository.id, baseBranch: 'main', prTargetBranch: 'main' });
    const story = { id: 1, sessionId: session.id, storyId: 'TEST-001', title: 'Test', priority: 2, status: 'in-progress', commitSha: null, mergeSha: null, createdAt: '', updatedAt: '' } satisfies Story;
    return { session, story };
  }

  it('empties the report directory, starts Docker and hands the agent DOCKER_HOST and a browser', async () => {
    const { session, story } = fixture();
    const lines: string[] = [];
    const prepared = await service.prepare({ session, story, containerId: 'c1', workingDir: '/workspace/repo', write: (text) => lines.push(text) });
    assert.deepEqual(environments.calls, ['start']);
    assert.deepEqual(prepared.env, ['DOCKER_HOST=tcp://127.0.0.1:2375']);
    assert.ok('playwright' in prepared.mcpServers);
    assert.equal(prepared.dockerStarted, true);
    assert.match(execs[0]?.cmd.join(' ') ?? '', /rm -rf "\$1" && mkdir -p "\$1".*\/workspace\/repo\/\.chief\/prds\/demo-session\/test$/);
    assert.equal(execs[0]?.user, '1000');
    assert.match(prepared.prompt(true), /DOCKER_HOST=tcp/);
    assert.match(lines.join(''), /Docker 29\.9\.3/);
  });

  it('runs without Docker when the setting is off, or the daemon does not start', async () => {
    const { session, story } = fixture();
    setSetting(db, 'test_in_running_app', '0');
    const off = await service.prepare({ session, story, containerId: 'c1', workingDir: '/workspace/repo', write: () => undefined });
    assert.deepEqual(environments.calls, []);
    assert.deepEqual(off.env, []);
    assert.match(off.prompt(true), /switched off/);

    setSetting(db, 'test_in_running_app', '1');
    environments.answer = { ok: false, reason: 'privileged mode is disabled' };
    const failed = await service.prepare({ session, story, containerId: 'c1', workingDir: '/workspace/repo', write: () => undefined });
    assert.equal(failed.dockerStarted, false);
    assert.match(failed.prompt(true), /could not be started \(privileged mode is disabled\)/);
  });

  it('stops Docker, and stores the report the agent left', async () => {
    const { session, story } = fixture();
    const prepared = await service.prepare({ session, story, containerId: 'c1', workingDir: '/workspace/repo', write: () => undefined });
    const reportDir = path.join(sessionRepoDir(config(), session.id), testRunDirFor(session.name));

    assert.equal(prepared.attempt, 1);
    assert.equal(await service.finish({ session, story, prepared, write: () => undefined }), null);
    assert.deepEqual(environments.calls, ['start', 'stop']);
    assert.equal(getTestReport(db, session.id), null);

    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(path.join(reportDir, 'report.json'), JSON.stringify({ outcome: 'failed', summary: 'Broken.', checks: [{ name: 'A', result: 'failed' }] }));
    fs.writeFileSync(path.join(reportDir, 'a.png'), 'png');
    const again = await service.prepare({ session, story, containerId: 'c1', workingDir: '/workspace/repo', write: () => undefined });
    const stored = await service.finish({ session, story, prepared: again, write: () => undefined });
    assert.equal(stored?.outcome, 'failed');
    assert.equal(stored?.attempt, 2);
    assert.deepEqual(getTestReport(db, session.id)?.report.screenshots, [{ file: 'a.png', caption: null }]);
  });

  it('counts runs on from the stored report, after a restart and after a discard', async () => {
    const { session, story } = fixture();
    const first = await service.prepare({ session, story, containerId: 'c1', workingDir: '/workspace/repo', write: () => undefined });
    const reportDir = path.join(sessionRepoDir(config(), session.id), testRunDirFor(session.name));
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(path.join(reportDir, 'report.json'), JSON.stringify({ outcome: 'failed', summary: 'Broken.' }));
    await service.finish({ session, story, prepared: first, write: () => undefined });

    const restarted = new TestRunService(config(), db, { runExec: () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) }, environments);
    assert.equal((await restarted.prepare({ session, story, containerId: 'c1', workingDir: '/w', write: () => undefined })).attempt, 2);

    await service.discard(session.id);
    assert.deepEqual(environments.calls.at(-1), 'discard');
    assert.equal((await service.prepare({ session, story, containerId: 'c1', workingDir: '/w', write: () => undefined })).attempt, 2, 'the stored report still counts');
  });
});
