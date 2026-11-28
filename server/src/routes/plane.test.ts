import assert from 'node:assert/strict';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';

import express from 'express';

import { closeDatabase, type Database, IN_MEMORY, openDatabase, setSetting } from '../db/index.js';
import { type PlaneIssueView, PlaneSyncError } from '../plane/sync.js';

import { createPlaneRouter, type PlaneSyncActions } from './plane.js';

const realFetch = globalThis.fetch;

describe('plane api (Plane B1, B5)', () => {
  let db: Database;
  let server: http.Server;
  let baseUrl: string;
  /** What reached "Plane": the URL and the key it carried. */
  let planeCalls: { url: string; key: string | undefined }[];
  let actions: string[];

  const sync: PlaneSyncActions = {
    list: (): PlaneIssueView[] => [],
    pickUpAgain: (id: string): void => {
      actions.push(`again ${id}`);
      if (id === 'busy') throw new PlaneSyncError(409, 'plane_issue_has_session', 'still has a session');
    },
    retry: (id: string): void => {
      actions.push(`retry ${id}`);
    },
  };

  const post = (path: string, body: unknown): Promise<Response> =>
    realFetch(`${baseUrl}/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  before(async () => {
    db = openDatabase(IN_MEMORY);
    const app = express();
    app.use(express.json());
    app.use('/api', createPlaneRouter(db, sync));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      planeCalls.push({ url, key: headers['x-api-key'] });
      if (headers['x-api-key'] === 'bad') return Promise.resolve(new Response('{"detail":"Invalid key"}', { status: 401 }));
      return Promise.resolve(Response.json([{ id: 'p-1', name: 'Leo', identifier: 'LEO' }]));
    }) as typeof fetch;
  });

  after(() => {
    globalThis.fetch = realFetch;
    server.close();
    closeDatabase(db);
  });

  beforeEach(() => {
    planeCalls = [];
    actions = [];
    setSetting(db, 'plane_token', 'saved-key');
    setSetting(db, 'plane_workspace_slug', 'acme');
  });

  it('lists projects with the saved settings', async () => {
    const response = await post('/plane/projects', {});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { projects: [{ id: 'p-1', name: 'Leo', identifier: 'LEO' }] });
    assert.deepEqual(planeCalls.map((call) => call.key), ['saved-key']);
    assert.match(planeCalls[0]?.url ?? '', /^https:\/\/api\.plane\.so\/api\/v1\/workspaces\/acme\/projects\//);
  });

  it('never sends the saved token to another base URL', async () => {
    const refused = await post('/plane/test', { baseUrl: 'https://evil.example.com/api/v1/' });
    assert.equal(refused.status, 400);
    assert.equal(((await refused.json()) as { error: string }).error, 'plane_token_required');
    assert.equal(planeCalls.length, 0);

    const typed = await post('/plane/test', { baseUrl: 'https://plane.example.com/api/v1', token: 'typed-key' });
    assert.equal(typed.status, 200);
    assert.deepEqual(await typed.json(), { ok: true, projects: 1 });
    assert.deepEqual(planeCalls.map((call) => call.key), ['typed-key']);
    assert.match(planeCalls[0]?.url ?? '', /^https:\/\/plane\.example\.com\/api\/v1\/workspaces\/acme\//);
  });

  it('says why Plane refused', async () => {
    const response = await post('/plane/test', { token: 'bad' });
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: string }).error, 'plane_unauthorized');
  });

  it('needs a project for the states', async () => {
    const response = await post('/plane/states', {});
    assert.equal(response.status, 400);
    assert.equal(planeCalls.length, 0);
  });

  it('runs the page actions and passes their refusals on', async () => {
    assert.equal((await post('/plane/issues/one/retry', {})).status, 204);
    assert.equal((await post('/plane/issues/one/pick-up-again', {})).status, 204);
    const refused = await post('/plane/issues/busy/pick-up-again', {});
    assert.equal(refused.status, 409);
    assert.deepEqual(actions, ['retry one', 'again one', 'again busy']);

    const list = await realFetch(`${baseUrl}/api/plane/issues`);
    assert.equal(((await list.json()) as { configured: boolean }).configured, true);
  });
});
