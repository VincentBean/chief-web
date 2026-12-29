---
name: send-to-chief
description: Hand the current piece of work to chief-web as a new session with a ready-written PRD, pending by default or started right away when the operator asks for it, or as several sessions that build in order, each on top of the one before. Use when the operator types /send-to-chief, or asks to "send this to chief", "hand this to chief", "let chief build this", "create a chief session for this", "send this to chief-web", "send this to chief and build it", "send this to chief and start it" or "start it in chief", or to send work as sessions that build "in order" or "on top of each other".
---

# Send to chief

Turn the work discussed in this conversation into a chief-web session: match this repository
in chief-web, write a PRD in chief-web's exact format, confirm it with the operator, and create
the session through chief-web's agent API. By default the session is created **pending** —
nothing builds until the operator reviews the PRD in chief-web and starts it. Only when the
operator **explicitly asked** to start or build it (e.g. "send this to chief and build it",
"start it in chief") does the same request also start it.

### When to start

Start the session only on an explicit request to build or start it now, in the operator's own
words: "… and build it", "… and start it", "start it in chief", "build it right away". Anything
else — "send this to chief", "hand this to chief", "let chief build this", "create a chief
session for this" — is a plain hand-off: create it pending. When you are unsure, do not start;
the summary in step 4 tells the operator how to ask for a start. Never start a session the
operator did not ask you to start.

Work through the steps in order. Stop at the first step that fails and tell the operator what
to do; never guess past an error.

## The token is a secret

`CHIEF_WEB_API_TOKEN` can create sessions on the operator's chief-web. Throughout this skill:

- Never print, echo, quote or summarise the token value — not in a message, not in a command's
  output. Refer to it only as `$CHIEF_WEB_API_TOKEN` inside commands.
- Never read `.env` with a file-reading tool, `cat`, `grep` without `-q`, or anything else that
  shows its contents; load it into the shell as described below.
- Never write the token to any file (no temp files, no header files, no config, no curl
  `-K` config file, no commit).
- Never use `curl -v`, `--trace`, `--trace-ascii` or `set -x`: they print the
  `Authorization` header.
- Only ever send the token to `$CHIEF_WEB_URL`.

Every shell command below starts with the same loader, because shell state does not carry over
between commands:

```bash
set -a; [ -f .env ] && . ./.env; set +a
```

Run it from the project root. It reads the project's `.env` if there is one and otherwise
leaves the variables as the environment has them; it prints nothing.

## Step 1: Check the configuration

```bash
set -a; [ -f .env ] && . ./.env; set +a
for var in CHIEF_WEB_URL CHIEF_WEB_API_TOKEN; do
  if [ -z "$(printenv "$var")" ]; then echo "missing: $var"; fi
done
echo "url: ${CHIEF_WEB_URL%/}"
```

If either variable is reported missing, stop and tell the operator, naming the variable, e.g.:

> `CHIEF_WEB_API_TOKEN` is not set in this project's `.env` or in the environment. Generate a
> token in chief-web under **Settings → API token** and add the two lines it offers
> (`CHIEF_WEB_URL=…` and `CHIEF_WEB_API_TOKEN=…`) to `.env`. Make sure `.env` is in
> `.gitignore`.

Strip a trailing slash from `CHIEF_WEB_URL` when you build URLs (`${CHIEF_WEB_URL%/}`).

## Step 2: Match this repository in chief-web

```bash
set -a; [ -f .env ] && . ./.env; set +a
remote=$(git remote get-url origin) || { echo "no origin remote"; exit 1; }
curl -sS -G "${CHIEF_WEB_URL%/}/api/agent/repositories/match" \
  --data-urlencode "remote=$remote" \
  -H "Authorization: Bearer $CHIEF_WEB_API_TOKEN" \
  -w '\nHTTP %{http_code}\n'
```

`--data-urlencode` URL-encodes the remote for you. If there is no `origin` remote, stop: chief-web
always clones from `origin`, so the operator has to add one first.

What the status means:

| Status | Body | Tell the operator |
| --- | --- | --- |
| 200 | `{ "repository": { "id", "name", "githubSlug", "defaultBaseBranch", "openPullRequestDefault" }, "testStory" }` | Nothing yet — keep `id`, `name` and `defaultBaseBranch` for the next steps, and `testStory` for step 3. An older chief-web sends no `testStory`; treat that as `false`. |
| 400 `invalid_remote` | `{ "error", "message" }` | `origin` is not an SSH or HTTPS git remote chief-web can read (show them the remote URL). |
| 401 `unauthorized` | `{ "error", "message" }` | The token is wrong, revoked or regenerated since it was copied. Generate a new one in chief-web under **Settings → API token** and update `CHIEF_WEB_API_TOKEN` in `.env`. Do not retry in a loop: failed attempts are rate limited. |
| 404 `repository_not_found` | `{ "error", "message" }` | Quote `message`: no chief-web repository matches this remote. Add the repository in chief-web first (**Repositories → Add repository**), then run `/send-to-chief` again. |
| 409 `ambiguous_repository` | `{ "error", "repositories": [{ "id", "name" }] }` | More than one chief-web repository matches. List the `name`s and ask which one to use; use that entry's `id`. Its base branch is not in this response: ask the operator, or leave `baseBranch` and `prTargetBranch` out of the body in step 5 and chief-web uses the repository's defaults. |
| 429 `too_many_attempts` | `{ "error", "message" }` | Too many failed token attempts; wait for the `Retry-After` seconds before trying again, and fix the token first. |
| anything else / no response | | chief-web could not be reached at `CHIEF_WEB_URL`; show the status and stop. |

