/**
 * Where a session's PRD lives inside its clone (US-011, moved here by US-012).
 *
 * The path is part of chief's format, not of the planning prompt, so it lives
 * next to the parser: the planning prompt names it, the readiness check reads
 * it, and neither has to know about the other.
 */

/** Directory holding every PRD of a repository, relative to the clone. */
export const PRD_ROOT = '.chief/prds';

/** `.chief/prds/<session name>`, relative to the repository root. */
export function prdDirFor(sessionName: string): string {
  return `${PRD_ROOT}/${sessionName}`;
}

/** `.chief/prds/<session name>/prd.md`, relative to the repository root. */
export function prdPathFor(sessionName: string): string {
  return `${prdDirFor(sessionName)}/prd.md`;
}

/**
 * `.chief/prds/<session name>/progress.md`, relative to the repository root.
 *
 * chief's own `prd.ProgressPath` is "next to the PRD"; the build loop (US-013)
 * inlines this file into every prompt and the agent appends its learnings to it,
 * so the path is part of the format exactly like `prd.md` is.
 */
export function progressPathFor(sessionName: string): string {
  return `${prdDirFor(sessionName)}/progress.md`;
}

/**
 * `.chief/prds/<session name>/agent.log`, relative to the repository root.
 *
 * Where the build loop appends everything its agents print (US-016). It sits
 * next to the PRD and the progress file for the same reason they do: a session's
 * whole record is one directory, so it travels with the clone and survives the
 * container, the server and the browser tab that watched it being written.
 */
export function agentLogPathFor(sessionName: string): string {
  return `${prdDirFor(sessionName)}/agent.log`;
}

/**
 * `.chief/prds/<session name>/screenshots`, relative to the repository root.
 *
 * Where a voice session agent's browser screenshots land (voice feedback
 * US-011): Playwright MCP's `--output-dir`, and the directory the planning
 * prompt tells the agent to name its screenshots into. The PRD links them as
 * `screenshots/<file>`, relative to itself.
 */
export function screenshotsDirFor(sessionName: string): string {
  return `${prdDirFor(sessionName)}/screenshots`;
}

/**
 * `.chief/prds/<session name>/test`, relative to the repository root.
 *
 * Where a test story leaves its `report.json` and screenshots
 * (docs/testing.md): Playwright MCP's `--output-dir` for that story, always
 * the clone's copy even when the story runs in a worktree, so the server finds
 * them in one place. Like everything under `.chief/` it is never committed.
 */
export function testRunDirFor(sessionName: string): string {
  return `${prdDirFor(sessionName)}/test`;
}

/** `report.json` in {@link testRunDirFor}. */
export function testReportPathFor(sessionName: string): string {
  return `${testRunDirFor(sessionName)}/report.json`;
}
