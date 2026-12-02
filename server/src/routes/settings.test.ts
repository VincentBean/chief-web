import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';

import express from 'express';

import { createApp } from '../app.js';
import { createAuthService } from '../auth/index.js';
import { loadConfig } from '../config.js';
import {
  closeDatabase,
  createClaudeAccount,
  type Database,
  deleteSetting,
  getSetting,
  IN_MEMORY,
  openDatabase,
  setSetting,
} from '../db/index.js';
import { createSettingsRouter } from './settings.js';
import {
  DEFAULT_PLANNING_QUESTIONS,
  getConflictFixEnabled,
  getMaxConcurrentSessions,
  getPrConflictIntervalMs,
  getPrSyncIntervalMs,
  getTestInRunningApp,
  getVoiceSettings,
} from '../settings/index.js';

const PASSWORD = 'correct horse battery staple';
const TOKEN = 'ghp_exampleTokenValue1234';

/** The Plane block of a fresh install (Plane B1). */
const PLANE_DEFAULTS = {
  token: { configured: false, last4: null },
  baseUrl: 'https://api.plane.so/api/v1/',
  workspaceSlug: null,
  projectId: null,
  pickupStateId: null,
  inProgressStateId: null,
  reviewStateId: null,
  repositoryId: null,
  pollIntervalMinutes: 5,
  picksPerTick: 1,
  enabled: false,
};

/** What the stub GitHub API answers with on the next `GET /user`. */
let githubReply: { status: number; body: unknown } = { status: 200, body: { login: 'octocat' } };
let githubAuthHeader: string | undefined;

