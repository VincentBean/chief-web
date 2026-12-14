import type { Config } from '../config.js';
import { type Database, getSession, type Session } from '../db/index.js';
import { prdPathFor, readPrdDocument } from '../prd/index.js';
import { sessionPrdFile } from '../sessions/index.js';
import type { BuildsAfter } from './prompts.js';

/**
 * The session a session's planner is told it builds after
 * (docs/sessions.md#building-after-another-session), with the stories of that
 * session's plan as far as its `prd.md` parses. Null without a parent, and
 * once the parent is merged: its work is then in the code the planner reads.
 */
export function buildsAfterOf(
  config: Pick<Config, 'workspacesDir'>,
  db: Database,
  session: Pick<Session, 'parentSessionId'>,
): BuildsAfter | null {
  if (session.parentSessionId === null) return null;
  const parent = getSession(db, session.parentSessionId);
  if (parent === null || parent.status === 'merged') return null;
  const { parsed } = readPrdDocument(sessionPrdFile(config, parent), prdPathFor(parent.name));
  return {
    name: parent.name,
    featureBranch: parent.featureBranch,
    project: parsed?.project ?? null,
    stories: (parsed?.stories ?? []).map((story) => `${story.id}: ${story.title}`),
  };
}
