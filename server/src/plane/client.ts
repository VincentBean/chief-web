/**
 * Minimal Plane API client (Plane B2).
 *
 * Same shape as `sentry/client.ts`: no SDK, one `fetch`, and every failure,
 * HTTP or network, turned into one typed error class, so a caller that
 * catches {@link PlaneApiError} has seen everything this module can produce.
 *
 * Two rules come from the leo `plan-stories` script this replaces:
 *
 * - **The key never leaves for another host.** Every keyed request is sent
 *   with `redirect: 'manual'`. `fetch` would otherwise follow Plane's
 *   redirects to S3 and forward the `X-API-Key` header with them.
 * - **Files are downloaded without the key**, from the signed URL Plane hands
 *   out, and capped at {@link MAX_DOWNLOAD_BYTES}.
 *
 * Every path is workspace-scoped (`{base}workspaces/{slug}/…`), which both
 * Plane's cloud and a self-hosted install serve.
 */

import type { Database } from '../db/index.js';
import { getPlaneBaseUrl, getPlaneToken, getPlaneWorkspaceSlug } from '../settings/index.js';

export type PlaneErrorCode =
  | 'plane_unauthorized'
  | 'plane_not_found'
  | 'plane_rate_limited'
  | 'plane_unreachable'
  | 'plane_error';

/** A failed Plane call. The only error type this module ever rejects with. */
export class PlaneApiError extends Error {
  constructor(
    readonly code: PlaneErrorCode,
    message: string,
    readonly status?: number,
    /** How long Plane asked us to wait, when it said so (429 only). */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'PlaneApiError';
  }
}

export interface PlaneProject {
  readonly id: string;
  readonly name: string;
  /** The prefix of every work item's ref, `LEO` in `LEO-198`. */
  readonly identifier: string;
}

/** `group` is Plane's own bucket: backlog, unstarted, started, completed or cancelled. */
export interface PlaneState {
  readonly id: string;
  readonly name: string;
  readonly group: string | null;
  readonly color: string | null;
}

export interface PlaneWorkItem {
  readonly id: string;
  readonly sequenceId: number;
  readonly name: string;
  readonly descriptionHtml: string;
  readonly stateId: string | null;
  readonly stateName: string | null;
  readonly stateGroup: string | null;
  readonly priority: string | null;
  readonly labels: readonly string[];
  readonly parentId: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly createdBy: string | null;
}

export interface PlaneComment {
  readonly id: string;
  readonly html: string;
  readonly actorId: string | null;
  readonly createdAt: string | null;
}

export interface PlaneLink {
  readonly title: string | null;
  readonly url: string;
}

export interface PlaneAttachment {
  readonly id: string;
  readonly name: string;
}

export interface PlaneMember {
  readonly id: string;
  readonly displayName: string;
}

/** A file to attach to a work item. */
export interface PlaneUpload {
  readonly name: string;
  readonly contentType: string;
  readonly data: Buffer;
}

/** A downloaded file. */
export interface PlaneDownload {
  readonly data: Buffer;
  readonly contentType: string;
}

/** How long a single Plane call may take before it counts as unreachable. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** How long one file download may take. */
export const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Files above this are skipped, as the leo script does. */
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
/**
 * The largest file attached: Plane's own default `FILE_SIZE_LIMIT`. A larger
 * one is refused by its storage after the create call already succeeded.
 */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
/** How long the upload of one file to Plane's storage may take. */
export const UPLOAD_TIMEOUT_MS = 60_000;
/** Items per page; Plane's own maximum. */
export const ITEMS_PER_PAGE = 100;
/** A hard stop against a cursor that keeps claiming there is a next page. */
export const MAX_PAGES = 50;

export class PlaneClient {
  constructor(
    private readonly token: string,
    /** Root of the API, e.g. `https://api.plane.so/api/v1/`. */
    private readonly baseUrl: string,
    private readonly workspaceSlug: string,
    private readonly timeoutMs: number = REQUEST_TIMEOUT_MS,
  ) {}

