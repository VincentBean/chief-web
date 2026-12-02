[← chief-web](../README.md) · [All docs](../README.md#documentation)

# Testing in a running app

A PRD can end with a **test story**, `TEST-001`. It runs after every other
story is built and merged. Its agent:

1. starts the app the way the repository's own docs say to;
2. tries the change in a real browser, as a user would;
3. fixes what it finds broken;
4. reports what it found, with screenshots.

The report appears on the session page. When the session came from a
[Plane](plane.md) story, it is also posted on that story, with the screenshots
attached.

It is on by default: **Settings → Build loop → Test in a running app**.

## How a PRD gets one

Every planner is told about the test story while the setting is on:

- the planning terminal
- the headless Plane draft
- the voice planner
- the [`/send-to-chief`](send-to-chief.md) skill, which reads the setting from
  `GET /api/agent/repositories/match`

A planner adds the test story only when the app can be run and a user could see
the change in it, such as a web app, an API or a command-line tool. It leaves the
story out for a library-only refactor, CI, docs or a schema nothing reads yet,
and says why under `## Non-Goals`.

The story always has the same shape:

```markdown
### TEST-001: Test the change in the running app
**Status:** todo
**Priority:** 6
**Description:** As the reviewer, I want the finished change tried in the running app, with screenshots, so that I know it works before I read the code.

**Acceptance Criteria:**
- [ ] The app runs locally as the repository describes: <compose file, script or commands>
- [ ] <A scenario: what a user does, and what they should see>
- [ ] Every scenario has a screenshot, and the test report is written
```

chief-web recognises it by its id: any `TEST-<number>` heading is a test story.
You can add one to a PRD by hand, or delete it to skip the test for one session.

## When it runs

- **Last, whatever its priority.** A test story starts only once every other
  story is `done`. With [parallel stories](build-loop.md#parallel-stories),
  "done" means merged into the session branch, so the test sees all of it.
- **Nothing waits for it.** If the dependency analysis makes another story
  depend on the test story, chief-web ignores that dependency, because the test
  story itself waits for every other story.
- **It gets at least an hour.** Bringing a dev environment up from nothing
  (pulling images, installing dependencies, seeding a database, building a front
  end) can take most of half an hour. A test story's iteration timeout is
  therefore the larger of **Minutes per story** and 60 minutes.

## What its agent gets

On top of an ordinary iteration, a test story's agent gets three things:

- **A Docker daemon of its own.**
  - This is a Docker-in-Docker sidecar (`docker:dind`), started for the one
    iteration and removed when the iteration ends.
  - The agent reaches it through `DOCKER_HOST=tcp://127.0.0.1:2375`, with
    `docker` and `docker compose` installed.
  - The sidecar shares the session container's network, so a port the app
    publishes is on the agent's own `localhost`.
  - It mounts the session workspace at the same path, `/workspace`, so a
    compose file's bind mounts (`./:/app`) work as written.
  - Its images live in a volume per session, `chief-web-testenv-<session id>`.
    A retried test does not pull them again.
- **A headless browser.** This is Playwright MCP driving the runner image's
  Chromium: navigate, read the page, click, type, fill forms and take
  screenshots. The browser is only on the iteration's MCP config when
  [decisions](decisions.md) are available, which they are in normal operation.
  Without it, the agent tests with `curl` and the app's own commands, and marks
  the browser checks `skipped`.
- **A prompt section** that changes "implement and commit" into the following:
  1. Find out how the app is run.
  2. Start it.
  3. Work through the story's scenarios and anything else a user can see.
  4. Fix what fails.
  5. Write the report.

  The section also says which parts it got: Docker or not, the browser or not,
  and why not.

If the sidecar cannot be started (see [Troubleshooting](#troubleshooting)), the
test still runs. The agent is told why there is no Docker and does what it can
without it, or reports `not_possible`.

## When something fails

A check that fails is treated as a bug in the branch.

- **The agent fixes it.** It changes the code, runs the tests that cover the
  fix, and commits it as `fix: TEST-001 - <what it fixed>`. Then it tries the
  scenario again with a new screenshot. It is told never to make a check pass by
  weakening it, rewriting the acceptance criteria or faking data.
- **The story is `done`** when the outcome is `passed`, or `not_possible` (the
  app cannot be run here). A missing dev setup never holds a pull request back.
- **A check that still fails keeps the story `in-progress`.** The build loop
  then gives it another attempt like any story, with a fresh daemon and report.
  If the attempts run out, the session fails at the agent stage, and its last
  report is still shown and posted.

## The report

The agent writes `report.json` and its screenshots to
`.chief/prds/<session>/test/` in the session's clone. That directory is emptied
before each attempt. The report holds:

- the outcome: `passed`, `failed` or `not_possible`
- a short summary
- how the app was started
- every check, with its result, details and screenshots
- what was fixed
- the screenshots, with captions

chief-web does not trust any of it:

- Unknown values fall back to a default, and long text is clipped.
- A "passed" report with a failed check is stored as `failed`.
- A screenshot is used only if it is a plain image file name that really is in
  that directory.
- Screenshots the report forgot to mention are kept anyway.
- There are at most 20 screenshots.

The last report is stored per session (the `test_reports` table) and shown in a
**Test in the running app** panel on the session page. The panel has the
outcome, the checks, the fixes and the screenshots; click a screenshot for full
size.

### On Plane

For a session made from a Plane story, chief-web posts the report as a comment
on that story. It posts once the test story is `done`, or once the session has
failed. A report from an attempt the loop is about to retry is not posted.

1. **The screenshots are attached first.** Each one is uploaded as an attachment
   of the work item and recorded as it goes, so a comment that fails to post is
   retried without uploading the screenshots twice. Files over 5 MB (Plane's
   default upload limit) are skipped.
2. **Then the comment is posted.** It has the outcome, summary, how the app was
   started, every check, the fixes and the screenshots inline. A screenshot that
   could not be attached is named instead.
3. **Each report is posted once.** A later attempt's report is a new comment.
   The comment comes before the "pull request is open" comment when both are due
   in the same poll.

Plane shows an inline image from its asset id, so the image never leaves Plane.
Plane's API documentation does not describe that markup. chief-web uses what
Plane's own editor writes, so if a Plane version renders it differently, the
attachments are still on the story.

## Configuration

| Where | What |
|---|---|
| **Settings → Build loop → Test in a running app** | Whether planners write the test story, and whether a test story gets a Docker daemon. On by default. Switched off, a `TEST-001` already in a PRD still runs, without Docker. |
| `TEST_ENV_IMAGE` | The sidecar image. Default `docker:dind`. Pulled the first time it is needed. |
| `TEST_ENV_RUNTIME` | A container runtime that can run Docker without `--privileged`, such as `sysbox-runc` ([Sysbox](https://github.com/nestybox/sysbox)). Empty (the default) runs the sidecar privileged. |
| `CONTAINER_MEMORY_LIMIT_MB` | The sidecar gets the same cap as the session container, so a test can use up to twice it in all. |

The runner image needs `docker-cli` and `docker-cli-compose`, which
`runner/Dockerfile` installs. Rebuild it after upgrading:
`docker compose build runner`.

## Security

**With the default runtime, the sidecar runs `--privileged`. That makes a test
story's agent effectively root on the host.**

The agent controls the sidecar's daemon. A privileged daemon can start a
privileged container that mounts the host's disks. The agent also runs code it
did not write: whatever the repository's compose files, Dockerfiles and scripts
start. An agent that a prompt injection steered could use that.

Everything else in chief-web is designed so that an agent never gets the host,
and this is the one place where that no longer holds. It was accepted because a
test environment is how most apps are run, and chief-web is single-operator and
self-hosted ([Architecture](architecture.md#the-docker-socket-and-what-it-costs)).

What limits it:

- **Set `TEST_ENV_RUNTIME=sysbox-runc`** if you can install
  [Sysbox](https://github.com/nestybox/sysbox) on the host. The sidecar then runs
  unprivileged, and Docker inside it cannot reach the host.
- **Or switch the setting off.** A test story then runs without Docker.
- **It exists for one iteration.** It is started when a test story starts and
  removed when that iteration ends, also on a stop, a timeout or a server
  restart.
- **It never gets the host's Docker socket.** It runs its own daemon, which only
  listens on `127.0.0.1` inside the session's network namespace.
- **No inbound connections reach it.** Compose publishes ports on `0.0.0.0`,
  which in a shared namespace would reach every other container on the host
  bridge. The sidecar drops new inbound connections on the session's interface,
  so a published port is reachable from the session container only.
- **It mounts the session's workspace and nothing else.** It sees no other
  session's workspace, no deploy key store and no Claude accounts.

Like every other agent, the test agent pushes nothing on its own. Its fixes are
commits on the `chief/` branch, and they reach `main` only through the pull
request you review.

## Disk space

Images pulled for a test stay in the session's volume so that a retry is fast.
The volume is removed:

- when the build hands off to delivery;
- when the session is deleted.

Sessions that fail keep theirs until you delete them. To list the volumes:

```sh
docker volume ls --filter name=chief-web-testenv-
```

## Troubleshooting

- **"Test environment: not available — …" in the build log.** The sidecar did
  not start. Common reasons:
  - The Docker host refuses privileged containers (rootless Docker, some hosted
    runners). Set `TEST_ENV_RUNTIME`, or switch the setting off.
  - The image could not be pulled.
  - The daemon did not answer within 90 seconds.

  The test runs without Docker either way.
- **The outcome is `not_possible`.** The agent could not start the app here.
  The summary says what was missing, often a third-party key or a service with
  no local stand-in. Adding local setup instructions to the repository's README
  helps the next test.
- **Files in the workspace owned by root.** Containers that write into the
  workspace do so as root. When the sidecar is torn down, chief-web gives every
  file in `/workspace` back to the runner user (uid 1000).
- **The agent wrote no report.** The build log says so. The story's own status
  still decides whether it is done.
