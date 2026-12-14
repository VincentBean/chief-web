import { type Response, Router } from 'express';

import {
  EFFORT_LEVELS,
  type EffortLevel,
  isEffortLevel,
  isValidMaxParallelStories,
  MAX_PARALLEL_STORIES,
  MIN_PARALLEL_STORIES,
  PR_TARGET_BRANCHES,
  type PrTargetBranch,
  SESSION_NAME_PATTERN,
} from '../db/index.js';
import {
  type CreateSessionRequest,
  MAX_FEEDBACK_LENGTH,
  SessionError,
  type SessionService,
} from '../sessions/index.js';

/** A rejected request body: an error code plus something to show the operator. */
interface Invalid {
  readonly error: string;
  readonly message: string;
}

const MAX_SESSION_NAME_LENGTH = 60;
const MAX_BRANCH_LENGTH = 255;

/**
 * Sessions (US-010).
 *
 * Creating one and retrying its setup answer with the same body — the session
 * plus the outcome of the clone — because a failed clone is a *successful*
 * request whose result the operator has to read, exactly like the repository
 * connection test. `POST /sessions` is additionally behind `requireClaudeAuth`,
 * mounted in `app.ts` ahead of this router.
 */
export function createSessionsRouter(sessions: SessionService): Router {
  const router = Router();

  router.get('/sessions', (req, res) => {
    const repositoryId = req.query['repositoryId'];
    if (repositoryId !== undefined && typeof repositoryId !== 'string') {
      res
        .status(400)
        .json({ error: 'invalid_repository_id', message: 'repositoryId must be a string.' });
      return;
    }
    res.status(200).json({ sessions: sessions.list(repositoryId) });
  });

  router.get('/sessions/:id', (req, res) => {
    const session = sessions.get(req.params.id);
    if (session === null) {
      res.status(404).json({ error: 'session_not_found', message: 'No such session.' });
      return;
    }
    res.status(200).json(session);
  });

  router.post('/sessions', (req, res) => {
    const parsed = parseCreate(req.body);
    if ('error' in parsed) {
      res.status(400).json(parsed);
      return;
    }

    sessions
      .create(parsed)
      .then((result) => res.status(201).json(result))
      .catch((cause: unknown) => respondWithFailure(res, cause));
  });

  // "Retry setup": re-runs the clone against the same workspace.
  router.post('/sessions/:id/setup', (req, res) => {
    sessions
      .setup(req.params.id)
      .then((result) => res.status(200).json(result))
      .catch((cause: unknown) => respondWithFailure(res, cause));
  });

  // The parsed story list of a ready session (US-012).
  router.get('/sessions/:id/stories', (req, res) => {
    try {
      res.status(200).json({ stories: sessions.stories(req.params.id) });
    } catch (cause: unknown) {
      respondWithFailure(res, cause);
    }
  });

  // The parsed plan of any session, for the call screen (calling-interface
  // US-001). A missing or unparsable PRD is described in `status`, not a 4xx.
  router.get('/sessions/:id/prd', (req, res) => {
    try {
      res.status(200).json(sessions.prd(req.params.id));
    } catch (cause: unknown) {
      respondWithFailure(res, cause);
    }
  });

  // "Mark ready". A PRD that does not parse answers 200 with `ok: false`; a
  // session whose schedule passed while it was pending is started here and
  // then, which is why this is the one transition that awaits (US-017).
  router.post('/sessions/:id/ready', (req, res) => {
    sessions
      .markReady(req.params.id)
      .then((result) => res.status(200).json(result))
      .catch((cause: unknown) => respondWithFailure(res, cause));
  });

  // Sets, changes or clears the scheduled start of a pending or ready session
  // (US-017). `scheduledStartAt: null` is how a schedule is removed; omitting
  // it is a mistake worth naming rather than a no-op.
  router.put('/sessions/:id/schedule', (req, res) => {
    const parsed = parseSchedule(req.body);
    if ('error' in parsed) {
      res.status(400).json(parsed);
      return;
    }
    try {
      res.status(200).json(sessions.setSchedule(req.params.id, parsed.scheduledStartAt));
    } catch (cause: unknown) {
      respondWithFailure(res, cause);
    }
  });

  // Turns the automatic code review on or off (US-003). Refused once the
  // session is finished, when the pull request has already been delivered.
  router.put('/sessions/:id/code-review', (req, res) => {
    const parsed = parseCodeReview(req.body);
    if ('error' in parsed) {
      res.status(400).json(parsed);
      return;
    }
    try {
      res.status(200).json(sessions.setCodeReview(req.params.id, parsed.codeReview));
    } catch (cause: unknown) {
      respondWithFailure(res, cause);
    }
  });

  // Turns opening a pull request on or off (US-008). Refused once the pull
  // request exists or the delivery is over.
  router.put('/sessions/:id/open-pull-request', (req, res) => {
    const parsed = parseSetOpenPullRequest(req.body);
    if ('error' in parsed) {
      res.status(400).json(parsed);
      return;
    }
    try {
      res.status(200).json(sessions.setOpenPullRequest(req.params.id, parsed.openPullRequest));
    } catch (cause: unknown) {
      respondWithFailure(res, cause);
    }
  });

  // Sets or clears the session's thinking effort (US-005). `effort: null`
  // follows the global default again; omitting it is a mistake. Refused once
  // the session is finished.
  router.put('/sessions/:id/effort', (req, res) => {
    const parsed = parseSetEffort(req.body);
    if ('error' in parsed) {
      res.status(400).json(parsed);
      return;
    }
    try {
      res.status(200).json(sessions.setEffort(req.params.id, parsed.effort));
    } catch (cause: unknown) {
      respondWithFailure(res, cause);
    }
  });

  // Sets how many stories of the session run at once (async stories US-001).
  // Refused once every story is behind the session; a change during a build
  // applies from the next story the scheduler starts.
  router.put('/sessions/:id/max-parallel-stories', (req, res) => {
    const parsed = parseSetMaxParallelStories(req.body);
    if ('error' in parsed) {
      res.status(400).json(parsed);
      return;
    }
    try {
      res.status(200).json(sessions.setMaxParallelStories(req.params.id, parsed.maxParallelStories));
    } catch (cause: unknown) {
      respondWithFailure(res, cause);
    }
  });

  // Binds the session to a Claude account (multiple accounts US-009), or with
  // `claudeAccountId: null` back to the default. Locked like the effort; the
  // service checks the account exists and is signed in.
  router.patch('/sessions/:id/account', (req, res) => {
    const parsed = parseSetClaudeAccount(req.body);
    if ('error' in parsed) {
      res.status(400).json(parsed);
      return;
    }
    try {
      res.status(200).json(sessions.setClaudeAccount(req.params.id, parsed.claudeAccountId));
    } catch (cause: unknown) {
      respondWithFailure(res, cause);
    }
  });

  // Sets or clears the session this one builds after
  // (docs/sessions.md#building-after-another-session). `parentSessionId: null`
  // clears it; a new parent is refused once the first build started.
  router.put('/sessions/:id/parent', (req, res) => {
    const parsed = parseSetParent(req.body);
    if ('error' in parsed) {
      res.status(400).json(parsed);
      return;
    }
    try {
      res.status(200).json(sessions.setParent(req.params.id, parsed.parentSessionId));
    } catch (cause: unknown) {
      respondWithFailure(res, cause);
    }
  });

  // "Back to planning": the same transition in reverse.
  router.delete('/sessions/:id/ready', (req, res) => {
    try {
      res.status(200).json(sessions.backToPlanning(req.params.id));
    } catch (cause: unknown) {
      respondWithFailure(res, cause);
    }
  });

  // Deletes the session, its container and its workspace (US-015). Mounted
  // after `/sessions/:id/ready` and `/sessions/:id/setup`, which are longer
  // paths and therefore unaffected. Nothing on the remote is touched.
  router.delete('/sessions/:id', (req, res) => {
    sessions
      .delete(req.params.id)
      .then(() => res.status(204).end())
      .catch((cause: unknown) => respondWithFailure(res, cause));
  });

  return router;
}

