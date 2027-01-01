import type { ExecSpec } from '../docker/index.js';
import { prdDirFor } from '../prd/index.js';
import { RUNNER_WORKSPACE_DIR } from '../runner/index.js';
import { CONTAINER_REPO_DIR } from '../sessions/index.js';
import { agentCommand } from './prompts.js';

/**
 * How a build iteration's `claude` process is started and addressed from
 * *inside* the session container (US-013).
 *
 * The Engine API has no "kill exec" and the pid it reports is a **host** pid,
 * so — exactly like a browser terminal (US-007) — the agent is started under a
 * one-line wrapper that records its own pid before `exec`ing the real command.
 * "Stop build" reads that file back and signals it, which is the only way to
 * end a headless agent gracefully rather than by discarding its container.
 *
 * It is also the only way to end one that ran out of time. Closing the exec
 * stream — all a timeout can do from the outside — leaves the agent running
 * with the workspace still under it, so every pid an iteration records has to
 * stay addressable until something has confirmed it is gone.
 */

/** Directory inside the session container holding the agents' pid files. */
export const AGENT_PID_DIR = '/tmp/.chief-build';

/**
 * One pid file per *iteration*, not per session.
 *
 * A single file per session was overwritten by the next iteration, which meant
 * an agent that outlived its iteration — the whole reason for reaping one —
 * became unreachable the moment its successor started. Keying the file on the
 * iteration keeps every agent this session has ever started addressable, and
 * {@link agentSignalSpec} sweeps all of them at once.
 */
export function agentPidFile(sessionId: string, iteration: number): string {
  return `${AGENT_PID_DIR}/${sessionId}-${String(iteration)}.pid`;
}

/**
 * One pid file per story *attempt* (async stories US-006): with several story
 * agents in one container, stop, a timeout's reap and the restart sweep each
 * have to be able to aim at one story's agent and leave the others alone.
 *
 * Still under {@link agentPidGlob}, so the session-wide sweep finds it. It can
 * never be mistaken for an iteration's file: a story id is not a number.
 */
export function storyAgentPidFile(sessionId: string, storyId: string, attempt: number): string {
  return `${AGENT_PID_DIR}/${sessionId}-${storyId}-${String(attempt)}.pid`;
}

/** Every attempt's pid file of one story; a shell glob, not a path. */
export function storyAgentPidGlob(sessionId: string, storyId: string): string {
  return `${AGENT_PID_DIR}/${sessionId}-${storyId}-*.pid`;
}

/**
 * Printed by {@link agentSignalSpec} for each agent it found still running.
 *
 * A sweep that prints nothing found nothing, and a reap can stop there instead
 * of sitting through a grace period for an agent that was never there — which
 * is the normal case for both of the paths that reap.
 */
export const AGENT_SIGNALLED = 'chief-signalled';

/**
 * Every pid file this session has, for the sweep; a shell glob, not a path.
 *
 * Deliberately loose enough to match the one-file-per-session name this used
 * to write (`<id>.pid`, no iteration): the containers that hold those files
 * outlive the server that wrote them, so the first sweep after an upgrade is
 * the only thing that will ever be in a position to reap what they left. Two
 * session ids cannot be a prefix of one another — they are uuids, all of one
 * length — so the wildcard cannot reach into another session.
 */
export function agentPidGlob(sessionId: string): string {
  return `${AGENT_PID_DIR}/${sessionId}*.pid`;
}

/**
 * Wraps `command` so its pid is recorded before it takes over the process.
 *
 * The command is passed as positional arguments and run with `exec "$@"`, so
 * nothing in it is ever re-parsed by the shell — which matters here more than
 * anywhere else, because the prompt is tens of kilobytes of markdown full of
 * backticks, quotes and `$`.
 */
export function wrapAgentCommand(
  sessionId: string,
  iteration: number,
  command: readonly string[],
): string[] {
  return wrapWithPidFile(AGENT_PID_DIR, agentPidFile(sessionId, iteration), 'chief-build', command, {
    tag: agentTag(sessionId, iteration),
  });
}

