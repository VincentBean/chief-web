/**
 * The test story (docs/testing.md): the last story of a PRD, which starts the
 * app, tries the change in a browser, fixes what is broken and reports.
 *
 * It is told apart by its id, `TEST-001`, rather than by a field of its own:
 * the id already fits chief's story heading (`### TEST-001: …`), so a PRD with
 * one parses everywhere a PRD without one does, and a planner only has to be
 * told one more id.
 */

/** The id a planner gives the test story. */
export const TEST_STORY_ID = 'TEST-001';

const TEST_STORY_PATTERN = /^TEST-\d+$/i;

/** Whether `storyId` is a test story: `TEST-` and a number. */
export function isTestStory(storyId: string): boolean {
  return TEST_STORY_PATTERN.test(storyId);
}
