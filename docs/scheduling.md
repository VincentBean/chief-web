[← chief-web](../README.md) · [All docs](../README.md#documentation)

# Scheduling and concurrency

## Scheduled starts

A session can be given a **scheduled start**: a timestamp at which chief-web
starts its build by itself, so a long run can happen overnight or off-hours. It
is set when the session is created, and set, moved or cleared afterwards from
the session page (`PUT /api/sessions/<id>/schedule`, `scheduledStartAt: null` to
clear) for as long as the session is `pending` or `ready`.

The schedule is a **column, not a timer**. `sessions.scheduled_start_at` is the
whole of it; the scheduler is only the thing that keeps looking at it, every
`SCHEDULER_INTERVAL_MS` (30 s by default, and capped there). Two things follow:

- **it survives a restart.** The first tick after boot runs before the first
  request is served and is the same query as every other tick, so anything that
  came due while the stack was down is simply due now and starts immediately;
- **nothing has to be told when a schedule changes.** The next tick reads it.

Only a `ready` session is started. A session still being planned when its moment
arrives **does not start** — chief-web never builds against a PRD it has not
parsed. The dashboard and the session page say *missed schedule — mark ready to
start*, and marking it ready then starts the build immediately, after a
confirmation that says so.

Schedules are **one-shot**. The timestamp is cleared the moment the session
enters `building` — or the build queue below, which is the same promise
honoured as far as the concurrency cap allows — whether the scheduler fired it
or someone pressed **Start build** early, so a session that is later stopped or fails can never restart
itself from a timestamp that has long passed. A fire that could not be honoured
(no container, say) clears it too and records the reason on the session, rather
than retrying every half minute for the rest of the day.

The dashboard and the session page both show the scheduled time in the visitor's
own timezone with a `starts in …` countdown, refreshed by the same three-second
poll as everything else.

## Recurring tasks

A **recurring task** is a stored prompt plus a cron expression. Every time it
comes due, chief-web starts an ordinary session for it — its own container, its
own clone, its own branch — writes the PRD for it, builds it and opens a pull
request, with nobody in the loop. It is how "run rector and fix what it reports"
or "check the code style against the guide" becomes something that happens every
night instead of something you remember to do.

Tasks live under **Recurring tasks** in the sidebar (`g c`) and are created there
with a repository, a slug **name**, the **prompt**, a five-field **cron
expression**, a base branch, a PR target and the [code review](code-review.md)
flag — the same fields a session has, minus the planning. The name is capped at
46 characters because every run is a session named
**`<task name>-<YYYYMMDD-HHmm>`**, which is what gives each occurrence a branch
`origin` has never seen. That stamp is **UTC**, not the server's local clock,
because local wall time repeats an hour every autumn and two runs of one task
cannot share a session name. The expression itself is read in the **server's
timezone**, described in English as you type it (`0 3 * * 1` → *At 03:00, only
on Monday*) and previewed with the moment it next names, so a schedule is never
saved on trust. **Pause** stops a task without deleting it: a paused task has no
next run at all, and resuming it schedules the next occurrence from now.

### The generated PRD

A run has no planning step, so chief-web writes its PRD itself: one story,
`US-001`, whose description is the task's prompt on a single line — the build
loop hands the agent the story and nothing else of the file — with the prompt
repeated underneath, quoted line by line, for whoever opens the document. The
quoting is not decoration: it means a prompt that itself contains `### US-002`
headings or `- [ ]` checkboxes cannot smuggle extra stories into the run.

Its three acceptance criteria are the whole contract with the agent: carry the
task out, commit what it needed with the repository's own quality checks
passing, **or** find nothing to do, tick the criteria and finish without a
commit. From there the run is an ordinary session: the same parser reads the
file, the same [build loop](build-loop.md) runs the story, the same delivery
opens the pull request, and the session page shows all of it.

### A run that changed nothing

Most runs against a healthy repository find nothing to do, and that is an
expected outcome rather than a failure. Before pushing, a recurring run counts
the commits on its branch; when there are none it **skips the push, the pull
request and the review** and finishes clean — no branch left on `origin`, no
empty pull request to close. The session reads *nothing to deliver*, the task's
history records *nothing to change*, and the next occurrence is scheduled as
usual.

This applies to recurring runs only. An interactive session with an empty branch
still goes through delivery and still gets GitHub's own complaint about it,
because there it is a surprise its operator should see. And if the commit count
cannot be read at all — a container that would not start, a range git could not
resolve — the run delivers as usual rather than guessing.

### Skipping while the last pull request is open

An occurrence is **skipped** when the previous run of the same task is still in
the way, so runs of one task never overlap and its pull requests never stack up
behind each other. Two things hold one back, both read off the task's most
recent run:

- the run has not ended — it is still being set up, still waiting for a build
  slot, still building, or [held by the usage
  limit](build-loop.md#the-usage-limit-hold);
- the run's **pull request is still open** — nobody has merged or closed it yet.

Everything else lets the occurrence through: a failed run, a merged or a closed
pull request, a run that changed nothing, a run whose firing never got off the
ground, a task that has never run. A skip is a row in the task's history naming
the run that blocked it, and it **spends the occurrence**: the schedule has
already moved on to the next moment the expression names, rather than trying
again every half minute. Merge or close the pull request and the next occurrence
runs.

### The hold, and coming back from downtime

Recurring tasks are due-queried by the same tick as scheduled starts — the same
`SCHEDULER_INTERVAL_MS`, with a `next_run_at` column where a session has
`scheduled_start_at` — so they inherit the same two behaviours:

- **a task whose account is held, with nowhere to fail over to, is not
  fired.** The [usage-limit hold](build-loop.md#the-usage-limit-hold) is per
  account: a task is checked against the account it runs on (its own, else the
  default). While another account can take the run
  ([failover](#the-usage-limit-hold)) it fires as usual; otherwise it is left
  due rather than fired and lost, and the first tick after the hold lifts runs
  it. Runs that have already *ended* are still settled during a hold; only the
  firing waits.
- **downtime costs a task one run, not one per missed occurrence.** There is no
  notion of "while we were down": a task whose moment passed is simply due now
  and fires at the first tick after boot, and its next run is then computed
  **from that moment**, not from the occurrence that was missed. An hourly task
  that was down for a day catches up once and is back on its hour.

The next run is booked the moment a task fires, before anything else can happen,
which is what makes one occurrence cost exactly one slot — whether the run takes
three hours, is skipped, or is refused a container outright. A firing that fails
before the build starts is a **could not start** row in the history with git's
or Docker's own reason on it, and the half-created session is left `pending`
with the usual **Retry setup**; nothing is retried before the next occurrence.
That session is not in the way of the occurrences after it either — nothing
will ever move it on its own, so treating it as a run still on its way would
stop the task for good over one bad night. It is left where it is, and the next
occurrence fires as usual. Retry it and it counts again: a run that is building
or queued because somebody picked it up by hand holds the next occurrence back
like any other.

### The run history

Each task has a page of its own listing its occurrences: when each one happened,
what became of it, and the session it ran as. The page shows the newest hundred
of them — a task that fires every quarter of an hour writes some 35,000 rows a
year, and the page re-reads its history every few seconds. The outcomes are
*running*, *pull request opened*, *nothing to change*, *skipped*, *could not
start* and *failed*, and the newest of them is also the badge on the task list.
A run's session is an ordinary one, so its log, its stories and its pull request
are one click away — and deleting a task leaves the sessions it already ran
behind.

## The usage-limit hold

Claude's [usage-limit hold](build-loop.md#the-usage-limit-hold) is **per
account**: one [Claude account](claude-auth.md) hitting its limit holds that
account only, and work on the others carries on. An account is held

- for **one hour** after a run on it is refused for the usage limit, or
- until the **reset time** of its 5-hour or 7-day window, when the usage
  endpoint reports that window at 100% (the later reset when both are full).

The hold **expires by itself** at that time — nothing has to clear it — or
earlier with **Resume now** on a waiting session's page.

**Failover.** Work whose account is held is not simply stopped: the scheduler
first looks for another account to run it on. An account qualifies when it is
signed in, is not held itself, and its 5-hour and 7-day usage are **at most
95%**; of those, the first in the [drain order](claude-auth.md#automatic-choice)
is chosen — no 7-day window first, then the week that resets soonest. Work that names no
account and has no pinned default is placed by the automatic choice instead,
and only waits while every signed-in account is held.
The 95% ceiling is there because an account that close to its limit would soon
be refused in the middle of a run. So for every due scheduled start, recurring
task, queued build and pull request run:

- its **own account is not held** → it starts on its own account;
- its own account is held and **another account qualifies** → it starts there;
  a session records it and reads *Running on <other> while <own> is on hold*;
- its own account is held and **nothing qualifies** → it is left exactly where
  it is rather than fired and lost: a due `scheduled_start_at` or recurring
  task is still due at the first tick after the hold lifts (the same catch-up
  the scheduler already does after a restart), and a queued entry keeps its
  place. While **every** signed-in account is held the queue is not pumped at
  all, and the sidebar shows the **On hold** countdown.

What the tick does do during and after a hold is **resume waiting sessions**.
Every tick puts back to building, oldest first, the sessions whose
`waiting_until` has passed, the ones whose own account is still held but can
now fail over (another account dropped below 95% or its hold expired), and the
ones parked while running on a failover account, which go back to their own
account as soon as its hold has expired. They continue in the same workspace,
on the same story, with the iteration and attempt counters they were paused
with; a session resumed on a different account gets its container recreated on
that account first. That runs *before* the due schedules, because a held
session never gave its build slot back and a schedule fired first could take
one from it. Anything that no longer fits the cap goes onto the queue in the
order it was resumed in.

## Concurrency and the build queue

Several sessions build at the same time, each in its **own container, its own
workspace and its own branch**. Nothing is shared between two sessions of the
same repository: the workspace is `workspaces/<session-id>/` (a UUID, not a
name), the container is labelled with that id, and the branch is
`chief/<session name>`, which `UNIQUE (repository_id, name)` keeps distinct.

How many may run at once is the **Max concurrent building sessions** setting
(`MAX_CONCURRENT_SESSIONS` supplies the default until a value is saved). The cap
is read on every start decision, so raising it takes effect at the next slot,
without a restart.

**A slot is a session, not an agent.** A session with
[Parallel stories](build-loop.md#parallel-stories) above `1` runs several story
agents at once, but all of them in its one container, on its one account, and
it takes **one build slot** however many of its stories are running — the same
as a sequential session. The cap counts sessions; the session's own setting
decides how many agents run inside it. So with a cap of 2 and two sessions at
3 parallel stories each, up to six story agents can be running, and a third
session waits on the queue. Size the cap and the setting together against what
the machine and the account can take.

A start beyond the cap — pressed by hand, or fired by a schedule — is **not
refused**: the session stays `ready` with a `queued_at` timestamp and waits its
turn. `POST /api/sessions/<id>/build` answers `200` with `queued: true` and the
session's 1-based `queuePosition`; the dashboard and the session page show
*Queued (#2)*.

- **FIFO, and it survives a restart.** The order is the `queued_at` column
  ordered by timestamp then id, so it is the same order before and after a
  reboot. Nothing is spawned for a queued session, so waiting costs nothing.
- **It starts on its own.** Every run that ends — finished, stopped, failed or
  deleted — hands its slot to the head of the queue. The scheduler's tick pumps
  the queue too, which is what picks it up again after a restart, when no run of
  this process ever ended to free a slot.
- **Pressing start again does not lose your place.** The first `queued_at` is
  kept.
- **Leave queue** (`DELETE /api/sessions/<id>/queue`) takes a waiting session
  back to plain `ready` in one click. Nothing was started, so nothing is lost.
- A session that can no longer be built when its turn comes (it went back to
  planning, its stories are all done) **leaves the queue with the reason on it**
  and the next session gets the slot.
