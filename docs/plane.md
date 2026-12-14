[← chief-web](../README.md) · [All docs](../README.md#documentation)

# Plane

chief-web can watch one [Plane](https://plane.so) project and turn its stories
into planned sessions by itself. You move a story to the status you chose as
**pick up**. On its next poll chief-web creates a session for it, moves the
story to **in progress**, and starts a
[headless planning draft](sessions.md#headless-drafts). The draft reads the code
and writes the whole PRD, then comes back with only the questions it could not
settle, as cards on the session page.

That is where the automatic part stops. **Nothing is built until you press
Mark ready.** Once the draft has no questions left, you mark the session ready
and start it like any other. When its pull request opens, the story moves to
**review**.

> ⚠️ **A story is text someone else wrote.** Its title, description, comments
> and links go to a planning agent that runs with permissions skipped. The brief
> is marked as data, and the PRD it produces is yours to read before you mark it
> ready. See [the security model](security.md#autonomous-agents-and-untrusted-error-data).

The integration is **off until you configure it**. Without a token and a
workspace nothing is polled, and nothing is picked up until the project, the
three statuses and the repository are all set.

## Setup

### 1. Create an API token

In Plane, open **Profile settings → Personal access tokens** and create a token.
chief-web sends it in the `X-API-Key` header. It can do whatever your Plane user
can do, so a user that only has access to the one project is the safest choice.

### 2. Fill in Settings → Plane

| Field | What it is |
|---|---|
| **API token** | The token from step 1. It is write-only: the page only ever shows its last four characters. **Remove** deletes it. |
| **Workspace slug** | The part after `app.plane.so/` in your workspace's URL. |
| **API base URL** | Leave it empty for Plane Cloud (`https://api.plane.so/api/v1/`). For a self-hosted Plane, use its `/api/v1/` URL. |
| **Project** | Filled from Plane once the token and workspace are set. **Load projects** reads them with what you have typed. |
| **Pick up from**, **In progress**, **Review** | Three different statuses of that project, read from Plane. Changing the project clears them. |
| **Repository** | The repository every story is built in. Sessions branch from its default branch. |
| **Poll every (minutes)** | Minutes between polls, 1 to 1440. The default is 5. |
| **Stories per poll** | How many new stories one poll picks up, 1 to 10. The default is 1. |
| **Pick up new stories** | Untick it to stop creating sessions. Stories already picked up still move to review, and Plane still gets its comments. |

**Test connection** lists the workspace's projects with what is in the form, so
it also works before you save. Press **Save changes** at the bottom of the page.

## What chief-web writes to Plane

Every write is a flag on the story's row. A write that fails is retried on the
next poll, and its error is shown on the [Plane page](#the-plane-page).

| When | What |
|---|---|
| A story is picked up | The story moves to **in progress**, and gets a comment: "chief-web picked this story up and is drafting a plan", linking to the session when `PUBLIC_URL` is set. |
| The session's pull request opens | The story moves to **review**, then gets a comment linking the pull request with numbered steps for testing the change by hand. The steps are written by the [description pass](pr-descriptions.md#test-steps) from the diff and the finished stories' acceptance criteria. When that pass wrote none, the comment says so and asks you to check the change against the story. |
| The session fails, is deleted, or finishes without a pull request, before it reached review | A comment saying why. **The status is left alone**, so you decide where the story goes. |
| Creating the session failed three times | A comment saying chief-web gave up. The status is left alone. |
| The [test story](testing.md) is done, or the session failed after one ran | Its screenshots, attached to the story, then a comment with what was tested, what passed and failed, what was fixed, and the screenshots inline. Posted once per report, before the review comment. See [On Plane](testing.md#on-plane). |

chief-web never moves a story anywhere else, never edits its text, and never
closes it. A session that becomes active again (a retried build, for example)
can earn a new ending comment later.

## Picking up

On each poll chief-web reads the project's stories and keeps the ones in the
pick-up status that it is not already tracking. A story that has sub-items is
skipped: its [sub-items](#sub-items) are the work. It takes the lowest sequence
number first, up to **Stories per poll**. For each one it:

1. Records the story, so a slow poll can never pick it up twice.
2. Builds a brief from the title, description, links and comments. Images
   embedded in the description or comments are downloaded too.
3. Creates a session named after the story, such as `leo-198-export-to-csv`.
4. Writes the brief and its images to `.chief/prds/<session-name>/brief/` in the
   workspace. The planner reads them from there, and describes the images in
   the PRD, because the build agent never sees Plane.
5. Moves the story to in progress, comments on it, and starts the draft.

When creating the session fails (a clone that does not succeed, for example),
the half-made session is removed and the story is tried again on the next poll.
After three failures it is left alone until you press **Retry**.

**A story is picked up once.** Moving it out of the pick-up status and back
again does nothing, and neither does deleting its session. Press **Pick up
again** on the Plane page to start over: the story is then picked up on the next
poll if it is still in the pick-up status.

### Rate limits

Plane allows 60 API calls a minute. A poll costs about one call per page of 100
stories, plus a handful per story it picks up or writes to. When Plane answers
`429`, polling pauses until the time Plane gives, or for a minute.

## Sub-items

A large feature in Plane is often a parent story with sub-items, such as
LEO-263 with LEO-264 to LEO-267 under it. chief-web builds those **one after
another, in number order**:

- **The parent is not picked up.** A story with sub-items gets no session of
  its own, whatever its status. Its text goes to every sub-item instead: each
  sub-item's brief has a **Part of LEO-263** section with the parent's
  description (and its images) and the list of all sub-items, marking which one
  is being planned.
- **Each sub-item builds after the one before it.** When a sub-item is picked
  up, its session [builds after](sessions.md#building-after-another-session)
  the session of the nearest earlier sub-item chief-web picked up: LEO-265
  after LEO-264, LEO-266 after LEO-265. It starts only once that one is built,
  from its branch, and its pull request stays a draft until that one is merged.
  The brief says so in a **Builds after LEO-264** section, so the planner plans
  only what this sub-item adds, and the pick-up comment on the story says it
  too.
- **They are picked up in order.** A sub-item waits while an earlier sub-item
  in the pick-up status has not become a session yet, also when creating that
  session failed: it is picked up once that one is, or once that one leaves
  the pick-up status. With **Stories per poll** at 1 that is one sub-item per
  poll anyway; with more, still one per sub-item chain per poll.
- **Only what chief-web picked up counts.** An earlier sub-item in another
  status (backlog, done) is ignored: the next one builds after the nearest one
  chief-web has a session for, or on its own when there is none. Move the
  sub-items to the pick-up status together, or in order.

You still mark each session ready yourself. Mark them all ready and start them:
each one waits for the one before it. Once their pull requests are open, **Merge
all in order** on the Pull requests page [merges the chain](sessions.md#merging-a-stack).

## The Plane page

The **Plane** item in the sidebar (`g` then `l`) lists every story chief-web has
picked up. Each row shows:

- the story's reference, linking to Plane, and its title;
- the session, linking to it, and its status, or why there is none;
- whether the story has been moved to **in progress** or **review**, whether
  the review comment with the test steps is still owed, and whether an ending
  comment was posted;
- the last error from Plane, if a write failed.

**Retry** appears on a story whose session could not be created. **Pick up
again** appears on a story that has no session any more. Picked-up sessions also
carry the story's reference as a badge on the sessions list and the session page.

## Switching it off

Untick **Pick up new stories** to stop creating sessions while keeping
everything else. **Remove** the token to stop all calls to Plane.
