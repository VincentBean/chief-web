import { type RequestHandler, Router } from 'express';

import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import { fetchGithubUser, GithubApiError } from '../lib/github.js';
import {
  ADVISOR_MODELS,
  type AdvisorModel,
  AGENT_MODELS,
  type AgentModel,
  type AppSettingsUpdate,
  EFFORT_LEVELS,
  type EffortLevel,
  getGithubToken,
  type VoiceSettingsUpdate,
  isAdvisorModel,
  isAgentModel,
  isEffortLevel,
  isValidGitAuthorEmail,
  isValidGitAuthorName,
  isValidSentryBaseUrl,
  isValidSentryPlansPerTick,
  isValidSentryPollIntervalMinutes,
  MAX_AGENT_TIMEOUT_MINUTES,
  MAX_CONCURRENT_SESSIONS,
  MAX_PR_CONFLICT_INTERVAL_MINUTES,
  MAX_PLANNING_QUESTION_CHARS,
  MAX_PLANNING_QUESTIONS,
  MAX_PR_SYNC_INTERVAL_MINUTES,
  MAX_SENTRY_PLANS_PER_TICK,
  MAX_SENTRY_POLL_INTERVAL_MINUTES,
  MIN_AGENT_TIMEOUT_MINUTES,
  MIN_CONCURRENT_SESSIONS,
  MIN_PR_CONFLICT_INTERVAL_MINUTES,
  MIN_PR_SYNC_INTERVAL_MINUTES,
  MIN_SENTRY_PLANS_PER_TICK,
  MIN_SENTRY_POLL_INTERVAL_MINUTES,
  normalizePlanningQuestions,
  parseVoiceSettingsUpdate,
  readAppSettings,
  SettingsError,
  updateAppSettings,
} from '../settings/index.js';
import {
  type PlaneSettingsUpdate,
  parsePlaneSettingsUpdate,
  readPlaneSettings,
  validatePlaneSettingsUpdate,
  writePlaneSettings,
} from '../settings/plane.js';

/** A rejected request body: an error code plus something to show the operator. */
interface Invalid {
  readonly error: string;
  readonly message: string;
}

/**
 * Global settings (US-004): the GitHub Personal Access Token used to open pull
 * requests, the build concurrency cap, the per-iteration agent timeout
 * (US-019) and how often open pull requests are re-checked against GitHub.
 *
 * The token is write-only over the API — `GET /api/settings` returns only its
 * last four characters, and no other response ever includes it.
 */
/**
 * What a saved setting has to tell the rest of the server about (US-001).
 *
 * Only the concurrency cap needs it so far: raising it frees slots that
 * nothing else would notice until the scheduler's next tick, which is a
 * minute of an empty pool with work waiting in it.
 */
export interface SettingsEffects {
  pump(): void;
}

