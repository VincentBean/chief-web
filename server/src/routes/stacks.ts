import { type Response, Router } from 'express';

import { MERGE_METHODS, type MergeMethod } from '../lib/github.js';
import { StackMergeError, type StackMergeService } from '../stack/merge.js';

/**
 * Stacks of sessions built one after another, and merging them in order
 * (docs/sessions.md#merging-a-stack), for the Pull requests page.
 *
 * Listing reads the database only. Merging runs in the background: the POST
 * answers at once with the job, and `GET /stack-merges/:id` follows it.
 */
export function createStacksRouter(merges: StackMergeService): Router {
  const router = Router();

  router.get('/stacks', (req, res) => {
    const repositoryId = req.query['repositoryId'];
    if (repositoryId !== undefined && typeof repositoryId !== 'string') {
      res.status(400).json({ error: 'invalid_repository_id', message: 'repositoryId must be a string.' });
      return;
    }
    res.status(200).json({ stacks: merges.stacks(repositoryId) });
  });

  router.post('/stacks/:rootSessionId/merge', (req, res) => {
    const body = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<string, unknown>;
    const method = body['method'] ?? 'squash';
    if (typeof method !== 'string' || !(MERGE_METHODS as readonly string[]).includes(method)) {
      res.status(400).json({
        error: 'invalid_merge_method',
        message: `method must be one of: ${MERGE_METHODS.join(', ')}.`,
      });
      return;
    }
    try {
      const stack = merges.start(req.params.rootSessionId, method as MergeMethod);
      res.status(202).json({ stack, merge: stack.merge });
    } catch (cause: unknown) {
      respond(res, cause);
    }
  });

  router.get('/stack-merges/:id', (req, res) => {
    const job = merges.job(req.params.id);
    if (job === null) {
      res.status(404).json({ error: 'stack_merge_not_found', message: 'No merge with that id since the server started.' });
      return;
    }
    res.status(200).json(job);
  });

  return router;
}

function respond(res: Response, cause: unknown): void {
  if (cause instanceof StackMergeError) {
    res.status(cause.status).json({ error: cause.code, message: cause.message });
    return;
  }
  res.status(500).json({ error: 'stack_request_failed', message: String(cause) });
}
