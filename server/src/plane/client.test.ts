import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { closeDatabase, IN_MEMORY, openDatabase, setSetting } from '../db/index.js';

import {
  createPlaneClient,
  downloadFile,
  MAX_DOWNLOAD_BYTES,
  MAX_UPLOAD_BYTES,
  PlaneApiError,
  PlaneClient,
  workItemWebUrl,
} from './client.js';

const BASE_URL = 'https://plane.example.com/api/v1/';
const ROOT = 'https://plane.example.com/api/v1/workspaces/acme/';
const KEY = 'plane_api_test_key';

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | null;
  readonly redirect: RequestInit['redirect'];
}

interface Reply {
  readonly status?: number;
  readonly body?: unknown;
  readonly raw?: string | Uint8Array;
  readonly headers?: Record<string, string>;
  readonly throws?: Error;
}

let calls: Call[] = [];
/** Answers keyed by `<method> <url without query>`, each used in turn; the last one repeats. */
let replies: Map<string, Reply[]>;
const realFetch = globalThis.fetch;

function reply(method: string, url: string, ...answers: Reply[]): void {
  replies.set(`${method} ${url}`, answers);
}

function stubFetch(): void {
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    calls.push({
      url,
      method,
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: typeof init?.body === 'string' ? init.body : null,
      redirect: init?.redirect,
    });
    const key = `${method} ${url.split('?')[0] ?? url}`;
    const queue = replies.get(key);
    const answer = queue === undefined ? undefined : queue.length > 1 ? queue.shift() : queue[0];
    if (answer === undefined) return Promise.resolve(new Response('{"detail": "no stub"}', { status: 404 }));
    if (answer.throws !== undefined) return Promise.reject(answer.throws);
    const body = answer.raw ?? (answer.body === undefined ? null : JSON.stringify(answer.body));
    return Promise.resolve(
      new Response(body, { status: answer.status ?? 200, headers: answer.headers ?? {} }),
    );
  }) as typeof fetch;
}