  async listProjects(): Promise<PlaneProject[]> {
    const projects: PlaneProject[] = [];
    for (const entry of await this.all('projects/')) {
      const record = asRecord(entry);
      const id = readString(record, 'id');
      if (record === null || id === null || record['archived_at']) continue;
      projects.push({
        id,
        name: readString(record, 'name') ?? id,
        identifier: readString(record, 'identifier') ?? '',
      });
    }
    return projects;
  }

  async getProject(projectId: string): Promise<PlaneProject> {
    const record = asRecord(await this.json('GET', `projects/${encode(projectId)}/`));
    const id = readString(record, 'id');
    if (id === null) throw new PlaneApiError('plane_error', 'Plane did not return a usable project.');
    return { id, name: readString(record, 'name') ?? id, identifier: readString(record, 'identifier') ?? '' };
  }

  async listStates(projectId: string): Promise<PlaneState[]> {
    const states: PlaneState[] = [];
    for (const entry of await this.all(`projects/${encode(projectId)}/states/`)) {
      const record = asRecord(entry);
      const id = readString(record, 'id');
      if (id === null) continue;
      states.push({
        id,
        name: readString(record, 'name') ?? id,
        group: readString(record, 'group'),
        color: readString(record, 'color'),
      });
    }
    return states;
  }

  /**
   * The project's live work items: archived, deleted and draft items are left
   * out, as the leo script does, since none of them is a story to pick up.
   */
  async listWorkItems(projectId: string): Promise<PlaneWorkItem[]> {
    const items: PlaneWorkItem[] = [];
    const entries = await this.all(`projects/${encode(projectId)}/work-items/`, {
      expand: 'state,labels',
    });
    for (const entry of entries) {
      const item = toWorkItem(entry);
      if (item !== null) items.push(item);
    }
    return items;
  }

  async listComments(projectId: string, itemId: string): Promise<PlaneComment[]> {
    const comments: PlaneComment[] = [];
    for (const entry of await this.all(`${itemPath(projectId, itemId)}comments/`)) {
      const record = asRecord(entry);
      const id = readString(record, 'id');
      if (id === null) continue;
      comments.push({
        id,
        html: readString(record, 'comment_html') ?? '',
        actorId: readString(record, 'actor') ?? readString(record, 'created_by'),
        createdAt: readString(record, 'created_at'),
      });
    }
    return comments.sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
  }

  async listLinks(projectId: string, itemId: string): Promise<PlaneLink[]> {
    const links: PlaneLink[] = [];
    for (const entry of await this.all(`${itemPath(projectId, itemId)}links/`)) {
      const record = asRecord(entry);
      const url = readString(record, 'url');
      if (url !== null) links.push({ title: readString(record, 'title'), url });
    }
    return links;
  }

  async listAttachments(projectId: string, itemId: string): Promise<PlaneAttachment[]> {
    const attachments: PlaneAttachment[] = [];
    for (const entry of await this.all(`${itemPath(projectId, itemId)}attachments/`)) {
      const record = asRecord(entry);
      const id = readString(record, 'id');
      if (record === null || id === null) continue;
      const name = readString(asRecord(record['attributes']), 'name') ?? readString(record, 'asset') ?? 'file';
      attachments.push({ id, name });
    }
    return attachments;
  }

  /** The workspace's members by id, to name comment authors and mentions. */
  async listMembers(): Promise<PlaneMember[]> {
    const members: PlaneMember[] = [];
    for (const entry of await this.all('members/')) {
      const record = asRecord(entry);
      // Some installs nest the person under `member`.
      const person = asRecord(record?.['member']) ?? record;
      const id = readString(person, 'id');
      if (id === null) continue;
      const displayName = readString(person, 'display_name') ?? readString(person, 'first_name') ?? '?';
      members.push({ id, displayName });
    }
    return members;
  }

