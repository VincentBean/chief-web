[← chief-web](../README.md) · [All docs](../README.md#documentation)

# The build loop

**Start build** turns a **ready** session into a **building** one and hands it to
the Ralph loop (`server/src/build/`) — or, when every build slot is taken, into
the [FIFO queue](scheduling.md#concurrency-and-the-build-queue). One iteration is:

1. Re-read `prd.md`, sync the `stories` table, and pick the story with the
   lowest priority number that is not `done`.
2. Write `**Status:** in-progress` for that story, into the file *and* the row.
3. Exec `claude --dangerously-skip-permissions --output-format stream-json --verbose -p "<prompt>"`
   in `/workspace/repo` inside the session container, with `--model` in front
   when a build model is set (**Settings → Build model**), and `--advisor`
   after it when an advisor model is set (**Settings → Advisor**; see
   [The advisor](#the-advisor)), and `--effort <level>` after those when the
   session has a [thinking effort](sessions.md#thinking-effort) of its own or
   **Settings → Default thinking effort** is set. The effort is re-read from
   the session row at every iteration, so a change made mid-build applies from
   the next story attempt. It is written to the log as
   `Thinking effort: <level> (session)` or `(default)`. With neither set, no
   `--effort` is passed. The code review, PR feedback and merge conflict fix
   runs never get the flag. Last comes `--mcp-config`, pointing at the one MCP
   server an iteration gets: `chief`, offering `ask_operator` and nothing else
   ([Decisions](decisions.md)). The prompt is chief's `embed/prompt.txt`,
   ported verbatim into `server/src/build/templates.ts`,
   with the story inlined as JSON plus a chief-web addendum carrying the PRD's
   own context, the current `progress.md`, and what the agent has to leave
   behind: a commit `feat: US-xxx - <title>`, `**Status:** done` with the
   acceptance criteria checked off in `prd.md`, and a learnings entry appended
   to `.chief/prds/<session-name>/progress.md`.
4. Re-read `prd.md` and `git rev-parse HEAD`. A story that is `done` in the file
   is done; a HEAD that moved is recorded as that story's commit SHA. Nothing is
   taken on the agent's word.

The loop stops itself in five ways:

- **Completion.** Every story `done` hands off to the delivery step below,
  which pushes the branch and opens the pull request.
- **A stalled story.** An iteration that produces neither a status change nor a
  commit is retried twice; the third one marks the session **failed** with the
  agent's last output in `last_error`.
- **An iteration that runs out of time.** One headless `claude -p` may run for
  **30 minutes** by default, configurable per iteration on the settings page
  (1–720 minutes). An iteration cut short counts as a failed attempt exactly
  like a stalled one — even if it committed something — so the same two retries
  apply and the third failure ends the run. The agent it gave up on is *reaped*
  first (`SIGTERM`, ten seconds, `SIGKILL`), because the timeout itself only
  closes chief-web's end of the exec: the Docker Engine API cannot kill an
  exec, so without this the agent — and every test run and database server it
  started — would still be in the container, holding the clone, when the retry
  started a second agent in the same working tree. Each iteration records its
  pid under a file of its own, so an agent that outlives its iteration stays
  addressable. A run sweeps the container once before its first iteration too,
  for the case where the *server* was restarted mid-iteration.

  The agent is *told* its budget, in minutes, as part of the prompt: chief-web
  can enforce a deadline but it cannot make one arrive early, and an agent that
  does not know it is on a clock spends it like there is no clock. Along with
  the number it is told what being stopped costs — the commit is the only part
  of an iteration that survives it — and asked to prefer the tests that cover
  its change over the project's whole suite.
- **The iteration cap.** A run may take the outstanding stories plus 50%, never
  fewer than 10. A loop that is committing but never finishing anything hits it
  and fails, rather than churning forever.
- **Stop build.** The running agent is signalled (`SIGTERM`, via a pid file it
  writes inside the container) and the session goes back to **ready**.
  Everything already committed is kept, so a stopped build resumes rather than
  restarts. An agent that has not gone by the time the loop stops waiting for
  it is reaped, so the session is never made startable again while a previous
  agent is still in its workspace.

Not one of them, and not a stop at all: **a question.** An iteration that hits
a decision only the operator can make calls `ask_operator` and blocks inside
itself until it is answered. Nothing is given up — the agent keeps its context,
the container keeps the half-finished working tree, the session keeps its build
slot — and the iteration's own clock is stopped for as long as the question
stands, so a wait costs the run neither a retry nor a minute of its budget. The
session is **deciding** while it waits. See [Decisions](decisions.md).

Not one of them either: **a Claude usage limit.** An iteration refused because the
account is out of usage has produced neither a status change nor a commit, so it
looks exactly like a stalled story, and it was cut off part-way, so it looks
something like an iteration that ran out of time. It is neither. Nothing is
wrong with the build, nothing would be different if it were tried again
immediately on the same account, and there is nothing for an operator to fix —
so the build **moves to another Claude account** and carries on when one can
take it, and is **paused**, not failed, when none can. Neither costs it a retry
or an iteration. See [The usage-limit hold](#the-usage-limit-hold).

A **failed** session shows the stored reason at the top of its page, along with
the **stage** it failed at, and one **Retry** button. See
[Failure and recovery](#failure-and-recovery).

A PRD can end with a **test story**, `TEST-001`. It always runs last, after every
other story is done. It gets at least an hour, a Docker daemon of its own and a
headless browser, so it can start the app, try the change, fix what is broken
and report with screenshots. See [Testing in a running app](testing.md).

Everything above is the loop with **Parallel stories** set to `1`. With a
higher setting — the default is `3` — stories that do not depend on each other
run side by side, each in a worktree of its own; see
[Parallel stories](#parallel-stories).

## Parallel stories

A PRD's stories often touch unrelated code, and running them one after another
leaves most of the build's time spent waiting. With **Parallel stories** above
`1`, the loop works out which stories depend on which, starts every story whose
dependencies are done, and merges each one back into the session branch as it
finishes.

### The setting

**Parallel stories** is a per-session number from **1 to 10**, default **3**:
how many of the session's stories may have an agent running at the same time.
It is set on the new-session form and in the **Parallel stories** card on the
session page, and through the agent API as `maxParallelStories` (see
[Sessions](sessions.md#parallel-stories)).

- **`1` is the loop described above, unchanged:** one story at a time in
  `/workspace/repo`, no dependency analysis, no worktrees, no merges.
- **It is read again every time a story is about to start**, so a change made
  while the session is building applies from the next story the loop starts.
  Lowering it never stops an agent that is already running; the running stories
  finish, and nothing new starts until fewer than the new limit are running.
- **It is a limit, not a target.** Only stories whose dependencies are done
  can start, so a PRD whose stories build on each other still runs them one at
  a time.

### The dependency analysis

Before the first story agent, one more headless `claude -p` reads the whole
`prd.md` and answers with a JSON object naming, for each story, the stories it
needs to be merged first. It is told to change nothing and to prefer a
dependency when it is unsure; anything it changes in the clone anyway is
thrown away when it finishes. It runs on the build model, without
`ask_operator`, with a 30-minute limit of its own, and it costs no iteration
and no retry. In the log it is the section `iteration 0`, ending in the plan:

```
Dependency plan: agent
US-001 (no dependencies)
US-002 (no dependencies)
US-003 ← US-001, US-002
```

It is skipped when the setting is `1` or only one story is left to build. The
plan is stored on the session, so a resumed build, a Retry or a run after a
hold reuses it — the log says so — as long as the story ids in `prd.md` are
still the same. A PRD whose stories changed (back to planning, a story added or
removed) is analysed again.

**When the analysis gives no usable answer, the build runs sequentially.** A
timeout, a non-zero exit, output with no valid JSON document in it, an agent
that could not be started at all, or an answer with a dependency cycle all
fall back to a plan in which every story depends on the one before it in
priority order, so the stories run one at a time — in worktrees, merged back
one by one. The log reads `Dependency plan: fallback (<reason>)`, for example
`fallback (cycle: US-002, US-003)`, and the session page shows the same reason.
Unknown story ids, a story depending on itself and duplicates are dropped
quietly. A stop or a usage-limit refusal during the analysis stores no plan at
all: the next run analyses again.

### Worktrees

A parallel story never runs in `/workspace/repo`. When it starts, chief-web
creates a git worktree for it at `/workspace/worktrees/<story-id>`, on a new
branch `chief-story/<session-name>/<story-id>` taken from the session branch's
current HEAD, and copies `prd.md`, `progress.md` and `screenshots/` into the
worktree's own `.chief/prds/<session-name>/`. The agent is launched in that
directory, inside the same session container, and its prompt points every path
there: it works and commits on the story branch, and is told not to merge,
rebase or push. Everything else about an iteration — the model, the effort,
the advisor, the per-iteration timeout, the told budget — is as described
above.

All of a session's stories share its one container, its account and its
[build slot](scheduling.md#concurrency-and-the-build-queue). Worktrees are
created one at a time, so two story starts never race over git's own files.
`/worktrees/` is added to the clone's `.git/info/exclude`, so a worktree is
never committed into the session branch.

A fresh worktree has no installed dependencies and no tool caches, so each
story would begin with a full `composer install` and with every cache empty: on
a repository whose check runs PHPStan over the whole tree, that one cold check
took 10 to 38 minutes of each story, against seconds with a warm cache. So a
**merged story hands its ignored dependencies and caches to the next story's
worktree**:

- When a story is merged, before its worktree is removed, whatever of
  `vendor`, `node_modules` and `storage/framework/cache/*` git ignores is moved
  to `/workspace/warm/<epoch>-<story-id>/`. Only the newest such copy is kept,
  so a session holds one at most.
- A new worktree takes that copy and moves each entry in where the worktree has
  nothing and git ignores it, so a tracked file is never taken or covered (in a
  Laravel app, `storage/framework/cache/` itself is tracked for its
  `.gitignore`; only ignored entries inside it, such as a PHPStan result cache,
  come along). The copy is used up; a story that finds none installs as before.
  The server logs `story worktree starts with what a merged story left` with
  the entries it carried.
- An abandoned attempt keeps nothing: a half-done install should not start the
  next story.
- Everything is moved, never copied, so it costs a rename. The agent is told the
  folders may already be there and to run `composer install` / `npm install`
  once anyway, because a lock file may have changed since.
- PHPStan 2 stores its result cache with relative paths, so the cache still
  holds in a worktree at another path.

The build log stays one file. Lines from a parallel story are prefixed with its
id (`[US-003] …`), and the log view has a story selector to show one story's
lines only. The session page lists every story with its state — *ready*,
*waiting on dependencies*, *running*, *merging*, *deciding*, *blocked* or
*done* — what it depends on, the attempt it is on, and *Running N of M* over
the list.

### Merge-back

A story that is `done` in its worktree's `prd.md` is merged into the session
branch in `/workspace/repo`:
`git merge --no-ff chief-story/<session-name>/<story-id>`, with the message
`Merge US-xxx - <title>`. Merges of one session are queued and run one at a
time, in the order the stories finished, so the clone is never in two merges at
once. Then:

1. The story's block from the worktree's `prd.md` (its status and ticked
   criteria) is spliced into the session's `prd.md`, and the lines the agent
   added to `progress.md` are appended to the session's copy. Both files are
   written into `/workspace/repo/.chief/prds/<session-name>/` and, like
   everything under `.chief/`, **never committed**.
2. The story's row becomes `done`, with its commit and merge SHAs.
3. The story's ignored dependencies and caches are kept for the next story
   (see [Worktrees](#worktrees)), then the worktree and the story branch are
   removed.
4. The session branch is pushed, as after any completed story.
5. The loop looks again for stories that can start now, so a dependent starts
   the moment the story it waited on is merged.

A story only ever counts as done once it is merged. When the last one is, the
build hands off to [delivery](#push-and-pull-request) exactly as a sequential
build does; the pull request has one merge commit per story.

### Merge conflicts

Two stories that ran side by side can still edit the same lines. A conflicted
merge is left in place and handed to one more headless `claude -p` in
`/workspace/repo`, told the story's title and description and the conflicted
paths, and asked to edit only those files — not to commit, stage, abort or
reset. It runs on the build model with the per-iteration timeout. chief-web
then stages the files and checks the result itself: nothing left unmerged, no
conflict marker in any file the merge touched, and a merge commit that
completes. The log reads `US-xxx: merge conflict in <paths>`, then
`US-xxx: resolved` or `US-xxx: not resolved — retrying on the updated branch
(<reason>)`.

A conflict that is not resolved — the agent timed out, failed, or left the
files in a state the checks refuse — is aborted, the clone goes back to where
it was, and the story's worktree is thrown away. That counts as a **failed
attempt** of the story: it starts again in a fresh worktree from the updated
session branch, which now contains the change it collided with. A resolver
refused for the usage limit costs no attempt; the session moves to another
account or goes on [hold](#the-usage-limit-hold).

### Failure, questions and the iteration cap

Attempts are counted **per story**. A parallel story that stalls, runs out of
time or fails to merge is retried twice, like a sequential one, while the other
stories carry on. An attempt that is not merged leaves nothing behind: its
worktree and branch are removed and its next attempt starts from the current
session branch, so commits it made in its worktree are discarded. A story that
made progress without finishing has its count reset.

**The third failure blocks the story**, and a blocked story ends the run, but
not abruptly: **nothing new is started**, the stories that are already running
finish and are merged, and only then is the session marked **failed**, at the
`agent` stage, with the reason of the blocked story's last failure. Merged
stories stay `done`. **Retry** starts a fresh run: every story gets its
attempts back, the stored dependency plan is reused, and only what is not
`done` is built.

The iteration cap counts every story attempt started, in any worktree, and ends the run the same way: no new starts, running stories
finish and merge, then **failed**.

**A question pauses one story, not the build.** Each parallel story gets its
own `ask_operator`. While a story waits for an answer, its agent keeps its
context and its worktree, the session is **deciding**, and the other stories
keep running. A waiting story **frees its place**: it does not count against
the limit, so another runnable story starts in its place. The session page
shows one decision box per open question, titled with the story it belongs to.
Once answered, the story resumes at once, even if that puts the running count
above the limit for a while; no new story starts until it is back below. The
session goes back to **building** when its last open question is answered.

### Usage limits

A usage-limit refusal from any of the session's agents — a story or a merge
resolver — takes the whole session off its account: the other running stories
are signalled and given the stop timeout, everything left is reaped, and every
worktree is removed. Every story that was not merged goes back to `todo`, and
its work in the worktree is discarded; merged stories stay `done`. Then the run
[moves to another account](#failover-to-another-account) and starts its
stories again there with the same plan, or, with no account to move to, is
parked **waiting** on the [hold](#the-usage-limit-hold) and reuses the stored
plan when it resumes. As with a sequential build, neither costs an attempt or
an iteration.

### Stop and restart

**Stop build** signals every agent of the session at once — story agents and a
merge resolver — waits for them, and reaps whatever is left. A merge that
conflicts while the build is stopping is aborted rather than resolved. Every
story's worktree and branch are removed and the session goes back to
**ready**. Stories that were already merged stay `done`; **work a running story
had committed in its worktree but not yet merged is discarded**, and the story
starts over from the session branch next time. Unlike the sequential loop,
where everything committed survives a stop, only merged work does.

**A server restart** leaves no parallel run behind in memory, and the clone may
still hold its traces: worktrees, story branches, a half-done merge. Before any
run starts — a session picked back up after a restart, a Retry, a hold resume,
an ordinary start — chief-web sweeps the container for leftover agents as
described above, then clears those traces: it aborts an unfinished merge
(`MERGE_HEAD`), removes every directory under `/workspace/worktrees`, prunes the
worktree list, deletes every `chief-story/<session-name>/*` branch, puts every
story that was in progress but never merged back to `todo`, and closes the
session's open questions. When it found anything it writes a
`Recovered what the previous run left behind:` section to the build log. The
run then continues with the stored dependency plan.

A session that was **deciding** at the restart (one of its stories was waiting
on a question) is marked **failed** by startup reconciliation, like any
deciding session; its **Retry** goes through the same clean-up and continues
the build with every merged story kept.

## The advisor

Claude Code ships an experimental **advisor tool**: a second, stronger model the
main model may consult mid-run. The agent calls it on its own initiative —
before committing to an approach, when the same error keeps recurring, before
declaring the work done — and the advisor is handed the whole conversation and
answers with guidance the agent then applies. chief-web writes no prompt and no
agent for this; it only decides which model is offered, by adding
`--advisor <model>` to the launch. See
[Claude Code's advisor docs](https://code.claude.com/docs/en/advisor).

**It is off until a model is chosen.** With **Settings → Advisor** left at
**No advisor** — which is the default — no `--advisor` token appears in the
argv at all and an iteration runs byte-for-byte as it did before the feature
existed. There is no "let Claude Code choose" for this field the way there is
for the model ones: empty means the feature is off.

**Build iterations only.** The flag is added at the one call site in
`server/src/build/service.ts` that launches a story iteration. The planning
terminal, the [code review](code-review.md) pass,
[pull request descriptions](pr-descriptions.md), PR feedback runs, the
[merge conflict fixer](merge-conflicts.md) and [Sentry](sentry.md) planning all
keep launching `claude` exactly as they do now. Planning is interactive anyway,
so a human at that terminal can type `/advisor` themselves.

**Nobody chooses when it is called.** Claude does, from inside the run.
chief-web adds nothing to the prompt asking for more or fewer consultations, so
a story may be built with several consultations, or with none — a build log with
no advisor line does not mean the flag was missing.

**What it needs, and what it costs:**

- **The Anthropic API.** The advisor is a server-executed tool and is not
  available on Bedrock, Vertex/Agent Platform or Foundry. An install pointed at
  one of those, or at a gateway, gets no advisor no matter what the setting
  says. Claude Code also turns the tool on through a feature flag it fetches
  from Anthropic, so a container that disables flag fetching (`DISABLE_TELEMETRY`
  and friends) silently gets none either.
- **A model Claude Code accepts as an advisor.** Haiku can never *be* one — the
  CLI exits 1 with `The model "haiku" cannot be used as an advisor.` before the
  iteration starts — which is why it is not among the choices, and why a stored
  value the CLI would refuse is dropped at launch with one line in the build log
  rather than being allowed to kill the iteration; an advisor is worth less than
  the story. That is the only refusal. An advisor *weaker* than the build model
  is a pair chief-web saves and launches: the CLI only warns about it (see
  below).
- **Tokens, on top of the main model's.** Every consultation re-reads the entire
  transcript at the advisor model's own rates and none of it is cached, so an
  Opus advisor over a long run is not free. It is billed in addition to the
  build model, never instead of it.
- **Experimental status.** It is an experimental Claude Code feature: the flag,
  the pairing rules and the event shapes are all upstream's to change.

A consultation shows up in the log as `[advisor] consulting <model>`, with the
guidance that came back underneath it, clipped like any other tool result. One
more thing arrives on stderr rather than as a failure: pairing an advisor that
is *weaker* than the main model runs normally and prints a warning saying the
advisor will not be used for the main model — for example `"sonnet" cannot
advise "claude-opus-5" …` for a build model of `opus` with a `sonnet` advisor —
which lands in the live log verbatim and is the only sign the setting had no
effect.

## The live log

The agent is asked for `stream-json` rather than the default text format,
because the default prints nothing until the process exits — which for one
iteration is up to half an hour by default. Each event is rendered into a readable line as it
arrives and goes to two places at once:

- **`.chief/prds/<session-name>/agent.log`** in the workspace, next to the PRD
  and `progress.md`. The file is the log: it outlives the container, the server
  and the browser tab, and it is what the per-iteration history is read back
  from. Each iteration is delimited by
  `=== chief-web iteration <n> | <story> | <timestamp> ===` markers, and the
  clone's `.git/info/exclude` is told to ignore the file so no agent can commit
  chief-web's own log alongside its work.
- **`ws://…/api/sessions/<id>/build/log`**, the WebSocket the session page
  attaches to. Attaching replays every section written so far and then follows,
  so opening the page mid-build, reloading it, or coming back the next day all
  show the same thing. The view auto-scrolls while you are at the bottom and
  pauses as soon as you scroll up (or press **Pause scrolling**).

Detaching a watcher never touches the loop, and a log file that cannot be
written is a warning, not a failed build.

Nothing about a run is stored in memory that matters: the statuses are in
`prd.md` on the data volume, the work is in commits, and the learnings are in
`progress.md`. A server restart therefore loses at most the iteration that was
in flight. A session whose container survived the restart is picked back up by
itself: the scheduler's first tick after boot finds it `building` with no loop
behind it and starts the loop again in the same container — reaping the agent
the old process left there first, and taking the story from `prd.md`. (Under
the [usage-limit hold](#the-usage-limit-hold) it is parked `waiting` instead
and resumed with the rest.) A session whose container went with the restart
is marked `failed` at the `container_lost` stage by startup reconciliation,
and retrying it starts a fresh container on the very same workspace.

**A feedback session's screenshots travel with the branch.** When the voice
session agent looked at the problem in the browser while planning, its
screenshots are in `.chief/prds/<session-name>/screenshots/` (Playwright MCP's
`--output-dir`, and where the planning prompt has it name them), and the PRD's
`## Feedback` section links them as `screenshots/<file>.png`. They sit in the
branch's clone next to `prd.md` and `progress.md`, so every iteration, a stopped
and resumed build, a retry on a fresh container and the
[code review](code-review.md) all find them there. A story's commit never
deletes them: like everything under `.chief/` they are never staged, and the
iteration prompt tells the agent to read them, to leave the directory alone and
not to run `git clean`, `git stash -u` or anything else that sweeps untracked
files. For the same reason they are not part of the pushed branch or the pull
request; they live as long as the session's workspace does.

## The usage-limit hold

Claude's usage limit is on the **account**, not on a session. When it is
reached, every agent chief-web could start on that account is refused, and the
only useful response is to stop asking it for a while. That pause is the
**hold**, and there is one per [Claude account](claude-auth.md): work on other
accounts carries on, and work on the held account
[fails over](#failover-to-another-account) to another one when it can.

**How a refusal is recognised.** The loop asks `isUsageLimitRefusal(result)`
(`server/src/limits/detect.ts`) about the agent run before anything else looks
at it — before the iteration is classified, so a limit can never be read as a
stall. It is a pure function over the exit code and the output: the refusal
wordings live in one `USAGE_LIMIT_PATTERNS` array and nowhere else, an agent
that exited `0` is never a refusal (it did the work, whatever it may have
quoted along the way), and a timed-out run is never one either — that keeps its
own handling above. The list is deliberately broad, because the wording is the
CLI's to change and the two mistakes do not cost the same: a false positive
wastes an hour of waiting, a false negative fails a session and needs a human.

**The wait is a fixed hour, and it is deliberately not parsed from the
message.** The refusal usually names a reset time; chief-web ignores it.
`USAGE_LIMIT_HOLD_MS` is one hour, and that is the whole rule. A timestamp
scraped out of prose is a timezone bug, a wording change or an off-by-one
waiting to happen, and being wrong in the optimistic direction means resuming
straight back into the limit. An hour is simple, always safe, and at worst costs
some idle time an operator can end with one click.

**The hold is per account.** It is a `claude_limit_until:<account id>` row in
`settings` (multiple accounts US-014), not a field on the refused session, and
it holds the account the refused run was on. A 5-hour or 7-day usage window
reported at 100% also holds its account, until that window's `resetsAt`. So:

- the refused session [moves to another account](#failover-to-another-account)
  and carries on when one can take the work; otherwise it is parked at
  **waiting**, with `waiting_until` carrying the moment it may resume;
- every *other* `building` session on the same account is taken off it the
  same way — its loop is told to stop, its agent is reaped — because they are
  all spending that account, and then moves on or is parked on the same expiry
  by the same rule; sessions on other accounts keep building;
- a PR-feedback run is refused up front with `409 usage_limit_hold`, before it
  costs a container, a checkout or a GitHub call; one refused mid-run arms the
  hold and takes the builds on its account off it too;
- **Start build** on a held account with nowhere to fail over to enqueues the
  session and answers `429 usage_limit_hold`; the
  [queue](scheduling.md#concurrency-and-the-build-queue) skips such entries
  (and is not pumped at all while every account is held), so their order is
  kept rather than spent;
- the row is on disk, so a server restarted mid-hold picks the hold back up
  instead of resuming every session straight into the limit.

**When it ends.** A hold armed by a refusal expires an hour later; one armed by
a full usage window expires at that window's reset time, as the usage endpoint
reports it. If both apply, the later one wins. It expires by itself — the next
scheduler tick picks the waiting work back up — or earlier with **Resume now**.

**It costs no retry and no iteration** — whether the build moves or waits. The
refused iteration is given back, the story's attempt count is left exactly where
it was, and `prd.md` is untouched —
the story keeps the `in-progress` the loop wrote before the agent ran. A session
that had already stalled twice is still one attempt away from failing when it
comes back, not zero. A held session also keeps its **build slot**: it counts
against the concurrency cap for as long as it waits, so nothing starts into the
limit in its place and the slot is still there when it resumes.

**Coming back.** The scheduler resumes a waiting session by itself once
`waiting_until` has passed (see
[Scheduling](scheduling.md#the-usage-limit-hold)) — same container (or a new
one on the failover account), same story, same counters, so the run continues
rather than restarts. **Resume now** on the
session page ends the hold early: `POST /api/limits/hold/clear` with no body
clears every account's hold and puts *every* waiting session back to work at
once, subject to the cap, with the overflow on the queue; `{ accountId }`
clears just that account. `GET /api/limits/hold` answers `{ until, accounts:
[{ accountId, until }] }` — `until` is set only while every signed-in account
is held. **Stop build** works
on a held session too, and takes it back to **ready** without waiting the hour
out.

### Failover to another account

With more than one account signed in, a session or PR run whose account is
held does not have to wait for it. Before launching, chief-web looks for an
account that is signed in, is not held, and whose 5-hour and 7-day usage are
**at most 95%**, and runs the work there; when several qualify it takes the
first in the drain order — no 7-day window first, then the week that resets
soonest, then the lowest 7-day and 5-hour usage and the first in the list. Work that names no account and
has no pinned default does not fail over at all: the
[automatic choice](claude-auth.md#automatic-choice) places each launch on an
account with room in the first place. The ceiling keeps work off an account that would soon be
refused in the middle of a run. Only when nothing qualifies does the work wait
for its own account, exactly as described above, and the server logs once why.

**A running build moves too.** When the account under a build is held while
it runs — its own agent was refused, or another build or PR run on the same
account was — the build does not wait: once its agents are off the account, it
asks the same question a launch asks, and when another account can take the
work it stays **building** and tries the same story again straight away. The
next agent launch recreates its container on that account (the workspace,
story and counters are kept), and the iteration log says *the build carries on
with the same story on another account*. A parallel run restarts every story
that was not merged, with the plan it already has; a dependency analysis that
was cut short runs again. Only when no account can take the work is the build
parked as above. A build whose container did not actually leave the held
account — the launch put it back there — is parked on its next refusal rather
than moved again, so a move that cannot happen never turns into a run of
refusals.

The session records the account (`failoverClaudeAccountId`) and its page reads
*Running on <other> while <own> is on hold until <time>*. A refusal on the
failover account holds that account in turn, and the build moves again if a
third account can take it. A session parked while no account could take it is
resumed on the failover account by the next scheduler tick once one can. Once
the session's own account is no longer held, the next agent launch takes it
back home. The full rules are in [Claude authentication](claude-auth.md#failover).

## Push and pull request

The loop pushes the feature branch to `origin` **after every story it
completes**, so what the remote has is never more than one story behind what the
container has. Those pushes are best-effort: the commits are safe locally, so a
remote that is briefly unavailable is logged and the build carries on.

When the last story is done, `server/src/delivery/` takes over:

1. `git push --set-upstream origin <feature-branch>` once more, from **inside**
   the session container — that is where the repository's deploy key is. Never
   a force push, and never a refspec chief-web invented.
2. One headless `claude -p` over the branch diff writes the **What this does**
   section of the body — two short paragraphs saying what the branch built and
   how it works. It runs only here, just before the pull request is created,
   and a failure is never a delivery failure: the pull request is opened
   without the section. See
   [Pull request descriptions](pr-descriptions.md).
3. `POST /repos/<owner>/<repo>/pulls` with the global PAT from Settings. The
   title is the **session name**; the body opens with that description, then
   lists the completed stories by id and title (with their short commit SHAs),
   names the branches, and ends with a note saying chief-web generated it — a
   link back to the session page when `PUBLIC_URL` is set.
4. The session becomes **finished**, the pull request URL is stored on the row,
   and the session page shows it as a link.

**A session that [builds after another one](sessions.md#building-after-another-session)**
opens its pull request against that session's branch instead of the PR target,
and keeps it a draft until that session is merged; then the PR target is merged
in, the pull request moves to the target and is marked ready. Its build started
from that session's branch, after that session was built.

**An existing pull request is adopted, never duplicated.** The open pull request
for that head/base is looked up first, and GitHub's own 422 ("a pull request
already exists") is handled the same way — look again, adopt what is there.

**A failure at either step marks the session `failed`** with the underlying
reason: git's stderr, or GitHub's own message (`No commits between develop and
chief/x`, a token that cannot see the repository, …) — at the `push` or
`pull_request` stage respectively. Because every story is already committed,
there is nothing to rebuild: **Retry push & PR**
(`POST /api/sessions/<id>/delivery`) re-attempts only that step and never runs a
story again. Like session setup, it answers `200 { ok: false, … }` for a remote
failure and reserves `409` for the wrong state (still building, or a story left
outstanding).

**A session with [code review](code-review.md) switched on gets one more step**,
after the pull request exists: one headless `claude -p` over the diff, and its
findings posted as a single `COMMENT` review. Only this step is retried — three complete
attempts (run the agent, post what it found), because an agent that stalled or a
GitHub call that timed out is worth trying again, and the push and the pull
request behind it already succeeded. The third failure marks the session
`failed` at the `review` stage with every attempt's reason on it; the pull
request's URL stays on the session either way, and **Retry** re-runs the review
alone, with three fresh attempts. A usage limit stops early: the next attempt
would hit the same wall.

**A review that flagged something then starts the pull request feedback run
itself**, exactly as the **Start** button on the PullRequests page does: the run
shows up in that list with its usual status and phases, and is stopped or
retried there like any other. A review that found nothing starts nothing. The
run is not part of the delivery — a refusal (every build slot in use, no free
capacity, a closed pull request) is logged with the reason the page would have
shown and leaves the session `finished`.

## Failure and recovery

Every path that ends in **failed** stores two things on the session: a
human-readable `last_error`, and the **stage** it failed at.

| Stage | What failed | What a retry does |
| --- | --- | --- |
| `agent` | An iteration stalled, ran out of time, or could not be run at all | Restarts the loop at the first story that is not `done` |
| `prd` | `prd.md` can no longer be read, so nothing knows what is done | Same, once the file parses again |
| `container_lost` | The session container disappeared mid-build (found by startup reconciliation) | Starts a **fresh container on the same workspace** and resumes |
| `push` | `git push` of the feature branch | Re-runs the push and the pull request only |
| `pull_request` | Opening the pull request at GitHub | Same — an open pull request is adopted, never duplicated |
| `review` | The automatic code review of the pull request | Re-runs the review only — nothing is built or pushed again |

A **clone or setup failure is deliberately not one of these**: it leaves the
session `pending` with the reason on it and a **Retry setup** action, because
there is nothing to resume yet.

`POST /api/sessions/<id>/retry` is the one endpoint over both recoveries — it
reads the stage and dispatches, so the UI never has to guess — and
`GET /api/sessions/<id>/retry` answers with what it *would* do, which is what
labels the button. Only the half that runs an agent is behind the Claude Code
guard: a session whose push failed has nothing left to build, so its recovery is
not blocked on credentials it does not use. Neither path redoes work: everything
already committed stays committed, and every story `prd.md` calls `done` is
skipped.