export function createSettingsRouter(
  db: Database,
  config: Config,
  effects: SettingsEffects = { pump: () => undefined },
): Router {
  const router = Router();

  // The Plane settings live in their own module and their own nested object
  // (Plane B1); the view is the two put together.
  const view = (): unknown => ({ ...readAppSettings(db, config), plane: readPlaneSettings(db) });

  router.get('/settings', (_req, res) => {
    res.status(200).json(view());
  });

  // Every field is optional and an omitted one is left alone, so PUT has
  // always behaved as a PATCH; both verbs are accepted (multiple accounts US-007).
  const save: RequestHandler = (req, res) => {
    const parsed = parseUpdate(req.body);
    if ('error' in parsed) {
      res.status(400).json(parsed);
      return;
    }
    let plane: PlaneSettingsUpdate | null = null;
    const rawPlane = (req.body as Record<string, unknown>)['plane'];
    if (rawPlane !== undefined) {
      const parsedPlane = parsePlaneSettingsUpdate(rawPlane);
      if ('error' in parsedPlane) {
        res.status(400).json(parsedPlane);
        return;
      }
      plane = parsedPlane;
    }

    let saved;
    try {
      // Checked before anything is written, so a refused Plane field saves
      // nothing at all rather than half the form.
      if (plane !== null) validatePlaneSettingsUpdate(db, plane);
      updateAppSettings(db, config, parsed);
      if (plane !== null) writePlaneSettings(db, plane);
      saved = view();
    } catch (error) {
      if (!(error instanceof SettingsError)) throw error;
      res.status(error.status).json({ error: error.code, message: error.message });
      return;
    }
    // The cap moved: give the queue whatever that just freed, now rather than
    // on the next scheduler tick. Lowering it is harmless — the pump finds no
    // free slot and does nothing.
    if (parsed.maxConcurrentSessions !== undefined) effects.pump();
    res.status(200).json(saved);
  };
  router.put('/settings', save);
  router.patch('/settings', save);

  // Proves the token works and tells the operator which account it belongs to.
  // Accepts a token in the body so it can be checked *before* it is saved.
  router.post('/settings/github/validate', (req, res) => {
    const candidate = parseCandidateToken(req.body);
    if (candidate !== null && 'error' in candidate) {
      res.status(400).json(candidate);
      return;
    }

    const token = candidate?.token ?? getGithubToken(db);
    if (token === null) {
      res.status(400).json({
        error: 'github_token_missing',
        message: 'Save a GitHub token first, or enter one to validate.',
      });
      return;
    }

    fetchGithubUser(token, config.githubApiUrl)
      .then((user) => {
        res.status(200).json({ login: user.login });
      })
      .catch((cause: unknown) => {
        if (cause instanceof GithubApiError) {
          // Never 401: that is reserved for *our* expired session cookie, and
          // the SPA redirects to /login when it sees one.
          const status = cause.code === 'github_unreachable' ? 502 : 400;
          res.status(status).json({ error: cause.code, message: cause.message });
          return;
        }
        res.status(500).json({ error: 'validation_failed', message: String(cause) });
      });
  });

  return router;
}

/*
 * There is no build-model/advisor *pair* rule to enforce here (US-006).
 * `--advisor haiku` is the only value Claude Code refuses at launch, and
 * {@link ADVISOR_MODEL_RULE} already rejects it field by field. An advisor
 * weaker than the build model — `opus` built with a `sonnet` advisor, say —
 * only warns on stderr and runs the iteration normally, so refusing that pair
 * would reject a configuration that works.
 */