## Step 3: Write the PRD

Base the PRD on **this conversation and the local code you can see**: what the operator asked
for, what you agreed on, and the files, modules and patterns that already exist. Read the
relevant code before writing so the stories name real files and fit the existing structure.
Do not invent requirements the operator never mentioned; if something essential is undecided,
ask before writing, or record it under `## Open Questions`.

Make every story **small enough for one focused build iteration**: one coherent change that a
coding agent can implement, test and commit in a single pass (roughly: one model, one route, one
screen, one migration). Split anything bigger. Order the stories so each one builds on the
ones before it — schema and backend first, then API, then UI, then docs. When step 2 answered
`"testStory": true`, end with the test story described [below](#the-test-story).

### One session, or several in order

One session with one PRD is the default. Send **several sessions that build in order** only when
the operator asks for it ("one pull request per part", "in order", "each on top of the previous
one", or when they hand you stories that must land one after another), or when the work is too
big to review as one pull request and splits into parts that each need the one before.

chief-web then chains them: each session names the one before it as its **parent**
(`parentSessionId`). A session with a parent:

- starts building only once its parent is built (every story done, branch pushed). Starting it
  earlier is fine: it waits on the build queue and starts by itself;
- starts from its parent's branch, so the parent's code is there when it builds;
- opens its pull request against the parent's branch, as a draft, so it shows only its own
  changes. Once the parent is merged, chief-web merges the PR target in, moves the pull request
  to the target and marks it ready. The operator can merge a whole chain from the
  **Pull requests** page with **Merge all in order**; this skill never merges anything.

For a chain, write one PRD per session (each with its own stories, numbered from `US-001`, and
its own test story when step 2 answered `true`). Each PRD covers only its own part: say in its
`## Introduction` which session it builds after and that its work is already there, and do not
repeat the earlier parts' stories. Name the sessions so the order shows, e.g. `csv-export-1-query`,
`csv-export-2-route`, `csv-export-3-button`. Write each PRD to its own file,
`$tmp/prd-<session name>.md`.

### Session name

Derive a short name from the work: a lowercase slug of letters, digits and hyphens
(`[a-z0-9-]`), at most **60 characters**, no leading or trailing hyphen, e.g. `csv-export` or
`invoice-reminder-emails`. The session's feature branch becomes `chief/<name>`, and the name
must not be used by another session of the same repository.

### The exact format

chief-web parses the PRD and rejects it if a story cannot be read. Follow these rules exactly:

- Start with `# PRD: <Project title>`, then `## Introduction` with a short paragraph, then
  optional `## Goals`, then `## User Stories`.
- Each story starts with a heading **exactly** like `### US-001: Title` — three `#`, `US-`, a
  three-digit number, a colon, a space, the title. Ids are unique and numbered `US-001`,
  `US-002`, … in order. The only other id is the test story's, `TEST-001`.
- Directly under the heading, in this order:
  - `**Status:** todo` (always `todo` for a new PRD)
  - `**Priority:** <n>` — a whole number greater than 0, unique per story; use `1, 2, 3, …`
    in build order.
  - `**Description:** As a <role>, I want <capability> so that <benefit>.` on one line.
  - A blank line, then `**Acceptance Criteria:**`.
  - At least one criterion, each a line starting with `- [ ] ` (dash, space, `[`, space, `]`,
    space). Make them concrete and checkable. End code stories with
    `- [ ] Typecheck passes` (or the project's own check) when the project has one.
- Any other `##` or `###` heading ends the story above it, so put nothing else between
  stories, and put sections like `## Functional Requirements`, `## Non-Goals` or
  `## Open Questions` after the last story.
- Text inside fenced code blocks is ignored, so you may use them in descriptions, but never put
  a story or its checklist in one.

### The test story

When step 2 answered `"testStory": true`, end the PRD with one more story that tries the
finished change in the running app — if the app can be run and a user could see the change in
it (a web app, an API, a command-line tool). chief-web recognises it by its id, runs it after
every other story is built and merged, gives its agent a Docker daemon and a browser, lets it fix
what it finds broken, and shows its findings and screenshots on the session page (and posts them
on the Plane story when the session has one). Leave it out when there is nothing to run or
nothing a user could notice (a library-only refactor, CI, documentation), and say why in one line
under `## Non-Goals`. When step 2 answered `false`, or nothing, never write one.

Write it after every other story, with a priority one higher than the last one:

- The heading is exactly `### TEST-001: Test the change in the running app`; that id is how
  chief-web recognises it. Never more than one.
- `**Description:** As the reviewer, I want the finished change tried in the running app, with
  screenshots, so that I know it works before I read the code.`
- The first criterion says how the app is started, as this repository describes it (README,
  compose files, Makefile, package scripts) — look it up; say so when the repository does not.
- Then one criterion per scenario: what a person does and what they should see, in the app's
  own words (pages, buttons, messages, responses), covering every change a user can see,
  error states included. Name the data a scenario needs and where it comes from (seeders,
  fixtures, factories).
- The last criterion is `- [ ] Every scenario has a screenshot, and the test report is written`.
- No real credentials, production URLs or personal data.

### Worked example

```markdown
# PRD: CSV export of invoices

## Introduction

Accountants ask for their invoices as a spreadsheet. This adds a CSV export of the invoice
list, honouring the filters that are applied on screen.

## Goals

- An accountant can download the invoices they are looking at as CSV in one click.
- The export never includes invoices of another team.

## User Stories

### US-001: Build the CSV from an invoice query
**Status:** todo
**Priority:** 1
**Description:** As a developer, I need a function that turns an invoice query into CSV rows so that every export uses the same columns.

**Acceptance Criteria:**
- [ ] A new `InvoiceCsv::fromQuery()` returns a header row plus one row per invoice with number, date, customer, total and status
- [ ] Amounts use a dot as decimal separator and two decimals
- [ ] Unit tests cover an empty query, one invoice and a customer name containing a comma
- [ ] Typecheck passes

### US-002: Download route
**Status:** todo
**Priority:** 2
**Description:** As an accountant, I want a download URL for the CSV so that my browser saves the file.

**Acceptance Criteria:**
- [ ] `GET /invoices/export.csv` answers with `Content-Type: text/csv` and a `Content-Disposition` file name containing today's date
- [ ] The route applies the same filters as the invoice list (status, date range, search)
- [ ] A user only ever gets invoices of their own team; a test proves it
- [ ] Typecheck passes

### US-003: Export button on the invoice list
**Status:** todo
**Priority:** 3
**Description:** As an accountant, I want an **Export CSV** button above the invoice list so that I can download what I see.

**Acceptance Criteria:**
- [ ] The button sits next to the filter bar and links to the export route with the current filters
- [ ] The button is hidden when the list is empty
- [ ] Typecheck passes

### TEST-001: Test the change in the running app
**Status:** todo
**Priority:** 4
**Description:** As the reviewer, I want the finished change tried in the running app, with screenshots, so that I know it works before I read the code.

**Acceptance Criteria:**
- [ ] The app runs locally as the README describes: `docker compose up -d`, then `npm run dev`, with the demo seed data
- [ ] On the invoice list, filtered to "unpaid", **Export CSV** downloads a file whose rows are exactly the unpaid invoices on screen
- [ ] A customer name containing a comma ("Smith, Jones & Co") comes out as one quoted column
- [ ] With a filter that matches nothing, the list is empty and the button is not shown
- [ ] Every scenario has a screenshot, and the test report is written

## Non-Goals

- No Excel (.xlsx) export.
- No scheduled or emailed exports.
```

Write the PRD to a temporary file — never into the project, and never into a shell string:

```bash
tmp=$(mktemp -d)   # note the path; reuse it in step 5
echo "$tmp"
```

Then write `$tmp/prd.md` with your file-writing tool (or a quoted heredoc,
`cat > "$tmp/prd.md" <<'PRD' … PRD`, whose quotes stop the shell from expanding anything
inside it).

## Step 4: Confirm with the operator — required

Before sending anything, show the operator:

- **Repository:** the matched repository's `name`
- **Session name:** the slug from step 3 (feature branch `chief/<name>`)
- **Base branch:** the repository's `defaultBaseBranch`, unless the operator chose another
- **Builds after:** only for a session with a parent: the parent's name (a session sent earlier in
  this chain, or one the operator named), and that it starts from that session's branch once it is
  built, with its pull request a draft until that one is merged
- **PR target:** `develop` when the base branch is `develop`, otherwise `main` (chief-web
  accepts only `develop` or `main`)
- **Stories:** each story's id, title and number of acceptance criteria, in priority order —
  `TEST-001` last when there is one, or one line saying why there is no test story when
  `testStory` was `true`
- **Start:** one of
  - "stays pending — nothing builds until you start it" — the default, whenever the operator
    did not explicitly ask to start or build it (see [When to start](#when-to-start)); you may
    add "say *and build it* if you want it to start right away";
  - "builds right away (or joins the build queue)" — only when the operator explicitly asked
    to start or build it;
  - "starts at <time>" — when they asked to start it at a given time ("build it at 06:00");
    show the time in their local time zone as well as the UTC `scheduledStartAt` you will send.
    A scheduled start without a request to start keeps the first line: it stays pending, and
    the time only applies once they start it in chief-web.

For a chain, show the summary for every session in order, numbered, then ask once for the whole
chain.

Then ask them to confirm, e.g. "Send this to chief-web? (yes / change …)", or, when it will
start, "Send this to chief-web and start it? (yes / change …)". The operator may change the
repository, name, base branch, PR target, the start or any story first; apply the change,
rewrite `$tmp/prd.md` if needed, and show the summary again. **Send only after an explicit
yes.** Silence, a question or "looks interesting" is not a yes. If they decline, delete
`$tmp` and stop.

When the summary says it starts, that one explicit yes covers both creating and starting the
session: do not ask a second question before sending. A yes to a summary that says "stays
pending" never starts it; if the operator asks to start it only after confirming, show the
summary again with the new **Start** line and wait for a new yes.

## Step 5: Create the session

Build the JSON body with `jq` from the file, so the PRD is never pasted into a command line
and every quote, backtick and `$` in it survives unchanged. Set `TMP` to the directory from
step 3 and fill in the confirmed values:

```bash
set -a; [ -f .env ] && . ./.env; set +a
TMP=/tmp/tmp.XXXXXX        # the directory from step 3
jq -n \
  --arg repositoryId '<repository id>' \
  --arg name '<session name>' \
  --arg baseBranch '<base branch>' \
  --arg prTargetBranch '<develop or main>' \
  --argjson start false \
  --rawfile prd "$TMP/prd.md" \
  '{repositoryId: $repositoryId, name: $name, baseBranch: $baseBranch, prTargetBranch: $prTargetBranch, start: $start, prd: $prd}' \
  > "$TMP/body.json"
curl -sS -X POST "${CHIEF_WEB_URL%/}/api/agent/sessions" \
  -H "Authorization: Bearer $CHIEF_WEB_API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary @"$TMP/body.json" \
  -w '\nHTTP %{http_code}\n'
```

Keep `--argjson start false` unless the summary the operator said yes to read "builds right
away" or "starts at <time>"; only then write `--argjson start true`. `start` must be a JSON
boolean — `--argjson`, not `--arg`, which would send the string `"true"` and be refused.

`body.json` holds only the session fields and the PRD, never the token. Optional fields the
API also accepts: `codeReview` (boolean, default `false`), `openPullRequest` (boolean, defaults
to the repository's setting), `maxParallelStories` (integer 1–10, default `3`: how many stories
run at once; `1` builds them one by one), `scheduledStartAt` (UTC ISO-8601, e.g.
`2026-10-09T06:00:00Z`) and `parentSessionId` (the id of the session this one builds after) —
add them with `--argjson` / `--arg` only when the operator asked, or for a chain.

#### Sending a chain

Send the sessions **one at a time, in order**, each with the previous one's `session.id` from its
`202` response as `parentSessionId`. Wait for each one's setup to finish
([Waiting for setup](#waiting-for-setup)) before sending the next; stop the chain at the first one
whose create or setup fails, and tell the operator which were created. Build each body
with one extra argument, `PARENT` (empty for the first session):

```bash
set -a; [ -f .env ] && . ./.env; set +a
TMP=/tmp/tmp.XXXXXX        # the directory from step 3
PARENT='<session.id of the previous session, or empty for the first>'
jq -n \
  --arg repositoryId '<repository id>' \
  --arg name '<session name>' \
  --arg baseBranch '<base branch>' \
  --arg prTargetBranch '<develop or main>' \
  --arg parent "$PARENT" \
  --argjson start false \
  --rawfile prd "$TMP/prd-<session name>.md" \
  '{repositoryId: $repositoryId, name: $name, baseBranch: $baseBranch, prTargetBranch: $prTargetBranch, start: $start, prd: $prd}
   + (if $parent == "" then {} else {parentSessionId: $parent} end)' \
  > "$TMP/body.json"
```

and post it with the same `curl` as above. When the chain is to start, send every session with
`start: true`: the first builds (or queues), the rest answer `outcome: "waiting_for_parent"` and
start by themselves, each once the one before it is built.

What the status means:

| Status | Body | What to do |
| --- | --- | --- |
| 202 | `{ "session": { "id", "name", "status", "branch", "scheduledStartAt", "maxParallelStories", "parentSessionId" }, "setup": { "state": "running" }, "prdWritten": false, "url" }`, plus `"start": { "state": "running" }` when you sent `start: true` | The session was **created**; its clone, the PRD and the start you asked for are still running. Keep `session.id` and go to [Waiting for setup](#waiting-for-setup); never send the create again. |
| 201 | `{ "session", "setup": { "ok", "message" }, "prdWritten", "url", "start"? }` | An **older chief-web**, which answers only once setup is done. The session was created; read `setup.ok` as `setup.state` `"ok"` or `"failed"` (with `setup.message`) and `start` as below, and go to step 6. Never send the create again. When it has no `session.parentSessionId`, it ignored the parent: tell the operator the session builds on its own. |
| 400 `invalid_start` | `{ "error", "message" }` | Nothing was created: `start` was not a JSON boolean. Rebuild `body.json` with `--argjson start true` or `--argjson start false` (never `--arg`) and send again. |
| 400 `invalid_prd` | `{ "error", "errors": [{ "line", "message" }] }` (or a single `message`) | Nothing was created. Each `line` is a 1-based line of `prd.md`; fix exactly those problems (missing `- [ ]` criteria, a duplicated id, a bad priority or status), rebuild `body.json` and send again. Tell the operator what you fixed; if the fix changed the stories, confirm again first. |
| 400 `invalid_session_name`, `invalid_base_branch`, `invalid_pr_target_branch`, `invalid_scheduled_start` | `{ "error", "message" }` | Nothing was created. Fix that field (quote `message`), confirm the new value with the operator, and send again. |
| 400 `parent_session_not_found`, `invalid_parent_session` | `{ "error", "message" }` | Nothing was created: `parentSessionId` names no session, or one of another repository (quote `message`). Use the `session.id` the previous create answered with; never guess one. |
| 401 / 429 | | As in step 2. |
| 404 `repository_not_found` | | The repository was removed in chief-web since step 2; start over from step 2. |
| 409 `session_name_taken` | `{ "error", "message" }` | That repository already has a session with this name. Propose a new name (e.g. append `-2` or a more specific word), get the operator's yes, and send again. |
| 409 `claude_not_authenticated` | `{ "error", "message" }` | chief-web has no working Claude login. The operator must sign in under **Settings → Claude Code** in chief-web; then send again. |
| 502, 504 or no response | | **Do not send the create again**: an older chief-web may have created the session behind a proxy that gave up waiting, and a resend answers `session_name_taken` or makes a second one. Tell the operator to look for the session on chief-web's dashboard. |
| other 5xx | | Show the status and `message`; do not retry more than once. |

#### Waiting for setup

After a `202`, read the session back until its setup (and the start, if you asked for one) is
done. Setup clones the repository and usually takes under a minute, but can take a few on a busy
chief-web. This waits up to about 100 seconds; when it prints `"setup": { "state": "running" }`
or `"start": { "state": "running" }`, tell the operator it is still setting up and run it again,
up to 10 minutes in all:

```bash
set -a; [ -f .env ] && . ./.env; set +a
TMP=/tmp/tmp.XXXXXX        # the directory from step 3
SESSION_ID='<session.id from the 202 response>'
for i in $(seq 1 20); do
  curl -sS "${CHIEF_WEB_URL%/}/api/agent/sessions/$SESSION_ID" \
    -H "Authorization: Bearer $CHIEF_WEB_API_TOKEN" > "$TMP/session.json"
  jq -e '.setup.state != "running" and (.start.state // "done") != "running"' "$TMP/session.json" > /dev/null && break
  sleep 5
done
jq '{session: {id: .session.id, status: .session.status, queuePosition: .session.queuePosition}, setup, prdWritten, start, url}' "$TMP/session.json"
```

The last read is what step 6 reports from:

| Field | Meaning |
| --- | --- |
| `setup` | `{ "state": "ok" \| "failed" \| "running", "message" }`. `failed` carries the reason in `message` (git's, e.g. that `chief/<name>` already exists on origin). |
| `prdWritten` | `true` once the PRD is in the session's clone. |
| `start` | Only when you sent `start: true`. `{ "state": "done", "ok": true, "outcome": "started" \| "queued" \| "scheduled" \| "waiting_for_parent", "queued", "queuePosition", "message", "waitingForParent"? }` or `{ "state": "done", "ok": false, "error", "message" }`. It can be missing after chief-web restarted; then report from `session.status`, `queued` and `waitingForParent` instead. |

A `404 session_not_found` here means the session was deleted in chief-web meanwhile; say so and
stop.

## Step 6: Report back

Tell the operator:

- The session **URL** from the response (`url`), as a link.
- Whether it is building, from the `start` object (table below).
- If `setup.state` is `"failed"`: setup failed and the PRD was kept on the session; quote
  `setup.message` (git's message, e.g. that the branch `chief/<name>` already exists on
  origin). Once they fix the cause and click **Retry setup** in chief-web, the PRD is written
  into the clone.
- If `setup.state` is `"ok"` but `prdWritten` is `false`, say the PRD could not be written into
  the workspace and that **Retry setup** in chief-web writes it.
- If `setup.state` is still `"running"` after 10 minutes, say the session exists but its setup
  has not finished, and that its page in chief-web shows how it ends.

What the `start` object means, and whether the operator has to do anything in chief-web:

| Response | Tell the operator | Anything to do in chief-web? |
| --- | --- | --- |
| no `start` (you sent `start: false`) | The session is **pending**: nothing builds until they start it. | Yes — open it, review the PRD and click **Mark ready**. |
| `start.ok: true`, `outcome: "started"` | It is **building** now. | No. They can follow it at the URL. |
| `start.ok: true`, `outcome: "queued"` | It is ready and **waiting for a build slot**: number `start.queuePosition` in the build queue. Quote `start.message` (a Claude usage-limit hold also answers `queued`). | No — it starts by itself when a slot frees up. |
| `start.ok: true`, `outcome: "scheduled"` | It is ready and **starts at** `session.scheduledStartAt` (give the time in their local time zone too). | No — chief-web starts it at that time. |
| `start.ok: true`, `outcome: "waiting_for_parent"` | It is ready and **waits for** `start.waitingForParent.name` to be built; it then starts by itself from that session's branch. | No. |
| `start.ok: false`, `error: "setup_failed"` | It was created but **not started**: setup or writing the PRD did not finish, so it stays **pending**. Explain the setup problem as in the list above. | Yes — fix the cause, click **Retry setup**, then **Mark ready**. |
| `start.ok: false`, any other `error` | It was created but **did not start**; quote `start.error` and `start.message`. `session.status` says whether it is still `pending` or was already marked `ready`. | Yes — once the cause in `message` is fixed, open it and click **Mark ready** (pending) or **Start build** (ready). Never send the create again: the session exists. |

Say the operator has to click **Mark ready** only in the rows that say so: a session that was
started, queued or scheduled needs nothing from them in chief-web.

Keep `session.id` from the response: it is what every call in
[Managing a session you sent](#managing-a-session-you-sent) needs, including checking on the
session later. For a chain, report every session in order, and say that each pull request stays
a draft until the one before it is merged, and that **Merge all in order** on chief-web's
**Pull requests** page merges the whole chain.

Finally remove the temporary directory (`rm -rf "$TMP"`).

## Managing a session you sent

Once a session exists, the operator can steer it from this conversation: "start the chief
session you sent earlier", "schedule it for 06:00", "move it to 07:30", "don't start it after
all", "un-start it", "how is it doing?". Each request is one call below.

### Which session

Every call takes the session **id**: `session.id` from the step 5 response (or from an earlier
call below). If you do not know it — another conversation sent it, or the response is no
longer in this one — say so and ask the operator for the session's URL in chief-web, e.g.
`https://chief.example.com/sessions/3f2a…`. The id is its **last path segment** (everything
after the final `/`, without a `?…` or `#…`). Never guess an id or pick one from a list.

### Starting needs a yes

Starting a session makes chief-web build it, so it follows the same rule as sending one:

- Start only when the operator explicitly asks to start or build it now (see
  [When to start](#when-to-start)).
- When it is **not a session you sent in this conversation** — they gave you a URL or id, or
  it was sent earlier elsewhere — read it first (see [Read](#read)), show its `name`, `status`
  and `url`, and ask "Start <name> in chief-web? (yes / no)". **Start only after an explicit
  yes**, exactly as in step 4.
- Setting a schedule on a `ready` session also makes it build at that time; treat a schedule
  for a session that is not yours the same way.

Going back to planning, reading and setting the parent start nothing; do them when asked.

### Start

Marks a pending session ready (chief-web re-reads its PRD) and starts the build, or puts it on
the build queue when no slot is free. A session that has a future `scheduledStartAt` is marked
ready and starts at that time instead.

```bash
set -a; [ -f .env ] && . ./.env; set +a
SESSION_ID='<session id>'   # session.id from the earlier response
curl -sS -X POST "${CHIEF_WEB_URL%/}/api/agent/sessions/$SESSION_ID/start" \
  -H "Authorization: Bearer $CHIEF_WEB_API_TOKEN" \
  -w '\nHTTP %{http_code}\n'
```

| Status | Body | Tell the operator |
| --- | --- | --- |
| 200 | `{ "session": { "id", "name", "status", "branch", "scheduledStartAt", "maxParallelStories", "parentSessionId" }, "outcome": "started" \| "queued" \| "scheduled" \| "waiting_for_parent", "queued", "queuePosition", "message", "waitingForParent"?, "url" }` | As in the `start` table of step 6: `started` — it is **building**; `queued` — it is ready and **waiting for a build slot**, number `queuePosition` (quote `message`; a Claude usage-limit hold also answers `queued`); `scheduled` — it is ready and **starts at** `session.scheduledStartAt` (in their local time too); `waiting_for_parent` — it is ready and **starts by itself once** `waitingForParent.name` is built. Nothing to do in chief-web. Give the `url`. |
| 400 `invalid_prd` | `{ "error", "message", "errors": [{ "line", "message" }] }` | The PRD in the session does not parse, so it **stays pending**. List the `errors`; the PRD is fixed in chief-web (or ask whether you should prepare a corrected PRD for them to paste in). |
| 401 `unauthorized` | `{ "error", "message" }` | As in step 2. |
| 404 `session_not_found` | `{ "error", "message" }` | No session has this id: it was deleted, or the id is wrong. Ask the operator for the session URL again. |
| 409 `session_not_startable` | `{ "error", "message" }` | Only a `pending` or `ready` session can be started; quote `message`, which names its status. A `building`/`waiting`/`deciding` session is already running; a `failed` one is retried with **Start build** in chief-web. |
| 409 `claude_not_authenticated` | `{ "error", "message" }` | Nothing happened: chief-web has no working Claude login. The operator must sign in under **Settings → Claude Code**; then start again. |
| 409 `session_not_cloned`, `session_has_no_stories`, `session_already_complete` | `{ "error", "message" }` | The session was marked **ready** but no build started; quote `message` (setup did not finish — **Retry setup**; no stories; or every story is already done). Read it to see its status. |
| 429 `too_many_attempts` | `{ "error", "message" }` | As in step 2: too many failed token attempts; wait `Retry-After` seconds and fix the token first. |
| 503 `sessions_unavailable`, other 5xx or no response | `{ "error", "message" }` | chief-web is still starting or could not do it; show the status and `message`, and try once more at most. |

### Schedule

Sets, changes or clears the time chief-web starts the session by itself. It only applies to a
`pending` or `ready` session. On a `ready` session the build starts at that time; on a
`pending` one the time is kept and only applies once it is started (with **Start** above or
**Mark ready** in chief-web). Setting a schedule starts nothing right now.

`scheduledStartAt` is UTC ISO-8601, ending in `Z`, e.g. `2026-10-14T06:00:00Z` (06:00 UTC).
The operator says a local time ("06:00"), so convert it first: find their UTC offset (ask if
you do not know their time zone; `date +%z` gives this machine's), and use the date they mean
— tomorrow when 06:00 today has already passed. 06:00 on 14 October 2026 in Amsterdam
(`+0200`, summer time) is `2026-10-14T04:00:00Z`:

```bash
# GNU date (Linux)
date -u -d '2026-10-14 06:00 +0200' +%Y-%m-%dT%H:%M:%SZ
# BSD date (macOS)
date -j -u -f '%Y-%m-%d %H:%M %z' '2026-10-14 06:00 +0200' +%Y-%m-%dT%H:%M:%SZ
```

Both print `2026-10-14T04:00:00Z`. Tell the operator both times ("06:00 Amsterdam time,
04:00 UTC") when you report back.

```bash
set -a; [ -f .env ] && . ./.env; set +a
SESSION_ID='<session id>'               # session.id from the earlier response
SCHEDULED_START='2026-10-14T04:00:00Z'  # the converted UTC time
curl -sS -X PUT "${CHIEF_WEB_URL%/}/api/agent/sessions/$SESSION_ID/schedule" \
  -H "Authorization: Bearer $CHIEF_WEB_API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data "$(jq -n --arg at "$SCHEDULED_START" '{scheduledStartAt: $at}')" \
  -w '\nHTTP %{http_code}\n'
```

To **clear** the schedule ("don't start it at 06:00 after all"), send `null` instead:
`--data '{"scheduledStartAt": null}'`. A cleared `ready` session stays ready without a time;
it does not start right away.

| Status | Body | Tell the operator |
| --- | --- | --- |
| 200 | `{ "session": { "id", "name", "status", "branch", "scheduledStartAt", "maxParallelStories" }, "url" }` | The new start time, `session.scheduledStartAt`, in their local time and UTC — or that the schedule is cleared when it is `null`. Say it **builds at that time** when `status` is `ready`, and that it **stays pending** until started when `status` is `pending`. |
| 400 `invalid_scheduled_start` | `{ "error", "message" }` | Nothing changed: the time was not an ISO-8601 timestamp (or `scheduledStartAt` was missing). Fix the conversion and send again. |
| 401 `unauthorized` | `{ "error", "message" }` | As in step 2. |
| 404 `session_not_found` | `{ "error", "message" }` | As in [Start](#start). |
| 409 `session_not_schedulable` | `{ "error", "message" }` | Only a `pending` or `ready` session can be scheduled; quote `message`, which names its status (it is already building, or it has finished or failed). |
| 429 `too_many_attempts` | `{ "error", "message" }` | As in step 2. |
| 503 `sessions_unavailable`, other 5xx or no response | `{ "error", "message" }` | As in [Start](#start). |

### Back to planning

Undoes a start that has not begun building: a `ready` session goes back to **pending** and, if
it was waiting for a build slot, leaves the build queue. Use it for "un-start it", "don't build
it yet", "take it off the queue". A scheduled start is **kept**: clear it with
[Schedule](#schedule) as well when the operator wants it gone, or it applies again the next
time the session is started.

```bash
set -a; [ -f .env ] && . ./.env; set +a
SESSION_ID='<session id>'   # session.id from the earlier response
curl -sS -X POST "${CHIEF_WEB_URL%/}/api/agent/sessions/$SESSION_ID/back-to-planning" \
  -H "Authorization: Bearer $CHIEF_WEB_API_TOKEN" \
  -w '\nHTTP %{http_code}\n'
```

| Status | Body | Tell the operator |
| --- | --- | --- |
| 200 | `{ "session": { "id", "name", "status", "branch", "scheduledStartAt", "maxParallelStories" }, "url" }` | It is **pending** again and will not build until it is started. Mention a `scheduledStartAt` that is still set. |
| 400 | | Not returned: this call takes no body. |
| 401 `unauthorized` | `{ "error", "message" }` | As in step 2. |
| 404 `session_not_found` | `{ "error", "message" }` | As in [Start](#start). |
| 409 `session_not_ready` | `{ "error", "message" }` | Only a `ready` session can go back to planning; quote `message`, which names its status. A `pending` one already is in planning. A `building`/`waiting`/`deciding` one has begun building: the agent API does not stop builds — the operator uses **Stop build** in chief-web. |
| 429 `too_many_attempts` | `{ "error", "message" }` | As in step 2. |
| 503 `sessions_unavailable`, other 5xx or no response | `{ "error", "message" }` | As in [Start](#start). |

### Build after another session

Makes the session build after another one of the same repository ("make it build after
csv-export-1", "chain these"), or with `null` on its own again ("build it on its own"). A parent
can be set until the session's build starts; removing it is allowed until its pull request is
merged, and then releases a pull request that was held as a draft for the parent.

```bash
set -a; [ -f .env ] && . ./.env; set +a
SESSION_ID='<session id>'   # the session that should wait
PARENT_ID='<session id>'    # the session it builds after
curl -sS -X PUT "${CHIEF_WEB_URL%/}/api/agent/sessions/$SESSION_ID/parent" \
  -H "Authorization: Bearer $CHIEF_WEB_API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data "$(jq -n --arg parent "$PARENT_ID" '{parentSessionId: $parent}')" \
  -w '\nHTTP %{http_code}\n'
```

To build on its own again, send `--data '{"parentSessionId": null}'`.

| Status | Body | Tell the operator |
| --- | --- | --- |
| 200 | `{ "session": { "id", "name", "status", "branch", "scheduledStartAt", "maxParallelStories", "parentSessionId" }, "url" }` | It now builds after that session (or on its own when `parentSessionId` is `null`). |
| 400 `parent_session_not_found`, `invalid_parent_session` | `{ "error", "message" }` | Nothing changed: no such session, one of another repository, or a loop (it already builds after this one). Quote `message`. |
| 401 / 404 / 429 / 503 | | As in [Start](#start). |
| 409 `parent_session_locked` | `{ "error", "message" }` | Its build has started from its branch, so a new parent cannot be set (removing it still works), or its pull request is merged. |

### Read

Shows where the session is: its status, its place in the build queue, its schedule and, once
delivered, its pull request. Use it for "how is it doing?" and before starting a session that
is not yours.

```bash
set -a; [ -f .env ] && . ./.env; set +a
SESSION_ID='<session id>'   # session.id from the earlier response
curl -sS "${CHIEF_WEB_URL%/}/api/agent/sessions/$SESSION_ID" \
  -H "Authorization: Bearer $CHIEF_WEB_API_TOKEN" \
  -w '\nHTTP %{http_code}\n'
```

| Status | Body | Tell the operator |
| --- | --- | --- |
| 200 | `{ "session": { "id", "name", "status", "branch", "setupError", "scheduledStartAt", "pullRequestUrl", "maxParallelStories", "queued", "queuePosition", "parent", "waitingForParent", "draftHeldForParent" }, "setup": { "state", "message" }, "prdWritten", "start"?, "url" }` | While `setup.state` is `"running"`, it is still being set up. Otherwise, its `status` in words (`pending` — waiting to be started; `ready` — started, or starting at `scheduledStartAt`; `building` — building; `waiting` — held by Claude's usage limit; `deciding` — the build asks the operator a question in chief-web; then finished or failed). When `waitingForParent` is `true`, it waits for `parent.name` to be built; otherwise, when `queued` is `true`, it is number `queuePosition` in the build queue. When `draftHeldForParent` is `true`, its pull request stays a draft until `parent.name` is merged. Quote `setupError` when set, and link `pullRequestUrl` once there is one. |
| 400 | | Not returned: this call takes no body or query. |
| 401 `unauthorized` | `{ "error", "message" }` | As in step 2. |
| 404 `session_not_found` | `{ "error", "message" }` | As in [Start](#start). |
| 409 | | Not returned: reading never conflicts with the session's state. |
| 429 `too_many_attempts` | `{ "error", "message" }` | As in step 2. |
| 5xx or no response | | As in [Start](#start). |