export function respondWithFailure(res: Response, cause: unknown): void {
  if (cause instanceof SessionError) {
    res.status(cause.status).json({ error: cause.code, message: cause.message });
    return;
  }
  res.status(500).json({ error: 'session_request_failed', message: String(cause) });
}

/** `null` when the body is a usable JSON object. */
function invalidBody(body: unknown): Invalid | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { error: 'invalid_body', message: 'Expected a JSON object.' };
  }
  return null;
}

/** `undefined` when the field is absent; an `Invalid` when it is the wrong shape. */
function optionalString(
  input: Record<string, unknown>,
  field: string,
  code: string,
): string | undefined | Invalid {
  if (!(field in input) || input[field] === undefined || input[field] === null) return undefined;
  const raw = input[field];
  if (typeof raw !== 'string') return { error: code, message: `${field} must be a string.` };
  const value = raw.trim();
  return value === '' ? undefined : value;
}

function validateName(name: string): Invalid | null {
  if (name.length > MAX_SESSION_NAME_LENGTH) {
    return {
      error: 'invalid_session_name',
      message: `The session name must be at most ${MAX_SESSION_NAME_LENGTH} characters.`,
    };
  }
  if (!SESSION_NAME_PATTERN.test(name)) {
    return {
      error: 'invalid_session_name',
      message:
        'Use letters, numbers, hyphens and underscores only — the name becomes the feature branch and the workspace directory.',
    };
  }
  return null;
}

