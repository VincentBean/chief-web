import type { DependencyPlan, Story, StoryStatus } from '../db/index.js';
import { isTestStory } from '../prd/index.js';

/**
 * The decisions the Ralph loop makes, as pure functions (US-013).
 *
 * Which story is next, whether an iteration achieved anything, and how many
 * iterations a session is allowed are the three things that decide whether a
 * build finishes, stalls or runs away. They are kept out of the service so they
 * can be tested exhaustively without a container, a database or a clock —
 * the same reason `planReconciliation` (US-009) is a pure function.
 */

/** Consecutive fruitless iterations a story gets before the session fails. */
export const MAX_RETRIES = 2;

/** No build gets fewer than this many iterations, however short the PRD. */
export const MIN_ITERATIONS = 10;

/** Head-room over the remaining stories, for the ones that need a second pass. */
export const ITERATION_BUFFER = 0.5;

/**
 * Whether every story that is not a test story is `done` (docs/testing.md).
 * A test story tests what the others built, so it never starts before they
 * are finished, whatever priority it was given.
 */
export function onlyTestStoriesLeft(stories: readonly Story[]): boolean {
  return stories.every((story) => story.status === 'done' || isTestStory(story.storyId));
}

/**
 * The next story to run: the lowest priority number that is not `done`, with
 * the story id breaking ties so the order never depends on row insertion.
 * A test story waits until it is the only kind left. `null` means the PRD is
 * finished.
 */
export function selectNextStory(stories: readonly Story[]): Story | null {
  const testsMayRun = onlyTestStoriesLeft(stories);
  let next: Story | null = null;
  for (const story of stories) {
    if (story.status === 'done') continue;
    if (!testsMayRun && isTestStory(story.storyId)) continue;
    if (next === null || story.priority < next.priority || (story.priority === next.priority && story.storyId < next.storyId)) {
      next = story;
    }
  }
  return next;
}

/**
 * The stories a parallel build may start now (async stories US-004).
 *
 * `active` holds the ids of stories whose agent is working or being merged;
 * they take a place under `limit`. `waiting` holds the ids of stories whose
 * agent is blocked on an open `ask_operator` question: they are not started
 * again, but they do not take a place, so another story may run in theirs.
 * `blocked` holds the ids of stories that used up their retries (US-010);
 * neither they nor anything depending on them is started, since a blocked
 * story is never `done`.
 *
 * A story qualifies when it is not `done`, in none of those lists, and every
 * story it depends on is `done`. A dependency on a story that is no longer in
 * the PRD counts as satisfied: there is nothing left to wait for. A story
 * missing from `plan` has no dependencies. A test story (docs/testing.md)
 * also waits until every other story is `done`, and no other story ever
 * waits for one.
 *
 * Qualifying stories come lowest priority number first, story id breaking
 * ties, and no more than `limit - active.length` of them. A limit lowered below
 * the number running returns nothing; stopping anyone is not this function's
 * call.
 */
export function selectRunnableStories(
  stories: readonly Story[],
  plan: DependencyPlan,
  active: readonly string[],
  waiting: readonly string[],
  limit: number,
  blocked: readonly string[] = [],
): Story[] {
  const free = limit - active.length;
  if (free <= 0) return [];
  const statusOf = new Map(stories.map((story) => [story.storyId, story.status]));
  const excluded = new Set([...active, ...waiting, ...blocked]);
  const testsMayRun = onlyTestStoriesLeft(stories);
  return stories
    .filter(
      (story) =>
        story.status !== 'done' &&
        !excluded.has(story.storyId) &&
        (testsMayRun || !isTestStory(story.storyId)) &&
        (plan.get(story.storyId) ?? []).every((dependency) => {
          // Nothing waits for a test story: it waits for everything else, so
          // a story the analysis made depend on one would never start.
          if (!isTestStory(story.storyId) && isTestStory(dependency)) return true;
          const status = statusOf.get(dependency);
          return status === undefined || status === 'done';
        }),
    )
    .sort((a, b) => a.priority - b.priority || (a.storyId < b.storyId ? -1 : a.storyId > b.storyId ? 1 : 0))
    .slice(0, free);
}


export function remainingStories(stories: readonly Story[]): number {
  return stories.filter((story) => story.status !== 'done').length;
}

/**
 * How many iterations a build may spend: the outstanding stories plus a 50%
 * buffer, never fewer than {@link MIN_ITERATIONS}. It is a runaway guard, not a
 * budget — a loop that needs more than one and a half passes over its own PRD
 * is not converging, and stopping it is cheaper than letting it churn.
 */
export function iterationCap(remaining: number): number {
  return Math.max(MIN_ITERATIONS, Math.ceil(Math.max(remaining, 0) * (1 + ITERATION_BUFFER)));
}

/** What an iteration changed in the world chief-web can observe. */
export interface IterationChange {
  /** The story's `**Status:**` is not what the loop left it at. */
  readonly statusChanged: boolean;
  /** A commit that was not there before the iteration ran. */
  readonly committed: boolean;
  /** The new HEAD, when there is one; `null` otherwise. */
  readonly commitSha: string | null;
  /**
   * The iteration counts as a failed attempt: it produced nothing at all, or
   * it ran out of time without finishing its story (US-019).
   */
  readonly stalled: boolean;
  /** The iteration was cut short by the agent timeout. */
  readonly timedOut: boolean;
}

/**
 * Did anything happen?
 *
 * `before` is the status the loop itself wrote before starting the agent (it
 * marks the story `in-progress`, as chief does), not the status the story had
 * when it was picked — otherwise the loop would read its own write as progress.
 * A story that vanished from the PRD counts as a change: the file was edited,
 * which is something, and the next iteration will pick whatever is left.
 *
 * An iteration that ran out of time is a failed attempt whatever it left
 * behind (US-019): the agent was cut off mid-thought, so its story is not
 * finished, and a loop that kept going as if it were would spend the whole
 * iteration budget on an agent that cannot finish. The one exception is a
 * story the timed-out agent had already marked `done` — that is a finished
 * story, and there is nothing left for a retry to do.
 */
export function classifyIteration(
  before: StoryStatus,
  after: StoryStatus | null,
  headBefore: string | null,
  headAfter: string | null,
  timedOut = false,
): IterationChange {
  const statusChanged = after === null || after !== before;
  const committed = headAfter !== null && headAfter !== headBefore;
  return {
    statusChanged,
    committed,
    commitSha: committed ? headAfter : null,
    stalled: timedOut ? after !== 'done' : !statusChanged && !committed,
    timedOut,
  };
}
