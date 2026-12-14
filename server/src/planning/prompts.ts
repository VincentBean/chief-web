import type { EffortLevel } from '../db/index.js';
import { prdDirFor, screenshotsDirFor } from '../prd/index.js';
import { CONTAINER_REPO_DIR } from '../sessions/index.js';
import { EDIT_PROMPT_TEMPLATE, INIT_PROMPT_TEMPLATE } from './templates.js';

/**
 * The prompt the planning terminal starts `claude` with (US-011).
 *
 * `chief new` runs `claude "<init prompt>"` in the repository, and `chief edit`
 * runs `claude "<edit prompt>"` once a `prd.md` exists. chief-web does the same
 * thing in the session container, so the conversation — clarifying questions
 * with lettered options, then a PRD in chief's exact format — is identical.
 */

/**
 * Which prompt a planning terminal was started with.
 *
 * `create` and `edit` are chief's two: a PRD written from scratch, or an
 * existing one changed. `decide` is chief-web's own (decisions US-009) — a
 * terminal opened on a session whose *build* is waiting for an answer, to work
 * the question out rather than to plan anything.
 */
export type PlanningMode = 'create' | 'edit' | 'decide';

/**
 * The two modes that write a PRD, which is every mode but `decide`. Named so
 * the prompt builders that only make sense for a PRD cannot be handed the
 * one that does not write anything.
 */
export type PrdPlanningMode = Exclude<PlanningMode, 'decide'>;

/** chief's own wording when `chief new` is given no context argument. */
export const DEFAULT_CONTEXT = 'No additional context provided. Ask the user what they want to build.';

/** How much operator-supplied context is passed through to the agent. */
export const MAX_CONTEXT_LENGTH = 4000;

/**
 * The absolute PRD directory *inside* the container, which is what the prompt
 * has to name: the agent's working directory is the clone, but chief passes an
 * absolute path and an absolute one cannot be misread.
 */
export function containerPrdDir(sessionName: string): string {
  return `${CONTAINER_REPO_DIR}/${prdDirFor(sessionName)}`;
}

export interface PlanningPromptInput {
  readonly sessionName: string;
  readonly featureBranch: string;
  readonly repositoryName: string;
  /** Free text from the operator describing what should be built. */
  readonly context?: string | undefined;
  /**
   * The session's feedback (voice feedback sessions US-001): when present the
   * conversation plans a fix for it rather than asking what to build.
   */
  readonly feedback?: string | null | undefined;
  /**
   * Whether the PRD should end with the test story (docs/testing.md):
   * "Test in a running app" in Settings. Absent means no.
   */
  readonly testStory?: boolean | undefined;
  /**
   * The unmerged session this one builds after
   * (docs/sessions.md#building-after-another-session): its work is not in the
   * code the planner reads, but it will be in the branch this one builds on.
   */
  readonly buildsAfter?: BuildsAfter | null | undefined;
}

/** The session a session builds after, as its planner is told about it. */
export interface BuildsAfter {
  readonly name: string;
  readonly featureBranch: string;
  /** The `# PRD:` title of its plan, when it has one that parses. */
  readonly project: string | null;
  /** Its stories as `US-001: Title`, when it has a plan that parses. */
  readonly stories: readonly string[];
}

/** What a feedback session's context slot says instead of chief's default sentence. */
export const FEEDBACK_CONTEXT =
  'This is a feedback session: the operator reported a problem, quoted in the section ' +
  '"chief-web: this session starts from feedback" below. Plan a fix for it.';

/** The heading of the block {@link feedbackBlock} appends; present at most once in a prompt. */
export const FEEDBACK_BLOCK_HEADING = '## chief-web: this session starts from feedback';

/**
 * chief's init prompt with the PRD directory and context substituted.
 *
 * The context slot is chief's own extension point, so the session's identity
 * goes there rather than into the body of the prompt: the agent is told which
 * session and branch it is planning for, followed by whatever the operator
 * typed (or chief's default sentence when they typed nothing).
 */
export function initPlanningPrompt(input: PlanningPromptInput): string {
  const prompt = INIT_PROMPT_TEMPLATE.replaceAll(
    '{{PRD_DIR}}',
    containerPrdDir(input.sessionName),
  ).replaceAll('{{CONTEXT}}', planningContext(input));
  return prompt + formatRules(input.sessionName) + (input.testStory === true ? testStoryRules() : '');
}

/** chief's edit prompt, used once `prd.md` exists. */
export function editPlanningPrompt(sessionName: string, testStory = false): string {
  return (
    EDIT_PROMPT_TEMPLATE.replaceAll('{{PRD_DIR}}', containerPrdDir(sessionName)) +
    formatRules(sessionName) +
    (testStory ? testStoryRules() : '')
  );
}

