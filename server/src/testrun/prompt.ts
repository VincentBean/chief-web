/**
 * What a test story's agent is told on top of the ordinary iteration prompt
 * (docs/testing.md).
 *
 * The ordinary prompt says "implement the story, commit it, mark it done".
 * For a test story that is not quite right, and this section says where it
 * differs: there is nothing to implement unless a check fails, a commit is
 * only for a fix, and the story is done only once the app works — or once it
 * is clear the app cannot be run here, so a missing dev setup never holds a
 * pull request back.
 */

export type TestDocker =
  | { readonly available: true; readonly host: string }
  | { readonly available: false; readonly reason: string };

export interface TestStoryPromptInput {
  readonly storyId: string;
  /** Where the report and screenshots go, absolute inside the container. */
  readonly reportDir: string;
  /** Where the agent works: the clone, or the story's worktree. */
  readonly workingDir: string;
  readonly docker: TestDocker;
  /** Whether the browser tools are on the agent's MCP config. */
  readonly browser: boolean;
}

/** The most screenshots the agent is asked to take; Plane gets every one. */
export const MAX_TEST_SCREENSHOTS = 15;

export function testStoryPrompt(input: TestStoryPromptInput): string {
  const dir = input.reportDir;
  return `

---

## chief-web: this story tests the change in the running app

${input.storyId} is the test story. Every other story of this PRD is done and is in the branch you
are on. Your job is to start the app the way its developers do, try the change in a real browser
as a user would, fix what is broken, and report what you found. The report is posted for people
who did not watch you, together with your screenshots.

This replaces the "implement and commit" part of the instructions above: there is nothing to
build unless a check fails, and you commit only fixes.

### 1. Find out how the app is run

Before you start anything, read how this repository's developers run it locally: \`README*\`,
\`CONTRIBUTING*\`, \`docs/\`, \`CLAUDE.md\`, \`AGENTS.md\`, \`Makefile\`, the scripts in
\`package.json\` or \`composer.json\`, \`docker-compose*.yml\` and \`compose*.yaml\`, \`Dockerfile*\`,
\`.env.example\`, \`bin/\` and \`scripts/\`. Follow what they say. Invent a setup only for what they
leave out, and keep it as small as the test needs.

Use the project's own example or test configuration and seed data. Never use credentials of a
real or production service. When the app needs a third-party key that is not here, stub that
service the way the project's own tests do, or test what works without it.

### 2. Docker

${dockerSection(input)}

### 3. Try it in the browser

${browserSection(input)}

Work through the scenarios in this story's acceptance criteria, then whatever else the PRD's
stories changed that a user can see: open the pages, fill in the forms, click the buttons, check
what comes back. When the change has no user interface (an API, a job, a command), use it the way
its users do — \`curl\` the running app, run the command — and check the result.

Screenshots: take one of every scenario's result and of every failure, at most
${String(MAX_TEST_SCREENSHOTS)} in all. Save each as a PNG in \`${dir}/\` with a name that says what it
shows (\`${dir}/export-button-on-invoice-list.png\`), never a default or numbered name. Never
capture a page showing a secret, a token or a real person's data.

### 4. When something fails, fix it

A scenario that fails is a bug in this branch until you have shown otherwise. Fix it in the code,
run the tests that cover the fix, and commit it with the message \`fix: ${input.storyId} - <what you
fixed>\`, staging only the files you changed. Restart what the fix needs and try the scenario
again, with a new screenshot. Never make a check pass by weakening it, by changing the acceptance
criteria, or by faking data the app would not have.

A problem this branch did not cause and the story does not ask about: report it in the details
of a check, and leave it alone.

### 5. Write the report

Before you finish — always, also when the app could not be started — write
\`${dir}/report.json\`:

\`\`\`json
{
  "outcome": "passed",
  "summary": "Two or three sentences: what you tested and what you found.",
  "environment": "How you started the app: the commands, and the URL you opened.",
  "checks": [
    {
      "name": "Export button downloads the filtered invoices",
      "result": "passed",
      "details": "What you did and what you saw.",
      "screenshots": ["export-button-on-invoice-list.png"]
    }
  ],
  "fixes": ["What you fixed and committed, one sentence each; empty when nothing was broken."],
  "screenshots": [{ "file": "export-button-on-invoice-list.png", "caption": "What it shows." }]
}
\`\`\`

- \`outcome\`: \`passed\` when every check passes (after your fixes); \`failed\` when one still
  fails; \`not_possible\` when the app could not be started here, or the change cannot be seen in a
  running app at all — say why in \`summary\`.
- \`result\` of a check: \`passed\`, \`failed\` or \`skipped\` (with the reason in \`details\`).
- Screenshot names are file names in \`${dir}/\`, not paths.
- Plain sentences. No secrets, tokens or passwords anywhere in it.

### 6. When it is done

Mark ${input.storyId} done (its \`**Status:**\` and its criteria, as above) when the outcome is
\`passed\` or \`not_possible\`. When a check still fails and you could not fix it in time, leave the
story \`in-progress\` — commit the fixes you did make — and the build loop gives it another attempt.

Leave \`${dir}/\` alone apart from the report and your screenshots: never commit, move or delete
it. Everything you start in Docker is removed when this iteration ends, so there is nothing to
clean up.`;
}

function dockerSection(input: TestStoryPromptInput): string {
  if (!input.docker.available) {
    return `There is no Docker daemon for this test: ${input.docker.reason}. Start what you can in this
container itself, as the user you are, without root — or, when the app cannot run without what is
missing, report \`not_possible\` and say what was missing.`;
  }
  return `A Docker daemon of your own runs next to this container. \`DOCKER_HOST=${input.docker.host}\` is
already set, and \`docker\` and \`docker compose\` are installed. Start the app's dependencies — or
the whole app — with the compose files and Dockerfiles the repository has.

- Ports a container publishes are on **this** container's \`localhost\`: open
  \`http://localhost:<port>\` in the browser.
- The workspace is at the same path inside the daemon, so a compose file's bind mounts such as
  \`./:/app\` work as written from \`${input.workingDir}\`.
- Containers that write into the workspace do so as root, and you cannot edit or delete what they
  leave there. Run them with \`--user 1000:1000\` (\`user: "1000:1000"\` in compose) when the image
  allows it. Anything still owned by root is handed back to you after this iteration.
- Memory is shared with everything else on this machine: start only what the test needs.
- The daemon is yours alone and is thrown away when this iteration ends, apart from the images it
  pulled.`;
}

function browserSection(input: TestStoryPromptInput): string {
  if (!input.browser) {
    return `No browser tools were given to this iteration. Test with \`curl\` and the app's own commands,
and report the checks you could not do as \`skipped\`.`;
  }
  return `You have a headless Chromium through the browser tools: \`browser_navigate\`,
\`browser_snapshot\` (read the page and find what to click), \`browser_click\`, \`browser_type\`,
\`browser_fill_form\`, \`browser_select_option\`, \`browser_wait_for\`, \`browser_console_messages\`,
\`browser_network_requests\` and \`browser_take_screenshot\`. Pass \`filename\` to
\`browser_take_screenshot\` as an absolute path in \`${input.reportDir}/\`.`;
}
