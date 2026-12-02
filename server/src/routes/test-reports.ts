import fs from 'node:fs';
import path from 'node:path';

import { Router } from 'express';

import type { Config } from '../config.js';
import { type Database, getSession, getTestReport } from '../db/index.js';
import { sessionRepoDir } from '../orchestrator/index.js';
import { testRunDirFor } from '../prd/index.js';
import { isScreenshotName } from '../testrun/index.js';

/**
 * The last test of a session's app (docs/testing.md), for the session page:
 * the report, and the screenshots it names. Only a file the stored report
 * names is ever served, and only from the session's own report directory.
 */
export function createTestReportsRouter(config: Pick<Config, 'workspacesDir'>, db: Database): Router {
  const router = Router();

  router.get('/sessions/:id/test-report', (req, res) => {
    const session = getSession(db, req.params.id);
    if (session === null) {
      res.status(404).json({ error: 'session_not_found', message: 'No such session.' });
      return;
    }
    const stored = getTestReport(db, session.id);
    res.json({ report: stored });
  });

  router.get('/sessions/:id/test-report/screenshots/:file', (req, res) => {
    const session = getSession(db, req.params.id);
    const stored = session === null ? null : getTestReport(db, session.id);
    const file = req.params.file;
    const named = stored?.report.screenshots.some((shot) => shot.file === file) === true;
    if (session === null || !isScreenshotName(file) || !named) {
      res.status(404).json({ error: 'screenshot_not_found', message: 'No such screenshot.' });
      return;
    }
    const dir = path.join(sessionRepoDir(config, session.id), testRunDirFor(session.name));
    const target = path.join(dir, file);
    let data: Buffer;
    try {
      data = fs.readFileSync(target);
    } catch {
      res.status(404).json({ error: 'screenshot_not_found', message: 'The screenshot is no longer in the workspace.' });
      return;
    }
    const extension = file.toLowerCase().split('.').pop();
    res.setHeader(
      'content-type',
      extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg' : extension === 'webp' ? 'image/webp' : 'image/png',
    );
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', 'private, max-age=300');
    res.send(data);
  });

  return router;
}
