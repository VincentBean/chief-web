import { type Response, Router } from 'express';

import { MERGE_METHODS, type MergeMethod } from '../lib/github.js';
import { RepositoryMergeError, type RepositoryMergeJobs, type RepositoryMergeService } from '../repositorymerge/index.js';

/**
 * "Merge all" on a repository of the Pull requests page: what it would merge,
 * starting it, following it and stopping it.
 *
 * Merging runs in the background: the POST answers at once with the job, and
 * `GET /repository-merges/:id` follows it without asking GitHub anything.
 * Starting can run the conflict fixer, so it is behind the Claude guard in
 * `app.ts`; reading and stopping are not.
 */
export function createRepositoryMergesRouter(
  planner: Pick<RepositoryMergeService, 'plan'>,
  merges: Pick<RepositoryMergeJobs, 'start' | 'latest' | 'all' | 'job' | 'stop'>,
): Router {
  const router = Router();

  router.get('/pull-requests/:repositoryId/merge-all', (req, res) => {
    const { repositoryId } = req.params;
    planner
      .plan(repositoryId)
      .then((plan) => {
        res.status(200).json({ plan, job: merges.latest(repositoryId) });
      })
      .catch((cause: unknown) => {
        respondWithFailure(res, cause);
      });
  });

  /**
   * `numbers` are the pull requests the operator confirmed. Without them the
   * request is refused rather than read as "all of them": what is open now can
   * be more than what the operator saw, and a merge cannot be undone.
   */
  router.post('/pull-requests/:repositoryId/merge-all', (req, res) => {
    const body = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<string, unknown>;
    const { method, numbers } = body;
    if (!isMergeMethod(method)) {
      res.status(400).json({
        error: 'invalid_merge_method',
        message: `method must be one of: ${MERGE_METHODS.join(', ')}.`,
      });
      return;
    }
    if (!isNumberList(numbers)) {
      res.status(400).json({
        error: 'invalid_pull_request_numbers',
        message: 'numbers must list the numbers of the pull requests to merge.',
      });
      return;
    }

    merges
      .start(req.params.repositoryId, method, numbers)
      .then((job) => {
        res.status(202).json(job);
      })
      .catch((cause: unknown) => {
        respondWithFailure(res, cause);
      });
  });

  /** The last job of each repository, so that a reloaded page finds a running one without asking GitHub. */
  router.get('/repository-merges', (_req, res) => {
    res.status(200).json({ merges: merges.all() });
  });

  router.get('/repository-merges/:id', (req, res) => {
    respondWithJob(res, merges.job(req.params.id));
  });

  /** Ends the job before its next merge; it can still be `running` in the answer. */
  router.delete('/repository-merges/:id', (req, res) => {
    respondWithJob(res, merges.stop(req.params.id));
  });

  return router;
}

function isMergeMethod(value: unknown): value is MergeMethod {
  return typeof value === 'string' && (MERGE_METHODS as readonly string[]).includes(value);
}

function isNumberList(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((entry) => Number.isSafeInteger(entry) && entry > 0);
}

function respondWithJob(res: Response, job: ReturnType<RepositoryMergeJobs['job']>): void {
  if (job === null) {
    res.status(404).json({
      error: 'repository_merge_not_found',
      message: 'No Merge all with that id since the server started, or a later one replaced it.',
    });
    return;
  }
  res.status(200).json(job);
}

function respondWithFailure(res: Response, cause: unknown): void {
  if (cause instanceof RepositoryMergeError) {
    res.status(cause.status).json({ error: cause.code, message: cause.message });
    return;
  }
  res.status(500).json({ error: 'repository_merge_request_failed', message: String(cause) });
}
