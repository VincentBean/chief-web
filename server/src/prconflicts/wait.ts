import type { PrConflictFixFailureStage } from '../db/index.js';
import { pause } from '../lib/pause.js';
import type { ConflictFixLookup, ConflictFixPhase, PrConflictFixView } from './fix.js';
import type { ConflictScan } from './service.js';

/**
 * Fixing one pull request's conflicts and answering when it is over, for
 * Merge all.
 *
 * Nothing here resolves anything: the fix is started through `fixNow`, the
 * entry point of the page's **Fix conflicts** button, and then only watched.
 * The agent's authority is therefore exactly what `fix.ts` gives it.
 */

/** How asking for a fix, and waiting for it, ended. `message` is a sentence to show. */
export type ConflictFixResult =
  /** The conflicts are gone. */
  | {
      readonly outcome: 'resolved';
      /** False when there was nothing to fix, so nothing was pushed. */
      readonly fixed: boolean;
      readonly mergeSha: string | null;
      readonly message: string;
    }
  | {
      readonly outcome: 'failed';
      readonly stage: PrConflictFixFailureStage | null;
      readonly message: string;
      /** Everything the fixer wrote down, one paragraph per attempt. */
      readonly detail: string | null;
    }
  /**
   * The fix ended without a result: the branch moved under it, or Claude's
   * usage limit was reached. Both drop the row, so they look the same here.
   * Asking again tells them apart: a hold refuses with `usage_limit_hold`.
   */
  | { readonly outcome: 'dropped'; readonly message: string }
  /** `fixNow` would not start one, for a reason waiting does not change. */
  | { readonly outcome: 'refused'; readonly code: string; readonly message: string }
  /** `fixNow` kept refusing for a passing reason until the wait was over. */
  | { readonly outcome: 'timed-out'; readonly code: string; readonly message: string }
  /** `signal` or `keepWaiting` ended the wait. A fix that was running goes on by itself. */
  | { readonly outcome: 'stopped'; readonly message: string };

export interface ConflictFixWaitOptions {
  /** How long to wait between looks at the fix, and between tries to start it. */
  readonly pollMs?: number;
  /**
   * How long to keep trying to start. A fix that runs is followed for as long
   * as it takes: its attempts and the agent timeout already bound it.
   */
  readonly waitMs?: number;
  /** Aborting it ends the wait at once: no new fix is started, a running one is left alone. */
  readonly signal?: AbortSignal;
  /** Asked after every pause; answering false ends the wait the same way. */
  readonly keepWaiting?: () => Promise<boolean>;
  /** Hears what the fix is doing, or why it could not start yet, as a sentence to show. */
  readonly onProgress?: (message: string) => void;
}

const PHASES: Readonly<Record<ConflictFixPhase, string>> = {
  starting: 'starting the container',
  'checking-out': 'checking out the branch',
  merging: 'merging the target branch in',
  resolving: 'Claude Code is resolving the conflicts',
  verifying: 'verifying the resolution',
  pushing: 'pushing the resolution',
};

/** Refusals that pass by themselves. */
const WORTH_WAITING: ReadonlySet<string> = new Set([
  'no_free_slot',
  'mergeability_unknown',
  'run_already_active',
]);

/** Has a pull request's conflicts fixed, or joins the fix already running on it, and waits for the end. */
export async function fixConflictsAndWait(
  scan: Pick<ConflictScan, 'fixNow'>,
  fixes: ConflictFixLookup,
  repositoryId: string,
  prNumber: number,
  options: ConflictFixWaitOptions = {},
): Promise<ConflictFixResult> {
  const pollMs = options.pollMs ?? 15_000;
  const waitMs = options.waitMs ?? 30 * 60_000;
  const deadline = Date.now() + waitMs;

  for (;;) {
    if (options.signal?.aborted === true) return stopped(prNumber);
    const started = await scan.fixNow(repositoryId, prNumber);
    if (started.ok || started.code === 'fix_already_active') {
      return follow(fixes, repositoryId, prNumber, pollMs, options);
    }
    if (started.code === 'no_conflicts') {
      return { outcome: 'resolved', fixed: false, mergeSha: null, message: started.reason };
    }
    if (!WORTH_WAITING.has(started.code)) {
      return { outcome: 'refused', code: started.code, message: started.reason };
    }
    if (Date.now() >= deadline) {
      return {
        outcome: 'timed-out',
        code: started.code,
        message:
          `The conflict fix of #${String(prNumber)} could not be started within ` +
          `${String(Math.round(waitMs / 60_000))} minutes: ${started.reason}`,
      };
    }
    options.onProgress?.(started.reason);
    if (!(await waited(pollMs, options))) return stopped(prNumber);
  }
}

/** Pauses, and answers whether to go on waiting. */
async function waited(pollMs: number, options: ConflictFixWaitOptions): Promise<boolean> {
  await pause(pollMs, options.signal);
  if (options.signal?.aborted === true) return false;
  return (await options.keepWaiting?.()) ?? true;
}

function stopped(prNumber: number): ConflictFixResult {
  return { outcome: 'stopped', message: `The conflict fix of #${String(prNumber)} is no longer waited for.` };
}

async function follow(
  fixes: ConflictFixLookup,
  repositoryId: string,
  prNumber: number,
  pollMs: number,
  options: ConflictFixWaitOptions,
): Promise<ConflictFixResult> {
  const number = `#${String(prNumber)}`;
  let fix = fixes.find(repositoryId, prNumber);
  // `running` rather than `status`: it stays true until the fixer has let go of
  // the pull request, and a `running` row nobody drives would never end.
  while (fix?.running === true) {
    options.onProgress?.(progressOf(fix));
    if (!(await waited(pollMs, options))) return stopped(prNumber);
    fix = fixes.find(repositoryId, prNumber);
  }

  if (fix === null) {
    return {
      outcome: 'dropped',
      message:
        `The conflict fix of ${number} stopped without a result: its branch moved while it ran, ` +
        'or Claude’s usage limit was reached.',
    };
  }
  if (fix.status === 'succeeded') {
    return {
      outcome: 'resolved',
      fixed: true,
      mergeSha: fix.mergeSha,
      message: `The merge conflicts of ${number} were resolved and pushed.`,
    };
  }
  const at = fix.failureStageLabel === null ? '' : ` at ${fix.failureStageLabel}`;
  // The first paragraph sums the run up; the rest is one per attempt.
  const summary = fix.lastError?.split('\n\n')[0] ?? 'It ended without saying why.';
  return {
    outcome: 'failed',
    stage: fix.failureStage,
    message: `The conflict fix of ${number} failed${at}: ${summary}`,
    detail: fix.lastError,
  };
}

function progressOf(fix: PrConflictFixView): string {
  const phase = fix.phase === null ? 'running' : PHASES[fix.phase];
  return `Conflict fix, attempt ${String(fix.attempts)}: ${phase}.`;
}