/**
 * The pid-file trick itself, for any directory: `label` is `$0` of the
 * wrapper shell. Session voice agents use it under `/tmp/.chief-voice`.
 *
 * With a `tag`, the command runs with {@link AGENT_TAG_VAR} set to it, and so
 * does everything it starts; see {@link leftoverSignalSpec}.
 */
export function wrapWithPidFile(
  dir: string,
  file: string,
  label: string,
  command: readonly string[],
  options: { readonly tag?: string } = {},
): string[] {
  const tag = options.tag === undefined ? '' : `export ${AGENT_TAG_VAR}=${shellQuote(options.tag)}; `;
  return ['/bin/sh', '-c', `mkdir -p ${dir} 2>/dev/null; echo $$ > ${file}; ${tag}exec "$@"`, label, ...command];
}

/**
 * Set on every build agent, and inherited by everything it starts.
 *
 * A pid file reaches the agent and, through its group and children, what is
 * still attached to it. It does not reach what the agent detached: a command
 * started as `(cmd &)` or under `nohup` is re-parented to the container's init
 * and lives on after the agent is gone — including after the agent itself
 * was OOM-killed, when there is no pid left to aim at. An environment variable
 * survives all of that, so `/proc/<pid>/environ` is how those are found.
 */
export const AGENT_TAG_VAR = 'CHIEF_AGENT_TAG';

/** The tag of one iteration's agent, or of one story attempt's. */
export function agentTag(sessionId: string, iteration: number): string;
export function agentTag(sessionId: string, storyId: string, attempt: number): string;
export function agentTag(sessionId: string, iterationOrStory: number | string, attempt?: number): string {
  return attempt === undefined
    ? `${sessionId}-${String(iterationOrStory)}`
    : `${sessionId}-${String(iterationOrStory)}-${String(attempt)}`;
}

/**
 * Database servers an agent starts for its tests and later iterations keep
 * using. Agents start them themselves and reuse them across iterations, so the
 * leftover sweep leaves them running; matched on `/proc/<pid>/comm`.
 */
export const KEPT_DAEMONS: readonly string[] = ['postgres', 'redis-server', 'valkey-server', 'mysqld', 'mariadbd'];

/**
 * Sends `signal` to every process still carrying the agent tag `tag`, except
 * the database servers in {@link KEPT_DAEMONS}. Prints {@link AGENT_SIGNALLED}
 * once per process signalled and always exits 0, like {@link agentSignalSpec}.
 *
 * Run after an agent's iteration is over: anything still tagged is work the
 * agent started and walked away from, such as a dozen static-analysis runs put
 * in the background, which goes on eating the container's memory until the
 * next iteration cannot even create its worktree.
 */