/** Git forbids whitespace and a handful of metacharacters in ref names. */
function validateBranch(branch: string): Invalid | null {
  if (branch.length > MAX_BRANCH_LENGTH || /[\s~^:?*[\\]/.test(branch) || branch.startsWith('-')) {
    return { error: 'invalid_base_branch', message: 'That is not a valid git branch name.' };
  }
  return null;
}

/**
 * The browser sends an instant, not a wall-clock time: the datetime picker is
 * read in the visitor's timezone and converted before it is sent, so anything
 * that is not a real timestamp is a bug worth rejecting rather than guessing at.
 */
function parseScheduledStart(raw: string): string | Invalid {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return {
      error: 'invalid_scheduled_start',
      message: 'The scheduled start must be an ISO-8601 timestamp.',
    };
  }
  return parsed.toISOString();
}

/** The body of `PUT /sessions/:id/schedule`. */
export function parseSchedule(body: unknown): { scheduledStartAt: string | null } | Invalid {
  const badBody = invalidBody(body);
  if (badBody) return badBody;
  const input = body as Record<string, unknown>;

  if (!('scheduledStartAt' in input)) {
    return {
      error: 'invalid_scheduled_start',
      message: 'scheduledStartAt is required; send null to clear the schedule.',
    };
  }

  const raw = input['scheduledStartAt'];
  if (raw === null || raw === '') return { scheduledStartAt: null };
  if (typeof raw !== 'string') {
    return {
      error: 'invalid_scheduled_start',
      message: 'scheduledStartAt must be an ISO-8601 timestamp, or null to clear the schedule.',
    };
  }

  const parsed = parseScheduledStart(raw.trim());
  return typeof parsed === 'object' ? parsed : { scheduledStartAt: parsed };
}

/** The body of `PUT /sessions/:id/code-review`. */
function parseCodeReview(body: unknown): { codeReview: boolean } | Invalid {
  const badBody = invalidBody(body);
  if (badBody) return badBody;
  const input = body as Record<string, unknown>;

  const codeReview = optionalBoolean(input, 'codeReview');
  if (typeof codeReview === 'object') return codeReview;
  if (codeReview === undefined) {
    return { error: 'invalid_code_review', message: 'codeReview is required.' };
  }
  return { codeReview };
}

/** The body of `PUT /sessions/:id/open-pull-request`: the flag is required. */
function parseSetOpenPullRequest(body: unknown): { openPullRequest: boolean } | Invalid {
  const badBody = invalidBody(body);
  if (badBody) return badBody;

  const parsed = parseOpenPullRequest(body as Record<string, unknown>);
  if ('error' in parsed) return parsed;
  if (parsed.openPullRequest === undefined) {
    return { error: 'invalid_open_pull_request', message: 'openPullRequest is required.' };
  }
  return { openPullRequest: parsed.openPullRequest };
}

/** The body of `PUT /sessions/:id/effort`: the field is required, `null` included. */
function parseSetEffort(body: unknown): { effort: EffortLevel | null } | Invalid {
  const badBody = invalidBody(body);
  if (badBody) return { ...badBody, error: 'invalid_effort' };

  const parsed = parseEffort(body as Record<string, unknown>);
  if ('error' in parsed) return parsed;
  if (parsed.effort === undefined) {
    return { error: 'invalid_effort', message: 'effort is required.' };
  }
  return { effort: parsed.effort };
}