function parseUpdate(body: unknown): AppSettingsUpdate | Invalid {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { error: 'invalid_body', message: 'Expected a JSON object.' };
  }
  const input = body as Record<string, unknown>;
  const update: {
    githubToken?: string | null;
    sentryToken?: string | null;
    sentryPollIntervalMinutes?: number;
    sentryModel?: AgentModel;
    sentryPlansPerTick?: number;
    sentryBaseUrl?: string | null;
    maxConcurrentSessions?: number;
    agentTimeoutMinutes?: number;
    prSyncIntervalMinutes?: number;
    prConflictIntervalMinutes?: number;
    conflictFixEnabled?: boolean;
    testInRunningApp?: boolean;
    planningModel?: AgentModel | null;
    buildModel?: AgentModel | null;
    reviewModel?: AgentModel | null;
    advisorModel?: AdvisorModel | null;
    defaultEffort?: EffortLevel | null;
    codeReviewDefault?: boolean;
    planningQuestions?: string[] | null;
    gitAuthorName?: string | null;
    gitAuthorEmail?: string | null;
    openrouterApiKey?: string | null;
    elevenlabsApiKey?: string | null;
    voice?: VoiceSettingsUpdate;
    defaultClaudeAccountId?: string | null;
    prAutomationClaudeAccountId?: string | null;
    sentryClaudeAccountId?: string | null;
  } = {};

  if ('githubToken' in input && input['githubToken'] !== undefined) {
    const raw = input['githubToken'];
    if (raw === null) {
      // Explicit removal; an omitted field leaves the stored token untouched.
      update.githubToken = null;
    } else if (typeof raw !== 'string') {
      return { error: 'invalid_github_token', message: 'The token must be a string.' };
    } else {
      const token = raw.trim();
      if (token === '') {
        return {
          error: 'invalid_github_token',
          message: 'The token must not be empty. Send null to remove the stored token.',
        };
      }
      update.githubToken = token;
    }
  }

  // The Sentry token follows the GitHub one exactly: omitted keeps, `null`
  // removes, and an empty string is a mistake rather than a removal (US-002).
  if ('sentryToken' in input && input['sentryToken'] !== undefined) {
    const raw = input['sentryToken'];
    if (raw === null) {
      update.sentryToken = null;
    } else if (typeof raw !== 'string') {
      return { error: 'invalid_sentry_token', message: 'The token must be a string.' };
    } else {
      const token = raw.trim();
      if (token === '') {
        return {
          error: 'invalid_sentry_token',
          message: 'The token must not be empty. Send null to remove the stored token.',
        };
      }
      update.sentryToken = token;
    }
  }

  if ('sentryPollIntervalMinutes' in input && input['sentryPollIntervalMinutes'] !== undefined) {
    const raw = input['sentryPollIntervalMinutes'];
    if (typeof raw !== 'number' || !isValidSentryPollIntervalMinutes(raw)) {
      return {
        error: 'invalid_sentry_poll_interval_minutes',
        message: `The Sentry poll interval must be a whole number of minutes between ${MIN_SENTRY_POLL_INTERVAL_MINUTES} and ${MAX_SENTRY_POLL_INTERVAL_MINUTES}.`,
      };
    }
    update.sentryPollIntervalMinutes = raw;
  }

  // Unlike the three model fields below there is no `null` here: the planning
  // pass always runs on a model chief-web chose, defaulting to the cheapest.
  if ('sentryModel' in input && input['sentryModel'] !== undefined) {
    const raw = input['sentryModel'];
    if (typeof raw !== 'string' || !isAgentModel(raw)) {
      return {
        error: 'invalid_sentry_model',
        message: `The model must be one of ${AGENT_MODELS.join(', ')}.`,
      };
    }
    update.sentryModel = raw;
  }

  if ('sentryPlansPerTick' in input && input['sentryPlansPerTick'] !== undefined) {
    const raw = input['sentryPlansPerTick'];
    if (typeof raw !== 'number' || !isValidSentryPlansPerTick(raw)) {
      return {
        error: 'invalid_sentry_plans_per_tick',
        message: `Plans per poll must be a whole number between ${MIN_SENTRY_PLANS_PER_TICK} and ${MAX_SENTRY_PLANS_PER_TICK}.`,
      };
    }
    update.sentryPlansPerTick = raw;
  }

  if ('sentryBaseUrl' in input && input['sentryBaseUrl'] !== undefined) {
    const raw = input['sentryBaseUrl'];
    if (raw === null) {
      update.sentryBaseUrl = null;
    } else if (typeof raw !== 'string') {
      return { error: 'invalid_sentry_base_url', message: 'The base URL must be a string.' };
    } else {
      const url = raw.trim();
      // Blank reads as "back to the hosted API", which is what the empty field
      // on the settings page means.
      if (url === '') update.sentryBaseUrl = null;
      else if (!isValidSentryBaseUrl(url)) {
        return {
          error: 'invalid_sentry_base_url',
          message:
            'The Sentry base URL must be an http:// or https:// URL, for example https://sentry.io/api/0/. Leave it blank for the hosted API.',
        };
      } else update.sentryBaseUrl = url;
    }
  }

  if ('maxConcurrentSessions' in input && input['maxConcurrentSessions'] !== undefined) {
    const raw = input['maxConcurrentSessions'];
    if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      raw < MIN_CONCURRENT_SESSIONS ||
      raw > MAX_CONCURRENT_SESSIONS
    ) {
      return {
        error: 'invalid_max_concurrent_sessions',
        message: `Max concurrent sessions must be a whole number between ${MIN_CONCURRENT_SESSIONS} and ${MAX_CONCURRENT_SESSIONS}.`,
      };
    }
    update.maxConcurrentSessions = raw;
  }

  if ('agentTimeoutMinutes' in input && input['agentTimeoutMinutes'] !== undefined) {
    const raw = input['agentTimeoutMinutes'];
    if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      raw < MIN_AGENT_TIMEOUT_MINUTES ||
      raw > MAX_AGENT_TIMEOUT_MINUTES
    ) {
      return {
        error: 'invalid_agent_timeout_minutes',
        message: `The agent timeout must be a whole number of minutes between ${MIN_AGENT_TIMEOUT_MINUTES} and ${MAX_AGENT_TIMEOUT_MINUTES}.`,
      };
    }
    update.agentTimeoutMinutes = raw;
  }

  if ('prSyncIntervalMinutes' in input && input['prSyncIntervalMinutes'] !== undefined) {
    const raw = input['prSyncIntervalMinutes'];
    if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      raw < MIN_PR_SYNC_INTERVAL_MINUTES ||
      raw > MAX_PR_SYNC_INTERVAL_MINUTES
    ) {
      return {
        error: 'invalid_pr_sync_interval_minutes',
        message: `The pull request sync interval must be a whole number of minutes between ${MIN_PR_SYNC_INTERVAL_MINUTES} and ${MAX_PR_SYNC_INTERVAL_MINUTES}.`,
      };
    }
    update.prSyncIntervalMinutes = raw;
  }

  if ('prConflictIntervalMinutes' in input && input['prConflictIntervalMinutes'] !== undefined) {
    const raw = input['prConflictIntervalMinutes'];
    if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      raw < MIN_PR_CONFLICT_INTERVAL_MINUTES ||
      raw > MAX_PR_CONFLICT_INTERVAL_MINUTES
    ) {
      return {
        error: 'invalid_pr_conflict_interval_minutes',
        message: `The merge conflict scan interval must be a whole number of minutes between ${MIN_PR_CONFLICT_INTERVAL_MINUTES} and ${MAX_PR_CONFLICT_INTERVAL_MINUTES}.`,
      };
    }
    update.prConflictIntervalMinutes = raw;
  }

  if ('conflictFixEnabled' in input && input['conflictFixEnabled'] !== undefined) {
    const raw = input['conflictFixEnabled'];
    if (typeof raw !== 'boolean') {
      return {
        error: 'invalid_conflict_fix_enabled',
        message: 'The merge conflict fixer switch must be true or false.',
      };
    }
    update.conflictFixEnabled = raw;
  }

  if ('testInRunningApp' in input && input['testInRunningApp'] !== undefined) {
    const raw = input['testInRunningApp'];
    if (typeof raw !== 'boolean') {
      return {
        error: 'invalid_test_in_running_app',
        message: 'The "test in a running app" switch must be true or false.',
      };
    }
    update.testInRunningApp = raw;
  }

  const planning = parseModelField(input, 'planningModel', AGENT_MODEL_RULE);
  if ('error' in planning) return planning;
  if (planning.present) update.planningModel = planning.value;

  const build = parseModelField(input, 'buildModel', AGENT_MODEL_RULE);
  if ('error' in build) return build;
  if (build.present) update.buildModel = build.value;

  const review = parseModelField(input, 'reviewModel', AGENT_MODEL_RULE);
  if ('error' in review) return review;
  if (review.present) update.reviewModel = review.value;

  const advisor = parseModelField(input, 'advisorModel', ADVISOR_MODEL_RULE);
  if ('error' in advisor) return advisor;
  if (advisor.present) update.advisorModel = advisor.value;

  const effort = parseModelField(input, 'defaultEffort', EFFORT_RULE);
  if ('error' in effort) return effort;
  if (effort.present) update.defaultEffort = effort.value;

  if ('codeReviewDefault' in input && input['codeReviewDefault'] !== undefined) {
    const raw = input['codeReviewDefault'];
    if (typeof raw !== 'boolean') {
      return {
        error: 'invalid_code_review_default',
        message: 'The code review default must be true or false.',
      };
    }
    update.codeReviewDefault = raw;
  }

  // `null` restores the defaults; `[]` is a real choice — no buttons at all —
  // and is stored as such rather than read as "use the defaults" (US-002).
  if ('planningQuestions' in input && input['planningQuestions'] !== undefined) {
    const raw = input['planningQuestions'];
    const questions = Array.isArray(raw) ? normalizePlanningQuestions(raw) : null;
    if (raw !== null && questions === null) {
      return {
        error: 'invalid_planning_questions',
        message: `Planning questions must be a list of at most ${MAX_PLANNING_QUESTIONS} lines of text, each at most ${MAX_PLANNING_QUESTION_CHARS} characters and without line breaks. Send null to restore the defaults.`,
      };
    }
    update.planningQuestions = questions;
  }

  const name = parseIdentityField(input, 'gitAuthorName', isValidGitAuthorName, {
    error: 'invalid_git_author_name',
    message:
      'The commit author name must not be empty, must be at most 200 characters and must not contain <, > or a line break. Send null to restore the default.',
  });
  if ('error' in name) return name;
  if (name.present) update.gitAuthorName = name.value;

  const email = parseIdentityField(input, 'gitAuthorEmail', isValidGitAuthorEmail, {
    error: 'invalid_git_author_email',
    message:
      'The commit author email must look like "name@host", with no spaces or angle brackets. Send null to restore the default.',
  });
  if ('error' in email) return email;
  if (email.present) update.gitAuthorEmail = email.value;

  // The two voice provider keys follow the GitHub token exactly (voice US-001).
  const openrouter = parseSecretField(input, 'openrouterApiKey', 'invalid_openrouter_api_key');
  if ('error' in openrouter) return openrouter;
  if (openrouter.present) update.openrouterApiKey = openrouter.value;

  const elevenlabs = parseSecretField(input, 'elevenlabsApiKey', 'invalid_elevenlabs_api_key');
  if ('error' in elevenlabs) return elevenlabs;
  if (elevenlabs.present) update.elevenlabsApiKey = elevenlabs.value;

  if ('voice' in input && input['voice'] !== undefined) {
    const voice = parseVoiceSettingsUpdate(input['voice']);
    if ('error' in voice) return voice;
    update.voice = voice;
  }

  // Whether the id names an account is the service's question (400 too).
  if ('defaultClaudeAccountId' in input && input['defaultClaudeAccountId'] !== undefined) {
    const raw = input['defaultClaudeAccountId'];
    if (raw !== null && typeof raw !== 'string') {
      return {
        error: 'invalid_default_claude_account_id',
        message: 'The default Claude account must be an account id, or null to clear it.',
      };
    }
    update.defaultClaudeAccountId = raw;
  }

  if ('prAutomationClaudeAccountId' in input && input['prAutomationClaudeAccountId'] !== undefined) {
    const raw = input['prAutomationClaudeAccountId'];
    if (raw !== null && typeof raw !== 'string') {
      return {
        error: 'invalid_pr_automation_claude_account_id',
        message: 'The pull request automation account must be an account id, or null for the default.',
      };
    }
    update.prAutomationClaudeAccountId = raw;
  }

  if ('sentryClaudeAccountId' in input && input['sentryClaudeAccountId'] !== undefined) {
    const raw = input['sentryClaudeAccountId'];
    if (raw !== null && typeof raw !== 'string') {
      return {
        error: 'invalid_sentry_claude_account_id',
        message: 'The Sentry account must be an account id, or null for the default.',
      };
    }
    update.sentryClaudeAccountId = raw;
  }

  return update;
}

