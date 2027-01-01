[← chief-web](../README.md) · [All docs](../README.md#documentation)

# Sessions

A session is one feature: its own container, its own clone, its own branch. The
[dashboard](interface.md#sessions) creates one from a repository, a name, a base branch, a PR
target (`develop` or `main`), an optional scheduled start, a [code
review](code-review.md) flag and optional [feedback](#feedback-sessions). The name is a slug (letters, numbers, hyphens,
underscores), unique per repository, and becomes both the feature branch
**`chief/<session-name>`** and the workspace directory.

Submitting the form does four things, in order:

1. writes the session row as `pending`;
2. starts its container (see [Session containers](architecture.md#session-containers));
3. asks `origin` whether `chief/<session-name>` already exists;
4. clones the base branch into `/workspace/repo` and creates the feature branch
   from `origin/<base branch>`.

Each step runs as its own `docker exec` inside the container, so it uses the
repository's deploy key and the runner's SSH configuration — nothing about the
clone is special-cased on the server. Everything the shell needs arrives in the
environment, so a repository URL or branch name is never parsed as shell syntax.

**A feature branch that already exists on `origin` stops the setup.** The message
says so and asks for a different session name (or for the remote branch to be
deleted). chief-web never reuses or force-pushes a branch it did not create — a
leftover branch from a deleted session is somebody's work until they say
otherwise.

Any other failure — an unreachable remote, a missing base branch, a rejected key
— leaves the session **`pending`** with git's own stderr on screen, the reason
stored on the session, and a **Retry setup** action. The container of a failed
setup is removed; the workspace is not, so a retry reuses an existing clone
instead of starting over. `SESSION_SETUP_TIMEOUT_MS` caps each git command.

## Sessions a recurring task started

Not every session is created by hand. A [recurring
task](scheduling.md#recurring-tasks) — a stored prompt plus a cron expression —
spawns a fresh session of its own on every occurrence that comes due, named
`<task name>-<YYYYMMDD-HHmm>`, stamped in UTC. It is an ordinary session in
every way that matters: its own container, its own clone, its own branch, the
same setup steps above, the same [build loop](build-loop.md), the same queue and
the same delivery. Three things are different:

- **nobody plans it.** There is no browser terminal and no PRD conversation:
  chief-web writes a single-story PRD from the task's prompt and marks the
  session ready itself, so it goes from `pending` to `ready` to building without
  anyone touching it.
- **it may finish without a pull request.** When the run committed nothing —
  the usual outcome of a nightly "fix what the linter reports" task — the push,
  the pull request and the code review are all skipped and the session goes
  straight to `finished`, showing *nothing to deliver* instead of a PR link.
  Only recurring runs do this; an interactive session with an empty branch still
  goes through delivery.
- **it is one occurrence of a schedule.** The session page links back to the
  task, the task's history records what became of this run, and the next
  occurrence is skipped for as long as this one is unfinished or its pull
  request is still open.

Deleting a recurring task does not delete the sessions it ran; they stay exactly
where they are, with their branches and pull requests, and simply stop belonging
to a task.

## Feedback sessions

A session can carry **feedback**: what is wrong, or could be better, in an
application the repository already has ("the checkout total is wrong when you
use a coupon"). It is the session's `feedback` field, up to 4000 characters
(trimmed; blank means none), set when the session is created: by the
**Feedback** box on the new-session form, by `feedback` in
`POST /api/sessions`, or by chief's `start_feedback_session` on a
[voice call](voice.md#feedback-sessions). `GET /api/sessions` and
`GET /api/sessions/:id` return it (`null` when there is none), and the
dashboard marks such a session with a **Feedback** badge.

A feedback session is planned from the feedback instead of from "what do you
want to build?". The [planning](#planning) prompt quotes it verbatim and asks
the agent to find the code involved, to reproduce the problem in the browser
when one is available, and to write a `## Feedback` section into `prd.md`: the
feedback, the pages involved as paths, and, when the browser was used, the
steps to reproduce it with what was expected and what was observed, plus links
to screenshots in `.chief/prds/<session-name>/screenshots/`. That section is
not a story, so [Mark ready](#marking-a-session-ready) ignores it; the
[build loop](build-loop.md) tells every iteration to read it. Past planning, a
feedback session is an ordinary session.

## Sessions sent from Claude Code

[Send to chief](send-to-chief.md) creates a session from outside chief-web: a
Claude Code conversation in another project writes the PRD, and the
`/send-to-chief` skill sends it with `POST /api/agent/sessions`, authenticated
by the agent API token. The session is created exactly like one from the
dashboard — row, container, clone, feature branch — and two things differ:

- **it arrives with a PRD.** The PRD is validated with the same parser as
  [Mark ready](#marking-a-session-ready) before the session exists, kept on the
  session, and written to `.chief/prds/<session-name>/prd.md` as soon as setup
  succeeds. When setup fails it waits on the session, and **Retry setup**
  writes it.
- **it is never marked ready for you.** Unlike a recurring run, it stays
  `pending` until you have reviewed the PRD and clicked **Mark ready**. Code
  review is off unless the request asked for it.

## Session states

A session is in exactly one of seven states, and the badge on the
[dashboard](interface.md#sessions) is that state:

| Status | What it means | What moves it on |
| --- | --- | --- |
| `pending` | Being set up, or being planned: there is no PRD chief-web can build yet | **Mark ready**, once `prd.md` parses — or a start through the [agent API](send-to-chief.md#post-apiagentsessionsidstart), which marks it ready and starts the build in one go |
| `ready` | The PRD is parsed and the stories are in the database | **Start build** (or a start through the [agent API](send-to-chief.md#the-agent-api)), a [scheduled start](scheduling.md#scheduled-starts), or its turn in the [queue](scheduling.md#concurrency-and-the-build-queue), which for a session that [builds after another one](#building-after-another-session) comes once that one is built |
| `building` | The [build loop](build-loop.md) is running an agent on a story | The loop itself: completion, a failure, or **Stop build** |
| `waiting` | Paused by Claude's [usage-limit hold](build-loop.md#the-usage-limit-hold); the container and the build slot are kept, and `waiting_until` says when it resumes | The scheduler when the hold expires or another account can take over ([failover](#claude-account)), **Resume now**, or **Stop build** |
| `deciding` | The build agent asked you something it cannot decide itself and is waiting for the answer, holding its context, its container and its build slot ([Decisions](decisions.md)) | **Send decision**, the agent giving up on the wait, or **Stop build** |
| `failed` | A stage gave up and stored why (see [Failure and recovery](build-loop.md#failure-and-recovery)) | **Retry**, which resumes at the stage that failed |
| `finished` | Every story is `done`, the pull request is open and the [code review](code-review.md), if it was on, has been posted — or, for a [recurring run](#sessions-a-recurring-task-started) that changed nothing, there was nothing to deliver at all | Nothing — the session's work is on `origin` |

A queued session is `ready` with a `queued_at` timestamp, not a state of its
own, so leaving the queue costs nothing.

## Code review

Every session carries one more flag: whether chief-web reviews the pull request
it opens. It is set on the new-session form (seeded from **Settings → Run code
review on new sessions**) and can be changed from the session page at any time
until the session is finished. What the review does, what it posts and what
happens when it fails is [its own page](code-review.md).

## Thinking effort

A session can also carry a **thinking effort**: how hard Claude Code thinks
before it answers, passed to the CLI as `--effort <level>`. There are five
levels, from least to most: **`low`**, **`medium`**, **`high`**, **`xhigh`**
and **`max`**. More effort means more thinking tokens per turn, so it costs
more usage and time.

The effort applies to the two places chief-web launches Claude Code for a
session: the [planning terminal](#planning) and every
[build iteration](build-loop.md). Nothing else changes. The
[code review](code-review.md) pass, pull request feedback runs and
[merge conflict fix](merge-conflicts.md) runs always launch without
`--effort`, whatever the session or the setting says.

The effort a launch uses is resolved in this order:

1. **The session's own effort**, if it has one. Set it on the new-session form
   or in the **Thinking effort** card on the session page.
2. **The global default**, **Settings → Default thinking effort**, for a
   session left at **Default**.
3. **Claude Code's own default**, when neither is set. In that case no
   `--effort` is passed at all.

A session left at **Default** stores no level of its own, so a later change to
the global default reaches it too. Sessions created by a
[recurring task](#sessions-a-recurring-task-started), a Sentry fix or a voice
action always start at **Default**.

**A change applies from the next launch.** Nothing is restarted. The planning
terminal reads the effort when it is opened, so a terminal that is already
open keeps its effort until you close it and open a new one. A build reads it
at the start of every iteration, so a change made while a session is
**building** applies from the next iteration, and the story that is running
finishes at the old effort. Each iteration writes the effort it uses to the
build log as `Thinking effort: <level> (session)` or `(default)`. Once a session
is **finished** its effort can no longer be changed, because no agent will run
for it again.

## Parallel stories

**Parallel stories** is how many of the session's stories may be built at the
same time: a whole number from **1 to 10**, default **3**. Stories that do not
depend on each other then run side by side, each in its own git worktree, and
are merged back into the session branch as they finish; `1` builds them one
after another in the clone, exactly as before the setting existed. How the
build decides what may run together, and what happens on a conflict, a failure
or a question, is in [Parallel stories](build-loop.md#parallel-stories).

- **Where it is set.** The new-session form has a **Parallel stories** field
  next to **Thinking effort**; a value that is not a whole number from 1 to 10
  stops the submit. The session page has a **Parallel stories** card under the
  thinking effort card, with a badge reading *1 at a time* or *up to N*; it
  saves when you leave the field or press Enter. The
  [agent API](send-to-chief.md) takes it as `maxParallelStories` on create, and
  `PUT /api/sessions/<id>/max-parallel-stories` with
  `{ "maxParallelStories": <n> }` changes it (`400
  invalid_max_parallel_stories` for anything outside 1–10).
- **A change applies from the next story the build starts.** Nothing running
  is touched: lowering it lets the stories that are running finish and starts
  nothing new until fewer than the new limit run; raising it starts more
  runnable stories as soon as the build next looks.
- **When it can be changed.** In every state that can still build stories:
  `pending`, `ready`, `building`, `waiting`, `deciding` and `failed` — a failed
  parallel run is exactly when dropping to `1` before **Retry** is useful. Once
  the story loop is over (`reviewing`, `fixing`, `finished`, `pr-open`,
  `merged`) it is locked (`409 max_parallel_stories_locked`).
- **It never takes more than one build slot.** However many stories run, the
  session uses one container and one
  [build slot](scheduling.md#concurrency-and-the-build-queue).

Sessions created without a value — by a
[recurring task](#sessions-a-recurring-task-started), a Sentry fix or a voice
action — get the default of 3.

## Building after another session

A session can **build after** another session of the same repository: its
**parent**. Use it when work has to land in order, each part on top of the one
before: a chain of [Plane sub-items](plane.md#sub-items), or a feature sent
from Claude Code as [several sessions](send-to-chief.md#sending-a-chain). A
session with a parent:

1. **Starts only once the parent is built.** "Built" means every story done and
   the branch pushed: the parent is `reviewing`, `fixing`, `pr-open`, `merged`
   or `finished`. Starting the child earlier (**Start build**, the
   [agent API](send-to-chief.md#post-apiagentsessionsidstart), a scheduled
   start) puts it on the [build queue](scheduling.md#concurrency-and-the-build-queue),
   where it waits without holding a slot. The sessions behind it in the queue
   are served meanwhile, and the next pump after the parent is built starts it.
   The session page reads *after <parent>* instead of *queued #n*, and
   **Leave queue** takes it off as usual.
2. **Starts from the parent's branch.** Its own branch was cut from the base
   branch at setup. When its first build starts, chief-web rebases it onto
   `origin/<parent branch>`, before any story runs. Nothing has been pushed
   from it yet, so this rewrites nothing anyone has seen. When git refuses (a
   commit on the branch that does not apply on top of the parent's), the start
   fails with git's message and the session stays `ready`. When the parent is
   already merged, the branch is put on top of the fresh base branch instead.
   Where it was put is stored as `stacked_on`, and from then on the session
   never waits for its parent again: a retry or a resume carries on as usual.
3. **Opens its pull request against the parent's branch, as a draft.** The pull
   request then shows only this session's changes, and the
   [description](pr-descriptions.md) is written from that same diff. The body
   says which session it builds on. The [code review](code-review.md) runs as
   usual, but the pull request **stays a draft until the parent is merged**,
   and the session sits in `pr-open` meanwhile.
4. **Is released once the parent is merged.** The pull request sync, which
   asks GitHub about every open pull request every 15 minutes by default
   (`PR_SYNC_INTERVAL_MS`, or the interval on the Settings page), notices the
   merge and, on the same tick, releases every pull request that was held for
   it:
   1. the PR target is merged into the branch (a merge commit, never a
      rebase or a force push), so the parent's work, squashed or not, drops
      out of the diff. A conflict is aborted and left to the
      [merge conflict fixer](merge-conflicts.md);
   2. the branch is pushed;
   3. the pull request is moved to the PR target (GitHub does this by itself
      when the parent's branch is deleted on merge);
   4. it is marked ready for review.

   A release that fails (GitHub down, a rejected push) is written on the
   session and tried again on the next sync. A parent merged before the child
   opened its pull request is handled at delivery instead: the branch catches
   up first, and the pull request is opened against the PR target.

A chain can be longer than two: each session waits for the one before it, and
each pull request is released when the one before it is merged. Several
sessions can build after the same parent.

**Planning knows about it.** The planning terminal and the
[headless draft](#headless-drafts) of a session with an unmerged parent are told
that the parent's work will be in the code by the time this one builds, with
the parent's story titles when its PRD parses, so they plan only what this
session adds.

**Setting it.** The new-session form has a **Builds after** field listing the
repository's sessions that are not merged; **New session after this one** on a
session page opens the form with it filled in. The session page has a **Builds
after** card: the parent, what it holds back right now, the sessions that build
after this one, and a select to change the parent. Through the API it is
`parentSessionId` on `POST /api/sessions` and
[`POST /api/agent/sessions`](send-to-chief.md#post-apiagentsessions), and
`PUT /api/sessions/<id>/parent` (or `/api/agent/sessions/<id>/parent`) with
`{ "parentSessionId": "<id>" }`, or `null` to build on its own.

- A parent must be a session of the **same repository**, and not one that
  already builds after this session (`400 invalid_parent_session`; an unknown
  id is `400 parent_session_not_found`).
- A parent can be **set or changed** while the session is `pending` or `ready`
  and its build has not started. After that it is `409
  parent_session_locked`: the branch already sits on the old parent's.
- It can be **removed** until the session is merged. The session then builds
  on its own: a start no longer waits, and a pull request held as a draft is
  moved to the PR target and marked ready on the next pull request sync, its
  branch still carrying whatever of the parent's work it was built on.
- **Deleting the parent** makes its children ordinary sessions in the same way.
  A child still waiting to start then starts from its own base branch.

### Merging a stack

A session together with every session that builds after it, directly or
further down, is a **stack**. The
[Pull requests page](interface.md#pull-requests) shows each stack that has an
open pull request as a card above the repository's pull requests: its sessions
in merge order (parents first), their pull requests and states, and **Merge all
in order**.

The button asks for a merge method (squash, merge commit or rebase; the
repository has to allow it) and then works through the stack in the
background, one session at a time:

1. the pull request is released as above, if it is still held: the PR target
   merged in, the branch pushed, the pull request moved to the target and
   marked ready;
2. chief-web waits until GitHub says it can be merged, checks included,
   looking every 15 seconds for up to 30 minutes;
3. it merges it, at the head it checked, and marks the session `merged`, which
   is what lets the next one go.

It **stops at the first pull request that cannot be merged** and says why on
the card: a conflict (the [conflict fixer](merge-conflicts.md) takes it; press
the button again once it is resolved), a required approval, a method the
repository does not allow, a session that is still being reviewed or has no
pull request yet, or GitHub not being ready within the 30 minutes. Everything
before it stays merged; nothing after it is touched. The job runs in the
server's memory: a restart ends it, and pressing the button again starts at
the first session that is not merged. The page follows a running merge and
reloads the pull requests when it is over.

The endpoints are `GET /api/stacks`, `POST /api/stacks/<first session id>/merge`
with `{ "method": "squash" | "merge" | "rebase" }` (`202`, with the job), and
`GET /api/stack-merges/<job id>`. The agent API never merges anything.

**Merge all in order** is about one stack. [**Merge all**](interface.md#merge-all),
at the top of the repository's panel, is about every open `chief/` pull request
of the repository, stacks included. It also merges parents first and releases
each held pull request the same way, but it differs in what it does with trouble:

| | Merge all in order | Merge all |
| --- | --- | --- |
| Merges | one stack | every open `chief/` pull request of the repository |
| A conflict | stops | has Claude Code [resolve it, and merges that unread](merge-conflicts.md#when-merge-all-runs-the-fixer) |
| Another pull request it cannot merge | stops | skips it and what builds on it, and goes on |
| Checks that are not required and fail or still run | merges anyway | waits up to 30 minutes, then skips it |
| **Stop** button | no | yes |

Only one of the two runs in a repository at a time; the other is refused with
`409` until it is over.

## Claude account

chief-web can have [several Claude accounts](claude-auth.md), and each session
runs on one of them. Every container the session gets — the planning terminal,
the build, the review, the pull request description — mounts that account's
login, and its usage counts against that account's limits.

**The picker.** The new-session form has a **Claude account** field right after
**Thinking effort**, and the session page has a **Claude account** card under
the thinking effort card. Both open the same picker: each account with its
status dot, its nickname or email, and its 5-hour and 7-day usage, marked *not
signed in* or *sign in again* (those cannot be chosen) or *on hold* (it can be
chosen; the work fails over or waits, see below).

**Automatic, or the default.** The first choice stores no account of its own,
so a later change of the setting reaches the session too. With no default
pinned it reads **Automatic**: chief-web picks the account at each launch of
agent work — accounts without a 7-day limit first, then the week that resets
soonest — and keeps the session on it until its 5-hour or 7-day usage passes 95%
([Automatic choice](claude-auth.md#automatic-choice)). The open list says which
account it would pick now. With a default pinned by **Make default** in
[Settings → Claude Code](claude-auth.md#make-default), it reads **Default
(<name>)** and the session runs there. The account a launch uses is resolved in
this order:

1. **The session's own account**, if it has one.
2. **The pinned default**, if there is one.
3. **The automatic choice** otherwise.

With no account signed in at all, no session can be created or planned. A
session whose account is removed falls back to the default. Sessions created by
a [recurring task](#sessions-a-recurring-task-started) run on the task's
account, Sentry fix sessions on the Sentry account
([Settings](claude-auth.md#settings)), and voice-created sessions follow the
default (automatic unless one is pinned).

**Changing it on a running session.** The card saves on change. Nothing is
interrupted: the account is read when agent work is launched, so the change
applies from the next build iteration, planning terminal, review or
description, and the story that is running finishes on the old account. Unlike
the thinking effort, an account cannot be swapped inside a running container,
so that next launch **recreates the session's container** on the new account
first — the workspace on the data volume is kept; a planning terminal or
browser terminal open in the old container closes. The toast says so when the
session has a container. Once a session is **finished** or merged its account
can no longer be changed (`409 claude_account_locked`).

**Failover.** When the session's own or pinned account is held by its
[usage limit](build-loop.md#the-usage-limit-hold), the session does not have to
wait: it runs on another signed-in account that is not held and whose 5-hour
and 7-day usage are at most 95% — the first in the same drain order the automatic choice
uses. (An automatic session needs no failover: its next launch is simply placed
elsewhere, and the card reads **Chosen automatically: running on <name>**.) The card's badge names the account
it is actually running on, the card reads **Running on <other> while <own> is
on hold until <time>**, and the sessions list carries the same line without
the time. As soon as its own account's
hold has expired, the next launch takes it back home. When no other account
qualifies, the session waits at **waiting** as it would with one account. The
full rules are in [Failover](claude-auth.md#failover).

## Planning

Each session has a page of its own at `/sessions/<id>`, and while the session is
**pending** that page is `chief new` in the browser: it opens a browser terminal
inside the session's container running **`claude` interactively in
`/workspace/repo`**, started with chief's PRD-generation prompt targeting
`.chief/prds/<session-name>/prd.md`.

The prompts are ported from chief's `embed/init_prompt.txt` and
`embed/edit_prompt.txt` into `server/src/planning/templates.ts`, so the
conversation is the one chief has: 3–5 clarifying questions with lettered
options ("1A, 2C, 3B"), then a PRD written in chief's exact format —
`### US-xxx: Title` headings with `**Status:**`, `**Priority:**`,
`**Description:**` and `- [ ]` acceptance criteria. chief's own prompts leave
the status line implicit (chief writes it itself), so chief-web appends the
story format it parses to both prompts.

- **Start planning** uses the init prompt, with the optional "what do you want
  to build?" text filling chief's `{{CONTEXT}}` slot. `--model` is passed when a
  planning model is set (**Settings → Planning model**), and omitted otherwise.
- **Resume planning** uses the *edit* prompt whenever `prd.md` already exists,
  exactly like `chief edit`: an existing PRD is changed, never rewritten.
- The terminal is an ordinary [browser terminal](interface.md#browser-terminals), so the
  server owns the process. Reloading the page or opening a second tab rejoins
  the same conversation; only **Close terminal** ends it.

Above the terminal sits a row of **quick question** buttons, one per entry of
**Settings → Planning questions** — by default *Any open questions?* and
*Re-check the entire PRD for issues, gaps and other unwanted behaviour*. A click
sends the button's text to the terminal followed by Enter, exactly as if you had
typed it, and puts the focus back in the terminal. The buttons are disabled
unless planning is running and the terminal is connected; an empty list hides
the row altogether.

The page also shows a live indicator for `prd.md`: whether it exists, when it
was last written, how many stories it holds, and — when it does not parse — the
parse errors with their line numbers. It is polled from the workspace on the
data volume (a `stat` plus a parse of a small markdown file), never through
Docker. The parser lives in `server/src/prd/` and follows chief's
`internal/prd/markdown.go`.

### Headless drafts

**Draft it for me** is the other way to plan, without a terminal. Claude runs
headless (`claude -p`) in the session's container. It reads the code and writes
the whole PRD on its own, taking its recommendation wherever something is open
and marking each such assumption in the PRD. Then it comes back with only the
questions it could not settle, at most six, each with two to four options.
An optional description fills the same slot as **Start planning**'s.

The PRD opens with a `## TL;DR`: two to four plain sentences on what will be
built. The draft panel shows it at the top, under **What will get built**, so
you know what the questions are about before you answer them. Claude keeps it
up to date every round, and the panel reads it from the PRD each time, so an
edit made in the planning terminal shows too.

The questions appear as cards on the session page, with the recommendation
preselected. Pick another option or write your own answer, add an optional
note, and press **Send answers**; **Use all recommendations** accepts them all.
Claude resumes the same conversation, updates the PRD and either asks again or
says it is done. Answered questions collect under **Decided**. When the draft is
done, **Request changes** sends free-text changes the same way, and **Mark
ready** works as usual.

- The draft runs on a Claude account like a build does, so the automatic choice
  and [failover](claude-auth.md#failover) apply. When the account hits its usage
  limit, the draft waits and runs again on its own once the limit lifts.
- A draft that runs past 20 minutes is stopped and marked failed. One that was
  running when the server restarted is marked interrupted. **Retry** carries on
  from where it stopped, in the same conversation.
- At most two drafts run at once (the `planning_max_concurrent_drafts` setting,
  1 to 10). The rest wait their turn and start on their own.
- A draft and the planning terminal never run at the same time. **Continue in
  terminal** opens the draft's own conversation interactively, so nothing is
  lost by switching.
- The sessions list shows **N questions** on a session waiting on your answers,
  and **drafting** while Claude writes.

[Plane](plane.md) starts a draft for every story it picks up, with the story's
brief in `.chief/prds/<session-name>/brief/`.

Planning is behind the same guard as session creation: at least one Claude account has to be
signed in (see [Claude authentication](claude-auth.md)) before an
interactive `claude` can be started.

## Marking a session ready

**Mark ready** is the gate between planning and building: it parses
`.chief/prds/<session-name>/prd.md` and only promotes the session from
**pending** to **ready** if the whole file is usable. Nothing is ever built
against a PRD chief-web cannot read.

- On success the parsed stories are synced into the `stories` table — new ones
  inserted, existing ones updated in place (their commit SHAs survive), and ones
  the PRD no longer has removed — and the page lists them by id, title, priority
  and status.
- On failure the session **stays pending** and the specific parse errors are
  shown with their line numbers and what was expected (an unknown status value,
  a non-integer priority, a duplicated story id, a story with no acceptance
  criteria, a file with no stories at all). This is a `200` with `ok: false`,
  not an error response: it is a result to read, not a failed request.
- **Back to planning** returns a ready session to `pending` so the PRD can be
  edited again (the [agent API](send-to-chief.md#post-apiagentsessionsidback-to-planning)
  can do the same). The stories stay in the database until the next
  **Mark ready** reconciles them with the file.

The parser is a round trip. `setStoryStatus(content, id, status)` in
`server/src/prd/write.ts` rewrites a single `**Status:**` line in place —
inserting one under the heading when the story has none — and leaves every other
byte of the file, including its prose, ordering and CRLF endings, untouched.
The PRD is the agent's document; the status line is the only thing chief-web
writes into it.
