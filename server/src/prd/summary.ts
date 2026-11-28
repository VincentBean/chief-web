/**
 * The PRD's `## TL;DR`: a few plain sentences, written by the planner at the
 * top of the PRD, saying what will be built. The draft panel shows it above
 * the questions, so the operator knows what they are deciding about.
 *
 * It lives in the PRD itself rather than on the draft row, so it stays true
 * however the PRD changes: a round of answers, a revision, or an edit in the
 * planning terminal.
 */

/** How much of the section is kept; a summary, not a second PRD. */
export const MAX_PRD_SUMMARY_CHARS = 1500;

const SUMMARY_HEADING = /^##\s+(?:tl;?\s?dr|summary)\s*:?\s*$/i;

/** The text under the PRD's `## TL;DR` heading, or `null` when there is none. */
export function prdSummary(markdown: string): string | null {
  const lines = markdown.replace(/\r/g, '').split('\n');
  const start = lines.findIndex((line) => SUMMARY_HEADING.test(line.trim()));
  if (start === -1) return null;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line.trim())) break;
    body.push(line);
  }
  const text = body.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (text === '') return null;
  return text.length <= MAX_PRD_SUMMARY_CHARS ? text : `${text.slice(0, MAX_PRD_SUMMARY_CHARS - 1).trimEnd()}…`;
}