export function leftoverSignalSpec(tag: string, signal: string): ExecSpec {
  return {
    cmd: [
      '/bin/sh',
      '-c',
      `self=$$; ` +
        `for env in /proc/[0-9]*/environ; do ` +
        `pid=\${env#/proc/}; pid=\${pid%/environ}; ` +
        `[ "$pid" = "$self" ] && continue; ` +
        `case " ${KEPT_DAEMONS.join(' ')} " in *" $(cat /proc/"$pid"/comm 2>/dev/null) "*) continue;; esac; ` +
        `if tr '\\0' '\\n' < "$env" 2>/dev/null | grep -qxF ${shellQuote(`${AGENT_TAG_VAR}=${tag}`)}; then ` +
        `kill -${signal} "$pid" 2>/dev/null && echo ${AGENT_SIGNALLED}; ` +
        `fi; ` +
        `done; exit 0`,
    ],
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Where a story agent runs when it does not run in the clone (async stories
 * US-006): its own worktree, and a pid file keyed on the story and attempt.
 */
export interface StoryTarget {
  readonly storyId: string;
  readonly attempt: number;
  readonly workingDir: string;
}

/**
 * One headless `claude -p` iteration: in the clone, or — given a `story` — in
 * that story's worktree.
 */
export function agentExecSpec(
  sessionId: string,
  iteration: number,
  prompt: string,
  model?: string | null,
  advisor?: string | null,
  effort?: string | null,
  mcpConfigFile?: string | null,
  story?: StoryTarget | null,
  resumeId?: string | null,
  env?: readonly string[] | null,
): ExecSpec {
  const command = agentCommand(prompt, model, advisor, effort, mcpConfigFile, resumeId);
  return {
    // A test story's `DOCKER_HOST` (docs/testing.md); nothing else sets any.
    ...(env == null || env.length === 0 ? {} : { env: [...env] }),
    cmd:
      story == null
        ? wrapAgentCommand(sessionId, iteration, command)
        : wrapWithPidFile(AGENT_PID_DIR, storyAgentPidFile(sessionId, story.storyId, story.attempt), 'chief-build', command, {
            tag: agentTag(sessionId, story.storyId, story.attempt),
          }),
    workingDir: story?.workingDir ?? CONTAINER_REPO_DIR,
  };
}

/**
 * Sends `signal` to every agent this session has recorded: to each pid, to its
 * process group, and to its direct children.
 *
 * The agent itself is `exec`ed, so a recorded pid *is* `claude` and the middle
 * line is the one that matters. The other two are for what it started: an
 * iteration that is running the project's test suite when it is signalled
 * would otherwise leave that suite — and the database servers it started —
 * behind, still holding the workspace.
 *
 * A pid is only signalled when `/proc` still shows it running the agent. Pids
 * are recycled, and by the time a leftover file is swept its number may belong
 * to something else entirely; a record that no longer points at an agent is
 * deleted rather than shot at. `remove` deletes the ones that do, and belongs
 * to the last pass of a reap — an earlier pass has to leave the record behind
 * or the pass after it has nothing left to aim at.
 *
 * Every failure is swallowed and the exit code is always 0 — an agent that has
 * already finished is a success, not something to report. What it does print is
 * {@link AGENT_SIGNALLED}, once per agent it actually signalled, which is how a
 * reap knows whether there is anything to come back and kill.
 */
export function agentSignalSpec(
  sessionId: string,
  signal: string,
  options: { readonly remove?: boolean; readonly storyId?: string | null | undefined } = {},
): ExecSpec {
  // With a story id, only that story's agents (async stories US-006).
  const glob = options.storyId == null ? agentPidGlob(sessionId) : storyAgentPidGlob(sessionId, options.storyId);
  return pidFileSignalSpec(glob, signal, options.remove === undefined ? {} : { remove: options.remove });
}

/**
 * {@link agentSignalSpec} over any pid-file glob; see there. `match` is what
 * `/proc/<pid>/cmdline` must contain for the pid to still count as ours
 * (`claude` unless said otherwise).
 */
export function pidFileSignalSpec(
  glob: string,
  signal: string,
  options: { readonly remove?: boolean; readonly match?: string } = {},
): ExecSpec {
  return {
    cmd: [
      '/bin/sh',
      '-c',
      `for file in ${glob}; do ` +
        `[ -f "$file" ] || continue; ` +
        `pid=$(cat "$file" 2>/dev/null); ` +
        `if [ -n "$pid" ] && grep -qa ${options.match ?? 'claude'} /proc/"$pid"/cmdline 2>/dev/null; then ` +
        `kill -${signal} -"$pid" 2>/dev/null; ` +
        `kill -${signal} "$pid" 2>/dev/null; ` +
        `pkill -${signal} -P "$pid" 2>/dev/null; ` +
        `echo ${AGENT_SIGNALLED}; ` +
        `${options.remove === true ? 'rm -f "$file"; ' : ''}` +
        `else rm -f "$file"; fi; ` +
        `done; exit 0`,
    ],
  };
}

/**
 * `git rev-parse HEAD` in the clone, or in a story's worktree; the loop's
 * evidence that a commit landed.
 */
export function headShaSpec(workingDir: string = CONTAINER_REPO_DIR): ExecSpec {
  return { cmd: ['git', 'rev-parse', 'HEAD'], workingDir };
}

/** Where the story worktrees live inside the container (async stories US-006). */
export const WORKTREES_DIR = `${RUNNER_WORKSPACE_DIR}/worktrees`;

/** `/workspace/worktrees/<story-id>`: one story's own checkout. */
export function storyWorktreeDir(storyId: string): string {
  return `${WORKTREES_DIR}/${storyId}`;
}

/** `chief-story/<session-name>/<story-id>`: the branch a story commits on. */
export function storyBranch(sessionName: string, storyId: string): string {
  return `chief-story/${sessionName}/${storyId}`;
}

/**
 * The `.git/info/exclude` line for the worktrees directory. It sits beside the
 * clone, not in it, so git would not see it anyway; the line makes sure of it
 * should the layout ever change.
 */
export const WORKTREES_EXCLUDE = '/worktrees/';

/**
 * Removes the worktree and deletes the branch, whatever state either is in:
 * the remove of a merged or abandoned story, and the "leftover from an earlier
 * run" clean-up in front of every add.
 */
const REMOVE_WORKTREE_SCRIPT = `git worktree remove --force "$CHIEF_WORKTREE" 2>/dev/null || true
rm -rf "$CHIEF_WORKTREE"
git worktree prune
git branch -D "$CHIEF_STORY_BRANCH" >/dev/null 2>&1 || true`;

/**
 * Where a merged story's installed dependencies and tool caches wait for the
 * next story's worktree. It is outside `/workspace/worktrees`, which the clean-up
 * in front of every run empties, so the session's next run starts warm too.
 */
export const WARM_DIR = `${RUNNER_WORKSPACE_DIR}/warm`;

/**
 * What a merged story hands on to the next worktree, relative to the worktree;
 * the shell expands the `*`. Only an entry git ignores is ever moved, in either
 * direction, so nothing tracked is taken from a checkout or laid over one.
 *
 * A fresh worktree has none of these, so every story used to begin with a full
 * `composer install` and with empty tool caches. On leo that meant PHPStan's
 * check of the whole tree ran cold in every story (Laravel keeps the ignored
 * caches inside `storage/framework/cache/`): 10 to 38 minutes, against seconds
 * with the cache a previous story left. PHPStan 2 stores that cache with
 * relative paths, so it holds in a worktree at another path.
 */
export const WARM_PATHS: readonly string[] = ['vendor', 'node_modules', 'storage/framework/cache/*'];

/** The stdout line the add prints for each entry it carried in: `warm <path>`. */
export const WARM_TAKEN_PREFIX = 'warm ';

/**
 * Moves the merged story's {@link WARM_PATHS} out of its worktree into
 * `$CHIEF_WARM/<epoch>-<story-id>/`, before the worktree is removed.
 *
 * Only a merged story's copy is kept: its checks passed against the code now on
 * the session branch, while an abandoned attempt can leave a half-done install
 * behind. It is staged under a dot name and renamed into place whole, so an add
 * running meanwhile never takes half of one. Only the newest is kept, so a
 * session holds one spare copy on the data disk at most; an older one is
 * renamed away before it is deleted, because an add may be claiming it by a
 * rename at that very moment, and only one of the two renames can win.
 *
 * Moves, never copies: `/workspace` is one filesystem, so each move is a
 * rename. Nothing here may fail the removal, hence the subshell and `|| true`.
 */
const KEEP_WARM_SCRIPT = `if [ -d "$CHIEF_WORKTREE" ]; then (
    set +e
    story=\${CHIEF_WORKTREE##*/}
    incoming="$CHIEF_WARM/.incoming-$story"
    rm -rf "$incoming"
    mkdir -p "$incoming/tree" || exit 0
    cd "$CHIEF_WORKTREE" || exit 0
    for item in $CHIEF_WARM_PATHS; do
        [ -e "$item" ] || continue
        git check-ignore -q "$item" || continue
        mkdir -p "$incoming/tree/$(dirname "$item")" &&
            mv "$item" "$incoming/tree/$item" &&
            printf '%s\\n' "$item" >> "$incoming/paths"
    done
    if [ -s "$incoming/paths" ]; then
        mv "$incoming" "$CHIEF_WARM/$(date +%s)-$story" || rm -rf "$incoming"
        ls -1 "$CHIEF_WARM" | grep -v '^\\.' | sort -r | tail -n +2 | while IFS= read -r old; do
            mv "$CHIEF_WARM/$old" "$CHIEF_WARM/.dropping-$old" 2>/dev/null && rm -rf "$CHIEF_WARM/.dropping-$old"
        done
    else
        rm -rf "$incoming"
    fi
) || true; fi`;

/**
 * Lays the newest copy {@link KEEP_WARM_SCRIPT} kept into a fresh worktree, and
 * prints `warm <path>` for each entry it moved in.
 *
 * The copy is claimed by renaming it first, so two adds can never share one.
 * An entry goes in only where the worktree has nothing yet and git ignores it
 * there; a directory is asked about as `<path>/`, because a pattern such as
 * `node_modules/` matches only a directory and the path does not exist yet.
 * Whatever is not laid in is deleted with the claimed copy. Like the keep, this
 * never fails the add: a story that finds no copy installs as it always has.
 */
const TAKE_WARM_SCRIPT = `if [ -d "$CHIEF_WARM" ]; then (
    set +e
    newest=$(ls -1 "$CHIEF_WARM" | grep -v '^\\.' | sort | tail -n 1)
    [ -n "$newest" ] || exit 0
    taking="$CHIEF_WARM/.taking-\${CHIEF_WORKTREE##*/}"
    rm -rf "$taking"
    mv "$CHIEF_WARM/$newest" "$taking" || exit 0
    cd "$CHIEF_WORKTREE" || exit 0
    while IFS= read -r item; do
        [ -e "$taking/tree/$item" ] || continue
        [ -e "$item" ] && continue
        probe=$item
        [ -d "$taking/tree/$item" ] && probe="$item/"
        git check-ignore -q "$probe" || continue
        mkdir -p "$(dirname "$item")" && mv "$taking/tree/$item" "$item" && echo "${WARM_TAKEN_PREFIX}$item"
    done < "$taking/paths"
    rm -rf "$taking"
) || true; fi`;

/**
 * Creates the worktree a parallel story runs in (async stories US-006), off the
 * session branch's HEAD in `/workspace/repo`.
 *
 * `.chief/` is never committed, so a fresh worktree has no `prd.md` and no
 * `progress.md`: both are copied in from the clone, because the agent updates
 * the worktree's copies and chief-web reads them back from there. A feedback
 * session's screenshots come along; the live `agent.log` does not. Last, the
 * installed dependencies and tool caches a merged story left are laid in
 * ({@link TAKE_WARM_SCRIPT}).
 *
 * Every value goes in through the environment, as in session setup, so nothing
 * from a session name is ever parsed as shell.
 */
export function addStoryWorktreeSpec(sessionName: string, storyId: string): ExecSpec {
  return {
    cmd: [
      '/bin/sh',
      '-c',
      `set -e
mkdir -p .git/info
grep -qxF "$CHIEF_EXCLUDE" .git/info/exclude 2>/dev/null || echo "$CHIEF_EXCLUDE" >> .git/info/exclude
${REMOVE_WORKTREE_SCRIPT}
mkdir -p "$CHIEF_WORKTREES"
base=$(git rev-parse --verify HEAD)
git worktree add "$CHIEF_WORKTREE" -b "$CHIEF_STORY_BRANCH" "$base"
mkdir -p "$CHIEF_WORKTREE/$CHIEF_PRD_DIR"
for file in prd.md progress.md; do
    if [ -f "$CHIEF_PRD_DIR/$file" ]; then cp "$CHIEF_PRD_DIR/$file" "$CHIEF_WORKTREE/$CHIEF_PRD_DIR/$file"; fi
done
if [ -d "$CHIEF_PRD_DIR/screenshots" ]; then cp -R "$CHIEF_PRD_DIR/screenshots" "$CHIEF_WORKTREE/$CHIEF_PRD_DIR/"; fi
${TAKE_WARM_SCRIPT}`,
    ],
    env: [
      ...worktreeEnv(sessionName, storyId),
      `CHIEF_WORKTREES=${WORKTREES_DIR}`,
      `CHIEF_PRD_DIR=${prdDirFor(sessionName)}`,
      `CHIEF_EXCLUDE=${WORKTREES_EXCLUDE}`,
      `CHIEF_WARM=${WARM_DIR}`,
    ],
    workingDir: CONTAINER_REPO_DIR,
  };
}

/**
 * `git worktree remove --force` and `git branch -D` for a story that was merged
 * or abandoned (async stories US-006). With `keepWarm`, for a merged story, its
 * installed dependencies and tool caches are moved aside first, for the next
 * story's worktree ({@link KEEP_WARM_SCRIPT}).
 */
export function removeStoryWorktreeSpec(
  sessionName: string,
  storyId: string,
  options: { readonly keepWarm?: boolean } = {},
): ExecSpec {
  if (options.keepWarm !== true) {
    return {
      cmd: ['/bin/sh', '-c', REMOVE_WORKTREE_SCRIPT],
      env: worktreeEnv(sessionName, storyId),
      workingDir: CONTAINER_REPO_DIR,
    };
  }
  return {
    cmd: ['/bin/sh', '-c', `${KEEP_WARM_SCRIPT}\n${REMOVE_WORKTREE_SCRIPT}`],
    env: [...worktreeEnv(sessionName, storyId), `CHIEF_WARM=${WARM_DIR}`, `CHIEF_WARM_PATHS=${WARM_PATHS.join(' ')}`],
    workingDir: CONTAINER_REPO_DIR,
  };
}

function worktreeEnv(sessionName: string, storyId: string): string[] {
  return [`CHIEF_WORKTREE=${storyWorktreeDir(storyId)}`, `CHIEF_STORY_BRANCH=${storyBranch(sessionName, storyId)}`];
}

/**
 * Paths a workspace check leaves alone: `.chief/` holds `prd.md`, `progress.md`
 * and the screenshots, which are never committed, so they always show up as
 * untracked — and a clean must never take them.
 */
const OUTSIDE_CHIEF = ['--', '.', ':(exclude).chief'];
const QUOTED_OUTSIDE_CHIEF = OUTSIDE_CHIEF.map((part) => `'${part}'`).join(' ');

/**
 * `git status --porcelain` in the clone, `.chief/` aside: how chief-web sees
 * whether the read-only dependency-analysis agent changed anything (async
 * stories US-005).
 */
export function workspaceStatusSpec(): ExecSpec {
  return { cmd: ['git', 'status', '--porcelain', ...OUTSIDE_CHIEF], workingDir: CONTAINER_REPO_DIR };
}

/**
 * `git checkout -- . && git clean -fd`, `.chief/` aside: throws away what the
 * analysis agent changed when it was told not to.
 */
export function restoreWorkspaceSpec(): ExecSpec {
  return {
    cmd: [
      '/bin/sh',
      '-c',
      `git checkout ${QUOTED_OUTSIDE_CHIEF} && git clean -fd ${QUOTED_OUTSIDE_CHIEF}`,
    ],
    workingDir: CONTAINER_REPO_DIR,
  };
}

/** How often a merge is tried while another git command holds `index.lock`. */
export const MERGE_LOCK_ATTEMPTS = 5;

/**
 * `git merge --no-ff chief-story/<session>/<story-id> -m "Merge US-xxx - <title>"`
 * in `/workspace/repo` (async stories US-007).
 *
 * The worktrees share the clone's `.git`, so a commit in one of them can hold
 * `index.lock` for a moment; a merge that failed on that never started, and is
 * tried again a few times. On success stdout is the merge commit's SHA. On any
 * other failure the merge is left as git left it, and stdout lists the
 * unmerged paths — none means it was not a conflict. The message carries the
 * story's title, so it goes in through the environment, never into the script.
 */
export function mergeStorySpec(sessionName: string, storyId: string, message: string): ExecSpec {
  return {
    cmd: [
      '/bin/sh',
      '-c',
      `attempt=1
while ! out=$(git merge --no-ff "$CHIEF_STORY_BRANCH" -m "$CHIEF_MERGE_MESSAGE" 2>&1); do
    case "$out" in
        *index.lock*)
            if [ "$attempt" -lt "$CHIEF_LOCK_ATTEMPTS" ]; then attempt=$((attempt + 1)); sleep 1; continue; fi ;;
    esac
    printf '%s\\n' "$out" >&2
    git diff --name-only --diff-filter=U
    exit 1
done
git rev-parse HEAD`,
    ],
    env: [
      ...worktreeEnv(sessionName, storyId),
      `CHIEF_MERGE_MESSAGE=${message}`,
      `CHIEF_LOCK_ATTEMPTS=${String(MERGE_LOCK_ATTEMPTS)}`,
    ],
    workingDir: CONTAINER_REPO_DIR,
  };
}

/** What {@link recoverStoryWorkspacesSpec} prints for a merge it aborted. */
export const RECOVERY_MERGE_ABORTED = 'merge-aborted';

/**
 * Clears what a parallel run that died with the server left in the clone
 * (async stories US-011): a story merge git was still in the middle of
 * (`MERGE_HEAD`), every worktree under `/workspace/worktrees` and every
 * `chief-story/<session-name>/*` branch. A story's commits that only ever
 * lived on its branch go with it; the story starts again from the session
 * branch.
 *
 * The merge goes first, because it is the clone's own state and needs no
 * branch to undo; the worktrees next, because `git branch -D` refuses a branch
 * that is still checked out in one. Stdout has one line per thing removed:
 * {@link RECOVERY_MERGE_ABORTED}, `worktree <story-id>`, `branch <branch>`.
 */
export function recoverStoryWorkspacesSpec(sessionName: string): ExecSpec {
  return {
    cmd: [
      '/bin/sh',
      '-c',
      `status=0
if git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
    if git merge --abort >/dev/null 2>&1 || git reset --merge >/dev/null 2>&1; then
        echo "$CHIEF_MERGE_ABORTED"
    else
        echo "could not abort the merge in progress" >&2
        status=1
    fi
fi
if [ -d "$CHIEF_WORKTREES" ]; then
    for dir in "$CHIEF_WORKTREES"/*; do
        [ -e "$dir" ] || continue
        git worktree remove --force "$dir" >/dev/null 2>&1 || true
        rm -rf "$dir"
        echo "worktree \${dir##*/}"
    done
fi
git worktree prune
for ref in $(git for-each-ref --format='%(refname)' "refs/heads/$CHIEF_BRANCH_PREFIX/"); do
    branch=\${ref#refs/heads/}
    if git branch -D "$branch" >/dev/null 2>&1; then echo "branch $branch"; else status=1; fi
done
rm -rf "$CHIEF_WARM"/.incoming-* "$CHIEF_WARM"/.taking-* "$CHIEF_WARM"/.dropping-*
exit $status`,
    ],
    env: [
      `CHIEF_WORKTREES=${WORKTREES_DIR}`,
      `CHIEF_BRANCH_PREFIX=chief-story/${sessionName}`,
      `CHIEF_MERGE_ABORTED=${RECOVERY_MERGE_ABORTED}`,
      `CHIEF_WARM=${WARM_DIR}`,
    ],
    workingDir: CONTAINER_REPO_DIR,
  };
}