/**
 * A write-only key: omitted keeps the stored one, `null` removes it, and an
 * empty string is a mistake rather than a removal.
 */
function parseSecretField(
  input: Record<string, unknown>,
  key: 'openrouterApiKey' | 'elevenlabsApiKey',
  error: string,
): IdentityField | Invalid {
  if (!(key in input) || input[key] === undefined) return ABSENT;
  const raw = input[key];
  if (raw === null) return { present: true, value: null };
  if (typeof raw !== 'string') return { error, message: 'The key must be a string.' };
  const value = raw.trim();
  if (value === '') {
    return { error, message: 'The key must not be empty. Send null to remove the stored key.' };
  }
  return { present: true, value };
}

/** An absent model field is not the same as one explicitly set to `null`. */
type ModelField<M extends string> =
  | { readonly present: false }
  | { readonly present: true; readonly value: M | null };

/** Which names a model field accepts, and what it says when it gets another. */
interface ModelRule<M extends string> {
  /** What the field holds, as the rejection names it. */
  readonly noun: string;
  readonly allowed: readonly string[];
  readonly accepts: (value: string) => value is M;
  /** What clearing the field means, for the operator reading the rejection. */
  readonly cleared: string;
}

/** The three `--model` fields: any family chief-web offers, or the CLI default. */
const AGENT_MODEL_RULE: ModelRule<AgentModel> = {
  noun: 'model',
  allowed: AGENT_MODELS,
  accepts: isAgentModel,
  cleared: 'Send null to let Claude Code choose.',
};

