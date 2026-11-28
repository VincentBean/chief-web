import { type Response, Router } from 'express';

import type { Database } from '../db/index.js';
import {
  type DraftAnswer,
  MAX_CONTEXT_LENGTH,
  MAX_DRAFT_ANSWER_CHARS,
  type PlanningDraftService,
  type PlanningDraftView,
  PlanningError,
  type PlanningService,
  type PlanningView,
} from '../planning/index.js';
import { getPlanningQuestions } from '../settings/index.js';

/**
 * What every planning endpoint answers: the service's view plus the standard
 * questions from Settings, read per request so a change shows on the next poll.
 */
export interface PlanningPayload extends PlanningView {
  readonly questions: string[];
  /** The headless draft (headless planning A4); `null` when there is none. */
  readonly draft: PlanningDraftView | null;
}

/** The most answers one round may carry; the planner asks at most six. */
const MAX_ANSWERS = 20;

/** A rejected request body: an error code plus something to show the operator. */
interface Invalid {
  readonly error: string;
  readonly message: string;
}

/**
 * The planning terminal of a pending session (US-011).
 *
 * `GET` is polled by the session page, so it answers the two things that change
 * on their own — whether `claude` is still running and whether `prd.md` exists
 * and parses — without touching Docker. `POST` starts the conversation (or
 * resumes it with chief's edit prompt once a PRD exists) and `DELETE` ends it.
 *
 * `POST` with `intent: 'decide'` opens the other conversation this terminal
 * can hold (decisions US-009): a read-only `claude` on a session whose build
 * is waiting for an answer. Same terminal, same container, same lock — which
 * is exactly why it is this route and not one of its own.
 */
export function createPlanningRouter(
  planning: PlanningService,
  db: Database,
  drafts: PlanningDraftService | null = null,
): Router {
  const router = Router();
  const payload = (view: PlanningView): PlanningPayload => ({
    ...view,
    questions: getPlanningQuestions(db),
    draft: drafts?.view(view.sessionId) ?? null,
  });
  /** The draft endpoints answer the whole planning payload, so one poll shape serves all. */
  const draftRoute = (handler: (sessionId: string, body: Record<string, unknown>) => Invalid | null, status = 200) =>
    (req: { params: { id: string }; body: unknown }, res: Response): void => {
      if (drafts === null) {
        res.status(404).json({ error: 'drafts_unavailable', message: 'Headless planning is not available.' });
        return;
      }
      const body = req.body ?? {};
      if (typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'invalid_body', message: 'Expected a JSON object.' });
        return;
      }
      try {
        const invalid = handler(req.params.id, body as Record<string, unknown>);
        if (invalid !== null) {
          res.status(400).json(invalid);
          return;
        }
        res.status(status).json(payload(planning.status(req.params.id)));
      } catch (cause: unknown) {
        respondWithFailure(res, cause);
      }
    };

  // "Draft it for me" (headless planning A4).
  router.post(
    '/sessions/:id/planning/draft',
    draftRoute((sessionId, body) => {
      const context = parseContext(body['context']);
      if ('error' in context) return context;
      drafts?.begin(sessionId, context);
      return null;
    }, 201),
  );

  router.post(
    '/sessions/:id/planning/answers',
    draftRoute((sessionId, body) => {
      const answers = parseAnswers(body['answers']);
      if ('error' in answers) return answers;
      const note = body['note'];
      if (note !== undefined && note !== null && typeof note !== 'string') {
        return { error: 'invalid_note', message: 'note must be a string.' };
      }
      if (typeof note === 'string' && note.length > MAX_CONTEXT_LENGTH) {
        return { error: 'note_too_long', message: `Keep the note under ${String(MAX_CONTEXT_LENGTH)} characters.` };
      }
      drafts?.answer(sessionId, answers.answers, typeof note === 'string' ? note : null);
      return null;
    }),
  );

  router.post(
    '/sessions/:id/planning/revise',
    draftRoute((sessionId, body) => {
      const note = body['note'];
      if (typeof note !== 'string' || note.trim() === '') {
        return { error: 'invalid_note', message: 'Say what should change.' };
      }
      drafts?.revise(sessionId, note);
      return null;
    }),
  );

  router.post(
    '/sessions/:id/planning/draft/retry',
    draftRoute((sessionId) => {
      drafts?.retry(sessionId);
      return null;
    }),
  );

  router.get('/sessions/:id/planning', (req, res) => {
    try {
      res.status(200).json(payload(planning.status(req.params.id)));
    } catch (cause: unknown) {
      respondWithFailure(res, cause);
    }
  });

  router.post('/sessions/:id/planning', (req, res) => {
    const parsed = parseStart(req.body);
    if ('error' in parsed) {
      res.status(400).json(parsed);
      return;
    }

    planning
      .start(req.params.id, parsed)
      .then((view) => res.status(201).json(payload(view)))
      .catch((cause: unknown) => respondWithFailure(res, cause));
  });

  router.delete('/sessions/:id/planning', (req, res) => {
    planning
      .stop(req.params.id)
      .then((view) => res.status(200).json(payload(view)))
      .catch((cause: unknown) => respondWithFailure(res, cause));
  });

  return router;
}