  /** Moves a work item to another state. */
  async setState(projectId: string, itemId: string, stateId: string): Promise<void> {
    await this.request('PATCH', itemPath(projectId, itemId), JSON.stringify({ state: stateId }));
  }

  /** Posts a comment; `html` is Plane's own comment format. */
  async addComment(projectId: string, itemId: string, html: string): Promise<void> {
    await this.request('POST', `${itemPath(projectId, itemId)}comments/`, JSON.stringify({ comment_html: html }));
  }

  /**
   * Attaches a file to a work item and returns its asset id, which a comment
   * can also show inline (`<image-component src="…">`). Three calls, as
   * Plane's API takes a file: the attachment is created with its name, type
   * and size, which answers with a presigned upload; the bytes go straight to
   * Plane's storage *without* the key; and the attachment is marked uploaded,
   * which is what makes it appear on the work item.
   */
  async uploadAttachment(projectId: string, itemId: string, file: PlaneUpload): Promise<string> {
    if (file.data.byteLength === 0) throw new PlaneApiError('plane_error', `${file.name} is empty.`);
    if (file.data.byteLength > MAX_UPLOAD_BYTES) {
      throw new PlaneApiError('plane_error', `${file.name} is larger than 5 MB, Plane's upload limit.`);
    }
    const created = asRecord(
      await this.json(
        'POST',
        `${itemPath(projectId, itemId)}attachments/`,
        JSON.stringify({ name: file.name, type: file.contentType, size: file.data.byteLength }),
      ),
    );
    const assetId = readString(created, 'asset_id') ?? readString(asRecord(created?.['attachment']), 'id');
    const upload = asRecord(created?.['upload_data']);
    const target = readString(upload, 'url');
    const fields = asRecord(upload?.['fields']) ?? {};
    if (assetId === null || target === null) {
      throw new PlaneApiError('plane_error', 'Plane did not answer the attachment with somewhere to upload it.');
    }
    const url = new URL(target, this.baseUrl).toString();
    if (!isHttpUrl(url)) throw new PlaneApiError('plane_error', 'Plane gave an upload URL that is not http(s).');

    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === 'string') form.append(key, value);
    }
    form.append('file', new Blob([new Uint8Array(file.data)], { type: file.contentType }), file.name);
    let stored: Response;
    try {
      // No key: this is Plane's storage, not its API.
      stored = await fetch(url, {
        method: 'POST',
        body: form,
        headers: { 'user-agent': 'chief-web' },
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
    } catch (cause) {
      throw new PlaneApiError(
        'plane_unreachable',
        `Could not upload ${file.name} to Plane's storage: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (!stored.ok) {
      const detail = (await stored.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
      throw new PlaneApiError(
        'plane_error',
        `Plane's storage refused ${file.name} with HTTP ${String(stored.status)}${detail === '' ? '' : `: ${detail}`}`,
        stored.status,
      );
    }
    await this.request(
      'PATCH',
      `${itemPath(projectId, itemId)}attachments/${encode(assetId)}/`,
      JSON.stringify({ is_uploaded: true }),
    );
    return assetId;
  }

  /**
   * The signed download URL of an uploaded file, or null when Plane holds
   * none. An image in a description refers to its asset by id; an attachment
   * may only be reachable through the redirect of its own endpoint, which is
   * read here, never followed with the key.
   */
  async assetUrl(assetId: string, attachment?: { projectId: string; itemId: string }): Promise<string | null> {
    try {
      const record = asRecord(await this.json('GET', `assets/${encode(assetId)}/`));
      const url = readString(record, 'asset_url');
      if (url !== null && isHttpUrl(url)) return url;
    } catch (cause) {
      if (!(cause instanceof PlaneApiError) || cause.code !== 'plane_not_found' || attachment === undefined) {
        throw cause;
      }
    }
    if (attachment === undefined) return null;
    const response = await this.send(
      'GET',
      this.url(`${itemPath(attachment.projectId, attachment.itemId)}attachments/${encode(assetId)}/`),
    );
    const location = response.headers.get('location');
    if (isRedirect(response.status) && location !== null && isHttpUrl(location)) return location;
    if (!response.ok && !isRedirect(response.status)) throw await failureOf(response);
    return null;
  }

  private async all(path: string, params: Record<string, string> = {}): Promise<unknown[]> {
    const results: unknown[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = new URLSearchParams({ ...params, per_page: String(ITEMS_PER_PAGE) });
      if (cursor !== null) query.set('cursor', cursor);
      const body = await this.json('GET', `${path}?${query.toString()}`);
      if (Array.isArray(body)) return body;
      const record = asRecord(body);
      const pageResults = record?.['results'];
      if (record === null || !Array.isArray(pageResults)) {
        throw new PlaneApiError('plane_error', `Plane did not return a list for ${path}.`);
      }
      results.push(...(pageResults as unknown[]));
      cursor = readString(record, 'next_cursor');
      if (record['next_page_results'] !== true || cursor === null) break;
    }
    return results;
  }

  private async json(method: string, path: string, body?: string): Promise<unknown> {
    const response = await this.request(method, path, body);
    try {
      return await response.json();
    } catch {
      throw new PlaneApiError('plane_error', 'Plane returned a response that is not JSON.', response.status);
    }
  }

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}/workspaces/${encode(this.workspaceSlug)}/${path}`;
  }

  /** A keyed request that must answer 2xx; a redirect counts as a failure. */
  private async request(method: string, path: string, body?: string): Promise<Response> {
    const response = await this.send(method, this.url(path), body);
    if (!response.ok) throw await failureOf(response);
    return response;
  }

  private async send(method: string, target: string, body?: string): Promise<Response> {
    try {
      return await fetch(target, {
        method,
        headers: {
          'x-api-key': this.token,
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': 'chief-web',
        },
        ...(body === undefined ? {} : { body }),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      throw new PlaneApiError(
        'plane_unreachable',
        `Could not reach the Plane API: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }
}

