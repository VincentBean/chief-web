/**
 * The Plane routes (Plane B1, B5).
 *
 * - `POST /plane/projects`, `POST /plane/states` and `POST /plane/test` fill
 *   the settings page's dropdowns and its "Test connection" button. They are
 *   POSTs so a token typed but not saved yet travels in a body, never in a
 *   URL that ends up in a log. Fields left out fall back to the saved ones,
 *   with one rule: the saved token only ever goes to the saved base URL.
 * - `GET /plane/issues` lists every tracked story; `POST /plane/issues/:id/pick-up-again`
 *   and `POST /plane/issues/:id/retry` are the Plane page's two actions.
 */

import { type Response, Router } from 'express';

import type { Database } from '../db/index.js';
import { PlaneApiError, PlaneClient, type PlaneProject, type PlaneState } from '../plane/client.js';
import { type PlaneIssueView, PlaneSyncError, type PlaneSyncService } from '../plane/sync.js';
import { getPlaneBaseUrl, getPlaneToken, getPlaneWorkspaceSlug, isValidPlaneBaseUrl } from '../settings/index.js';

export interface PlaneIssueList {
  readonly issues: PlaneIssueView[];
  /** Whether a token and workspace are saved; without them nothing is polled. */
  readonly configured: boolean;
  readonly generatedAt: string;
}

export interface PlaneTestResult {
  readonly ok: true;
  readonly projects: number;
}

interface Invalid {
  readonly error: string;
  readonly message: string;
}

/** The slice of {@link PlaneSyncService} the routes use. */
export type PlaneSyncActions = Pick<PlaneSyncService, 'list' | 'pickUpAgain' | 'retry'>;

export function createPlaneRouter(db: Database, sync: PlaneSyncActions): Router {
  const router = Router();

  router.post('/plane/projects', (req, res) => {
    const client = clientFor(db, req.body);
    if ('error' in client) {
      res.status(400).json(client);
      return;
    }
    client
      .listProjects()
      .then((projects: PlaneProject[]) => res.status(200).json({ projects }))
      .catch((cause: unknown) => sendPlaneError(res, cause));
  });

  router.post('/plane/states', (req, res) => {
    const projectId = stringField(req.body, 'projectId');
    if (projectId === null) {
      res.status(400).json({ error: 'invalid_plane_project', message: 'Pick a Plane project first.' });
      return;
    }
    const client = clientFor(db, req.body);
    if ('error' in client) {
      res.status(400).json(client);
      return;
    }
    client
      .listStates(projectId)
      .then((states: PlaneState[]) => res.status(200).json({ states }))
      .catch((cause: unknown) => sendPlaneError(res, cause));
  });

  router.post('/plane/test', (req, res) => {
    const client = clientFor(db, req.body);
    if ('error' in client) {
      res.status(400).json(client);
      return;
    }
    client
      .listProjects()
      .then((projects) => {
        const result: PlaneTestResult = { ok: true, projects: projects.length };
        res.status(200).json(result);
      })
      .catch((cause: unknown) => sendPlaneError(res, cause));
  });

  router.get('/plane/issues', (_req, res) => {
    const token = getPlaneToken(db);
    const workspace = getPlaneWorkspaceSlug(db);
    const list: PlaneIssueList = {
      issues: sync.list(),
      configured: token !== null && token !== '' && workspace !== null && workspace !== '',
      generatedAt: new Date().toISOString(),
    };
    res.status(200).json(list);
  });

  router.post('/plane/issues/:id/pick-up-again', (req, res) => {
    act(res, () => sync.pickUpAgain(req.params.id));
  });

  router.post('/plane/issues/:id/retry', (req, res) => {
    act(res, () => sync.retry(req.params.id));
  });

  return router;
}

function act(res: Response, run: () => void): void {
  try {
    run();
    res.status(204).end();
  } catch (cause) {
    if (cause instanceof PlaneSyncError) {
      res.status(cause.status).json({ error: cause.code, message: cause.message });
      return;
    }
    throw cause;
  }
}

/** A client from what the form holds, falling back to what is saved. */
function clientFor(db: Database, body: unknown): PlaneClient | Invalid {
  const typedToken = stringField(body, 'token');
  const typedBase = stringField(body, 'baseUrl');
  const savedBase = getPlaneBaseUrl(db);
  let baseUrl = savedBase;
  if (typedBase !== null) {
    if (!isValidPlaneBaseUrl(typedBase)) {
      return {
        error: 'invalid_plane_base_url',
        message: 'The base URL must be an absolute http(s) URL, such as https://api.plane.so/api/v1/.',
      };
    }
    baseUrl = typedBase.endsWith('/') ? typedBase : `${typedBase}/`;
  }
  let token = typedToken;
  if (token === null) {
    // The saved token goes nowhere it was not saved for.
    if (baseUrl !== savedBase) {
      return {
        error: 'plane_token_required',
        message: 'Type the API token again: the saved one is only sent to the saved base URL.',
      };
    }
    token = getPlaneToken(db);
  }
  if (token === null || token === '') {
    return { error: 'plane_token_required', message: 'Enter a Plane API token first.' };
  }
  const workspace = stringField(body, 'workspaceSlug') ?? getPlaneWorkspaceSlug(db);
  if (workspace === null || workspace === '') {
    return { error: 'invalid_plane_workspace', message: 'Enter the Plane workspace slug first.' };
  }
  return new PlaneClient(token, baseUrl, workspace);
}

function stringField(body: unknown, key: string): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function sendPlaneError(res: Response, cause: unknown): void {
  if (cause instanceof PlaneApiError) {
    // Plane's own status says nothing about ours: our request was fine and
    // Plane said no, so it is a bad gateway either way, with the reason.
    const status = cause.code === 'plane_unauthorized' ? 400 : cause.code === 'plane_not_found' ? 404 : 502;
    res.status(status).json({ error: cause.code, message: cause.message });
    return;
  }
  res.status(502).json({ error: 'plane_error', message: cause instanceof Error ? cause.message : String(cause) });
}