/** The body of `PATCH /sessions/:id/account`: the field is required, `null` included. */
function parseSetClaudeAccount(body: unknown): { claudeAccountId: string | null } | Invalid {
  const badBody = invalidBody(body);
  if (badBody) return { ...badBody, error: 'invalid_claude_account_id' };

  const parsed = parseClaudeAccountId(body as Record<string, unknown>);
  if ('error' in parsed) return parsed;
  if (parsed.claudeAccountId === undefined) {
    return { error: 'invalid_claude_account_id', message: 'claudeAccountId is required.' };
  }
  return { claudeAccountId: parsed.claudeAccountId };
}

const INVALID_MAX_PARALLEL_STORIES: Invalid = {
  error: 'invalid_max_parallel_stories',
  message: `maxParallelStories must be an integer from ${MIN_PARALLEL_STORIES} to ${MAX_PARALLEL_STORIES}.`,
};

/** Absent means "the default"; anything present, `null` included, must be 1–10. */
function parseMaxParallelStories(
  input: Record<string, unknown>,
): { maxParallelStories?: number } | Invalid {
  const raw = input.maxParallelStories;
  if (raw === undefined) return {};
  if (!isValidMaxParallelStories(raw)) return INVALID_MAX_PARALLEL_STORIES;
  return { maxParallelStories: raw };
}

/** The body of `PUT /sessions/:id/max-parallel-stories`: the field is required. */
function parseSetMaxParallelStories(body: unknown): { maxParallelStories: number } | Invalid {
  const badBody = invalidBody(body);
  if (badBody) return { ...badBody, error: 'invalid_max_parallel_stories' };

  const parsed = parseMaxParallelStories(body as Record<string, unknown>);
  if ('error' in parsed) return parsed;
  if (parsed.maxParallelStories === undefined) {
    return { ...INVALID_MAX_PARALLEL_STORIES, message: 'maxParallelStories is required.' };
  }
  return { maxParallelStories: parsed.maxParallelStories };
}

/** Absent and `null` both mean "use the default account"; anything else must be a string id. */
function parseClaudeAccountId(
  input: Record<string, unknown>,
): { claudeAccountId?: string | null } | Invalid {
  const raw = input.claudeAccountId;
  if (raw === undefined) return {};
  if (raw === null) return { claudeAccountId: null };
  if (typeof raw !== 'string' || raw === '') {
    return {
      error: 'invalid_claude_account_id',
      message: 'claudeAccountId must be an account id or null.',
    };
  }
  return { claudeAccountId: raw };
}

/** `undefined` when the field is absent; an `Invalid` when it is not a boolean. */
function optionalBoolean(
  input: Record<string, unknown>,
  field: string,
): boolean | undefined | Invalid {
  if (!(field in input) || input[field] === undefined || input[field] === null) return undefined;
  const raw = input[field];
  if (typeof raw !== 'boolean') {
    return { error: 'invalid_code_review', message: `${field} must be a boolean.` };
  }
  return raw;
}

/** Absent is fine; anything present that is not a boolean, `null` included, is not. */
function parseOpenPullRequest(
  input: Record<string, unknown>,
): { openPullRequest?: boolean } | Invalid {
  const raw = input.openPullRequest;
  if (raw === undefined) return {};
  if (typeof raw !== 'boolean') {
    return {
      error: 'invalid_open_pull_request',
      message: 'openPullRequest must be true or false.',
    };
  }
  return { openPullRequest: raw };
}

/** Absent and `null` both mean "follow the global default"; anything else must be a level. */
function parseEffort(input: Record<string, unknown>): { effort?: EffortLevel | null } | Invalid {
  const raw = input.effort;
  if (raw === undefined) return {};
  if (raw === null) return { effort: null };
  if (typeof raw !== 'string' || !isEffortLevel(raw)) {
    return {
      error: 'invalid_effort',
      message: `The thinking effort must be one of: ${EFFORT_LEVELS.join(', ')}.`,
    };
  }
  return { effort: raw };
}

