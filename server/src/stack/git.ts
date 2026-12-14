import type { ExecOutput, ExecSpec } from '../docker/index.js';
import { CONTAINER_REPO_DIR, type SessionExecutor } from '../sessions/index.js';

/**
 * The git half of building after another session
 * (docs/sessions.md#building-after-another-session).
 *
 * Two scripts, each run inside the session's own container like the clone and
 * the push, with every branch name passed in the environment so nothing a
 * session is called is ever parsed as shell:
 *
 * - **stack** puts the feature branch on top of the parent's branch when the
 *   first build starts. The branch was cut from the base branch at setup, long
 *   before the parent was built, and nothing has been pushed from it yet, so
 *   moving it rewrites nothing anyone else has seen.
 * - **catch up** merges the PR target into the feature branch once the parent
 *   is merged. A merge rather than a rebase, because the branch is pushed and
 *   has an open pull request: chief-web never force-pushes. After it, the pull
 *   request shows only this session's changes, even when the parent was
 *   squash-merged.
 */

/** How much of git's output is kept for the operator. */
const MAX_OUTPUT_CHARS = 8000;

/** The exit code the catch-up uses for "the merge conflicts". */
export const CATCH_UP_CONFLICT_EXIT = 3;

/**
 * Replays whatever the feature branch has on top of the base onto the parent's
 * branch. Usually that is nothing (`.chief/` is never committed), and the
 * rebase simply moves the branch. A commit that does not apply is aborted and
 * reported, never half-applied.
 */
export const STACK_SCRIPT = `set -e
cd "$CHIEF_REPO_DIR"
if [ "$CHIEF_ONTO_BRANCH" = "$CHIEF_BASE_BRANCH" ]; then
    git fetch --quiet origin "$CHIEF_BASE_BRANCH"
else
    git fetch --quiet origin "$CHIEF_ONTO_BRANCH" "$CHIEF_BASE_BRANCH"
fi
git checkout --quiet "$CHIEF_FEATURE_BRANCH"
if ! git rebase --onto "origin/$CHIEF_ONTO_BRANCH" "origin/$CHIEF_BASE_BRANCH" "$CHIEF_FEATURE_BRANCH"; then
    git rebase --abort >/dev/null 2>&1 || true
    echo "chief-web: the commits on $CHIEF_FEATURE_BRANCH do not apply on top of $CHIEF_ONTO_BRANCH" >&2
    exit 1
fi
git rev-parse HEAD`;

/**
 * Brings the clone up to what `origin` has of the feature branch (a review's
 * feedback run or a conflict fix may have pushed from another container), then
 * merges the PR target in. A conflict is aborted and reported with its own
 * exit code: the conflict scan resolves it once the pull request targets the
 * PR target.
 */
export const CATCH_UP_SCRIPT = `set -e
cd "$CHIEF_REPO_DIR"
git fetch --quiet origin "$CHIEF_TARGET_BRANCH"
git checkout --quiet "$CHIEF_FEATURE_BRANCH"
if git fetch --quiet origin "$CHIEF_FEATURE_BRANCH" 2>/dev/null; then
    git merge --ff-only --quiet "origin/$CHIEF_FEATURE_BRANCH" 2>/dev/null || true
fi
if git merge-base --is-ancestor "origin/$CHIEF_TARGET_BRANCH" HEAD; then
    echo "chief-web: $CHIEF_FEATURE_BRANCH already contains $CHIEF_TARGET_BRANCH"
    exit 0
fi
if git merge --no-edit "origin/$CHIEF_TARGET_BRANCH"; then
    exit 0
fi
git merge --abort >/dev/null 2>&1 || true
exit ${String(CATCH_UP_CONFLICT_EXIT)}`;

export interface StackInput {
  readonly featureBranch: string;
  /** The branch the session was cut from at setup. */
  readonly baseBranch: string;
  /** The branch to put it on top of: the parent's, or the base when the parent is merged. */
  readonly ontoBranch: string;
  readonly timeoutMs: number;
}