/**
 * The one thing chief's own prompts leave implicit: the `**Status:**` line.
 *
 * chief writes statuses itself when it converts a PRD, so its prompts never
 * mention them. chief-web reads `prd.md` as written — the parser in `prd/` is
 * the only thing standing between planning and the build loop — so the exact
 * shape of a story is spelled out here, on top of the ported prompt rather than
 * inside it, which keeps the ported text comparable with chief's.
 */
function formatRules(sessionName: string): string {
  return `

---

## chief-web: the exact story format

chief-web parses \`${containerPrdDir(sessionName)}/prd.md\` itself, so every user story must be
written exactly like this, with no extra fields between the heading and the criteria:

\`\`\`markdown
### US-001: Short title
**Status:** todo
**Priority:** 1
**Description:** As a <user>, I want <feature> so that <benefit>.

**Acceptance Criteria:**
- [ ] A specific, verifiable criterion
- [ ] Typecheck passes
\`\`\`

Rules chief-web enforces when it reads the file:

- Story headings are \`### US-xxx: Title\` with a three-digit, unique id. Never renumber an id that
  is already in the file. The one exception is the test story, \`### TEST-001: …\`.
  Write one only when the rules for it are given below.
- \`**Status:**\` is one of \`todo\`, \`in-progress\` or \`done\`. Write \`todo\` for every new story.
- \`**Priority:**\` is a number greater than 0, lowest first, and no two stories share one.
- Acceptance criteria are checkboxes — \`- [ ]\` for outstanding, \`- [x]\` for already done — and
  every story needs at least one.
- Write only the PRD. Do not create, edit or delete any other file in the repository.`;
}

/**
 * The test story (docs/testing.md): what it is, when a PRD gets one, and its
 * exact shape. chief-web recognises it by its id, runs it after every other
 * story, gives it a Docker daemon and a browser, and posts what it finds.
 * Exported for `send-to-chief`'s copy of the same rules to be checked against.
 */
export function testStoryRules(): string {
  return `

---

## chief-web: end with a test story

End the PRD with one more story that tries the finished change in the running app, when the app
can be run and a user could see the change in it: a web app, an API, a command-line tool. chief-web
runs it after every other story is built and merged, gives its agent a Docker daemon and a browser,
lets it fix what it finds broken, and posts its findings and screenshots for the people reviewing
the work. Leave it out when there is nothing to run or nothing a user could notice (a library-only
refactor, CI, documentation, a schema nothing reads yet), and say why in one line under
\`## Non-Goals\`.

Write it after every other story, with a priority one higher than the last one, exactly like this:

\`\`\`markdown
### TEST-001: Test the change in the running app
**Status:** todo
**Priority:** 6
**Description:** As the reviewer, I want the finished change tried in the running app, with screenshots, so that I know it works before I read the code.

**Acceptance Criteria:**
- [ ] The app runs locally as the repository describes: <the compose file, script or commands you found>
- [ ] <A scenario: what a user does, and what they should see>
- [ ] <One criterion per scenario, covering every change a user can see, error states included>
- [ ] Every scenario has a screenshot, and the test report is written
\`\`\`

- The id is exactly \`TEST-001\`; that is how chief-web recognises it. Never more than one.
- Scenarios say what a person does and sees, in the app's own words — pages, buttons, messages,
  responses — not functions or files.
- Name how the app is started when the repository says (README, compose files, Makefile, package
  scripts); when it does not, say that, so the agent knows to work it out.
- Name the data a scenario needs (an account with two unpaid invoices) and where it comes from:
  the project's seeders, fixtures or factories.
- No real credentials, production URLs or personal data.`;
}

/**
 * The planning prompt for `mode`, plus {@link feedbackBlock} when the session
 * has feedback — in both modes, so a conversation resumed once a PRD exists
 * still knows what it is fixing.
 */
export function planningPrompt(mode: PrdPlanningMode, input: PlanningPromptInput): string {
  const body =
    mode === 'edit' ? editPlanningPrompt(input.sessionName, input.testStory === true) : initPlanningPrompt(input);
  const feedback = sessionFeedback(input);
  return feedback === null ? body : body + feedbackBlock(feedback, input.sessionName);
}

/** The feedback as the prompt quotes it: trimmed, cut at {@link MAX_CONTEXT_LENGTH}, null when blank. */
function sessionFeedback(input: PlanningPromptInput): string | null {
  const feedback = (input.feedback ?? '').trim().slice(0, MAX_CONTEXT_LENGTH);
  return feedback === '' ? null : feedback;
}