/**
 * Downloads a file without the key. The URL is a signed one Plane handed
 * out, so redirects may be followed: there is nothing to leak.
 */
export async function downloadFile(url: string, timeoutMs: number = DOWNLOAD_TIMEOUT_MS): Promise<PlaneDownload> {
  if (!isHttpUrl(url)) throw new PlaneApiError('plane_error', 'The download URL is not an http(s) URL.');
  let response: Response;
  try {
    response = await fetch(url, { headers: { 'user-agent': 'chief-web' }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (cause) {
    throw new PlaneApiError(
      'plane_unreachable',
      `Could not download the file: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new PlaneApiError('plane_error', `The download answered HTTP ${String(response.status)}.`, response.status);
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
    await response.body?.cancel();
    throw new PlaneApiError('plane_error', 'larger than 50 MB, skipped');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  if (response.body !== null) {
    for await (const chunk of response.body) {
      size += (chunk as Uint8Array).byteLength;
      if (size > MAX_DOWNLOAD_BYTES) throw new PlaneApiError('plane_error', 'larger than 50 MB, skipped');
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
  }
  const contentType = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]?.trim() ?? '';
  return { data: Buffer.concat(chunks), contentType: contentType === '' ? 'application/octet-stream' : contentType };
}

/**
 * The client the sync and the settings helpers use, or null while the token
 * or the workspace is missing: "Plane is not set up" is the normal state of
 * an install that does not use it.
 */
export function createPlaneClient(db: Database): PlaneClient | null {
  const token = getPlaneToken(db);
  const workspace = getPlaneWorkspaceSlug(db);
  if (token === null || token === '' || workspace === null || workspace === '') return null;
  return new PlaneClient(token, getPlaneBaseUrl(db), workspace);
}

/** The browser URL of a work item, from the API root it was read through. */
export function workItemWebUrl(baseUrl: string, workspaceSlug: string, ref: string): string {
  let origin = 'https://app.plane.so';
  try {
    const api = new URL(baseUrl);
    // Plane's cloud serves its API and its app from different hosts; a
    // self-hosted install serves both from one.
    origin = api.hostname === 'api.plane.so' ? 'https://app.plane.so' : api.origin;
  } catch {
    // Keep the cloud default.
  }
  return `${origin}/${encodeURIComponent(workspaceSlug)}/browse/${encodeURIComponent(ref)}/`;
}

/** Turns a non-2xx answer into the typed error the caller sees. */
async function failureOf(response: Response): Promise<PlaneApiError> {
  const detail = await readDetail(response);
  const suffix = detail === null ? '.' : `: ${detail}`;
  switch (response.status) {
    case 401:
      return new PlaneApiError('plane_unauthorized', `Plane rejected the API key${suffix}`, 401);
    case 403:
      return new PlaneApiError('plane_unauthorized', `Plane refused the request${suffix}`, 403);
    case 404:
      return new PlaneApiError(
        'plane_not_found',
        `Plane found nothing there${detail === null ? ': the workspace, project or work item does not exist, or the key cannot see it.' : suffix}`,
        404,
      );
    case 429:
      return new PlaneApiError('plane_rate_limited', `Plane rate-limited the request${suffix}`, 429, retryAfterMs(response));
    default:
      if (isRedirect(response.status)) {
        return new PlaneApiError(
          'plane_error',
          `Plane answered with a redirect (HTTP ${String(response.status)}), which is not followed with the key.`,
          response.status,
        );
      }
      return new PlaneApiError('plane_error', `Plane returned HTTP ${String(response.status)}${detail === null ? '' : `: ${detail}`}`, response.status);
  }
}

/** `Retry-After` is seconds; `X-RateLimit-Reset` is an absolute unix timestamp. */
function retryAfterMs(response: Response): number | undefined {
  const retryAfter = Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.round(retryAfter * 1000);
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  if (!Number.isFinite(reset) || reset <= 0) return undefined;
  const remaining = reset * 1000 - Date.now();
  return remaining > 0 ? Math.round(remaining) : undefined;
}

async function readDetail(response: Response): Promise<string | null> {
  const text = await response.text().catch(() => '');
  if (text === '') return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return text.slice(0, 300);
  }
  const record = asRecord(body);
  if (record === null) return typeof body === 'string' && body !== '' ? body : null;
  return readString(record, 'detail') ?? readString(record, 'error') ?? readString(record, 'message');
}

function toWorkItem(entry: unknown): PlaneWorkItem | null {
  const record = asRecord(entry);
  const id = readString(record, 'id');
  const sequenceId = record?.['sequence_id'];
  if (record === null || id === null || typeof sequenceId !== 'number') return null;
  if (record['archived_at'] || record['deleted_at'] || record['is_draft'] === true) return null;

  // `state` is the expanded object, or just its id when expansion was ignored.
  const state = asRecord(record['state']);
  const stateId = state === null ? readString(record, 'state') : readString(state, 'id');
  const labels = Array.isArray(record['labels'])
    ? (record['labels'] as unknown[])
        .map((label) => readString(asRecord(label), 'name'))
        .filter((name): name is string => name !== null)
    : [];
  return {
    id,
    sequenceId,
    name: readString(record, 'name') ?? '(untitled)',
    descriptionHtml: readString(record, 'description_html') ?? '',
    stateId,
    stateName: readString(state, 'name'),
    stateGroup: readString(state, 'group') ?? readString(record, 'state_group'),
    priority: readString(record, 'priority'),
    labels,
    parentId: readString(record, 'parent'),
    createdAt: readString(record, 'created_at'),
    updatedAt: readString(record, 'updated_at'),
    createdBy: readString(record, 'created_by'),
  };
}

function itemPath(projectId: string, itemId: string): string {
  return `projects/${encode(projectId)}/work-items/${encode(itemId)}/`;
}

function encode(segment: string): string {
  return encodeURIComponent(segment);
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === 'string' && value !== '' ? value : null;
}