export interface CatchUpInput {
  readonly featureBranch: string;
  /** The PR target, which the parent was merged into. */
  readonly targetBranch: string;
  readonly timeoutMs: number;
}

export interface GitStepResult {
  readonly ok: boolean;
  /** True when the catch-up merge conflicted and was aborted. */
  readonly conflicted: boolean;
  readonly message: string;
  readonly output: string;
}

export function stackExecSpec(input: StackInput): ExecSpec {
  return {
    cmd: ['/bin/sh', '-c', STACK_SCRIPT],
    env: [
      `CHIEF_REPO_DIR=${CONTAINER_REPO_DIR}`,
      `CHIEF_FEATURE_BRANCH=${input.featureBranch}`,
      `CHIEF_BASE_BRANCH=${input.baseBranch}`,
      `CHIEF_ONTO_BRANCH=${input.ontoBranch}`,
    ],
    workingDir: CONTAINER_REPO_DIR,
  };
}

export function catchUpExecSpec(input: CatchUpInput): ExecSpec {
  return {
    cmd: ['/bin/sh', '-c', CATCH_UP_SCRIPT],
    env: [
      `CHIEF_REPO_DIR=${CONTAINER_REPO_DIR}`,
      `CHIEF_FEATURE_BRANCH=${input.featureBranch}`,
      `CHIEF_TARGET_BRANCH=${input.targetBranch}`,
    ],
    workingDir: CONTAINER_REPO_DIR,
  };
}

/** Puts the feature branch on top of `ontoBranch`. Never throws for a git failure. */
export async function runStack(
  exec: SessionExecutor,
  container: string,
  input: StackInput,
): Promise<GitStepResult> {
  const result = await exec.runExec(container, stackExecSpec(input), input.timeoutMs);
  if (result.timedOut) {
    return failure(result, `Putting "${input.featureBranch}" on top of "${input.ontoBranch}" timed out.`);
  }
  if (result.exitCode !== 0) {
    return failure(
      result,
      `"${input.featureBranch}" could not be put on top of "${input.ontoBranch}" (git exited ${String(result.exitCode)}).`,
    );
  }
  return {
    ok: true,
    conflicted: false,
    message: `"${input.featureBranch}" now starts from "${input.ontoBranch}".`,
    output: output(result),
  };
}

/** Merges the PR target into the feature branch. Never throws for a git failure. */
export async function runCatchUp(
  exec: SessionExecutor,
  container: string,
  input: CatchUpInput,
): Promise<GitStepResult> {
  const result = await exec.runExec(container, catchUpExecSpec(input), input.timeoutMs);
  if (result.timedOut) {
    return failure(result, `Merging "${input.targetBranch}" into "${input.featureBranch}" timed out.`);
  }
  if (result.exitCode === CATCH_UP_CONFLICT_EXIT) {
    return {
      ok: false,
      conflicted: true,
      message: `Merging "${input.targetBranch}" into "${input.featureBranch}" conflicts; the merge was aborted.`,
      output: output(result),
    };
  }
  if (result.exitCode !== 0) {
    return failure(
      result,
      `Merging "${input.targetBranch}" into "${input.featureBranch}" failed (git exited ${String(result.exitCode)}).`,
    );
  }
  return {
    ok: true,
    conflicted: false,
    message: `Merged "${input.targetBranch}" into "${input.featureBranch}".`,
    output: output(result),
  };
}

function failure(result: ExecOutput, message: string): GitStepResult {
  return { ok: false, conflicted: false, message, output: output(result) };
}

/** git says everything interesting on stderr; stdout is only a fallback. */
function output(result: Pick<ExecOutput, 'stdout' | 'stderr'>): string {
  const text = `${result.stderr.trim()}\n${result.stdout.trim()}`.trim();
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n… (truncated)` : text;
}