/**
 * The feedback variant's instructions: the feedback verbatim between tags (a
 * fence could be closed by the feedback itself), then where to look, when to
 * reproduce, and the `## Feedback` section the PRD has to open with. What the
 * browser showed goes into that section with its screenshots (voice feedback
 * US-011): Playwright MCP resolves a named screenshot against the working
 * directory, so the agent is handed the absolute directory to name it into.
 */
function feedbackBlock(feedback: string, sessionName: string): string {
  const screenshots = `${CONTAINER_REPO_DIR}/${screenshotsDirFor(sessionName)}`;
  return `

---

${FEEDBACK_BLOCK_HEADING}

The operator gave this feedback, quoted verbatim between the tags:

<feedback>
${feedback}
</feedback>

Plan a fix for this feedback; do not ask the operator what they want to build.

1. Find where the feedback lives in the code: the pages, components and server code involved.
2. When a browser is available to you, reproduce the problem before writing any story: visit the
   pages involved and note exactly what you did and what you saw. Without a browser, say so and
   work from the code.
3. Ask the operator only what the feedback and the code leave open.

The PRD must contain a \`## Feedback\` section after the introduction and before the first story,
with:

- the feedback above, verbatim;
- when you used the browser:
  - the pages visited, as paths only (\`/settings/billing\`, never a full URL with a host, a token
    or a password — never write credentials into the PRD);
  - numbered reproduction steps (\`1.\`, \`2.\`, …), each one thing you did;
  - what was expected and what was observed, labelled **Expected:** and **Observed:**;
  - relative links to the screenshots, as \`![What it shows](screenshots/<file>.png)\`;
- without the browser: that it was not used, and what the code shows instead.

Use bold labels and lists inside that section, not \`###\` headings: \`###\` belongs to the stories.

Screenshots are saved in \`${screenshots}/\`, next to the PRD, and stay there for the build
agent and the reviewer. Take each one with \`browser_take_screenshot\` and pass \`filename\` as an
absolute path in that directory, with a descriptive name that says what it shows
(\`${screenshots}/billing-page-total-missing.png\`), never a default or numbered name. They are
the one exception to writing only the PRD; never delete them.

The stories then fix what that section describes.`;
}

/** What a `decide` terminal is told to work out (decisions US-009). */
export interface DecisionPromptInput {
  readonly sessionName: string;
  /** The question the build agent asked, verbatim. */
  readonly question: string;
  /** The options it offered, in its order. */
  readonly options: readonly string[];
  /** What it said it had established, and why the question matters. */
  readonly context: string | null;
  /** Which option it would take unasked. */
  readonly recommendation: string | null;
  /** The story its iteration was on. */
  readonly storyId: string | null;
}

/**
 * The prompt of a "Discuss this" terminal (decisions US-009).
 *
 * Two things make this prompt different from every other one here, and both
 * follow from *when* it runs: a build agent is alive in this very container,
 * blocked on the question, with a half-finished working tree under it.
 *
 * - **It writes nothing.** Not the PRD, not the code, not `progress.md`. The
 *   build loop owns this tree — the same rule a Q&A voice agent is held to
 *   (`QA_DISALLOWED_TOOLS`) — and the edit tools are refused at the CLI as
 *   well as forbidden here, because the only thing that should come out of
 *   this conversation is the operator's decision, typed into the card.
 * - **It is for one question.** It is not an invitation to review the branch
 *   or re-plan the session; it is there to work out the answer and say what it
 *   would cost, so the operator can decide and the build can carry on.
 */
export function decidePlanningPrompt(input: DecisionPromptInput): string {
  const options =
    input.options.length === 0
      ? ''
      : `\n\nThe options it offered:\n${input.options.map((option, index) => `${String(index + 1)}. ${option}`).join('\n')}`;
  const context = input.context === null ? '' : `\n\nWhat it says it established:\n\n${input.context}`;
  const recommendation =
    input.recommendation === null ? '' : `\n\nWhat it would choose if nobody answered: ${input.recommendation}`;
  const story = input.storyId === null ? 'a story of this session' : `story ${input.storyId}`;
  return `The build of the chief-web session "${input.sessionName}" has stopped to ask the operator a question, and
you are here to help them answer it. The agent that asked is still running in this container,
blocked on the answer, with ${story} half-built in this working tree.

The question, verbatim:

<question>
${input.question}
</question>${options}${context}${recommendation}

Your job is to put the operator in a position to decide, in this order:

1. Read whatever bears on the question — the code, \`${containerPrdDir(input.sessionName)}/prd.md\`,
   \`progress.md\`, the git log of this branch. Start now, without being asked.
2. Tell them what you found in a few sentences: what the real choice is, what each option would
   cost here (not in general), and which one you would take and why. Name files and symbols.
3. Then answer their questions. One point per reply; do not restate the question back to them.

Two rules, and they are absolute:

- **Change nothing.** Do not edit, create or delete a single file — not the PRD, not the code, not
  \`progress.md\` — and run no command that writes to this working tree, stages anything, commits,
  stashes, cleans or checks anything out. A build agent is mid-story in this tree and its work is
  not yours to touch. Read-only commands (\`git log\`, \`git diff\`, \`rg\`, tests you do not need to
  write files for) are fine.
- **You do not answer the question.** The operator types the decision into the card on the session
  page, in their own words, and chief-web hands it to the waiting agent. Nothing you say here
  reaches that agent. When the decision is clear, say so in one sentence — that they can send it
  — and stop.`;
}

