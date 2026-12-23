[← chief-web](../README.md) · [All docs](../README.md#documentation)

# Web interface

## Layout

Every authenticated page shares one frame: a sidebar with the six places the
app has — **Overview**, **Sessions**, **Pull requests**, **Repositories**,
**Terminals**, **Settings** — and, at the bottom, the facts worth having on
screen at all times: how many build slots are in use, how hard the host's CPU
and memory are being worked, and one row per [Claude account](claude-auth.md).
When Claude's usage limit holds **every** signed-in account, an **On hold**
countdown to the earliest end of those holds sits there too.
CPU is the busy fraction since the previous poll, so it reads `…` for the first
few seconds after a server restart. Below a laptop-width viewport the sidebar becomes a
drawer behind the menu button.

**The account rows** follow the order of the list in Settings, and each links to
[Settings → Claude Code](#settings). A row shows a status dot and the account's
nickname (or email), and under it the account's plan usage: a **5h** and a
**7d** bar with its percentage, or `–` for a window with no reading (an API-key
login has none). Instead of the bars a row can read:

- **not signed in**, in red — the account's last status probe said so;
- **sign in again**, in red — its login has expired and could not be refreshed;
- an hourglass and **on hold · 37m**, in amber — the account is held by its
  [usage limit](build-loop.md#the-usage-limit-hold) and that is the time left;
  its work runs on another account or waits
  ([failover](claude-auth.md#failover)).

The bars take their colour from the usage: **green below 80%**, **amber from
80%**, **red from 95%** — the point above which an account is no longer chosen
for failover. Hovering a row shows the name (with the email under a nickname)
and when each window resets. With no account at all the sidebar reads **Claude:
no account** in red. Usage and holds come with the five-second stats poll;
names and sign-in state are read when the app loads and refreshed by the
Settings page.

The **Sentry** item carries a red count of the issues waiting on your decision —
those with a proposed fix plan, local status `planned`, listed under **Needs your
decision** on the [Sentry tab](sentry.md#the-sentry-tab). It is chief-web's own
count, not the number of unresolved issues in Sentry, and it is hidden when it is
zero or when no Sentry token is configured.

Navigation is client-side, so moving between pages does not reload the app.
Keyboard shortcuts: press `g` then a letter to jump — `o` overview, `s`
sessions, `p` pull requests, `r` repositories, `y` Sentry, `l` [Plane](plane.md#the-plane-page), `t` terminals, `,` settings, `n`
new session, `v` a [voice call](voice.md#making-a-call) when voice is on. On the sessions page `n` opens the new-session form and `/`
focuses the filter box.

Outcomes of actions (a build started, a session deleted, a token validated) are
shown as a short-lived toast in the corner; anything that has to stay readable
— git's stderr, PRD parse errors, a failed session's reason — is rendered inline
on the page that owns it.

## Overview

The home page (`/`) is what the server is doing right now and what it has done
lately:

- **Start a call** — a large button at the top, shown only when
  [voice](voice.md) is on. It opens the full-screen call view and starts a call
  with chief. The call covers the whole app until you press
  **Hang up** ([Making a call](voice.md#making-a-call)).
- **Get set up** — shown until Claude Code is signed in, a repository with a
  deploy key exists and a session has been created; each step links to where it
  is done.
- **Needs you** — failed sessions (with a one-click **Retry**), sessions held by
  the usage limit, and sessions that slept through their scheduled start.
- **Right now** — every session holding or waiting for a build slot, with its
  story progress, and the slot meter.
- **Up next** — scheduled starts, soonest first.
- **Figures** — stories shipped, sessions finished and sessions started over the
  last fourteen days, each with a bar per day, and the all-time finish rate.
- **Repositories** — per repository: sessions, active builds, stories done,
  finished and failed counts.
- **Recently finished** — with a link to each pull request.

The numbers come from `GET /api/stats`, an aggregate over the database plus the
host's own CPU and memory counters (no Docker or GitHub calls), polled every
five seconds while the tab is visible.
The answer also carries a `sentry` block — `configured` (whether a Sentry token
is saved) and `awaitingDecision` (how many issues have local status `planned`) —
which is what the sidebar's Sentry badge reads.
`?days=` widens or narrows the activity window (1–90, default 14).

## Sessions

`/sessions` is a table of every session, most recently updated first: status,
name and repository, story progress, feature branch and target, when it last
changed, and the actions that make sense for its state (**Retry**, **Retry
setup**, **Leave queue**, the pull request, **Open**, **Delete**). Rows that need
attention are marked at their left edge.

Filters live in the URL, so a bookmark to `/sessions?filter=attention` is a
to-do list: `filter` is one of `active`, `attention`, `planning`, `ready`,
`finished`; `repository` narrows to one repository; `q` matches the name,
repository or branch. A session created from
[feedback](sessions.md#feedback-sessions) has a **Feedback** badge next to its
status, here and in the header of its page. The sidebar's counts link to the matching filter.

**Several sessions at once.** Every row has a checkbox, and **Select all
sessions shown** ticks everything the current filters show. A bar at the bottom
then offers the actions below. The number on each button is how many of the
ticked sessions it applies to; it leaves the others alone, and at zero it is
disabled.

| Button | Applies to | What it does |
| --- | --- | --- |
| **Start** | `pending` sessions that are cloned, `ready` sessions not on the queue | Asks first, naming them. Marks a pending session ready, then starts its build. What finds no free slot waits in the [build queue](scheduling.md#concurrency-and-the-build-queue), and a session with a start time still ahead is left to its schedule. |
| **Retry** | `failed` sessions | The same as the row's **Retry**, without asking. |
| **Leave queue** | sessions on the build queue | The same as the row's **Leave queue**, without asking. |
| **Delete** | every ticked session | Asks once, naming every session and pointing out the ones that are mid-build. What goes and what stays is under [Deleting a session](#deleting-a-session). |

The sessions are done one after another, and one that fails does not stop the
rest. The failures are listed in the bar with their reasons, such as the first
error of a PRD that does not parse, and those sessions stay ticked so you can
try again. Changing a filter or the search unticks the rows it hides.

**The list is polled every 3 seconds, not pushed.** A session is moved along by
the build loop, the planning terminal and the delivery step — all in other
processes, none of them able to reach a browser tab — and the whole list is a
handful of database rows plus one `stat` per session, so re-reading it is
cheaper than a socket per browser would be. One poll feeds the sidebar, the
overview and the list at once; a hidden tab polls nothing.

**New session** (`/sessions/new`) is its own page: repository, name, base
branch, pull request target, an optional scheduled start and a **Code review**
checkbox (seeded from the [global default](#settings)), a **Thinking effort**
select (**Default** or one of the five levels; the Default option names the
effort it currently resolves to, such as *Default (high)*, see
[Thinking effort](sessions.md#thinking-effort)), a **Claude account** picker
(**Default (<name>)** or one of the signed-in accounts, each with its usage; see
[Claude account](sessions.md#claude-account)), and an optional
**Feedback** box, with what happens next explained beside it. Feedback makes it
a [feedback session](sessions.md#feedback-sessions); the box counts characters
up to the 4000 allowed and the form refuses to submit past them. A successful create lands on the session page; a
failed clone keeps the form and shows git's output under it.

### The session page

`/sessions/<id>` is built around the stage the session is in. Under the header
— name, status, the one primary action for that state (**Mark ready**, **Start
build**, **Stop build**, **Resume now**, **Retry**, **Open pull request**) — a
four-step strip shows Plan → Ready → Build → Pull request, with the step that
failed marked in red when a session has failed. The main column shows what that
stage needs: the planning terminal while pending, the loop's iteration and
attempt counters and the story list while building, the failure reason and what
a retry will do when failed. The side column carries the facts (branches, pull
request, timestamps), the PRD's parse state, the schedule, and the
[code review](code-review.md) toggle, which stays changeable until the session
is finished. Below it, a **Thinking effort** card shows the effort the session's
next launch will use as a badge: its own level, else the Settings default, else
*CLI default*. The card's select changes it (Default or one of the five
levels) and saves on change. While a build runs, the card notes that the change
applies from the next iteration. On a finished session the select is disabled.
See [Thinking effort](sessions.md#thinking-effort). Under that, a **Claude
account** card names the account the session runs on as a badge and holds the
same picker as the new-session form, saving on change; while the session's own
account is on hold and it runs elsewhere, the card reads *Running on <other>
while <own> is on hold until <time>*. See
[Claude account](sessions.md#claude-account). With more than one account, the
sessions list shows each session's account under its name. A **Builds after**
card names the session this one [builds after](sessions.md#building-after-another-session),
what that holds back right now (the start, or the draft pull request), the
sessions that build after this one, and **New session after this one**. Its
select changes the parent until the build starts. The sessions list marks such
a session *waits for <parent>* or *after <parent>*.

A session whose build has stopped to ask something ([Decisions](decisions.md))
shows a **Needs your decision** card above everything else: the question, what
the agent established, the options it offered as buttons that fill the answer
box, a countdown to the moment it stops waiting, and **Send decision**.
**Discuss this** opens a read-only Claude on the question in the same
container, in a terminal under the card; sending the decision closes it.

A session whose PRD has a [test story](testing.md) shows a **Test in the
running app** panel under the stories once the build has started: the outcome,
how the app was started, every check, what was fixed, and the screenshots
(click one for full size). Before the test story has reported, it says so.

A feedback session shows its feedback in a **Feedback** panel at
the top of the main column, whatever its stage. The agent log runs full width underneath and follows live output
while the loop runs.

### Deleting a session

**Delete** removes what chief-web created *here*, and nothing on the remote:

1. a `building` session is stopped first — the agent process is signalled and
   the loop unwound, exactly like **Stop build**, so no container is pulled out
   from under a running agent;
2. the planning terminal, if one is open, is closed;
3. the container is removed;
4. the workspace on the data volume is deleted — the clone, the PRD, and
   anything the agent wrote that was never committed;
5. the row goes, and its stories with it.

The feature branch on `origin` and the pull request are **left untouched**. They
are the output of the session, and deleting a session is cleaning up this
server, not undoing the work. The confirmation dialog says all of this, and says
the extra sentence about stopping the loop when the session is building.

Docker is asked before anything local is removed: if the daemon cannot be
reached the deletion is refused with `502 session_container_unavailable` and
nothing changes, because an orphaned container next to a deleted workspace is
worse than a session that is still there.

## Pull requests

`/pull-requests` lists the open pull requests of every registered repository,
grouped by repository, with the runs chief-web has on each. Each row has its
buttons on the right:

- **Feedback** expands the unresolved review comments;
- **Review** starts a [code review](code-review.md#reviewing-an-open-pull-request-by-hand)
  of that pull request (with **Leave queue** / **Stop review** while one is
  queued or running);
- **Address feedback** starts a run that works through the unresolved comments
  (with **Leave queue** / **Stop** while it is queued or running);
- **Fix conflicts** starts the [merge conflict fixer](merge-conflicts.md#fixing-one-pull-request-by-hand)
  on that one pull request now, without waiting for the next scan. It shows
  only on rows the fixer may touch — a `chief/` branch, not a fork, no other
  run on it — and says so in a toast when GitHub reports no conflicts.

Badges on the row show the runs on it, including a conflict fix's live phase
or how it ended.

Above a repository's pull requests, each **stack** of sessions that build one
after another has a card: the sessions in merge order, parents first, with
their pull requests and states, and **Merge all in order**. It asks for the
merge method, then merges the stack in the background, releasing each held
draft before it merges it, and stops at the first pull request GitHub will not
merge. The card shows which session it is on and what GitHub said while it
waits. See [Merging a stack](sessions.md#merging-a-stack).

### Merge all

**Merge all**, at the top of a repository's panel, merges the open `chief/` pull
requests of that repository one after another, and has Claude Code resolve the
conflicts it meets on the way. The button shows when the repository has at least
one such pull request that is not from a fork. It is disabled while a Merge all
or a stack merge is running there.

> ⚠️ **A merge cannot be undone, and a conflict Claude Code resolved is merged
> without anyone reading it.** See
> [When Merge all runs the fixer](merge-conflicts.md#when-merge-all-runs-the-fixer).

Pressing it merges nothing yet. It opens a dialog with:

- **what will be merged, in order**: the lowest number first, except that a
  session's parent always comes before it;
- **what is left out, and why**: drafts (unless only an unmerged parent earlier
  in the list keeps it one), pull requests chief-web is still building,
  reviewing or fixing, ones that target another branch than they should, and
  ones that build on a session that is not in the list;
- **how many others are not touched**: other branches, and forks;
- **the merge method**: squash, merge commit or rebase, used for all of them.
  The repository has to allow it.

After you confirm, it runs in the background. For each pull request chief-web
waits until GitHub will merge it, for up to 30 minutes, and also waits while
checks that are not required are failing or still running. One that cannot be
merged is skipped with its reason, together with everything that builds on it,
and the next one gets its turn.

A card in the panel shows the current pull request, what it is waiting on, and
what is merged, skipped and still to come. You can close the page; the card is
there again when you come back. **Stop** ends it before the next merge. A
conflict fix that is already running still finishes and pushes, but its pull
request is not merged. At the end the card is the summary: it marks the pull
requests whose **conflicts were fixed by Claude** and gives the reason for each
skipped one. A server restart ends a Merge all and clears the card; what was
merged stays merged, and pressing the button again picks up what is still open.

| Endpoint | What it does |
| --- | --- |
| `GET /api/pull-requests/<repository id>/merge-all` | `{ plan, job }`: what would be merged now, read from GitHub, and the repository's last Merge all or `null`. |
| `POST /api/pull-requests/<repository id>/merge-all` | Starts one and answers `202` with the job. |
| `GET /api/repository-merges` | `{ merges }`: the last Merge all of each repository since the server started. |
| `GET /api/repository-merges/<job id>` | Follows one. |
| `DELETE /api/repository-merges/<job id>` | Stops one. The answer can still say `running`, until the current step is over. |

The `POST` takes
`{ "method": "squash" | "merge" | "rebase", "numbers": [12, 15] }`. Both are
required. `numbers` are the pull requests you confirmed: the plan is worked out
again at the start, and nothing outside that list is merged. It answers `409`
while a Merge all (`repository_merge_running`) or a stack merge
(`stack_merge_running`) runs in that repository, and when no Claude account is
signed in (`claude_not_authenticated`). The [agent API](send-to-chief.md) has no
merge endpoint.

## Repositories

`/repositories` lists the registered repositories and edits them; see
[Repositories](repositories.md). Editing a repository also shows its **Saved
logins**: the logins the voice call's ["watch with me"
card](voice.md#watch-with-me) can type into a page for you. Each row shows the
label, host and username, never the password, with a trash button that asks
before deleting. Below the list, a URL, an optional label, a username and a
password add one.

## Browser terminals

The `/terminal` page opens a real PTY inside a running container and streams it
to an [xterm.js](https://xtermjs.org) terminal over a WebSocket. It is the
interface used to drive Claude Code sessions and to complete interactive login
flows.

How it works:

- `POST /api/terminals` creates a TTY-backed `exec` in the target container
  through the **Docker Engine API on the unix socket** — not the CLI, because
  `docker exec -it` requires a TTY on its own stdin, which a WebSocket bridge
  does not have. The API version is negotiated with the daemon on first use.
- The browser attaches at `ws://…/api/terminals/<id>/stream`. Binary frames are
  raw PTY bytes in both directions; text frames are JSON control messages
  (`resize` upstream, `attached` / `exit` / `error` downstream).
- **The server owns the terminal, not the tab.** Output is appended to a
  server-side scrollback buffer (2000 lines by default, at least 500 required),
  so closing the tab, reloading, or losing the network only detaches a viewer.
  Reconnecting to the same terminal id replays the buffer and resumes typing
  into the same shell. The id is kept in the page URL (`/terminal?id=…`), so a
  refresh rejoins automatically.
- The process only ends when you close the terminal (`DELETE
  /api/terminals/<id>`) or it exits by itself. Closing it sends **SIGHUP** to
  the shell — an interactive shell ignores SIGTERM — and escalates to SIGKILL
  after half a second. The pid is recorded by a wrapper inside the container,
  because the pid Docker reports for an exec is a *host* pid and cannot be
  signalled from within the container's PID namespace.
- Copy with Ctrl+Shift+C (or Ctrl+Insert), paste with Ctrl+Shift+V or Ctrl+V.
  Outside a secure context (plain HTTP to a LAN address) the browser has no
  clipboard API, so Ctrl+Shift+V falls through to the browser's own paste.
  The terminal refits to the window on every layout change and tells the PTY its
  new size.
- **It works on a phone.** Below the `lg` breakpoint the app's menu is a
  drawer, and the side column beside a terminal — the container list here, the
  details and settings on a session page — folds behind a toggle, so the
  terminal (or the planning terminal) gets the screen. The font drops from
  15px to 12px below `md`, which gives a phone about 40 columns. A PTY has one
  size, so the last viewer to attach or resize sets it for everyone watching:
  a desktop tab that is open at the same time shows output drawn at the
  phone's width until that tab is resized or reloaded.

`GET /api/containers` lists the running containers a terminal can target; once
sessions exist (US-009) their containers show up there.

## Settings

`/settings` holds the configuration that is not environment-specific, stored in
the `settings` table so it can be changed without a restart:

- **GitHub Personal Access Token** — used to open pull requests on your behalf.
  A classic PAT needs the `repo` scope; a fine-grained token needs *Contents:
  read/write* and *Pull requests: read/write* on the target repositories. The
  token is write-only: after saving, the API only ever reports whether one is
  configured plus its last four characters. **Validate** calls
  `GET https://api.github.com/user` with the token and shows the account it
  authenticates as, or GitHub's error.
- **Account for PR review, feedback and conflict fixes** (Settings → GitHub) —
  the [Claude account](claude-auth.md#settings) code review, PR feedback and
  merge-conflict fix runs mount. **Automatic** (or **Default**, once a default
  is pinned) follows the default account. Applies from the next run.
- **Max concurrent building sessions** — the build concurrency cap.
  `MAX_CONCURRENT_SESSIONS` only supplies the default until a value is saved here.
- **Agent timeout (minutes per iteration)** — how long one headless `claude -p`
  may run on a single story, 1–720 minutes, default 30. It is read at the start
  of every iteration, so a change applies to the next one with no restart, and
  an iteration that runs out of time counts as a failed attempt toward the two
  retries. The number is also written into the prompt, so the agent knows what
  it is being held to and can decide against starting the whole test suite with
  four minutes left. `BUILD_ITERATION_TIMEOUT_MS` only supplies the default.
- **Test in a running app** — on by default. Planners end each PRD with a
  `TEST-001` story when the app can be run, and that story gets a Docker daemon
  of its own and a headless browser. Off, planners stop writing it and a test
  story runs without Docker. See [Testing in a running app](testing.md),
  including what the privileged sidecar means.
- **Planning model**, **Build model** and **Review model** — which model Claude
  Code runs on, set separately for the interactive planning terminal, for each
  headless story iteration of the build loop, and for the one
  [code review](code-review.md) pass over a finished branch. The choices are
  Claude Code's own `--model` aliases — `opus`, `sonnet`, `haiku`, `fable` — so
  each keeps meaning the latest model of its family as the pinned CLI in
  `runner/Dockerfile` moves.
  The default is **Let Claude Code choose**: no `--model` is passed at all and
  the CLI applies its own default, which on a subscription is whatever the plan
  defaults to. Splitting them is the point — planning is one conversation and
  cheap to run on the best model, a build is one fresh invocation per story and
  is where the usage goes, and a review is one pass over a diff that is already
  written. The planning model applies to the next terminal you open; the build
  model is read at the start of every iteration, so changing it mid-build
  applies from the next story and never rebuilds one already committed; the
  review model is read when a review starts. To offer a pinned id
  (`claude-opus-5`) or another family, add it to `AGENT_MODELS` in
  `server/src/settings/service.ts` and `web/src/api.ts` — the allowlist is
  deliberate, because `--model` accepts any string and only warns on one it does
  not recognise, so an unchecked typo would run a whole build on the fallback
  rather than failing.
- **Advisor** — an experimental second model that a *build* iteration's agent
  may consult on its own initiative at hard decision points; its guidance comes
  back into the same run. It is passed as `--advisor` next to `--model`, and
  the choices are `opus`, `sonnet` and `fable` — Haiku is absent because it
  cannot act as an advisor. The default is **No advisor**, which means the
  feature is off: no flag is passed and the iteration is exactly what it was
  before. Unlike the three model fields it applies to build iterations only —
  never to planning, review, PR descriptions, PR feedback, merge-conflict fixes
  or Sentry — and it is read per iteration like the build model. An advisor
  weaker than the build model is allowed: Claude Code runs the iteration
  normally and prints a warning on stderr saying the advisor will not be used,
  which shows up in the build log. It needs the **Anthropic API** — it is unavailable on
  Bedrock, Vertex/Agent Platform and Foundry — and a main model that supports
  it. Every consultation re-reads the whole transcript at the advisor model's
  rates, uncached, so it is billed **in addition to** the build model. The
  feature is experimental. See [The advisor](build-loop.md#the-advisor) and
  [Claude Code's advisor docs](https://code.claude.com/docs/en/advisor).
- **Default thinking effort** — the `--effort` level for sessions that have no
  effort of their own: **CLI default** (no flag; the default) or `low`,
  `medium`, `high`, `xhigh`, `max`. It applies to the planning terminal and
  build iterations only, never to code review, PR feedback or merge-conflict
  fixes. A change reaches every session left at **Default** from its next
  launch: the next terminal opened, or the next build iteration. See
  [Thinking effort](sessions.md#thinking-effort).
- **Planning questions** — the [quick question buttons](sessions.md#planning)
  above the planning terminal, edited one question per line. The defaults are
  *Any open questions?* and *Re-check the entire PRD for issues, gaps and other
  unwanted behaviour*. Each line is trimmed and blank lines are dropped. Saving
  an empty list keeps it empty and hides the buttons; it does not bring the
  defaults back. **Restore defaults** refills the editor with the two defaults,
  which take effect once you save. At most 10 questions, each at most 500
  characters and a single line; a list over a limit is refused with an error
  under the editor. The session page re-reads the list each time it polls, so a
  change reaches an open planning page without restarting the terminal.
- **Run code review on new sessions** — the starting value of the **Code
  review** checkbox on the new-session form, and what a session created through
  `POST /api/sessions` without a `codeReview` field gets. It is only a default:
  sessions that already exist keep the flag they were created with, and any
  session can be toggled on its own page. See [Code review](code-review.md).
- **Scan for merge conflicts every (minutes)** and **Fix merge conflicts
  automatically** — how often open `chief/` pull requests are checked for merge
  conflicts (1–1440, default 30) and whether the fixer runs at all. Both are
  read on the fly, so a change applies from the next scan; off means no scan, no
  agent and no GitHub requests. See
  [The merge conflict fixer](merge-conflicts.md).
- **Commit author name and email** — the git identity agents commit with inside
  session containers. Blank restores the defaults (`chief-web` /
  `chief-web@localhost`), which are also baked into the runner image. Use an
  address your GitHub account owns if you want the commits linked to it.
- **Claude Code** — the list of Claude accounts: add one (an interactive login
  in a browser terminal), rename it, sign it in again, re-check it, remove it,
  and **Make default** to pin the **default account** everything without an
  account of its own runs on — or **Choose automatically** to let chief-web
  place that work itself, the default, with the account it would use next
  marked **Next up**. Each row shows the account's status and its 5-hour and
  7-day usage. See [Claude authentication](claude-auth.md#automatic-choice).
- **Account for Sentry fixes** (Settings → Sentry) — the Claude account Sentry
  issue planning and fix sessions run on; **Automatic** (or **Default**)
  follows the default account. The rest of the Sentry settings are described in
  [Sentry](sentry.md#2-paste-it-into-settings).