/**
 * The `--advisor` field (US-003): the narrower {@link ADVISOR_MODELS}, because
 * the CLI refuses Haiku as an advisor and refuses it at launch. Rejecting it
 * here is what keeps an unusable advisor unsavable rather than unbuildable.
 */
const ADVISOR_MODEL_RULE: ModelRule<AdvisorModel> = {
  noun: 'model',
  allowed: ADVISOR_MODELS,
  accepts: isAdvisorModel,
  cleared: 'Send null to run without an advisor.',
};

/**
 * The default thinking effort: one of the levels `--effort` accepts. It goes
 * through the model parser because it behaves exactly like a model field —
 * omitted leaves it, `null` clears it, anything else must be on the list.
 */
const EFFORT_RULE: ModelRule<EffortLevel> = {
  noun: 'thinking effort',
  allowed: EFFORT_LEVELS,
  accepts: isEffortLevel,
  cleared: 'Send null to pass no --effort flag.',
};

/**
 * The model fields all behave alike: omitted leaves the stored value alone,
 * `null` clears it, and a string has to be one chief-web offers.
 *
 * The allowlist is the point. `--model` takes anything and only warns on a name
 * it does not know, so an unchecked typo here would not fail — it would quietly
 * run a whole build on whatever the CLI fell back to.
 */