/**
 * `claude "<prompt>"`: the prompt is one argv element, never shell-parsed.
 * With `resumeId` it is `claude --resume <id> "<prompt>"`, continuing a
 * voice planning conversation (voice US-025); the id sits right after the
 * flag, whose value is optional. With `effort` (thinking effort US-004),
 * `--effort <level>` sits between the model and the resume id.
 */
export function planningCommand(
  prompt: string,
  model?: string | null,
  resumeId?: string | null,
  effort?: EffortLevel | null,
  disallowedTools: readonly string[] = [],
): string[] {
  // No `--model` at all when none is configured: an absent flag is what lets
  // Claude Code apply its own default, and there is no name that means that.
  const selected = model == null ? [] : ['--model', model];
  const thinking = effort == null ? [] : ['--effort', effort];
  const resume = resumeId == null ? [] : ['--resume', resumeId];
  // Variadic (`<tools...>`): one comma-joined value, and the prompt that
  // follows it is positional, so it is passed as its own argument.
  const refused = disallowedTools.length === 0 ? [] : ['--disallowedTools', disallowedTools.join(',')];
  return ['claude', ...selected, ...thinking, ...resume, ...refused, prompt];
}

/**
 * The tools a `decide` terminal may not use (decisions US-009).
 *
 * The prompt tells it not to write; this is what makes that true of a model
 * that forgets. The same list the Q&A voice agent is held to, and for the same
 * reason: the build loop owns the working tree of a session that is not
 * pending. `Bash` is deliberately *not* here — reading the git log and running
 * a test is most of how the question gets answered — so the prompt carries
 * the part a flag cannot express.
 */
export const DECIDE_DISALLOWED_TOOLS: readonly string[] = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

/**
 * The first message of a planning terminal that resumes a voice planning
 * conversation: the planning prompt is already in it, only the medium changed.
 */
export const VOICE_HANDOVER_PROMPT =
  'The operator has left the voice call and continues this planning conversation here by typing. ' +
  'Their messages are no longer transcribed speech, and the voice-call rules about short spoken replies ' +
  'no longer apply; the PRD rules from the start of the conversation still do. ' +
  'In two or three sentences, recap where the conversation stands and what you need from them next.';

function planningContext(input: PlanningPromptInput): string {
  const supplied = (input.context ?? '').trim().slice(0, MAX_CONTEXT_LENGTH);
  return [
    `You are planning the chief-web session "${input.sessionName}" in the repository ` +
      `"${input.repositoryName}". The work will be built on the branch ${input.featureBranch}.`,
    ...buildsAfterLines(input.buildsAfter ?? null),
    '',
    supplied !== '' ? supplied : sessionFeedback(input) === null ? DEFAULT_CONTEXT : FEEDBACK_CONTEXT,
  ].join('\n');
}

/**
 * What the planner is told about the session this one builds after: its build
 * starts from that session's branch once that one is built, so that work is
 * there by then, even though the code the planner reads does not have it yet.
 */
function buildsAfterLines(parent: BuildsAfter | null): string[] {
  if (parent === null) return [];
  const lines = [
    '',
    `This session builds after the chief-web session "${parent.name}". Its build starts once that ` +
      `session is built, from that session's branch ${parent.featureBranch}, so everything that ` +
      'session builds will be in the code by then, even though it is not in the code you read now. ' +
      'Plan only what this session adds on top of it, and do not plan its work again.',
  ];
  if (parent.stories.length > 0) {
    lines.push(
      '',
      `What "${parent.name}" builds${parent.project === null ? '' : ` (${parent.project})`}:`,
      ...parent.stories.map((story) => `- ${story}`),
    );
  }
  return lines;
}