describe('PlaneClient (Plane B2)', () => {
  let client: PlaneClient;

  beforeEach(() => {
    calls = [];
    replies = new Map();
    stubFetch();
    client = new PlaneClient(KEY, BASE_URL, 'acme');
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('sends the key, never follows a redirect with it, and follows the cursor', async () => {
    const items = `${ROOT}projects/p-1/work-items/`;
    reply(
      'GET',
      items,
      {
        body: {
          results: [
            { id: 'wi-1', sequence_id: 1, name: 'Login', state: { id: 's-1', name: 'Todo', group: 'unstarted' } },
            { id: 'wi-2', sequence_id: 2, name: 'Archived', archived_at: '2026-01-01' },
          ],
          next_page_results: true,
          next_cursor: '100:1:0',
        },
      },
      {
        body: {
          results: [
            { id: 'wi-3', sequence_id: 3, name: 'Draft', is_draft: true },
            { id: 'wi-4', sequence_id: 4, name: 'Signup', state: 's-2', labels: [{ name: 'auth' }] },
          ],
          next_page_results: false,
          next_cursor: '100:2:0',
        },
      },
    );

    const listed = await client.listWorkItems('p-1');

    assert.deepEqual(
      listed.map((item) => [item.id, item.stateId, item.stateGroup, item.labels]),
      [
        ['wi-1', 's-1', 'unstarted', []],
        ['wi-4', 's-2', null, ['auth']],
      ],
    );
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.headers['x-api-key'], KEY);
      assert.equal(call.redirect, 'manual');
    }
    const second = new URL(calls[1]?.url ?? '');
    assert.equal(second.searchParams.get('cursor'), '100:1:0');
    assert.equal(second.searchParams.get('per_page'), '100');
    assert.equal(second.searchParams.get('expand'), 'state,labels');
  });

  it('reads a plain list answer as the whole list', async () => {
    reply('GET', `${ROOT}projects/p-1/states/`, {
      body: [
        { id: 's-1', name: 'Todo', group: 'unstarted', color: '#aaa' },
        { name: 'no id' },
      ],
    });

    assert.deepEqual(await client.listStates('p-1'), [{ id: 's-1', name: 'Todo', group: 'unstarted', color: '#aaa' }]);
  });

  it('moves a work item and comments on it', async () => {
    const item = `${ROOT}projects/p-1/work-items/wi-1/`;
    reply('PATCH', item, { body: {} });
    reply('POST', `${item}comments/`, { status: 201, body: {} });

    await client.setState('p-1', 'wi-1', 's-review');
    await client.addComment('p-1', 'wi-1', '<p>Planning this.</p>');

    assert.deepEqual(
      calls.map((call) => [call.method, call.url, call.body]),
      [
        ['PATCH', item, '{"state":"s-review"}'],
        ['POST', `${item}comments/`, '{"comment_html":"<p>Planning this.</p>"}'],
      ],
    );
  });

  it('maps failures to typed errors', async () => {
    const states = `${ROOT}projects/p-1/states/`;
    const expect = async (answer: Reply, code: string, check?: (error: PlaneApiError) => void): Promise<void> => {
      reply('GET', states, answer);
      await assert.rejects(client.listStates('p-1'), (error: unknown) => {
        assert.ok(error instanceof PlaneApiError);
        assert.equal(error.code, code);
        check?.(error);
        return true;
      });
    };

    await expect({ status: 401, body: { detail: 'Invalid key' } }, 'plane_unauthorized', (error) =>
      assert.match(error.message, /Invalid key/),
    );
    await expect({ status: 404, raw: '' }, 'plane_not_found');
    await expect({ status: 429, raw: '', headers: { 'retry-after': '20' } }, 'plane_rate_limited', (error) =>
      assert.equal(error.retryAfterMs, 20_000),
    );
    await expect({ status: 302, raw: '', headers: { location: 'https://evil.example.com/' } }, 'plane_error');
    await expect({ status: 500, raw: 'boom' }, 'plane_error', (error) => assert.match(error.message, /boom/));
    await expect({ throws: new TypeError('fetch failed') }, 'plane_unreachable');
    await expect({ raw: 'not json' }, 'plane_error');
  });

  it('finds an asset URL, falling back to the redirect of an attachment', async () => {
    reply('GET', `${ROOT}assets/a-1/`, { body: { asset_url: 'https://s3.example.com/a-1?sig=x' } });
    assert.equal(await client.assetUrl('a-1'), 'https://s3.example.com/a-1?sig=x');

    reply('GET', `${ROOT}assets/att-1/`, { status: 404, raw: '' });
    reply('GET', `${ROOT}projects/p-1/work-items/wi-1/attachments/att-1/`, {
      status: 302,
      raw: '',
      headers: { location: 'https://s3.example.com/att-1?sig=y' },
    });
    assert.equal(
      await client.assetUrl('att-1', { projectId: 'p-1', itemId: 'wi-1' }),
      'https://s3.example.com/att-1?sig=y',
    );
    assert.ok(calls.every((call) => call.redirect === 'manual'), 'the redirect is read, not followed');
  });

  it('attaches a file in three calls, never sending the key to the storage (docs/testing.md)', async () => {
    const attachments = `${ROOT}projects/p-1/work-items/wi-1/attachments/`;
    reply('POST', attachments, {
      status: 200,
      body: {
        asset_id: 'asset-9',
        upload_data: { url: 'https://storage.example.com/uploads', fields: { key: 'k/1.png', policy: 'p' } },
      },
    });
    reply('POST', 'https://storage.example.com/uploads', { status: 204 });
    reply('PATCH', `${attachments}asset-9/`, { status: 200, body: {} });

    const assetId = await client.uploadAttachment('p-1', 'wi-1', {
      name: 'export.png',
      contentType: 'image/png',
      data: Buffer.from([137, 80, 78, 71]),
    });

    assert.equal(assetId, 'asset-9');
    assert.deepEqual(
      calls.map((call) => `${call.method} ${call.url}`),
      [`POST ${attachments}`, 'POST https://storage.example.com/uploads', `PATCH ${attachments}asset-9/`],
    );
    assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), { name: 'export.png', type: 'image/png', size: 4 });
    assert.equal(calls[0]?.headers['x-api-key'], KEY);
    assert.equal(calls[1]?.headers['x-api-key'], undefined, 'the key never goes to the storage');
    assert.deepEqual(JSON.parse(calls[2]?.body ?? '{}'), { is_uploaded: true });
  });

  it('refuses an attachment over Plane’s limit, and a storage that says no', async () => {
    await assert.rejects(
      client.uploadAttachment('p-1', 'wi-1', { name: 'big.png', contentType: 'image/png', data: Buffer.alloc(MAX_UPLOAD_BYTES + 1) }),
      /larger than 5 MB/,
    );
    assert.equal(calls.length, 0);

    const attachments = `${ROOT}projects/p-1/work-items/wi-1/attachments/`;
    reply('POST', attachments, { body: { asset_id: 'a', upload_data: { url: 'https://storage.example.com/u', fields: {} } } });
    reply('POST', 'https://storage.example.com/u', { status: 403, raw: 'AccessDenied' });
    await assert.rejects(
      client.uploadAttachment('p-1', 'wi-1', { name: 'a.png', contentType: 'image/png', data: Buffer.from([1]) }),
      /storage refused a\.png with HTTP 403: AccessDenied/,
    );
    assert.equal(calls.filter((call) => call.method === 'PATCH').length, 0, 'never marked uploaded');
  });

  it('downloads without the key, and refuses a file over the cap', async () => {
    reply('GET', 'https://s3.example.com/a-1', { raw: new Uint8Array([1, 2, 3]), headers: { 'content-type': 'image/png; x=1' } });
    const file = await downloadFile('https://s3.example.com/a-1?sig=x');
    assert.deepEqual([...file.data], [1, 2, 3]);
    assert.equal(file.contentType, 'image/png');
    assert.equal(calls.at(-1)?.headers['x-api-key'], undefined);

    reply('GET', 'https://s3.example.com/big', {
      raw: new Uint8Array(1),
      headers: { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) },
    });
    await assert.rejects(downloadFile('https://s3.example.com/big'), /50 MB/);
    await assert.rejects(downloadFile('file:///etc/passwd'), PlaneApiError);
  });
});

describe('createPlaneClient and workItemWebUrl', () => {
  it('needs both a token and a workspace', () => {
    const db = openDatabase(IN_MEMORY);
    try {
      assert.equal(createPlaneClient(db), null);
      setSetting(db, 'plane_token', KEY);
      assert.equal(createPlaneClient(db), null);
      setSetting(db, 'plane_workspace_slug', 'acme');
      assert.ok(createPlaneClient(db) instanceof PlaneClient);
    } finally {
      closeDatabase(db);
    }
  });

  it('links to the app, not the API', () => {
    assert.equal(workItemWebUrl('https://api.plane.so/api/v1/', 'acme', 'LEO-1'), 'https://app.plane.so/acme/browse/LEO-1/');
    assert.equal(
      workItemWebUrl('https://plane.example.com/api/v1/', 'acme', 'LEO-1'),
      'https://plane.example.com/acme/browse/LEO-1/',
    );
  });
});