function respondWithFailure(res: Response, cause: unknown): void {
  if (cause instanceof PlanningError) {
    res.status(cause.status).json({ error: cause.code, message: cause.message });
    return;
  }
  res.status(500).json({ error: 'planning_request_failed', message: String(cause) });
}

/**
 * The body is optional: `{}` starts planning with chief's default context.
 * `stopVoiceAgent: true` is the operator's yes to closing the session's
 * voice agent first (voice US-025).
 */
function parseStart(
  body: unknown,
): { intent?: 'plan' | 'decide'; context?: string; stopVoiceAgent?: boolean } | Invalid {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'invalid_body', message: 'Expected a JSON object.' };
  }

  const stop = (body as Record<string, unknown>)['stopVoiceAgent'];
  if (stop !== undefined && typeof stop !== 'boolean') {
    return { error: 'invalid_stop_voice_agent', message: 'stopVoiceAgent must be a boolean.' };
  }
  // Which conversation to open (decisions US-009); absent means planning, as
  // every caller meant before there was anything else to open.
  const intent = (body as Record<string, unknown>)['intent'];
  if (intent !== undefined && intent !== 'plan' && intent !== 'decide') {
    return { error: 'invalid_intent', message: "intent must be 'plan' or 'decide'." };
  }
  const context = parseContext((body as Record<string, unknown>)['context']);
  if ('error' in context) return context;
  return {
    ...context,
    ...(intent === 'decide' ? { intent } : {}),
    ...(stop === true ? { stopVoiceAgent: true } : {}),
  };
}

function parseContext(raw: unknown): { context?: string } | Invalid {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'string') {
    return { error: 'invalid_context', message: 'context must be a string.' };
  }
  const context = raw.trim();
  if (context.length > MAX_CONTEXT_LENGTH) {
    return {
      error: 'context_too_long',
      message: `Keep the description under ${MAX_CONTEXT_LENGTH} characters.`,
    };
  }
  return context === '' ? {} : { context };
}

function parseAnswers(raw: unknown): { answers: DraftAnswer[] } | Invalid {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ANSWERS) {
    return { error: 'invalid_answers', message: 'answers must be a non-empty list.' };
  }
  const answers: DraftAnswer[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) {
      return { error: 'invalid_answers', message: 'Each answer must be an object.' };
    }
    const { questionId, answer } = entry as Record<string, unknown>;
    if (typeof questionId !== 'string' || questionId === '' || typeof answer !== 'string') {
      return { error: 'invalid_answers', message: 'Each answer needs a questionId and an answer.' };
    }
    if (answer.length > MAX_DRAFT_ANSWER_CHARS) {
      return { error: 'answer_too_long', message: `Keep each answer under ${String(MAX_DRAFT_ANSWER_CHARS)} characters.` };
    }
    answers.push({ questionId, answer });
  }
  return { answers };
}