function parseModelField<M extends string>(
  input: Record<string, unknown>,
  key: ModelKey,
  rule: ModelRule<M>,
): ModelField<M> | Invalid {
  if (!(key in input) || input[key] === undefined) return ABSENT_MODEL;
  const raw = input[key];
  if (raw === null) return { present: true, value: null };
  if (typeof raw === 'string' && rule.accepts(raw)) return { present: true, value: raw };
  return {
    error: MODEL_ERRORS[key],
    message: `The ${rule.noun} must be one of ${rule.allowed.join(', ')}. ${rule.cleared}`,
  };
}

type ModelKey =
  | 'planningModel'
  | 'buildModel'
  | 'reviewModel'
  | 'advisorModel'
  | 'defaultEffort';

const MODEL_ERRORS: Record<ModelKey, string> = {
  planningModel: 'invalid_planning_model',
  buildModel: 'invalid_build_model',
  reviewModel: 'invalid_review_model',
  advisorModel: 'invalid_advisor_model',
  defaultEffort: 'invalid_default_effort',
};

const ABSENT_MODEL: ModelField<never> = { present: false };

/** An absent field is not the same as one explicitly set to `null`. */
type IdentityField =
  | { readonly present: false }
  | { readonly present: true; readonly value: string | null };

const ABSENT: IdentityField = { present: false };

/**
 * The two git-identity fields behave alike: omitted leaves the stored value
 * alone, `null` clears it back to the runner image's default, and a string is
 * trimmed and validated first (US-006).
 */
function parseIdentityField(
  input: Record<string, unknown>,
  key: 'gitAuthorName' | 'gitAuthorEmail',
  isValid: (value: string) => boolean,
  invalid: Invalid,
): IdentityField | Invalid {
  if (!(key in input) || input[key] === undefined) return ABSENT;
  const raw = input[key];
  if (raw === null) return { present: true, value: null };
  if (typeof raw !== 'string') return invalid;
  const value = raw.trim();
  return isValid(value) ? { present: true, value } : invalid;
}

/** `null` means "no token supplied — validate the stored one". */
function parseCandidateToken(body: unknown): { token: string } | Invalid | null {
  if (body === undefined || body === null) return null;
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'invalid_body', message: 'Expected a JSON object.' };
  }
  const raw = (body as Record<string, unknown>)['token'];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    return { error: 'invalid_github_token', message: 'The token must be a string.' };
  }
  const token = raw.trim();
  return token === '' ? null : { token };
}