export function parseCreate(body: unknown): CreateSessionRequest | Invalid {
  const badBody = invalidBody(body);
  if (badBody) return badBody;
  const input = body as Record<string, unknown>;

  const repositoryId = optionalString(input, 'repositoryId', 'invalid_repository_id');
  if (typeof repositoryId === 'object') return repositoryId;
  if (repositoryId === undefined) {
    return { error: 'invalid_repository_id', message: 'A repository is required.' };
  }

  const name = optionalString(input, 'name', 'invalid_session_name');
  if (typeof name === 'object') return name;
  if (name === undefined) {
    return { error: 'invalid_session_name', message: 'A session name is required.' };
  }
  const badName = validateName(name);
  if (badName) return badName;

  // Omitted means "whatever the repository's default base branch is"; the
  // service resolves it, so the two can never disagree.
  const baseBranch = optionalString(input, 'baseBranch', 'invalid_base_branch');
  if (typeof baseBranch === 'object') return baseBranch;
  if (baseBranch !== undefined) {
    const badBranch = validateBranch(baseBranch);
    if (badBranch) return badBranch;
  }

  const target = optionalString(input, 'prTargetBranch', 'invalid_pr_target_branch');
  if (typeof target === 'object') return target;
  if (target !== undefined && !isPrTarget(target)) {
    return {
      error: 'invalid_pr_target_branch',
      message: `The PR target must be one of: ${PR_TARGET_BRANCHES.join(', ')}.`,
    };
  }

  const scheduled = optionalString(input, 'scheduledStartAt', 'invalid_scheduled_start');
  if (typeof scheduled === 'object') return scheduled;
  let scheduledStartAt: string | null = null;
  if (scheduled !== undefined) {
    const parsed = parseScheduledStart(scheduled);
    if (typeof parsed === 'object') return parsed;
    scheduledStartAt = parsed;
  }

  const codeReview = optionalBoolean(input, 'codeReview');
  if (typeof codeReview === 'object') return codeReview;

  const pullRequest = parseOpenPullRequest(input);
  if ('error' in pullRequest) return pullRequest;

  // Trimmed, and blank counts as none: a session either was started from
  // feedback or it was not.
  const feedback = optionalString(input, 'feedback', 'invalid_feedback');
  if (typeof feedback === 'object') return feedback;
  if (feedback !== undefined && feedback.length > MAX_FEEDBACK_LENGTH) {
    return {
      error: 'invalid_feedback',
      message: `The feedback must be at most ${MAX_FEEDBACK_LENGTH} characters.`,
    };
  }

  const effort = parseEffort(input);
  if ('error' in effort) return effort;

  const claudeAccount = parseClaudeAccountId(input);
  if ('error' in claudeAccount) return claudeAccount;

  const maxParallelStories = parseMaxParallelStories(input);
  if ('error' in maxParallelStories) return maxParallelStories;

  const parent = parseParentSessionId(input);
  if ('error' in parent) return parent;

  return {
    repositoryId,
    name,
    prTargetBranch: target ?? 'main',
    scheduledStartAt,
    // Left out when the request is silent: the service applies the global
    // default, so an API-created session honours it too.
    ...(codeReview === undefined ? {} : { codeReview }),
    // Likewise: left out, the service takes the repository's default.
    ...pullRequest,
    ...(baseBranch === undefined ? {} : { baseBranch }),
    ...(feedback === undefined ? {} : { feedback }),
    ...effort,
    ...claudeAccount,
    ...maxParallelStories,
    ...(parent.parentSessionId === undefined || parent.parentSessionId === null
      ? {}
      : { parentSessionId: parent.parentSessionId }),
  };
}

/**
 * `parentSessionId`: the session to build after
 * (docs/sessions.md#building-after-another-session). Absent or `null` is none;
 * anything else must be a non-empty string. Whether it names a session of the
 * same repository is the service's to check.
 */
function parseParentSessionId(input: Record<string, unknown>): { parentSessionId?: string | null } | Invalid {
  if (!('parentSessionId' in input) || input.parentSessionId === undefined) return {};
  const raw = input.parentSessionId;
  if (raw === null) return { parentSessionId: null };
  if (typeof raw !== 'string' || raw.trim() === '') {
    return {
      error: 'invalid_parent_session',
      message: 'parentSessionId must be the id of a session, or null for none.',
    };
  }
  return { parentSessionId: raw.trim() };
}

/** The body of `PUT /sessions/:id/parent`: required, `null` clears it. */
export function parseSetParent(body: unknown): { parentSessionId: string | null } | Invalid {
  const badBody = invalidBody(body);
  if (badBody) return badBody;
  const input = body as Record<string, unknown>;
  if (!('parentSessionId' in input)) {
    return {
      error: 'invalid_parent_session',
      message: 'parentSessionId is required; send null to build on its own.',
    };
  }
  const parsed = parseParentSessionId(input);
  if ('error' in parsed) return parsed;
  return { parentSessionId: parsed.parentSessionId ?? null };
}

function isPrTarget(value: string): value is PrTargetBranch {
  return (PR_TARGET_BRANCHES as readonly string[]).includes(value);
}