describe('settings api', () => {
  let baseUrl: string;
  let cookie: string;
  let db: Database;
  let server: http.Server;
  let github: http.Server;

  before(async () => {
    github = http.createServer((req, res) => {
      githubAuthHeader = req.headers.authorization;
      res.writeHead(githubReply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(githubReply.body));
    });
    github.listen(0, '127.0.0.1');
    await new Promise((resolve) => github.once('listening', resolve));
    const githubPort = (github.address() as AddressInfo).port;

    const config = loadConfig({
      CHIEF_WEB_PASSWORD: PASSWORD,
      GITHUB_API_URL: `http://127.0.0.1:${githubPort}`,
    });
    db = openDatabase(IN_MEMORY);
    const app = createApp(config, createAuthService(config, db), db);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => github.close(resolve));
    closeDatabase(db);
  });

  beforeEach(() => {
    deleteSetting(db, 'github_token');
    deleteSetting(db, 'max_concurrent_sessions');
    deleteSetting(db, 'pr_sync_interval_minutes');
    deleteSetting(db, 'pr_conflict_interval_minutes');
    deleteSetting(db, 'conflict_fix_enabled');
    deleteSetting(db, 'git_author_name');
    deleteSetting(db, 'git_author_email');
    deleteSetting(db, 'review_model');
    deleteSetting(db, 'advisor_model');
    deleteSetting(db, 'default_effort');
    deleteSetting(db, 'code_review_default');
    deleteSetting(db, 'sentry_token');
    deleteSetting(db, 'sentry_poll_interval_minutes');
    deleteSetting(db, 'sentry_model');
    deleteSetting(db, 'sentry_plans_per_tick');
    deleteSetting(db, 'sentry_base_url');
    deleteSetting(db, 'planning_questions');
    githubReply = { status: 200, body: { login: 'octocat' } };
    githubAuthHeader = undefined;
  });

  const get = async (): Promise<Response> =>
    fetch(`${baseUrl}/api/settings`, { headers: { cookie } });

  const put = async (body: unknown): Promise<Response> =>
    fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const validate = async (body: unknown = {}): Promise<Response> =>
    fetch(`${baseUrl}/api/settings/github/validate`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('sets, refuses and clears the default Claude account over PATCH (multiple accounts US-007)', async () => {
    const patch = async (body: unknown): Promise<Response> =>
      fetch(`${baseUrl}/api/settings`, {
        method: 'PATCH',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const account = createClaudeAccount(db);
    try {
      assert.equal(((await (await get()).json()) as Record<string, unknown>)['defaultClaudeAccountId'], null);

      const set = await patch({ defaultClaudeAccountId: account.id });
      assert.equal(set.status, 200);
      assert.equal(((await set.json()) as Record<string, unknown>)['defaultClaudeAccountId'], account.id);
      assert.equal(getSetting(db, 'default_claude_account_id'), account.id);

      const unknown = await patch({ defaultClaudeAccountId: 'ffffffffffffffff' });
      assert.equal(unknown.status, 400);
      assert.equal(((await unknown.json()) as Record<string, unknown>)['error'], 'claude_account_not_found');
      const wrongType = await patch({ defaultClaudeAccountId: 7 });
      assert.equal(wrongType.status, 400);
      assert.equal(getSetting(db, 'default_claude_account_id'), account.id);

      const cleared = await patch({ defaultClaudeAccountId: null });
      assert.equal(cleared.status, 200);
      assert.equal(((await cleared.json()) as Record<string, unknown>)['defaultClaudeAccountId'], null);
      assert.equal(getSetting(db, 'default_claude_account_id'), null);
    } finally {
      db.exec('DELETE FROM claude_accounts');
      deleteSetting(db, 'default_claude_account_id');
    }
  });

  it('sets, refuses and clears the PR automation and Sentry accounts (multiple accounts US-013)', async () => {
    const patch = async (body: unknown): Promise<Response> =>
      fetch(`${baseUrl}/api/settings`, {
        method: 'PATCH',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const account = createClaudeAccount(db);
    const fields = [
      ['prAutomationClaudeAccountId', 'pr_automation_claude_account_id'],
      ['sentryClaudeAccountId', 'sentry_claude_account_id'],
    ] as const;
    try {
      for (const [field, key] of fields) {
        const set = await patch({ [field]: account.id });
        assert.equal(set.status, 200);
        assert.equal(((await set.json()) as Record<string, unknown>)[field], account.id);
        assert.equal(getSetting(db, key), account.id);

        const unknown = await patch({ [field]: 'ffffffffffffffff', maxConcurrentSessions: 9 });
        assert.equal(unknown.status, 400);
        assert.equal(((await unknown.json()) as Record<string, unknown>)['error'], 'claude_account_not_found');
        assert.equal(getSetting(db, 'max_concurrent_sessions'), null);
        const wrongType = await patch({ [field]: 7 });
        assert.equal(wrongType.status, 400);
        assert.equal(getSetting(db, key), account.id);

        const cleared = await patch({ [field]: null });
        assert.equal(cleared.status, 200);
        assert.equal(((await cleared.json()) as Record<string, unknown>)[field], null);
        assert.equal(getSetting(db, key), null);
      }
    } finally {
      db.exec('DELETE FROM claude_accounts');
      for (const [, key] of fields) deleteSetting(db, key);
    }
  });

  it('reports the default commit identity when none is stored', async () => {
    const response = await get();
    const body = (await response.json()) as Record<string, unknown>;

    assert.equal(body['gitAuthorName'], 'chief-web');
    assert.equal(body['gitAuthorEmail'], 'chief-web@localhost');
  });

  it('saves a custom commit identity and restores the default with null', async () => {
    const saved = (await (
      await put({ gitAuthorName: '  Release Bot  ', gitAuthorEmail: 'bot@example.com' })
    ).json()) as Record<string, unknown>;
    assert.equal(saved['gitAuthorName'], 'Release Bot');
    assert.equal(saved['gitAuthorEmail'], 'bot@example.com');

    // A PUT without the fields leaves them alone …
    const untouched = (await (await put({ maxConcurrentSessions: 5 })).json()) as Record<
      string,
      unknown
    >;
    assert.equal(untouched['gitAuthorName'], 'Release Bot');

    // … and an explicit null puts the built-in defaults back.
    const cleared = (await (
      await put({ gitAuthorName: null, gitAuthorEmail: null })
    ).json()) as Record<string, unknown>;
    assert.equal(cleared['gitAuthorName'], 'chief-web');
    assert.equal(cleared['gitAuthorEmail'], 'chief-web@localhost');
  });

  it('rejects a commit identity git would refuse', async () => {
    const badName = await put({ gitAuthorName: 'Bot <bot@example.com>' });
    assert.equal(badName.status, 400);
    assert.equal(((await badName.json()) as Record<string, unknown>)['error'], 'invalid_git_author_name');

    const emptyName = await put({ gitAuthorName: '   ' });
    assert.equal(emptyName.status, 400);

    const badEmail = await put({ gitAuthorEmail: 'not-an-address' });
    assert.equal(badEmail.status, 400);
    assert.equal(
      ((await badEmail.json()) as Record<string, unknown>)['error'],
      'invalid_git_author_email',
    );

    // Nothing was stored by the rejected requests.
    const current = (await (await get()).json()) as Record<string, unknown>;
    assert.equal(current['gitAuthorName'], 'chief-web');
  });

  it('returns the default planning questions when none are stored (US-002)', async () => {
    const body = (await (await get()).json()) as Record<string, unknown>;
    assert.deepEqual(body['planningQuestions'], [...DEFAULT_PLANNING_QUESTIONS]);
  });

  it('saves planning questions, trimming them and dropping blank entries (US-002)', async () => {
    const response = await put({ planningQuestions: ['  Ready to build?  ', '', '   ', 'Any risks?'] });
    assert.equal(response.status, 200);
    const saved = (await response.json()) as Record<string, unknown>;
    assert.deepEqual(saved['planningQuestions'], ['Ready to build?', 'Any risks?']);

    // The round-trip: a fresh GET returns what was stored, and a PUT without
    // the field leaves it alone.
    await put({ maxConcurrentSessions: 5 });
    const read = (await (await get()).json()) as Record<string, unknown>;
    assert.deepEqual(read['planningQuestions'], ['Ready to build?', 'Any risks?']);
  });

  it('keeps an empty list empty and restores the defaults with null (US-002)', async () => {
    const emptied = (await (await put({ planningQuestions: [] })).json()) as Record<string, unknown>;
    assert.deepEqual(emptied['planningQuestions'], []);
    const read = (await (await get()).json()) as Record<string, unknown>;
    assert.deepEqual(read['planningQuestions'], []);

    // A list of only blank entries is an empty list too, not the defaults.
    const blank = (await (await put({ planningQuestions: [' '] })).json()) as Record<string, unknown>;
    assert.deepEqual(blank['planningQuestions'], []);

    const restored = (await (await put({ planningQuestions: null })).json()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(restored['planningQuestions'], [...DEFAULT_PLANNING_QUESTIONS]);
  });

  it('rejects planning questions the terminal cannot take (US-002)', async () => {
    await put({ planningQuestions: ['Kept?'] });

    const rejected: unknown[] = [
      ['Line one\nline two'],
      ['Carriage\rreturn'],
      ['Trailing newline\n'],
      ['Tab\tinside'],
      ['Escape \u001b[2J'],
      Array.from({ length: 11 }, (_, i) => `Question ${i + 1}`),
      ['x'.repeat(501)],
      ['Fine', 42],
      'Any open questions?',
      { 0: 'Any open questions?' },
      true,
    ];
    for (const planningQuestions of rejected) {
      const response = await put({ planningQuestions });
      assert.equal(response.status, 400, JSON.stringify(planningQuestions));
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body['error'], 'invalid_planning_questions');
    }

    // Nothing rejected was stored.
    const read = (await (await get()).json()) as Record<string, unknown>;
    assert.deepEqual(read['planningQuestions'], ['Kept?']);

    // The limits themselves are allowed: ten entries of 500 characters.
    const atLimit = Array.from({ length: 10 }, (_, i) => String(i).repeat(500));
    const accepted = await put({ planningQuestions: atLimit });
    assert.equal(accepted.status, 200);
    const saved = (await accepted.json()) as Record<string, unknown>;
    assert.deepEqual(saved['planningQuestions'], atLimit);

    // Blank entries do not count towards the ten.
    const padded = await put({ planningQuestions: [...atLimit, '', '  '] });
    assert.equal(padded.status, 200);
  });

  it('requires authentication', async () => {
    const response = await fetch(`${baseUrl}/api/settings`);

    assert.equal(response.status, 401);
  });

  it('reports no token and the default concurrency on a fresh install', async () => {
    const response = await get();

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      githubToken: { configured: false, last4: null },
      maxConcurrentSessions: 3,
      agentTimeoutMinutes: 30,
      prSyncIntervalMinutes: 15,
      prConflictIntervalMinutes: 30,
      conflictFixEnabled: true,
      testInRunningApp: true,
      sentryToken: { configured: false, last4: null },
      sentryPollIntervalMinutes: 15,
      sentryModel: 'haiku',
      sentryPlansPerTick: 2,
      sentryBaseUrl: 'https://sentry.io/api/0/',
      planningModel: null,
      buildModel: null,
      reviewModel: null,
      advisorModel: null,
      defaultEffort: null,
      codeReviewDefault: false,
      planningQuestions: [...DEFAULT_PLANNING_QUESTIONS],
      gitAuthorName: 'chief-web',
      gitAuthorEmail: 'chief-web@localhost',
      ...voiceDefaults(db),
      defaultClaudeAccountId: null,
      prAutomationClaudeAccountId: null,
      sentryClaudeAccountId: null,
      plane: PLANE_DEFAULTS,
    });
  });

  it('stores the token and returns only its last four characters', async () => {
    const saved = await put({ githubToken: TOKEN });

    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), {
      githubToken: { configured: true, last4: '1234' },
      maxConcurrentSessions: 3,
      agentTimeoutMinutes: 30,
      prSyncIntervalMinutes: 15,
      prConflictIntervalMinutes: 30,
      conflictFixEnabled: true,
      testInRunningApp: true,
      sentryToken: { configured: false, last4: null },
      sentryPollIntervalMinutes: 15,
      sentryModel: 'haiku',
      sentryPlansPerTick: 2,
      sentryBaseUrl: 'https://sentry.io/api/0/',
      planningModel: null,
      buildModel: null,
      reviewModel: null,
      advisorModel: null,
      defaultEffort: null,
      codeReviewDefault: false,
      planningQuestions: [...DEFAULT_PLANNING_QUESTIONS],
      gitAuthorName: 'chief-web',
      gitAuthorEmail: 'chief-web@localhost',
      ...voiceDefaults(db),
      defaultClaudeAccountId: null,
      prAutomationClaudeAccountId: null,
      sentryClaudeAccountId: null,
      plane: PLANE_DEFAULTS,
    });
  });

  it('never returns the token in full from any response', async () => {
    await put({ githubToken: TOKEN, maxConcurrentSessions: 5 });

    for (const response of [await get(), await put({ maxConcurrentSessions: 6 }), await validate()]) {
      const raw = await response.text();
      assert.ok(!raw.includes(TOKEN), `token leaked in: ${raw}`);
    }
  });

  it('trims the saved token', async () => {
    await put({ githubToken: `  ${TOKEN}  ` });
    await validate();

    assert.equal(githubAuthHeader, `Bearer ${TOKEN}`);
  });

  it('leaves the stored token alone when the field is omitted', async () => {
    await put({ githubToken: TOKEN });

    const response = await put({ maxConcurrentSessions: 7 });

    assert.deepEqual(await response.json(), {
      githubToken: { configured: true, last4: '1234' },
      maxConcurrentSessions: 7,
      agentTimeoutMinutes: 30,
      prSyncIntervalMinutes: 15,
      prConflictIntervalMinutes: 30,
      conflictFixEnabled: true,
      testInRunningApp: true,
      sentryToken: { configured: false, last4: null },
      sentryPollIntervalMinutes: 15,
      sentryModel: 'haiku',
      sentryPlansPerTick: 2,
      sentryBaseUrl: 'https://sentry.io/api/0/',
      planningModel: null,
      buildModel: null,
      reviewModel: null,
      advisorModel: null,
      defaultEffort: null,
      codeReviewDefault: false,
      planningQuestions: [...DEFAULT_PLANNING_QUESTIONS],
      gitAuthorName: 'chief-web',
      gitAuthorEmail: 'chief-web@localhost',
      ...voiceDefaults(db),
      defaultClaudeAccountId: null,
      prAutomationClaudeAccountId: null,
      sentryClaudeAccountId: null,
      plane: PLANE_DEFAULTS,
    });
  });

  it('removes the stored token when null is sent', async () => {
    await put({ githubToken: TOKEN });

    const response = await put({ githubToken: null });

    assert.deepEqual((await response.json()) as { githubToken: unknown }, {
      githubToken: { configured: false, last4: null },
      maxConcurrentSessions: 3,
      agentTimeoutMinutes: 30,
      prSyncIntervalMinutes: 15,
      prConflictIntervalMinutes: 30,
      conflictFixEnabled: true,
      testInRunningApp: true,
      sentryToken: { configured: false, last4: null },
      sentryPollIntervalMinutes: 15,
      sentryModel: 'haiku',
      sentryPlansPerTick: 2,
      sentryBaseUrl: 'https://sentry.io/api/0/',
      planningModel: null,
      buildModel: null,
      reviewModel: null,
      advisorModel: null,
      defaultEffort: null,
      codeReviewDefault: false,
      planningQuestions: [...DEFAULT_PLANNING_QUESTIONS],
      gitAuthorName: 'chief-web',
      gitAuthorEmail: 'chief-web@localhost',
      ...voiceDefaults(db),
      defaultClaudeAccountId: null,
      prAutomationClaudeAccountId: null,
      sentryClaudeAccountId: null,
      plane: PLANE_DEFAULTS,
    });
  });

  it('rejects an empty token rather than silently clearing it', async () => {
    await put({ githubToken: TOKEN });

    const response = await put({ githubToken: '   ' });

    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: string }).error, 'invalid_github_token');
    assert.equal(
      ((await (await get()).json()) as { githubToken: { configured: boolean } }).githubToken
        .configured,
      true,
    );
  });

  it('persists max concurrent sessions and rejects out-of-range values', async () => {
    assert.equal((await put({ maxConcurrentSessions: 8 })).status, 200);
    assert.equal(
      ((await (await get()).json()) as { maxConcurrentSessions: number }).maxConcurrentSessions,
      8,
    );

    for (const value of [0, -1, 51, 2.5, '4', null]) {
      const response = await put({ maxConcurrentSessions: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(
        ((await response.json()) as { error: string }).error,
        'invalid_max_concurrent_sessions',
      );
    }
  });

  it('persists the planning and build models and rejects unknown ones', async () => {
    assert.equal((await put({ planningModel: 'opus', buildModel: 'sonnet' })).status, 200);
    const saved = (await (await get()).json()) as {
      planningModel: string | null;
      buildModel: string | null;
    };
    assert.equal(saved.planningModel, 'opus');
    assert.equal(saved.buildModel, 'sonnet');

    // `--model` accepts anything and only warns on a name it does not know, so
    // an unchecked value would run a whole build on the wrong model rather
    // than failing here.
    for (const value of ['claude-opus-5', 'Opus', 'gpt-5', '', 3, true]) {
      const response = await put({ buildModel: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(((await response.json()) as { error: string }).error, 'invalid_build_model');
    }

    // The models survive an unrelated update, and null hands the choice back.
    await put({ maxConcurrentSessions: 2 });
    assert.equal(
      ((await (await get()).json()) as { planningModel: string | null }).planningModel,
      'opus',
    );

    assert.equal((await put({ planningModel: null })).status, 200);
    const cleared = (await (await get()).json()) as {
      planningModel: string | null;
      buildModel: string | null;
    };
    assert.equal(cleared.planningModel, null);
    // Clearing one must not disturb the other.
    assert.equal(cleared.buildModel, 'sonnet');
  });

  it('persists the review model and rejects unknown ones (US-001)', async () => {
    assert.equal((await put({ reviewModel: 'haiku' })).status, 200);
    assert.equal(
      ((await (await get()).json()) as { reviewModel: string | null }).reviewModel,
      'haiku',
    );

    for (const value of ['claude-opus-5', 'Haiku', 'gpt-5', '', 3, true]) {
      const response = await put({ reviewModel: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(((await response.json()) as { error: string }).error, 'invalid_review_model');
    }

    // Setting the build model leaves the review model alone, and null hands
    // the choice back to the CLI without disturbing the other two.
    await put({ planningModel: 'opus', buildModel: 'sonnet' });
    assert.equal(
      ((await (await get()).json()) as { reviewModel: string | null }).reviewModel,
      'haiku',
    );

    assert.equal((await put({ reviewModel: null })).status, 200);
    const cleared = (await (await get()).json()) as {
      planningModel: string | null;
      buildModel: string | null;
      reviewModel: string | null;
    };
    assert.equal(cleared.reviewModel, null);
    assert.equal(cleared.planningModel, 'opus');
    assert.equal(cleared.buildModel, 'sonnet');
  });

  it('persists the advisor model and rejects models the CLI refuses (US-003)', async () => {
    // Absent until the operator picks one: no advisor is the status quo.
    assert.equal(
      ((await (await get()).json()) as { advisorModel: string | null }).advisorModel,
      null,
    );

    assert.equal((await put({ advisorModel: 'opus' })).status, 200);
    assert.equal(
      ((await (await get()).json()) as { advisorModel: string | null }).advisorModel,
      'opus',
    );

    // "haiku" is a real --model, so it would pass the wider allowlist — but the
    // CLI refuses it as an advisor at launch, which kills the iteration.
    for (const value of ['haiku', 'claude-opus-5', 'Opus', 'gpt-5', '', 3, true]) {
      const response = await put({ advisorModel: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(((await response.json()) as { error: string }).error, 'invalid_advisor_model');
    }

    // A rejected write leaves the stored value alone, and so does an update
    // that simply omits the field.
    await put({ buildModel: 'sonnet' });
    const kept = (await (await get()).json()) as {
      advisorModel: string | null;
      buildModel: string | null;
    };
    assert.equal(kept.advisorModel, 'opus');
    assert.equal(kept.buildModel, 'sonnet');

    // null means no advisor at all, and clearing it disturbs nothing else.
    assert.equal((await put({ advisorModel: null })).status, 200);
    const cleared = (await (await get()).json()) as {
      advisorModel: string | null;
      buildModel: string | null;
    };
    assert.equal(cleared.advisorModel, null);
    assert.equal(cleared.buildModel, 'sonnet');
  });

  it('saves every advisor the CLI runs with, whatever the build model is (US-006)', async () => {
    // The CLI refuses exactly one advisor — haiku — and refuses it whatever it
    // is advising. An advisor less capable than the build model is not a
    // refusal: it warns on stderr and runs the iteration, so a save that
    // rejected it would reject a configuration that works.
    for (const buildModel of ['fable', 'opus', 'sonnet', 'haiku', null]) {
      for (const advisorModel of ['opus', 'sonnet', 'fable', null]) {
        const response = await put({ buildModel, advisorModel });
        assert.equal(
          response.status,
          200,
          `build model ${String(buildModel)} with advisor ${String(advisorModel)}`,
        );
        const saved = (await (await get()).json()) as {
          advisorModel: string | null;
          buildModel: string | null;
        };
        assert.equal(saved.buildModel, buildModel);
        assert.equal(saved.advisorModel, advisorModel);
      }
    }

    // A rejected advisor is rejected on its own account, not on the pair's, and
    // it takes the rest of the save down with it rather than half-applying.
    await put({ buildModel: 'sonnet', advisorModel: 'opus' });
    const refused = await put({ buildModel: 'fable', advisorModel: 'haiku' });

    assert.equal(refused.status, 400);
    assert.equal(((await refused.json()) as { error: string }).error, 'invalid_advisor_model');
    const kept = (await (await get()).json()) as {
      advisorModel: string | null;
      buildModel: string | null;
    };
    assert.equal(kept.buildModel, 'sonnet');
    assert.equal(kept.advisorModel, 'opus');
  });

  it('persists the default thinking effort and rejects unknown levels', async () => {
    type Body = { defaultEffort: string | null; buildModel: string | null };
    const read = async (): Promise<Body> => (await (await get()).json()) as Body;

    // Absent until the operator picks one: no --effort flag is the status quo.
    assert.equal((await read()).defaultEffort, null);

    assert.equal((await put({ defaultEffort: 'high' })).status, 200);
    assert.equal((await read()).defaultEffort, 'high');
    assert.equal(getSetting(db, 'default_effort'), 'high');

    for (const value of ['ultra', 'High', '', 3, true, ['low']]) {
      const response = await put({ defaultEffort: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      const body = (await response.json()) as { error: string; message: string };
      assert.equal(body.error, 'invalid_default_effort');
      assert.match(body.message, /low, medium, high, xhigh, max/);
    }

    // A rejected write stores nothing, even alongside a valid field.
    const buildModelBefore = (await read()).buildModel;
    assert.equal((await put({ buildModel: 'haiku', defaultEffort: 'ultra' })).status, 400);
    assert.equal(getSetting(db, 'default_effort'), 'high');
    assert.equal((await read()).buildModel, buildModelBefore);

    // An update that omits the field leaves the stored level alone.
    assert.equal((await put({ buildModel: 'sonnet' })).status, 200);
    assert.equal((await read()).defaultEffort, 'high');

    // null removes the row, and clearing it disturbs nothing else.
    assert.equal((await put({ defaultEffort: null })).status, 200);
    assert.equal(getSetting(db, 'default_effort'), null);
    const cleared = await read();
    assert.equal(cleared.defaultEffort, null);
    assert.equal(cleared.buildModel, 'sonnet');
  });

  it('persists the agent timeout and rejects out-of-range values (US-019)', async () => {
    assert.equal((await put({ agentTimeoutMinutes: 45 })).status, 200);
    assert.equal(
      ((await (await get()).json()) as { agentTimeoutMinutes: number }).agentTimeoutMinutes,
      45,
    );

    for (const value of [0, -5, 721, 1.5, '30', null]) {
      const response = await put({ agentTimeoutMinutes: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(
        ((await response.json()) as { error: string }).error,
        'invalid_agent_timeout_minutes',
      );
    }

    // The saved value survives an unrelated update.
    await put({ maxConcurrentSessions: 2 });
    assert.equal(
      ((await (await get()).json()) as { agentTimeoutMinutes: number }).agentTimeoutMinutes,
      45,
    );
  });

  it('persists the pull request sync interval and rejects out-of-range values (US-004)', async () => {
    // The default is the 15 minutes the sync has always polled at.
    assert.equal(
      ((await (await get()).json()) as { prSyncIntervalMinutes: number }).prSyncIntervalMinutes,
      15,
    );

    assert.equal((await put({ prSyncIntervalMinutes: 5 })).status, 200);
    assert.equal(
      ((await (await get()).json()) as { prSyncIntervalMinutes: number }).prSyncIntervalMinutes,
      5,
    );
    assert.equal(getPrSyncIntervalMs(db, loadConfig({})), 5 * 60_000);

    // Anything under a minute is refused, with something the operator can act on.
    const tooShort = await put({ prSyncIntervalMinutes: 0 });
    assert.equal(tooShort.status, 400);
    const body = (await tooShort.json()) as { error: string; message: string };
    assert.equal(body.error, 'invalid_pr_sync_interval_minutes');
    assert.match(body.message, /whole number of minutes between 1 and 1440/);

    for (const value of [-5, 1441, 1.5, '5', null]) {
      const response = await put({ prSyncIntervalMinutes: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(
        ((await response.json()) as { error: string }).error,
        'invalid_pr_sync_interval_minutes',
      );
    }

    // Nothing the rejected requests carried was stored, and an unrelated
    // update leaves the saved interval alone.
    await put({ maxConcurrentSessions: 2 });
    assert.equal(
      ((await (await get()).json()) as { prSyncIntervalMinutes: number }).prSyncIntervalMinutes,
      5,
    );
  });

  it('persists the merge conflict scan interval and rejects out-of-range values (US-004)', async () => {
    // Half an hour by default: often enough to catch a conflict the morning
    // after, cheap enough to leave running on a shared rate limit.
    assert.equal(
      ((await (await get()).json()) as { prConflictIntervalMinutes: number })
        .prConflictIntervalMinutes,
      30,
    );

    assert.equal((await put({ prConflictIntervalMinutes: 10 })).status, 200);
    assert.equal(
      ((await (await get()).json()) as { prConflictIntervalMinutes: number })
        .prConflictIntervalMinutes,
      10,
    );
    assert.equal(getPrConflictIntervalMs(db, loadConfig({})), 10 * 60_000);

    const tooShort = await put({ prConflictIntervalMinutes: 0 });
    assert.equal(tooShort.status, 400);
    const body = (await tooShort.json()) as { error: string; message: string };
    assert.equal(body.error, 'invalid_pr_conflict_interval_minutes');
    assert.match(body.message, /whole number of minutes between 1 and 1440/);

    for (const value of [-5, 1441, 1.5, '10', null]) {
      const response = await put({ prConflictIntervalMinutes: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(
        ((await response.json()) as { error: string }).error,
        'invalid_pr_conflict_interval_minutes',
      );
    }

    // Nothing a rejected request carried was stored.
    await put({ maxConcurrentSessions: 2 });
    assert.equal(
      ((await (await get()).json()) as { prConflictIntervalMinutes: number })
        .prConflictIntervalMinutes,
      10,
    );
  });

  it('turns the merge conflict fixer off and back on (US-004)', async () => {
    // Enabled until the operator says otherwise.
    assert.equal(
      ((await (await get()).json()) as { conflictFixEnabled: boolean }).conflictFixEnabled,
      true,
    );

    assert.equal(
      ((await put({ conflictFixEnabled: false })).status),
      200,
    );
    assert.equal(
      ((await (await get()).json()) as { conflictFixEnabled: boolean }).conflictFixEnabled,
      false,
    );
    assert.equal(getConflictFixEnabled(db), false);

    // An unrelated save leaves the switch where the operator left it.
    await put({ maxConcurrentSessions: 2 });
    assert.equal(getConflictFixEnabled(db), false);

    assert.equal((await put({ conflictFixEnabled: true })).status, 200);
    assert.equal(getConflictFixEnabled(db), true);

    for (const value of ['false', 0, null]) {
      const response = await put({ conflictFixEnabled: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(
        ((await response.json()) as { error: string }).error,
        'invalid_conflict_fix_enabled',
      );
    }
    assert.equal(getConflictFixEnabled(db), true);
  });

  it('turns testing in a running app off and back on (docs/testing.md)', async () => {
    // On until the operator says otherwise.
    assert.equal(((await (await get()).json()) as { testInRunningApp: boolean }).testInRunningApp, true);
    assert.equal(getTestInRunningApp(db), true);

    assert.equal((await put({ testInRunningApp: false })).status, 200);
    assert.equal(((await (await get()).json()) as { testInRunningApp: boolean }).testInRunningApp, false);
    assert.equal(getTestInRunningApp(db), false);

    // An unrelated save leaves the switch where the operator left it.
    await put({ maxConcurrentSessions: 2 });
    assert.equal(getTestInRunningApp(db), false);

    assert.equal((await put({ testInRunningApp: true })).status, 200);
    assert.equal(getTestInRunningApp(db), true);

    for (const value of ['false', 0, null]) {
      const response = await put({ testInRunningApp: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(((await response.json()) as { error: string }).error, 'invalid_test_in_running_app');
    }
    assert.equal(getTestInRunningApp(db), true);
  });

  it('validates the stored token and returns the login', async () => {
    await put({ githubToken: TOKEN });

    const response = await validate();

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { login: 'octocat' });
    assert.equal(githubAuthHeader, `Bearer ${TOKEN}`);
  });

  it('validates a token supplied in the body before it is saved', async () => {
    const response = await validate({ token: 'ghp_unsavedToken' });

    assert.equal(response.status, 200);
    assert.equal(githubAuthHeader, 'Bearer ghp_unsavedToken');
    assert.equal(
      ((await (await get()).json()) as { githubToken: { configured: boolean } }).githubToken
        .configured,
      false,
    );
  });

  it('explains that there is nothing to validate when no token is set', async () => {
    const response = await validate();

    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: string }).error, 'github_token_missing');
  });

  it('surfaces a rejected token as 400, not 401', async () => {
    githubReply = { status: 401, body: { message: 'Bad credentials' } };

    const response = await validate({ token: 'ghp_bad' });

    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string; message: string };
    assert.equal(body.error, 'github_unauthorized');
    assert.match(body.message, /Bad credentials/);
  });

  it('surfaces a forbidden token with GitHub’s explanation', async () => {
    githubReply = { status: 403, body: { message: 'Resource not accessible' } };

    const response = await validate({ token: 'ghp_scopeless' });

    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string; message: string };
    assert.equal(body.error, 'github_forbidden');
    assert.match(body.message, /Resource not accessible/);
  });

  it('reports an unexpected GitHub status', async () => {
    githubReply = { status: 500, body: { message: 'boom' } };

    const response = await validate({ token: 'ghp_whatever' });

    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: string }).error, 'github_error');
  });

  it('resolves the concurrency cap the build queue enforces (US-018)', async () => {
    const config = loadConfig({ MAX_CONCURRENT_SESSIONS: '4' });

    // The environment is only the default; the saved row wins.
    assert.equal(getMaxConcurrentSessions(db, config), 4);
    await put({ maxConcurrentSessions: 2 });
    assert.equal(getMaxConcurrentSessions(db, config), 2);

    // A value written straight into the database cannot wedge the queue with a
    // cap no build could ever fit under.
    setSetting(db, 'max_concurrent_sessions', '0');
    assert.equal(getMaxConcurrentSessions(db, config), 1);
    setSetting(db, 'max_concurrent_sessions', '9999');
    assert.equal(getMaxConcurrentSessions(db, config), 50);
  });

  it('drains the build queue the moment the cap is raised (US-001)', async () => {
    // Raising the cap frees slots nothing else would notice until the
    // scheduler's next tick — a minute of an idle pool with work waiting in it.
    const pumps: number[] = [];
    const bare = express();
    bare.use(express.json());
    bare.use(
      createSettingsRouter(db, loadConfig({ CHIEF_WEB_PASSWORD: PASSWORD }), {
        pump: () => pumps.push(1),
      }),
    );
    const local = bare.listen(0, '127.0.0.1');
    await new Promise((resolve) => local.once('listening', resolve));
    const url = `http://127.0.0.1:${(local.address() as AddressInfo).port}/settings`;
    const save = (body: unknown): Promise<Response> =>
      fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    assert.equal((await save({ maxConcurrentSessions: 6 })).status, 200);
    assert.equal(pumps.length, 1);

    // Only the cap matters: saving anything else leaves the queue alone.
    assert.equal((await save({ agentTimeoutMinutes: 30 })).status, 200);
    assert.equal(pumps.length, 1);

    // And a rejected save never fires it.
    assert.equal((await save({ maxConcurrentSessions: 0 })).status, 400);
    assert.equal(pumps.length, 1);

    await new Promise((resolve) => local.close(resolve));
  });

  it('masks, keeps and removes the Sentry token the same way as the GitHub one (US-002)', async () => {
    const saved = (await (await put({ sentryToken: '  sntryu_exampleToken5678  ' })).json()) as
      Record<string, { configured: boolean; last4: string }>;
    assert.deepEqual(saved['sentryToken'], { configured: true, last4: '5678' });

    // Omitted keeps it; the whole token never comes back out.
    const untouched = await put({ maxConcurrentSessions: 5 });
    const raw = await untouched.text();
    assert.ok(!raw.includes('sntryu_exampleToken5678'), `token leaked in: ${raw}`);
    assert.match(raw, /"last4":"5678"/);

    const cleared = (await (await put({ sentryToken: null })).json()) as Record<string, unknown>;
    assert.deepEqual(cleared['sentryToken'], { configured: false, last4: null });

    for (const value of ['', '   ', 3, true]) {
      const response = await put({ sentryToken: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(((await response.json()) as { error: string }).error, 'invalid_sentry_token');
    }
  });

  it('validates the Sentry poll interval, model and base URL (US-002)', async () => {
    const saved = (await (
      await put({
        sentryPollIntervalMinutes: 5,
        sentryModel: 'sonnet',
        sentryBaseUrl: '  https://sentry.internal.example/api/0/  ',
      })
    ).json()) as Record<string, unknown>;
    assert.equal(saved['sentryPollIntervalMinutes'], 5);
    assert.equal(saved['sentryModel'], 'sonnet');
    assert.equal(saved['sentryBaseUrl'], 'https://sentry.internal.example/api/0/');

    const tooShort = await put({ sentryPollIntervalMinutes: 0 });
    assert.equal(tooShort.status, 400);
    const body = (await tooShort.json()) as { error: string; message: string };
    assert.equal(body.error, 'invalid_sentry_poll_interval_minutes');
    assert.match(body.message, /whole number of minutes between 1 and 1440/);

    for (const value of [-5, 1441, 1.5, '10', null]) {
      const response = await put({ sentryPollIntervalMinutes: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
    }

    // Plans per poll: the default until saved, then the saved value (US-010).
    const beforePlans = (await (await get()).json()) as Record<string, unknown>;
    assert.equal(beforePlans['sentryPlansPerTick'], 2);

    const withPlans = (await (await put({ sentryPlansPerTick: 5 })).json()) as Record<
      string,
      unknown
    >;
    assert.equal(withPlans['sentryPlansPerTick'], 5);

    for (const value of [0, -1, 11, 2.5, '5', null]) {
      const response = await put({ sentryPlansPerTick: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(
        ((await response.json()) as { error: string }).error,
        'invalid_sentry_plans_per_tick',
      );
    }

    // A row hand-edited outside the range is clamped rather than served back.
    setSetting(db, 'sentry_plans_per_tick', '99');
    const clamped = (await (await get()).json()) as Record<string, unknown>;
    assert.equal(clamped['sentryPlansPerTick'], 10);
    await put({ sentryPlansPerTick: 5 });

    // There is no "let the CLI choose" for the planning pass, so null is a 400 too.
    for (const value of ['gpt-5', 'Haiku', '', null, 3]) {
      const response = await put({ sentryModel: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(((await response.json()) as { error: string }).error, 'invalid_sentry_model');
    }

    for (const value of ['ftp://sentry.local/api/0/', 'sentry.io/api/0/', 7]) {
      const response = await put({ sentryBaseUrl: value });
      assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(value)}`);
      assert.equal(((await response.json()) as { error: string }).error, 'invalid_sentry_base_url');
    }

    // Blank and null both mean "back to the hosted API".
    for (const value of [null, '  ']) {
      const cleared = (await (await put({ sentryBaseUrl: value })).json()) as Record<string, unknown>;
      assert.equal(cleared['sentryBaseUrl'], 'https://sentry.io/api/0/');
      await put({ sentryBaseUrl: 'https://sentry.internal.example/api/0/' });
    }

    // Nothing a rejected request carried was stored.
    const current = (await (await get()).json()) as Record<string, unknown>;
    assert.equal(current['sentryPollIntervalMinutes'], 5);
    assert.equal(current['sentryModel'], 'sonnet');
    assert.equal(current['sentryPlansPerTick'], 5);
  });
});

/** What a settings answer carries for voice while nothing voice is stored. */
function voiceDefaults(db: Database): Record<string, unknown> {
  return {
    openrouterApiKey: { configured: false, last4: null },
    elevenlabsApiKey: { configured: false, last4: null },
    voice: getVoiceSettings(db),
    voiceScribeCreditsPerMin: null,
  };
}
