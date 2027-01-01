import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';

import { type Config, loadConfig } from '../config.js';
import {
  askDecision,
  countSessionsByStatus,
  createPrConflictFix,
  createPrReview,
  createPrRun,
  createClaudeAccount,
  createRepository,
  createSession,
  type Database,
  type EffortLevel,
  failSession,
  enqueueBuild,
  getDependencyPlan,
  getDependencyPlanOrigin,
  getDependencyPlanStoryIds,
  getQueuedBuild,
  getSession,
  getSetting,
  IN_MEMORY,
  listBuildQueue,
  listDecisions,
  listSessions,
  listStories,
  openDatabase,
  prRefId,
  replaceDependencyPlan,
  type Session,
  setSetting,
  setSettingNumber,
  type Story,
  syncStories,
  updatePrReview,
  updatePrRun,
  updateSession,
  updateStory,
} from '../db/index.js';
import { DockerApi, type ExecChunk, type ExecOutput, type ExecSpec } from '../docker/index.js';
import { FakeDockerDaemon } from '../docker/fake-daemon.js';
import { USAGE_LIMIT_HOLD_MS, UsageLimitHold } from '../limits/index.js';
import type { SessionContainerView } from '../orchestrator/index.js';
import type { FailoverUsage } from '../claude/failover.js';
import { parsePrd, prdPathFor, type PrdStory, setStoryStatus } from '../prd/index.js';
import { planRetry } from '../recovery/index.js';
import { CONTAINER_REPO_DIR, type SessionContainers, storyInputOf } from '../sessions/index.js';
import { pinnedClaudeAccountId } from '../settings/index.js';
import {
  addStoryWorktreeSpec,
  AGENT_SIGNALLED,
  AGENT_TAG_VAR,
  agentExecSpec,
  agentPidFile,
  agentPidGlob,
  agentSignalSpec,
  agentTag,
  leftoverSignalSpec,
  removeStoryWorktreeSpec,
  storyAgentPidFile,
  WARM_DIR,
  WARM_PATHS,
  wrapAgentCommand,
} from './agent.js';
import {
  classifyIteration,
  iterationCap,
  MAX_RETRIES,
  MIN_ITERATIONS,
  remainingStories,
  selectNextStory,
} from './loop.js';
import { ASK_OPERATOR_TOOL, DecisionWatcher } from './decisions.js';
import { createBuildLogStore } from './log.js';
import { agentCommand, agentPrompt, STORY_CONFLICT_PROMPT_HEADING, storyContext } from './prompts.js';
import type { VerifyResult } from '../prconflicts/merge.js';
import {
  type AgentInvocation,
  type AgentResult,
  type AgentRunner,
  createAgentRunner,
  type StoryMergeOutcome,
  type StoryWorkspaceRecovery,
} from './runner.js';
import { BUILD_MCP_CONFIG_FILE, storyAskDir, storyMcpConfigFile } from './mcp.js';
import { type BuildCompletion, BuildError, createBuildService, MAX_DECISION_ANSWER_CHARS } from './service.js';
import {
  type PreparedTestRun,
  TEST_STORY_MIN_TIMEOUT_MS,
  type TestRunFinish,
  type TestRunHooks,
  type TestRunStart,
} from '../testrun/index.js';

const PRD = `# PRD: Demo

## Introduction

A small feature used by the build loop tests.

### US-001: Second story
**Status:** todo
**Priority:** 2
**Description:** As a user, I want the second thing.

**Acceptance Criteria:**
- [ ] It works
- [ ] Typecheck passes

### US-002: First story
**Status:** todo
**Priority:** 1
**Description:** As a user, I want the first thing.

**Acceptance Criteria:**
- [ ] It also works
`;

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** The last exec that started an agent, rather than the sweep that followed it. */
function lastAgentExec(daemon: FakeDockerDaemon): ReturnType<FakeDockerDaemon['execs']>[number] | undefined {
  return daemon.execs().findLast((exec) => exec.cmd[3] === 'chief-build');
}

function story(input: Partial<Story> & Pick<Story, 'storyId' | 'priority' | 'status'>): Story {
  return {
    id: 0,
    sessionId: 's',
    title: input.storyId,
    commitSha: null,
    mergeSha: null,
    createdAt: '',
    updatedAt: '',
    ...input,
  };
}

describe('story selection', () => {
  it('picks the lowest priority number that is not done', () => {
    const next = selectNextStory([
      story({ storyId: 'US-001', priority: 3, status: 'todo' }),
      story({ storyId: 'US-002', priority: 1, status: 'done' }),
      story({ storyId: 'US-003', priority: 2, status: 'in-progress' }),
    ]);
    assert.equal(next?.storyId, 'US-003');
  });

  it('breaks a priority tie on the story id, never on row order', () => {
    const stories = [
      story({ storyId: 'US-009', priority: 1, status: 'todo' }),
      story({ storyId: 'US-004', priority: 1, status: 'todo' }),
    ];
    assert.equal(selectNextStory(stories)?.storyId, 'US-004');
    assert.equal(selectNextStory([...stories].reverse())?.storyId, 'US-004');
  });

  it('returns null when everything is done, and for an empty PRD', () => {
    assert.equal(selectNextStory([story({ storyId: 'US-001', priority: 1, status: 'done' })]), null);
    assert.equal(selectNextStory([]), null);
  });

  it('counts the outstanding stories', () => {
    assert.equal(
      remainingStories([
        story({ storyId: 'US-001', priority: 1, status: 'done' }),
        story({ storyId: 'US-002', priority: 2, status: 'in-progress' }),
        story({ storyId: 'US-003', priority: 3, status: 'todo' }),
      ]),
      2,
    );
  });
});

describe('iteration cap', () => {
  it('is the remaining stories plus 50%, rounded up', () => {
    assert.equal(iterationCap(20), 30);
    assert.equal(iterationCap(9), 14);
  });

  it('never drops below the minimum', () => {
    assert.equal(iterationCap(0), MIN_ITERATIONS);
    assert.equal(iterationCap(1), MIN_ITERATIONS);
    assert.equal(iterationCap(6), MIN_ITERATIONS);
    assert.equal(iterationCap(-3), MIN_ITERATIONS);
  });
});

describe('iteration classification', () => {
  it('is progress when the status moved on from what the loop wrote', () => {
    const change = classifyIteration('in-progress', 'done', 'sha1', 'sha1');
    assert.equal(change.statusChanged, true);
    assert.equal(change.committed, false);
    assert.equal(change.stalled, false);
  });

  it('is progress when a commit landed, even with no status change', () => {
    const change = classifyIteration('in-progress', 'in-progress', 'sha1', 'sha2');
    assert.equal(change.committed, true);
    assert.equal(change.commitSha, 'sha2');
    assert.equal(change.stalled, false);
  });

  it('is stalled when the loop only sees back its own write', () => {
    const change = classifyIteration('in-progress', 'in-progress', 'sha1', 'sha1');
    assert.equal(change.stalled, true);
    assert.equal(change.commitSha, null);
  });

  it('treats a story that vanished from the PRD as a change', () => {
    assert.equal(classifyIteration('in-progress', null, 'sha1', 'sha1').stalled, false);
  });

  it('counts an iteration that ran out of time as a failed attempt (US-019)', () => {
    // Even a commit does not save it: the agent was cut off mid-story, so the
    // story is not finished and the attempt has to count against the limit.
    const change = classifyIteration('in-progress', 'in-progress', 'sha1', 'sha2', true);
    assert.equal(change.timedOut, true);
    assert.equal(change.stalled, true);
    assert.equal(change.commitSha, 'sha2');
  });

  it('does not punish a timed-out agent that had already finished its story', () => {
    assert.equal(classifyIteration('in-progress', 'done', 'sha1', 'sha2', true).stalled, false);
  });
});

describe('the agent command', () => {
  it('runs claude headless with the prompt as a single argument', () => {
    const command = agentCommand('two words');
    assert.deepEqual(command, [
      'claude',
      '--dangerously-skip-permissions',
      // What makes the live log possible: the default format prints nothing
      // until the agent exits (US-016).
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      'two words',
    ]);
  });

  it('passes the configured model, and no --model flag when there is none', () => {
    assert.deepEqual(agentCommand('p', 'sonnet').slice(0, 3), ['claude', '--model', 'sonnet']);
    // An absent flag is how the CLI's own default is selected — there is no
    // model name that means "default".
    assert.equal(agentCommand('p', null).includes('--model'), false);
    assert.equal(agentCommand('p').includes('--model'), false);
    // The prompt stays the single trailing argument either way.
    assert.equal(agentCommand('p', 'opus').at(-1), 'p');
  });

  it('passes the configured advisor right after the model, and nothing when there is none', () => {
    assert.deepEqual(agentCommand('p', 'sonnet', 'opus'), [
      'claude',
      '--model',
      'sonnet',
      '--advisor',
      'opus',
      '--dangerously-skip-permissions',
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      'p',
    ]);
    // No advisor means no token at all: the flag is never bare and never
    // carries an empty value, which is how an iteration launches today.
    assert.equal(agentCommand('p', 'sonnet', null).includes('--advisor'), false);
    assert.equal(agentCommand('p', 'sonnet').includes('--advisor'), false);
    assert.equal(agentCommand('p').includes('--advisor'), false);
    assert.deepEqual(agentCommand('p', null, 'opus').slice(0, 3), ['claude', '--advisor', 'opus']);
  });

  it('passes the effort right after the model and advisor, and nothing when there is none (US-003)', () => {
    assert.deepEqual(agentCommand('p', 'sonnet', 'opus', 'high'), [
      'claude',
      '--model',
      'sonnet',
      '--advisor',
      'opus',
      '--effort',
      'high',
      '--dangerously-skip-permissions',
      '--output-format',
      'stream-json',
      '--verbose',
      '-p',
      'p',
    ]);
    // No effort is exactly today's argv: never a bare flag, never an empty value.
    assert.deepEqual(agentCommand('p', 'sonnet', 'opus', null), agentCommand('p', 'sonnet', 'opus'));
    assert.equal(agentCommand('p', 'sonnet', null, null).includes('--effort'), false);
    assert.equal(agentCommand('p', null, null, '').includes('--effort'), false);
    assert.deepEqual(agentCommand('p', null, null, 'low').slice(0, 3), ['claude', '--effort', 'low']);
  });

  it('records the agent pid before exec-ing it, under a file of its own', () => {
    const wrapped = wrapAgentCommand('abc', 3, ['claude', '-p', 'hi']);
    assert.deepEqual(wrapped.slice(0, 2), ['/bin/sh', '-c']);
    assert.match(wrapped[2] ?? '', /echo \$\$ > \/tmp\/\.chief-build\/abc-3\.pid/);
    assert.match(wrapped[2] ?? '', /exec "\$@"$/);
    // The prompt is positional, so the shell never re-parses it.
    assert.deepEqual(wrapped.slice(3), ['chief-build', 'claude', '-p', 'hi']);
    // One file per iteration: an agent that outlives its iteration stays
    // addressable instead of being overwritten by its successor's pid.
    assert.notEqual(agentPidFile('abc', 3), agentPidFile('abc', 4));
    // The glob also reaches the one-file-per-session name this used to write,
    // because the container holding such a file outlives the server that wrote
    // it and the first sweep after an upgrade is the only chance to reap it.
    assert.ok(agentPidGlob('abc').endsWith('/abc*.pid'));
  });

  it('signals every recorded pid, its group and its children, and always exits 0', () => {
    const spec = agentSignalSpec('abc', 'TERM');
    const script = spec.cmd[2] ?? '';
    assert.ok(script.includes(`for file in ${agentPidGlob('abc')}; do`));
    assert.match(script, /kill -TERM -"\$pid"/);
    assert.match(script, /kill -TERM "\$pid"/);
    assert.match(script, /pkill -TERM -P "\$pid"/);
    assert.match(script, /exit 0$/);
  });

  it('only signals a pid /proc still shows running the agent', () => {
    const script = agentSignalSpec('abc', 'TERM').cmd[2] ?? '';
    // Pids are recycled: a leftover file whose number now belongs to something
    // else is deleted rather than shot at.
    assert.match(script, /grep -qa claude \/proc\/"\$pid"\/cmdline/);
    assert.match(script, /else rm -f "\$file"; fi/);
  });

  it('tags the agent, and everything it starts, with its pid file name', () => {
    assert.match(wrapAgentCommand('abc', 3, ['claude'])[2] ?? '', new RegExp(`export ${AGENT_TAG_VAR}='abc-3'; exec`));
    const story = agentExecSpec('abc', 4, 'p', null, null, null, null, { storyId: 'US-002', attempt: 2, workingDir: '/w' });
    assert.match(story.cmd[2] ?? '', new RegExp(`export ${AGENT_TAG_VAR}='abc-US-002-2'; exec`));
    assert.equal(agentTag('abc', 'US-002', 2), 'abc-US-002-2');
  });

  it(
    'signals what an agent left behind, spares database servers and other agents, and always exits 0',
    { skip: process.platform !== 'linux' },
    async () => {
      // A process's comm is the name of the file it was exec'd from.
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-sweep-'));
      fs.symlinkSync(execFileSync('/bin/sh', ['-c', 'command -v sleep'], { encoding: 'utf8' }).trim(), path.join(bin, 'postgres'));
      const started = (tag: string, binary: string): ReturnType<typeof spawn> =>
        spawn(binary, ['30'], { detached: true, stdio: 'ignore', env: { ...process.env, [AGENT_TAG_VAR]: tag } });
      const leftover = started('abc-US-002-2', 'sleep');
      const otherAttempt = started('abc-US-002-21', 'sleep');
      const database = started('abc-US-002-2', path.join(bin, 'postgres'));
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const output = execFileSync(leftoverSignalSpec('abc-US-002-2', 'KILL').cmd[2] ?? '', { shell: '/bin/sh', encoding: 'utf8' });
        await new Promise((resolve) => setTimeout(resolve, 100));

        assert.equal(output.split(AGENT_SIGNALLED).length - 1, 1);
        assert.equal(leftover.signalCode, 'SIGKILL');
        assert.equal(otherAttempt.exitCode ?? otherAttempt.signalCode, null);
        assert.equal(database.exitCode ?? database.signalCode, null);
      } finally {
        for (const child of [leftover, otherAttempt, database]) child.kill('SIGKILL');
        fs.rmSync(bin, { recursive: true, force: true });
      }
    },
  );

  it('keeps the pid records until the pass that kills, then removes them', () => {
    // TERM leaves the file: the KILL pass after it has to have something left
    // to aim at.
    assert.equal((agentSignalSpec('abc', 'TERM').cmd[2] ?? '').includes('rm -f "$file"; else'), false);
    assert.ok((agentSignalSpec('abc', 'KILL', { remove: true }).cmd[2] ?? '').includes('rm -f "$file"; else'));
  });
});

describe('the iteration prompt', () => {
  const parsed = parsePrd(PRD);
  const first = parsed.stories.find((candidate) => candidate.id === 'US-002') as PrdStory;

  it('inlines the story as chief does, with its criteria', () => {
    const context = JSON.parse(storyContext(first)) as Record<string, unknown>;
    assert.equal(context['id'], 'US-002');
    assert.equal(context['title'], 'First story');
    assert.equal(context['priority'], 1);
    assert.equal(context['passes'], false);
    assert.deepEqual(context['acceptanceCriteria'], ['It also works']);
  });

  it('carries the story, the PRD context and progress.md', () => {
    const prompt = agentPrompt({
      sessionName: 'add-login',
      story: first,
      timeoutMs: 1_800_000,
      prd: parsed,
      progress: '## Codebase Patterns\n- Use the logger.',
    });

    assert.ok(prompt.includes('# Chief Agent Instructions'));
    assert.ok(prompt.includes('"id": "US-002"'));
    assert.ok(prompt.includes('As a user, I want the first thing.'));
    assert.ok(prompt.includes('**Project:** Demo'));
    assert.ok(prompt.includes('A small feature used by the build loop tests.'));
    assert.ok(prompt.includes('- Use the logger.'));
    // The four things chief-web verifies afterwards.
    assert.ok(prompt.includes('feat: US-002 - First story'));
    assert.ok(prompt.includes('`done`'));
    assert.ok(prompt.includes('- [x]'));
    assert.ok(prompt.includes(`${CONTAINER_REPO_DIR}/.chief/prds/add-login/progress.md`));
    // No placeholder survives substitution.
    assert.ok(!prompt.includes('{{'));
  });

  it('tells the first iteration that there is no progress file yet', () => {
    const prompt = agentPrompt({
      sessionName: 'add-login',
      story: first,
      timeoutMs: 1_800_000,
      prd: null,
      progress: null,
    });
    assert.ok(prompt.includes('This file does not exist yet'));
  });

  it('keeps the screenshots of a feedback session out of every cleanup and commit (voice feedback US-011)', () => {
    const prompt = agentPrompt({ sessionName: 'add-login', story: first, timeoutMs: 1_800_000, prd: null, progress: null });

    assert.ok(prompt.includes(`the screenshots it links are in \`${CONTAINER_REPO_DIR}/.chief/prds/add-login/screenshots/\``));
    assert.match(prompt, /never\ndelete, move or commit it/);
    assert.match(prompt, /never run `git clean`, `git stash -u`/);
  });

  it('tells the agent how long it has, in minutes', () => {
    const of = (timeoutMs: number): string =>
      agentPrompt({ sessionName: 'add-login', story: first, timeoutMs, prd: null, progress: null });

    // An agent that does not know it is on a clock spends it like there is no
    // clock, and a full-suite run started too late costs the whole iteration.
    assert.ok(of(1_800_000).includes('This iteration has **30 minutes**'));
    assert.ok(of(420_000).includes('This iteration has **7 minutes**'));
    assert.ok(of(60_000).includes('This iteration has **1 minute**'));
    // What being stopped costs, so the trade-off it is being asked to make is
    // one it can actually see.
    assert.match(of(1_800_000), /counts as a failed attempt even if it committed/);
  });

  it("settles the operator's standing answers and names the toolchain, even without ask_operator", () => {
    // The two questions the operator answered the same way dozens of times. An
    // iteration that cannot ask needs the answers as much as one that can.
    const prompt = agentPrompt({ sessionName: 'add-login', story: first, timeoutMs: 1_800_000, prd: null, progress: null });

    assert.match(prompt, /\*\*A check cannot run in this container\.\*\* That is no reason to leave the story in-progress/);
    assert.match(prompt, /\*\*NOT VERIFIED\*\* line/);
    assert.match(prompt, /\*\*The story is already done\*\* by earlier work\. Mark it done, record it with an empty commit/);
    assert.match(prompt, /even where an earlier\n`progress\.md` entry says otherwise/);
    // runner/Dockerfile's toolchain, so the agent neither installs it nor asks.
    assert.match(prompt, /### What this container has/);
    assert.match(prompt, /PHP with Composer/);
    assert.match(prompt, /PostgreSQL with pgvector/);
    assert.match(prompt, /If `php` is missing, this container was started from an older image/);
    assert.ok(!prompt.includes('ask_operator'));
  });

  it('asks only functional questions, in terms a user would recognise', () => {
    const prompt = agentPrompt({
      sessionName: 'add-login',
      story: first,
      timeoutMs: 1_800_000,
      prd: null,
      progress: null,
      canAsk: true,
    });

    assert.match(prompt, /## chief-web: when you need a decision/);
    assert.match(prompt, /The operator answers \*\*functional\*\* questions only/);
    assert.match(prompt, /Everything else is yours to decide\. Do not ask about it:/);
    assert.match(prompt, /where code and tests go/);
    assert.match(prompt, /whether to commit or mark the story done/);
    assert.match(prompt, /no class, method, file or test/);
    assert.match(prompt, /Never ask for permission/);
  });
});

/**
 * A fake world: the session's clone on disk, a container per session, and an
 * agent that does whatever the test tells it to.
 *
 * One repository with as many sessions as a test needs — US-018 is about
 * several of them at once, and two sessions of the *same* repository is the
 * case that has to keep its workspaces and branches apart.
 */
class World {
  readonly config: Config;
  readonly db: Database;
  readonly repositoryId: string;
  readonly session: Session;
  /** The one signed-in Claude account, and so the default every session runs on. */
  readonly accountId: string;
  readonly containers: SessionContainers;
  readonly runner: MockRunner;
  /** Every container start, in order: `docker` as the loop used it. */
  readonly containerStarts: string[] = [];

  constructor(prd: string = PRD, maxParallelStories = 1) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-build-'));
    tempDirs.push(dir);
    this.config = loadConfig({ DATA_DIR: dir });
    this.db = openDatabase(IN_MEMORY);
    this.accountId = createClaudeAccount(this.db, { authMethod: 'claude.ai' }).id;

    this.repositoryId = createRepository(this.db, {
      name: 'demo',
      sshUrl: 'git@github.com:acme/demo.git',
      githubSlug: 'acme/demo',
    }).id;

    this.containers = {
      // A container of its own per session, named after it: what the tests
      // assert on when they check that two builds never share one.
      start: (session): Promise<SessionContainerView> => {
        this.containerStarts.push(session.id);
        return Promise.resolve({
          id: `container-${session.name}`,
          name: `chief-web-${session.name}`,
          running: true,
          state: 'running',
        });
      },
      remove: (): Promise<void> => Promise.resolve(),
    };
    this.runner = new MockRunner();
    this.session = this.addSession('add-login', prd, maxParallelStories);
  }

  /**
   * Another ready session on the same repository, with its own clone. One
   * story at a time unless asked otherwise: the sequential loop is what most
   * of these tests are about, and a wider limit adds the dependency analysis
   * (async stories US-005) in front of the first story.
   */
  addSession(name: string, prd: string = PRD, maxParallelStories = 1): Session {
    const session =
      updateSession(
        this.db,
        createSession(this.db, {
          repositoryId: this.repositoryId,
          name,
          baseBranch: 'main',
          prTargetBranch: 'main',
          maxParallelStories,
        }).id,
        { status: 'ready' },
      ) ?? (undefined as never);

    const file = this.prdFileOf(session);
    fs.mkdirSync(path.join(this.repoDirOf(session), '.git'), { recursive: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, prd);
    this.sync(session);
    return session;
  }

  repoDirOf(session: Session = this.session): string {
    return path.join(this.config.workspacesDir, session.id, 'repo');
  }

  prdFileOf(session: Session = this.session): string {
    return path.join(this.repoDirOf(session), prdPathFor(session.name));
  }

  get repoDir(): string {
    return this.repoDirOf();
  }

  get prdFile(): string {
    return this.prdFileOf();
  }

  /** Brings the `stories` table in line with the file, as "Mark ready" does. */
  sync(session: Session = this.session): Story[] {
    const parsed = parsePrd(fs.readFileSync(this.prdFileOf(session), 'utf8'));
    return syncStories(this.db, session.id, parsed.stories.map(storyInputOf));
  }

  /** What the agent does when it finishes a story. */
  markDone(storyId: string, session: Session = this.session): void {
    const file = this.prdFileOf(session);
    const written = setStoryStatus(fs.readFileSync(file, 'utf8'), storyId, 'done');
    fs.writeFileSync(file, written.content);
  }

  status(session: Session = this.session): string {
    return getSession(this.db, session.id)?.status ?? 'gone';
  }

  error(session: Session = this.session): string | null {
    return getSession(this.db, session.id)?.lastError ?? null;
  }

  stories(session: Session = this.session): Story[] {
    return listStories(this.db, session.id);
  }
}

/** An {@link AgentRunner} whose behaviour each test scripts. */
class MockRunner implements AgentRunner {
  readonly invocations: AgentInvocation[] = [];
  readonly stops: string[] = [];
  readonly reaps: string[] = [];
  head: string | null = 'sha-0';
  /**
   * Called for each iteration; whatever it does *is* what the agent did. A
   * result it returns is that agent's own, which concurrent agents need.
   */
  behaviour: (invocation: AgentInvocation, index: number) => void | AgentResult | Promise<void | AgentResult> = () => {};
  result: AgentResult = { exitCode: 0, output: '', timedOut: false };
  /** The clone as `git status` sees it; absent, like a runner that cannot look. */
  workspaceStatus?: (containerId: string) => Promise<string | null>;
  restoreWorkspace?: (containerId: string) => Promise<void>;
  /** Story worktrees (async stories US-006); absent, every story runs in the clone. */
  addStoryWorktree?: (containerId: string, sessionName: string, storyId: string) => Promise<void>;
  removeStoryWorktree?: (containerId: string, sessionName: string, storyId: string) => Promise<void>;
  /** Merging a finished story (async stories US-007); absent, nothing is merged. */
  mergeStory?: (containerId: string, sessionName: string, storyId: string, message: string) => Promise<StoryMergeOutcome>;
  abortStoryMerge?: (containerId: string, sessionName: string, storyId: string) => Promise<void>;
  /** Checking a conflict-resolution agent's work (async stories US-008); absent, a conflict is aborted at once. */
  verifyStoryMerge?: (
    containerId: string,
    sessionName: string,
    storyId: string,
    files: readonly string[],
  ) => Promise<VerifyResult>;
  /** The clean-up in front of a run (async stories US-011); absent, there is none. */
  recoverStoryWorkspaces?: (containerId: string, sessionName: string) => Promise<StoryWorkspaceRecovery>;
  /** Where each HEAD was read: `undefined` is the clone. */
  readonly headDirs: (string | undefined)[] = [];
  /** The story each reap was narrowed to: `undefined` is the whole session. */
  readonly reapScopes: (string | null | undefined)[] = [];

  async run(invocation: AgentInvocation): Promise<AgentResult> {
    this.invocations.push(invocation);
    const own = await this.behaviour(invocation, this.invocations.length - 1);
    return own ?? this.result;
  }

  stop(sessionId: string): Promise<void> {
    this.stops.push(sessionId);
    return Promise.resolve();
  }

  reap(sessionId: string, _containerId?: string, storyId?: string | null): Promise<void> {
    this.reaps.push(sessionId);
    this.reapScopes.push(storyId);
    return Promise.resolve();
  }

  headSha(_containerId?: string, workingDir?: string): Promise<string | null> {
    this.headDirs.push(workingDir);
    return Promise.resolve(this.head);
  }

  /** A commit, as far as the loop can tell. */
  commit(): void {
    this.head = `sha-${String(this.invocations.length)}`;
  }
}

function serviceFor(world: World, completion?: BuildCompletion, decisions?: DecisionWatcher) {
  return createBuildService(
    world.config,
    world.db,
    world.containers,
    world.runner,
    completion,
    createBuildLogStore(world.config, world.db),
    undefined,
    null,
    decisions,
  );
}

/**
 * Session containers that pick their Claude account the way the orchestrator
 * does (multiple accounts US-015): every agent launch mounts the account
 * `UsageLimitHold.route` gives, keeping the mounted one while it may stay —
 * and while sibling stories still run in it. The container id ends with the
 * account, so an agent's invocation says where it ran.
 */
function routedContainers(world: World, hold: UsageLimitHold): SessionContainers {
  const mounted = new Map<string, string>();
  return {
    start: (session, options): Promise<SessionContainerView> => {
      world.containerStarts.push(session.id);
      const was = mounted.get(session.id) ?? null;
      const pinned = pinnedClaudeAccountId(world.db, getSession(world.db, session.id) ?? session);
      const keep = was !== null && (options?.agentWork !== true || options.othersRunning === true);
      const account = keep ? was : (hold.launchAccount(pinned, new Date(), was) ?? world.accountId);
      mounted.set(session.id, account);
      return Promise.resolve({
        id: `container-${session.name}-${account}`,
        name: `chief-web-${session.name}`,
        running: true,
        state: 'running',
        accountId: account,
      });
    },
    remove: (): Promise<void> => Promise.resolve(),
  };
}

/** A build service whose containers follow `hold` ({@link routedContainers}). */
function routedServiceFor(world: World, hold: UsageLimitHold = new UsageLimitHold(world.db)) {
  return createBuildService(
    world.config,
    world.db,
    routedContainers(world, hold),
    world.runner,
    undefined,
    createBuildLogStore(world.config, world.db),
    hold,
  );
}

/** Claude's refusal for the usage limit, as the CLI prints it. */
const REFUSED: AgentResult = { exitCode: 1, output: 'Claude AI usage limit reached|1756700000', timedOut: false };

/**
 * The session container's side of `ask_operator` (decisions US-004): the
 * request file the MCP server would have written, and the answer written back
 * through stdin. Enough of `RequestFileDocker` for the watcher, and nothing
 * else — the file round trip itself is covered in `ask-mcp.test.ts`.
 */
class AskingContainer {
  readonly answers: Record<string, unknown>[] = [];
  requests: Record<string, unknown>[] = [];
  private readonly exits = new Map<string, number>();
  private nextExec = 0;

  /** The request an `ask_operator` call leaves behind, with `id` as given. */
  ask(id: string, question: string, fields: Record<string, unknown> = {}): void {
    this.requests = [{ id, question, createdAt: '2026-10-03T10:00:00.000Z', ...fields }];
  }

  runExec(_container: string, spec: ExecSpec): Promise<ExecOutput> {
    const stdout = spec.cmd.join(' ').includes('.request')
      ? this.requests.map((request) => `${JSON.stringify(request)}\n`).join('')
      : '';
    return Promise.resolve({ exitCode: 0, stdout, stderr: '', timedOut: false });
  }

  attachExec(): Promise<{ execId: string; stdin: PassThrough; output: AsyncIterable<ExecChunk> }> {
    const execId = `exec-${String((this.nextExec += 1))}`;
    const stdin = new PassThrough();
    let content = '';
    stdin.on('data', (chunk: Buffer) => (content += chunk.toString('utf8')));
    const finished = new Promise<void>((resolve) => {
      stdin.on('end', () => {
        if (content !== '') this.answers.push(JSON.parse(content) as Record<string, unknown>);
        this.exits.set(execId, 0);
        resolve();
      });
    });
    const output: AsyncIterable<ExecChunk> = {
      // The relay drains the output before asking for the exit code. There is
      // nothing to print, so it only has to end — once stdin has closed.
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<ExecChunk>> => {
          await finished;
          return { done: true, value: undefined };
        },
      }),
    };
    return Promise.resolve({ execId, stdin, output });
  }

  inspectExec(execId: string): Promise<{ running: boolean; exitCode: number | null; pid: number }> {
    return Promise.resolve({ running: false, exitCode: this.exits.get(execId) ?? 0, pid: 0 });
  }
}

const REQUEST_ID = '7b1c2d3e-4a5b-4c6d-8e7f-0123456789ab';

describe('a build that stops to ask (decisions US-004, US-005, US-007)', () => {
  /** A world whose iteration asks one question and then finishes its story. */
  const asking = (world: World, container: AskingContainer) => {
    const decisions = new DecisionWatcher({
      db: world.db,
      docker: container,
      timeoutMs: 60_000,
      discoveryMs: 200,
      pollMs: 5,
    });
    return { decisions, builds: serviceFor(world, undefined, decisions) };
  };

  it('parks the session on the question, keeps its slot, and carries on once it is answered', async () => {
    const world = new World();
    const container = new AskingContainer();
    const { decisions, builds } = asking(world, container);

    let answeredAt = -1;
    world.runner.behaviour = async (invocation, index): Promise<void> => {
      if (index === 0) {
        // The flag and the clock the iteration was launched with.
        assert.equal(invocation.mcpConfigFile, BUILD_MCP_CONFIG_FILE);
        assert.ok(invocation.deadline, 'the iteration is on a clock that can be stopped');
        // `streamExec` is what starts the clock in production, and the mock
        // runner is standing in for it here.
        invocation.deadline.start(() => undefined);
        assert.equal(invocation.deadline.isRunning, true);
        container.ask(REQUEST_ID, 'Keep the old sync API as a deprecated shim?', {
          options: ['Keep it', 'Remove it'],
        });
        invocation.onToolCall?.({ name: ASK_OPERATOR_TOOL, input: { question: 'Keep the old sync API?' } });
        await until('the session is parked on the question', () => world.status() === 'deciding');

        // Parked: the agent is alive, the question is on the page, and the
        // session still holds its build slot.
        const view = builds.status(world.session.id);
        assert.equal(view.decision?.question, 'Keep the old sync API as a deprecated shim?');
        assert.deepEqual(view.decision?.options, ['Keep it', 'Remove it']);
        assert.equal(view.decision?.waiting, true);
        assert.equal(view.decision?.storyId, 'US-002');
        assert.equal(view.activeBuilds, 1, 'a question does not give the slot back');
        assert.equal(invocation.deadline?.isRunning, false, 'its budget is not being spent');

        const answered = await builds.answerDecision(world.session.id, 'Keep it for one release.');
        answeredAt = index;
        assert.equal(answered.status, 'building');
        assert.equal(answered.decision, null);
        assert.equal(invocation.deadline?.isRunning, true, 'working again, so the clock runs again');
        assert.deepEqual(container.answers, [
          { id: REQUEST_ID, answered: true, answer: 'Keep it for one release.' },
        ]);
      }
      const id = /"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '';
      world.markDone(id);
      world.runner.commit();
    };

    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.error(), null, 'the iteration must not have failed');
    assert.equal(answeredAt, 0, 'answered inside the iteration that asked, not a later one');
    assert.equal(world.status(), 'finished');
    // Two stories, two iterations: the question cost the run nothing.
    assert.equal(world.runner.invocations.length, 2);
    assert.equal(decisions.isWaiting(world.session.id), false);
    assert.equal(builds.status(world.session.id).decision, null);
  });

  it('writes the question into the build log, with its options', async () => {
    const world = new World();
    const container = new AskingContainer();
    const { builds } = asking(world, container);

    world.runner.behaviour = async (invocation, index): Promise<void> => {
      if (index === 0) {
        container.ask(REQUEST_ID, 'Which database?', { options: ['Postgres', 'SQLite'], recommendation: 'Postgres.' });
        invocation.onToolCall?.({ name: ASK_OPERATOR_TOOL, input: {} });
        await until('the session is parked', () => world.status() === 'deciding');
        await builds.answerDecision(world.session.id, 'Postgres.');
      }
      world.markDone(/"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '');
      world.runner.commit();
    };

    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    const log = fs.readFileSync(path.join(world.repoDir, '.chief/prds/add-login/agent.log'), 'utf8');
    assert.match(log, /waiting for your decision: Which database\?/);
    assert.match(log, /Options: \(1\) Postgres \(2\) SQLite/);
    assert.match(log, /It would choose: Postgres\./);
  });

  it('drops the question with the iteration, whatever ends it', async () => {
    const world = new World();
    const container = new AskingContainer();
    const { decisions, builds } = asking(world, container);

    world.runner.behaviour = async (invocation, index): Promise<void> => {
      if (index > 0) return;
      container.ask(REQUEST_ID, 'Which database?');
      invocation.onToolCall?.({ name: ASK_OPERATOR_TOOL, input: {} });
      await until('the session is parked', () => world.status() === 'deciding');
      // The agent gives up on its own: the iteration ends with the question
      // still open, which is what a timeout or a crash looks like too.
    };
    // Nothing committed and no status change, so the loop retries twice and
    // then fails the session — none of which may leave a question standing.
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(decisions.isWaiting(world.session.id), false);
    assert.equal(decisions.open(world.session.id), null);
    assert.equal(world.status(), 'failed');
  });

  it('refuses an answer when nothing is waiting for one', async () => {
    const world = new World();
    const container = new AskingContainer();
    const { builds } = asking(world, container);
    await assert.rejects(
      () => builds.answerDecision(world.session.id, 'Keep it.'),
      (error: unknown) => error instanceof BuildError && error.code === 'decision_not_open',
    );
  });

  it('refuses an empty answer, and one too long to be a decision', async () => {
    const world = new World();
    const container = new AskingContainer();
    const { builds } = asking(world, container);
    await assert.rejects(
      () => builds.answerDecision(world.session.id, '   '),
      (error: unknown) => error instanceof BuildError && error.code === 'decision_answer_empty',
    );
    await assert.rejects(
      () => builds.answerDecision(world.session.id, 'x'.repeat(MAX_DECISION_ANSWER_CHARS + 1)),
      (error: unknown) => error instanceof BuildError && error.code === 'decision_answer_too_long',
    );
  });

  it('stops a build that is waiting on a question, and keeps what it committed', async () => {
    const world = new World();
    const container = new AskingContainer();
    const { decisions, builds } = asking(world, container);

    world.runner.behaviour = async (invocation, index): Promise<void> => {
      if (index > 0) return;
      container.ask(REQUEST_ID, 'Which database?');
      invocation.onToolCall?.({ name: ASK_OPERATOR_TOOL, input: {} });
      await until('the session is parked', () => world.status() === 'deciding');
      // "Stop build" signals the agent; the mock agent notices and returns.
      await until('the agent was signalled', () => world.runner.stops.length > 0);
    };

    await builds.start(world.session.id);
    await until('the session is parked', () => world.status() === 'deciding');
    await builds.stop(world.session.id);

    assert.equal(world.status(), 'ready');
    assert.equal(decisions.open(world.session.id), null, 'no question survives the run that asked it');
    assert.equal(decisions.isWaiting(world.session.id), false);
  });
});

describe('the build loop', () => {
  it('runs the stories in priority order and finishes', async () => {
    const world = new World();
    world.runner.behaviour = (invocation): void => {
      const id = /"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '';
      world.markDone(id);
      world.runner.commit();
    };

    const builds = serviceFor(world);
    const started = await builds.start(world.session.id);
    assert.equal(started.status, 'building');
    assert.equal(started.maxIterations, MIN_ITERATIONS);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    assert.deepEqual(
      world.runner.invocations.map((invocation) => /"id": "(US-\d+)"/.exec(invocation.prompt)?.[1]),
      ['US-002', 'US-001'],
    );
    assert.deepEqual(
      world.stories().map((s) => [s.storyId, s.status, s.commitSha]),
      [
        ['US-002', 'done', 'sha-1'],
        ['US-001', 'done', 'sha-2'],
      ],
    );
  });

  it('spends the session schedule the moment the build starts (US-017)', async () => {
    const world = new World();
    updateSession(world.db, world.session.id, { scheduledStartAt: '2026-08-29T02:00:00.000Z' });

    const builds = serviceFor(world);
    await builds.start(world.session.id);

    // One-shot: whether the scheduler fired it or someone pressed the button
    // early, nothing is left to restart the session from later on.
    assert.equal(getSession(world.db, world.session.id)?.scheduledStartAt, null);
    await builds.whenIdle(world.session.id);
    assert.equal(getSession(world.db, world.session.id)?.scheduledStartAt, null);
  });

  it('marks the story in progress in prd.md before the agent runs', async () => {
    const world = new World();
    const seen: string[] = [];
    world.runner.behaviour = (): void => {
      seen.push(fs.readFileSync(world.prdFile, 'utf8'));
      world.markDone('US-002');
      world.markDone('US-001');
      world.runner.commit();
    };

    // One service, not two: `whenIdle` only knows about runs its own instance
    // started, so a second one would resolve straight away and the assertions
    // below would race the loop.
    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);
    assert.match(seen[0] ?? '', /### US-002: First story\n\*\*Status:\*\* in-progress/);
    // Only the selected story is touched.
    assert.match(seen[0] ?? '', /### US-001: Second story\n\*\*Status:\*\* todo/);
  });

  it('records the commit SHA only when a new commit exists', async () => {
    const world = new World();
    world.runner.behaviour = (invocation, index): void => {
      const id = /"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '';
      world.markDone(id);
      // The first story is finished without committing anything.
      if (index > 0) world.runner.commit();
    };

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    const byId = new Map(world.stories().map((s) => [s.storyId, s.commitSha]));
    assert.equal(byId.get('US-002'), null);
    assert.equal(byId.get('US-001'), 'sha-2');
  });

  it('retries a fruitless iteration twice, then fails with the reason', async () => {
    const world = new World();
    world.runner.result = { exitCode: 1, output: 'claude: something went wrong', timedOut: false };

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.runner.invocations.length, MAX_RETRIES + 1);
    assert.equal(world.status(), 'failed');
    const error = world.error() ?? '';
    assert.match(error, /US-002/);
    assert.match(error, /no commit was made/);
    assert.match(error, /exited with code 1/);
    assert.match(error, /something went wrong/);
  });

  it('forgets the retries as soon as an iteration achieves something', async () => {
    const world = new World();
    world.runner.behaviour = (invocation, index): void => {
      // Stall twice on the first story, then finish both.
      if (index < 2) return;
      world.markDone(/"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '');
      world.runner.commit();
    };

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    assert.equal(world.runner.invocations.length, 4);
  });

  it('spends a retry on every iteration that runs out of time (US-019)', async () => {
    const world = new World();
    // The agent commits something every time and is then cut short: real work,
    // but never a finished story. Without the timeout counting as a failed
    // attempt this would run until the iteration cap instead of failing fast.
    world.runner.result = { exitCode: null, output: 'still thinking…', timedOut: true };
    world.runner.behaviour = (): void => world.runner.commit();

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.runner.invocations.length, MAX_RETRIES + 1);
    assert.equal(world.status(), 'failed');
    assert.equal(getSession(world.db, world.session.id)?.failureStage, 'agent');
    assert.match(world.error() ?? '', /still running after its time limit/);
    assert.match(world.error() ?? '', /settings page/);
  });

  it('kills a timed-out agent before the next attempt starts (US-019)', async () => {
    const world = new World();
    world.runner.result = { exitCode: null, output: 'still thinking…', timedOut: true };
    // How many agents had been reaped by the time each iteration started. A
    // timeout only closes chief-web's end of the exec: the agent it gave up on
    // is still in the container, still holding the clone, and an attempt that
    // started next to it would be editing the same working tree as the agent
    // it was meant to replace.
    const reapedBefore: number[] = [];
    world.runner.behaviour = (): void => {
      reapedBefore.push(world.runner.reaps.length);
    };

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    // One sweep before the run, then one for every abandoned iteration.
    assert.deepEqual(reapedBefore, [1, 2, 3]);
    assert.equal(world.runner.reaps.length, MAX_RETRIES + 2);
    assert.ok(world.runner.reaps.every((id) => id === world.session.id));
  });

  it('sweeps the container before the first iteration, and not after a clean one', async () => {
    const world = new World();
    world.runner.behaviour = (invocation): void => {
      const id = /"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '';
      world.markDone(id);
      world.runner.commit();
    };

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    // The sweep at the start is for an agent a restarted server left running;
    // an iteration that came back on its own is not reaped at all.
    assert.deepEqual(world.runner.reaps, [world.session.id]);
  });

  it('takes the agent timeout from the settings, not from the environment (US-019)', async () => {
    const world = new World();
    world.runner.result = { exitCode: 1, output: '', timedOut: false };

    // Nothing saved: the environment's default is what the iteration gets.
    // One service, not two: `whenIdle` only knows about runs its own instance
    // started, so a second one would resolve straight away and the assertions
    // below would race the loop.
    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);
    assert.equal(world.runner.invocations[0]?.timeoutMs, world.config.buildIterationTimeoutMs);
    assert.equal(world.config.buildIterationTimeoutMs, 1_800_000);

    setSettingNumber(world.db, 'agent_timeout_minutes', 7);
    updateSession(world.db, world.session.id, { status: 'ready' });
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(builds.status(world.session.id).agentTimeoutMs, 420_000);
    assert.equal(world.runner.invocations.at(-1)?.timeoutMs, 420_000);
  });

  it('takes the build model from the settings, and passes none when unset', async () => {
    const world = new World();
    world.runner.result = { exitCode: 1, output: '', timedOut: false };

    // Nothing saved: no `--model` reaches the CLI, which is how its own
    // default is selected.
    // One service, not two: `whenIdle` only knows about runs its own instance
    // started, so a second one would resolve straight away and the assertions
    // below would race the loop.
    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);
    assert.equal(world.runner.invocations[0]?.model, null);

    setSetting(world.db, 'build_model', 'haiku');
    updateSession(world.db, world.session.id, { status: 'ready' });
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(builds.status(world.session.id).buildModel, 'haiku');
    assert.equal(world.runner.invocations.at(-1)?.model, 'haiku');

    // A value the allowlist no longer knows must not be handed to the CLI:
    // the default always runs, an unrecognised name might not.
    setSetting(world.db, 'build_model', 'no-such-model');
    updateSession(world.db, world.session.id, { status: 'ready' });
    const after = serviceFor(world);
    await after.start(world.session.id);
    await after.whenIdle(world.session.id);
    assert.equal(world.runner.invocations.at(-1)?.model, null);
  });

  it('launches with the session effort, else the global default, else none (US-003)', async () => {
    const logFile = (world: World): string => path.join(world.repoDir, '.chief/prds/add-login/agent.log');
    const launch = async (sessionEffort: EffortLevel | null, defaultEffort: EffortLevel | null) => {
      const world = new World();
      world.runner.result = { exitCode: 1, output: '', timedOut: false };
      updateSession(world.db, world.session.id, { effort: sessionEffort });
      if (defaultEffort !== null) setSetting(world.db, 'default_effort', defaultEffort);
      setSetting(world.db, 'build_model', 'sonnet');
      const builds = serviceFor(world);
      await builds.start(world.session.id);
      await builds.whenIdle(world.session.id);
      const invocation = world.runner.invocations[0];
      return {
        argv: agentCommand('p', invocation?.model, invocation?.advisor, invocation?.effort),
        log: fs.readFileSync(logFile(world), 'utf8'),
      };
    };

    const own = await launch('high', null);
    assert.deepEqual(own.argv.slice(0, 5), ['claude', '--model', 'sonnet', '--effort', 'high']);
    assert.match(own.log, /^Thinking effort: high \(session\)$/m);

    const inherited = await launch(null, 'medium');
    assert.deepEqual(inherited.argv.slice(0, 5), ['claude', '--model', 'sonnet', '--effort', 'medium']);
    assert.match(inherited.log, /^Thinking effort: medium \(default\)$/m);

    // Neither: exactly today's argv, and no line in the log.
    const none = await launch(null, null);
    assert.deepEqual(none.argv, agentCommand('p', 'sonnet', null));
    assert.equal(none.argv.includes('--effort'), false);
    assert.equal(none.log.includes('Thinking effort'), false);

    // The session's own choice beats a different global default.
    const override = await launch('max', 'low');
    assert.deepEqual(override.argv.slice(0, 5), ['claude', '--model', 'sonnet', '--effort', 'max']);
    assert.match(override.log, /^Thinking effort: max \(session\)$/m);
    assert.equal(override.log.includes('low'), false);
  });

  it('re-reads the session effort before every iteration (US-003)', async () => {
    const world = new World();
    world.runner.result = { exitCode: 1, output: '', timedOut: false };
    updateSession(world.db, world.session.id, { effort: 'low' });
    // Changed while the first iteration runs, as the session page would.
    world.runner.behaviour = (_invocation, index) => {
      if (index === 0) updateSession(world.db, world.session.id, { effort: 'xhigh' });
    };

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.ok(world.runner.invocations.length >= 2);
    const [first, second] = world.runner.invocations;
    assert.equal(first?.effort, 'low');
    assert.equal(second?.effort, 'xhigh');
    const argv = agentCommand(second?.prompt ?? '', second?.model, second?.advisor, second?.effort);
    assert.deepEqual(argv.slice(argv.indexOf('--effort'), argv.indexOf('--effort') + 2), ['--effort', 'xhigh']);
  });

  it('drops an advisor the CLI would refuse, and runs the iteration anyway (US-007)', async () => {
    const world = new World();
    world.runner.result = { exitCode: 1, output: '', timedOut: false };

    // A row the settings page would no longer accept: Haiku may not advise
    // anything, and `--advisor haiku` is refused at launch rather than
    // downgraded, so passing it on would cost the story the whole iteration.
    setSetting(world.db, 'build_model', 'sonnet');
    setSetting(world.db, 'advisor_model', 'haiku');
    // One service, not two: `whenIdle` only knows about runs its own instance
    // started, so a second one would resolve straight away and the assertions
    // below would race the loop.
    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    const refused = world.runner.invocations.at(-1);
    // The iteration happened, which is the whole point: the advisor is what
    // was dropped, not the work.
    assert.ok(world.runner.invocations.length >= 1);
    assert.equal(refused?.advisor ?? null, null);
    assert.equal(refused?.model, 'sonnet');
    // And the argv that would be built from it carries no flag at all.
    assert.equal(
      agentCommand(refused?.prompt ?? '', refused?.model, refused?.advisor).includes('--advisor'),
      false,
    );

    // The operator is told, once, inside the iteration that ran without it.
    const log = fs.readFileSync(path.join(world.repoDir, '.chief/prds/add-login/agent.log'), 'utf8');
    assert.match(log, /without an advisor/);
    assert.match(log, /haiku/);

    // Nothing was repaired behind the operator's back: the row they saved is
    // still the row they saved.
    assert.equal(getSetting(world.db, 'advisor_model'), 'haiku');

    // And the case the CLI only *warns* about is not dropped: an advisor less
    // capable than the build model runs the iteration to completion, so the
    // flag goes on the argv and no line is written about it.
    setSetting(world.db, 'build_model', 'fable');
    setSetting(world.db, 'advisor_model', 'sonnet');
    updateSession(world.db, world.session.id, { status: 'ready' });
    const after = serviceFor(world);
    await after.start(world.session.id);
    await after.whenIdle(world.session.id);

    assert.equal(world.runner.invocations.at(-1)?.advisor, 'sonnet');
    const second = fs.readFileSync(path.join(world.repoDir, '.chief/prds/add-login/agent.log'), 'utf8');
    assert.equal(second.includes('will not let sonnet advise'), false);
  });

  it('passes a valid advisor through even when it is no stronger than the build model (US-007)', async () => {
    const world = new World();
    world.runner.result = { exitCode: 1, output: '', timedOut: false };

    // Claude Code accepts this pair and warns that the advisor adds nothing.
    // That warning is the CLI's to give: an iteration that runs with a
    // pointless advisor is a working iteration, so nothing is stripped here.
    setSetting(world.db, 'build_model', 'sonnet');
    setSetting(world.db, 'advisor_model', 'sonnet');
    // One service, not two: `whenIdle` only knows about runs its own instance
    // started, so a second one would resolve straight away and the assertions
    // below would race the loop.
    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    const invocation = world.runner.invocations.at(-1);
    assert.equal(invocation?.advisor, 'sonnet');
    assert.deepEqual(
      agentCommand(invocation?.prompt ?? '', invocation?.model, invocation?.advisor).slice(0, 5),
      ['claude', '--model', 'sonnet', '--advisor', 'sonnet'],
    );

    const log = fs.readFileSync(path.join(world.repoDir, '.chief/prds/add-login/agent.log'), 'utf8');
    assert.equal(log.includes('without an advisor'), false);

    // Nor is a build model chief-web cannot rule on grounds to strip one: the
    // CLI knows which model it picked and warns if the advisor is beneath it,
    // and a warning is not a dead iteration.
    setSetting(world.db, 'build_model', 'no-such-model');
    updateSession(world.db, world.session.id, { status: 'ready' });
    const unknown = serviceFor(world);
    await unknown.start(world.session.id);
    await unknown.whenIdle(world.session.id);

    assert.equal(world.runner.invocations.at(-1)?.model, null);
    assert.equal(world.runner.invocations.at(-1)?.advisor, 'sonnet');
  });

  it('records the stage a failure happened at, and clears it on the retry (US-019)', async () => {
    const world = new World();
    fs.writeFileSync(world.prdFile, '# PRD: Demo\n\n### Not a story at all\n');

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    const failed = getSession(world.db, world.session.id);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.failureStage, 'prd');
    assert.match(failed?.lastError ?? '', /can no longer be read/);
    assert.equal(builds.status(world.session.id).failureStage, 'prd');

    // A readable PRD again, and the retry starts the loop from the first story
    // that is not done — with the stage of the previous failure gone.
    fs.writeFileSync(world.prdFile, PRD);
    world.runner.behaviour = (invocation): void => {
      world.markDone(/"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '');
      world.runner.commit();
    };
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    const finished = getSession(world.db, world.session.id);
    assert.equal(finished?.failureStage, null);
    assert.equal(finished?.status, 'finished');
  });

  it('retries a lost container on a fresh one over the same workspace (US-019)', async () => {
    const world = new World();
    // The first story was built before the container died; reconciliation
    // (US-009) is what left the session in this state.
    world.markDone('US-002');
    world.sync();
    updateSession(world.db, world.session.id, { status: 'building', containerId: 'container-old' });
    failSession(world.db, world.session.id, 'container_lost', 'The session container was lost.');

    const failed = getSession(world.db, world.session.id) ?? (undefined as never);
    assert.equal(planRetry(failed, world.stories()).action, 'build');

    world.runner.behaviour = (invocation): void => {
      world.markDone(/"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '');
      world.runner.commit();
    };
    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    // A container was started again — the workspace, and the clone in it, is
    // the same one the lost container had.
    assert.ok(world.containerStarts.length > 0);
    assert.ok(fs.existsSync(path.join(world.repoDir, '.git')));
    // Only the outstanding story was run: the one that was done stays done.
    assert.equal(world.runner.invocations.length, 1);
    assert.match(world.runner.invocations[0]?.prompt ?? '', /"id": "US-001"/);
    assert.equal(world.status(), 'finished');
    assert.equal(getSession(world.db, world.session.id)?.failureStage, null);
  });

  it('aborts a loop that keeps working but never finishes anything', async () => {
    const world = new World();
    // A commit every time: never stalled, so only the cap can stop it.
    world.runner.behaviour = (): void => world.runner.commit();

    const builds = serviceFor(world);
    const started = await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.runner.invocations.length, started.maxIterations);
    assert.equal(world.status(), 'failed');
    assert.match(world.error() ?? '', /after 10 iterations/);
    assert.match(world.error() ?? '', /not converging/);
  });

  it('scales the cap with the number of stories', () => {
    const many = ['# PRD: Many\n'];
    for (let index = 1; index <= 20; index += 1) {
      many.push(
        `### US-${String(index).padStart(3, '0')}: Story ${String(index)}\n` +
          `**Status:** todo\n**Priority:** ${String(index)}\n\n**Acceptance Criteria:**\n- [ ] Works\n`,
      );
    }
    const world = new World(many.join('\n'));
    assert.equal(world.stories().length, 20);
    assert.equal(serviceFor(world).status(world.session.id).maxIterations, 30);
  });

  it('stops the running agent and returns the session to ready', async () => {
    const world = new World();
    let release = (): void => {};
    const running = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = (): void => {};
    const inIteration = new Promise<void>((resolve) => {
      started = resolve;
    });
    world.runner.behaviour = async (): Promise<void> => {
      // The first story is "committed" before the agent is signalled, so the
      // test can assert that the work already done survives the stop.
      world.markDone('US-002');
      world.runner.commit();
      started();
      await running;
    };

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await inIteration;
    // A real SIGTERM ends the process; the mock's is releasing the promise.
    world.runner.stop = (sessionId: string): Promise<void> => {
      world.runner.stops.push(sessionId);
      release();
      return Promise.resolve();
    };

    const stopped = await builds.stop(world.session.id);
    assert.equal(stopped.status, 'ready');
    assert.equal(stopped.running, false);
    assert.deepEqual(world.runner.stops, [world.session.id]);
    assert.equal(world.status(), 'ready');
    assert.equal(world.runner.invocations.length, 1);
    // Progress already made is kept, commit SHA and all.
    const finished = world.stories().find((s) => s.storyId === 'US-002');
    assert.equal(finished?.status, 'done');
    assert.equal(finished?.commitSha, 'sha-1');
  });

  it('hands off to the completion step once every story is done', async () => {
    const world = new World();
    const handed: string[][] = [];
    world.runner.behaviour = (invocation): void => {
      world.markDone(/"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '');
      world.runner.commit();
    };

    const builds = serviceFor(world, {
      push: (): Promise<void> => Promise.resolve(),
      complete: (_session, stories): Promise<void> => {
        handed.push(stories.map((s) => s.storyId));
        return Promise.resolve();
      },
    });
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.deepEqual(handed, [['US-002', 'US-001']]);
    // The default hand-off is what marks a session finished; a custom one owns
    // the transition itself, so the session is still building here.
    assert.equal(world.status(), 'building');
  });

  it('pushes after every completed story, and once more on completion', async () => {
    const world = new World();
    const events: string[] = [];
    world.runner.behaviour = (invocation): void => {
      world.markDone(/"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '');
      world.runner.commit();
    };

    const builds = serviceFor(world, {
      push: (): Promise<void> => {
        events.push('push');
        return Promise.resolve();
      },
      complete: (): Promise<void> => {
        events.push('complete');
        return Promise.resolve();
      },
    });
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    // Two stories, so two pushes — the remote is never more than one story
    // behind — and then the hand-off that pushes again and opens the PR.
    assert.deepEqual(events, ['push', 'push', 'complete']);
  });

  it('does not push an iteration that finished nothing', async () => {
    const world = new World();
    const events: string[] = [];
    // The agent commits but never marks the story done: a story is only pushed
    // when prd.md says it is finished.
    world.runner.behaviour = (): void => world.runner.commit();

    const builds = serviceFor(world, {
      push: (): Promise<void> => {
        events.push('push');
        return Promise.resolve();
      },
      complete: (): Promise<void> => Promise.resolve(),
    });
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.deepEqual(events, []);
  });

  it('fails when the agent leaves prd.md unparseable', async () => {
    const world = new World();
    world.runner.behaviour = (): void => {
      fs.writeFileSync(world.prdFile, '### US-002: First story\n**Status:** nonsense\n- [ ] x\n');
    };

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'failed');
    assert.match(world.error() ?? '', /can no longer be read/);
    assert.match(world.error() ?? '', /unknown status "nonsense"/);
  });

  it('refuses to start a session that is not ready', async () => {
    const world = new World();
    updateSession(world.db, world.session.id, { status: 'pending' });
    await assert.rejects(
      () => serviceFor(world).start(world.session.id),
      (error: unknown) =>
        error instanceof BuildError && error.status === 409 && error.code === 'session_not_ready',
    );
  });

  it('refuses to start a session whose stories are all done', async () => {
    const world = new World();
    world.markDone('US-001');
    world.markDone('US-002');
    world.sync();
    await assert.rejects(
      () => serviceFor(world).start(world.session.id),
      (error: unknown) => error instanceof BuildError && error.code === 'session_already_complete',
    );
  });

  it('refuses to stop a session that is not building', async () => {
    const world = new World();
    await assert.rejects(
      () => serviceFor(world).stop(world.session.id),
      (error: unknown) => error instanceof BuildError && error.code === 'session_not_building',
    );
  });

  it('returns a session left building by a restart to ready', async () => {
    const world = new World();
    updateSession(world.db, world.session.id, { status: 'building' });
    const view = await serviceFor(world).stop(world.session.id);
    assert.equal(view.status, 'ready');
  });

  it('starts a failed session again, resuming from the PRD', async () => {
    const world = new World();
    world.markDone('US-002');
    world.sync();
    updateSession(world.db, world.session.id, { status: 'failed', lastError: 'the agent stalled' });
    world.runner.behaviour = (invocation): void => {
      const id = /"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '';
      world.markDone(id);
      world.runner.commit();
    };

    const service = serviceFor(world);
    await service.start(world.session.id);
    await service.whenIdle(world.session.id);

    // Only the outstanding story is run, and the recorded failure is cleared.
    assert.deepEqual(
      world.runner.invocations.map((invocation) => /"id": "(US-\d+)"/.exec(invocation.prompt)?.[1]),
      ['US-001'],
    );
    assert.equal(world.status(), 'finished');
    assert.equal(world.error(), null);
  });

  it('holds the build instead of stalling when Claude refuses for the usage limit (US-004)', async () => {
    const world = new World();
    world.runner.result = {
      exitCode: 1,
      output: 'Claude AI usage limit reached|1756700000',
      timedOut: false,
    };

    const builds = serviceFor(world);
    const before = Date.now();
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    // One refusal, and the loop walks away rather than trying twice more.
    assert.equal(world.runner.invocations.length, 1);

    const session = getSession(world.db, world.session.id);
    assert.equal(session?.status, 'waiting');
    assert.equal(session?.failureStage, null);
    const until = Date.parse(session?.waitingUntil ?? '');
    assert.ok(until >= before + USAGE_LIMIT_HOLD_MS);
    assert.ok(until <= Date.now() + USAGE_LIMIT_HOLD_MS);
    // The hold is global, not a timer this run keeps to itself.
    assert.equal(new UsageLimitHold(world.db).until(world.accountId), session?.waitingUntil);

    // The story is left exactly where the loop put it before the agent ran:
    // nothing is rolled back to todo, because nothing was attempted.
    assert.match(
      fs.readFileSync(world.prdFile, 'utf8'),
      /### US-002: First story\n\*\*Status:\*\* in-progress/,
    );
    assert.equal(world.stories().find((s) => s.storyId === 'US-002')?.status, 'in-progress');

    // The sweep before the run, then the exec the loop is walking away from.
    assert.deepEqual(world.runner.reaps, [world.session.id, world.session.id]);

    const log = fs.readFileSync(path.join(world.repoDir, '.chief/prds/add-login/agent.log'), 'utf8');
    assert.match(log, /usage limit was reached/i);
    assert.ok(log.includes(session?.waitingUntil ?? 'no expiry'));
    // Inside the iteration's markers, so the pause is part of its history.
    assert.match(log, /=== chief-web iteration 1 ended \| exit 1 \| \S+ ===/);
  });

  it('keeps the attempts a story already spent when the limit hits (US-004)', async () => {
    const world = new World();
    const builds = serviceFor(world);
    // What the story's retry counter stood at as each iteration started.
    const attempts: number[] = [];
    world.runner.behaviour = (): void => {
      attempts.push(builds.status(world.session.id).attempts);
      // Genuine stalls until the retries are used up, then the refusal.
      world.runner.result =
        world.runner.invocations.length > MAX_RETRIES
          ? { exitCode: 1, output: 'Claude AI usage limit reached', timedOut: false }
          : { exitCode: 1, output: 'claude: something went wrong', timedOut: false };
    };

    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.runner.invocations.length, MAX_RETRIES + 1);
    // The stalls counted, one each; the refused iteration started with them
    // still on the story rather than with a counter the pause had reset.
    assert.deepEqual(attempts, [0, 1, 2]);
    // Had the refusal counted as a third attempt the session would be `failed`
    // here — every retry is spent. It is held instead.
    assert.equal(world.status(), 'waiting');
    assert.notEqual(getSession(world.db, world.session.id)?.waitingUntil, null);
    assert.match(world.error() ?? '', /usage limit was reached/i);
  });

  it('carries a refused build on on another account instead of holding it', async () => {
    const world = new World();
    const other = createClaudeAccount(world.db, { authMethod: 'claude.ai' }).id;
    const builds = routedServiceFor(world);
    // What the story's retry counter and the build's status were as each agent started.
    const seen: [number, string][] = [];
    world.runner.behaviour = (invocation): AgentResult => {
      seen.push([builds.status(world.session.id).attempts, world.status()]);
      if (!invocation.containerId.endsWith(other)) return REFUSED;
      world.markDone('US-002');
      world.markDone('US-001');
      world.runner.commit();
      return { exitCode: 0, output: '', timedOut: false };
    };

    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    const session = getSession(world.db, world.session.id);
    assert.equal(session?.waitingUntil, null);
    assert.equal(session?.lastError, null);
    // Refused on the first account, then the same story again on the other —
    // straight away, still building, and with no attempt and no iteration spent.
    const [refused, retried] = world.runner.invocations;
    assert.equal(refused?.containerId.endsWith(world.accountId), true);
    assert.equal(retried?.containerId.endsWith(other), true);
    assert.deepEqual(seen, [
      [0, 'building'],
      [0, 'building'],
    ]);
    assert.equal(retried?.iteration, 1);
    // The refused account is held for the hour; the other is not.
    const hold = new UsageLimitHold(world.db);
    assert.equal(hold.active(world.accountId), true);
    assert.equal(hold.active(other), false);
    const log = fs.readFileSync(path.join(world.repoDir, '.chief/prds/add-login/agent.log'), 'utf8');
    assert.match(log, /carries on with the same story on another account/);
  });

  it('parks a build whose container stays on the refused account rather than trying it again and again', async () => {
    // A second account could take the work, but the container never moves to it.
    const world = new World();
    createClaudeAccount(world.db, { authMethod: 'claude.ai' });
    world.runner.result = REFUSED;
    const builds = serviceFor(world);

    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    // One move, which did not take, and then the hold.
    assert.equal(world.runner.invocations.length, 2);
    assert.equal(world.status(), 'waiting');
    assert.match(world.error() ?? '', /usage limit was reached/i);
  });

  it('stops a held session back to ready with its commits intact (US-009)', async () => {
    const world = new World();
    world.runner.behaviour = (): void => {
      // The first story is finished and committed; the second meets the wall.
      if (world.runner.invocations.length > 1) {
        world.runner.result = {
          exitCode: 1,
          output: 'Claude AI usage limit reached',
          timedOut: false,
        };
        return;
      }
      world.markDone('US-002');
      world.runner.commit();
    };

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);
    assert.equal(world.status(), 'waiting');

    const stopped = await builds.stop(world.session.id);

    // Exactly what stopping a building session does: ready, and nothing that
    // was committed is rolled back.
    assert.equal(stopped.status, 'ready');
    const session = getSession(world.db, world.session.id);
    assert.equal(session?.status, 'ready');
    assert.equal(session?.waitingUntil, null);
    // The park's sentence was about a wait this session is no longer doing.
    assert.equal(session?.lastError, null);
    const byId = new Map(world.stories().map((story) => [story.storyId, story]));
    assert.equal(byId.get('US-002')?.status, 'done');
    assert.equal(byId.get('US-002')?.commitSha, 'sha-1');
    // The hold itself stands: it is the account's, not this session's.
    assert.equal(new UsageLimitHold(world.db).active(world.accountId), true);
  });

  it('leaves a plain stall exactly as it was: no hold, no waiting (US-004)', async () => {
    const world = new World();
    // A rate-limit line an agent merely read is not a refusal, and a run that
    // achieves nothing must fail the way it always did.
    world.runner.result = {
      exitCode: 1,
      output: 'x-ratelimit-remaining: 4999\nnothing to do',
      timedOut: false,
    };

    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.runner.invocations.length, MAX_RETRIES + 1);
    assert.equal(world.status(), 'failed');
    assert.equal(getSession(world.db, world.session.id)?.failureStage, 'agent');
    assert.equal(getSession(world.db, world.session.id)?.waitingUntil, null);
    assert.equal(new UsageLimitHold(world.db).active(world.accountId), false);
    assert.match(world.error() ?? '', /no commit was made/);
  });

  it('resumes the held session on the same story when the hour is up (US-006)', async () => {
    const world = new World();
    const builds = serviceFor(world);
    // What the run's counters stood at as each iteration started.
    const iterations: number[] = [];
    const attempts: number[] = [];
    world.runner.behaviour = (): void => {
      const view = builds.status(world.session.id);
      iterations.push(view.iteration);
      attempts.push(view.attempts);
      const nth = world.runner.invocations.length;
      if (nth === 1) {
        // A genuine stall first, so the story has a retry behind it when the
        // wall arrives: what survives the pause has to be visible.
        world.runner.result = { exitCode: 1, output: 'claude: nothing to do', timedOut: false };
      } else if (nth === 2) {
        world.runner.result = {
          exitCode: 1,
          output: 'Claude AI usage limit reached|1756700000',
          timedOut: false,
        };
      } else {
        world.markDone('US-002');
        world.markDone('US-001');
        world.runner.commit();
        world.runner.result = { exitCode: 0, output: '', timedOut: false };
      }
    };

    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);
    assert.equal(world.status(), 'waiting');
    const container = world.runner.invocations[1]?.containerId;

    // The hour is not up: the tick finds it and leaves it exactly where it is.
    assert.equal(await builds.resumeHeld(), 0);
    assert.equal(world.status(), 'waiting');
    assert.equal(world.runner.invocations.length, 2);

    // …and now it is.
    new UsageLimitHold(world.db).clear(world.accountId);
    updateSession(world.db, world.session.id, { waitingUntil: '2026-08-29T09:00:00.000Z' });
    assert.equal(await builds.resumeHeld(), 1);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    assert.equal(getSession(world.db, world.session.id)?.waitingUntil, null);
    // The loop continued: the same story, the iteration the pause gave back,
    // and the retry the stall had already spent still on the counter.
    assert.deepEqual(
      world.runner.invocations.map((invocation) => /"id": "(US-\d+)"/.exec(invocation.prompt)?.[1]),
      ['US-002', 'US-002', 'US-002'],
    );
    assert.deepEqual(iterations, [1, 2, 2]);
    assert.deepEqual(attempts, [0, 1, 1]);
    // The same container it was parked in: a resume continues a run, it does
    // not build a new environment for it.
    assert.equal(world.runner.invocations[2]?.containerId, container);
  });

  it('leaves a hold that has not expired alone, and resumes one that has (US-006)', async () => {
    const world = new World();
    const builds = serviceFor(world);
    // A session parked by an earlier run of the server: `waiting`, with an
    // expiry, and no loop anywhere. Pinned to its account, whose own hold has
    // lifted: an automatic session would go as soon as any account is free.
    setSetting(world.db, 'default_claude_account_id', world.accountId);
    updateSession(world.db, world.session.id, {
      status: 'waiting',
      waitingUntil: '2099-01-01T00:00:00.000Z',
    });

    assert.equal(await builds.resumeHeld(), 0);
    assert.equal(world.status(), 'waiting');
    assert.equal(world.containerStarts.length, 0);

    updateSession(world.db, world.session.id, { waitingUntil: '2026-08-29T09:00:00.000Z' });
    world.runner.behaviour = (): void => {
      world.markDone('US-002');
      world.markDone('US-001');
      world.runner.commit();
    };
    assert.equal(await builds.resumeHeld(), 1);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    // Its container was started, not created from nothing and not re-cloned:
    // the orchestrator hands back the running one under the same name.
    assert.deepEqual(world.containerStarts, [world.session.id, world.session.id]);
  });

  it('restarts a build a server restart left with no loop behind it', async () => {
    const world = new World();
    const builds = serviceFor(world);
    // What the previous process left: `building`, container still up, and no
    // loop in this one.
    updateSession(world.db, world.session.id, { status: 'building' });
    world.runner.behaviour = (): void => {
      world.markDone('US-002');
      world.markDone('US-001');
      world.runner.commit();
    };

    assert.equal(await builds.resumeOrphaned(), 1);
    // A second sweep while the loop is running leaves it alone.
    assert.equal(await builds.resumeOrphaned(), 0);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    assert.deepEqual(world.containerStarts, [world.session.id, world.session.id]);
  });

  it('parks an orphaned build instead of restarting it while the hold is on', async () => {
    const world = new World();
    const builds = serviceFor(world);
    updateSession(world.db, world.session.id, { status: 'building' });
    const until = new UsageLimitHold(world.db).arm(world.accountId);

    assert.equal(await builds.resumeOrphaned(), 0);
    assert.equal(world.status(), 'waiting');
    assert.equal(getSession(world.db, world.session.id)?.waitingUntil, until);
    assert.equal(world.containerStarts.length, 0);
  });

  it('writes each iteration to the log file in the workspace', async () => {
    const world = new World();
    world.runner.behaviour = (invocation): void => {
      const id = /"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '';
      invocation.onOutput?.(`working on ${id}\n`);
      world.markDone(id);
      world.runner.commit();
    };

    const service = serviceFor(world);
    await service.start(world.session.id);
    await service.whenIdle(world.session.id);

    const log = fs.readFileSync(
      path.join(world.repoDir, '.chief/prds/add-login/agent.log'),
      'utf8',
    );
    assert.match(log, /=== chief-web iteration 1 \| US-002 \| \S+ ===/);
    assert.ok(log.includes('working on US-002\n'));
    assert.match(log, /=== chief-web iteration 1 ended \| exit 0 \| \S+ ===/);
    assert.match(log, /=== chief-web iteration 2 \| US-001 \| \S+ ===/);
    assert.ok(log.includes('working on US-001\n'));
  });

  it('answers 404 for a session that does not exist', () => {
    const world = new World();
    assert.throws(
      () => serviceFor(world).status('nope'),
      (error: unknown) => error instanceof BuildError && error.status === 404,
    );
  });
});

/** A promise a test resolves when it wants the agent to return. */
interface Gate {
  readonly promise: Promise<void>;
  release(): void;
}

function gate(): Gate {
  let release = (): void => {};
  const promise = new Promise<void>((resolve) => {
    release = (): void => {
      resolve();
    };
  });
  return { promise, release: () => {release();} };
}

/** Waits for something another task has to do first; fails rather than hangs. */
async function until(what: string, condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting until ${what}`);
}

describe('concurrency and the build queue', () => {
  /**
   * Several sessions building at the same time, and a queue for the rest
   * (US-018).
   *
   * The cap is read from the settings row on every decision rather than
   * captured at construction, so raising it on the settings page while a build
   * runs is honoured by the next slot that frees.
   */
  class Fleet {
    readonly world: World;
    readonly builds: ReturnType<typeof serviceFor>;
    /** The sessions an iteration has been entered for, in order. */
    readonly entered: string[] = [];
    /** Which container each session's agent was run in. */
    readonly containers = new Map<string, string>();
    private readonly gates = new Map<string, Gate>();

    /**
     * `hold` is the usage-limit hold the service reads; with `routed` the
     * containers follow it from account to account ({@link routedContainers}).
     */
    constructor(
      cap: number,
      names: readonly string[],
      options: { readonly hold?: (db: Database) => UsageLimitHold; readonly routed?: boolean } = {},
    ) {
      this.world = new World();
      for (const name of names) this.world.addSession(name);
      setSettingNumber(this.world.db, 'max_concurrent_sessions', cap);

      this.world.runner.behaviour = async (invocation): Promise<void> => {
        this.entered.push(invocation.sessionId);
        this.containers.set(invocation.sessionId, invocation.containerId);
        await this.gate(invocation.sessionId).promise;
        // Whatever it was asked to do, the agent finished the whole PRD.
        const session = this.session(invocation.sessionId);
        this.world.markDone('US-002', session);
        this.world.markDone('US-001', session);
        this.world.runner.commit();
      };
      const hold = options.hold?.(this.world.db) ?? new UsageLimitHold(this.world.db);
      this.builds = createBuildService(
        this.world.config,
        this.world.db,
        options.routed === true ? routedContainers(this.world, hold) : this.world.containers,
        this.world.runner,
        undefined,
        createBuildLogStore(this.world.config, this.world.db),
        hold,
      );
    }

    session(id: string): Session {
      const found = listSessions(this.world.db).find((candidate) => candidate.id === id);
      if (found === undefined) throw new Error(`no session ${id}`);
      return found;
    }

    named(name: string): Session {
      const found = listSessions(this.world.db).find((candidate) => candidate.name === name);
      if (found === undefined) throw new Error(`no session named ${name}`);
      return found;
    }

    /** The gate the agent of this session waits on; created on first use. */
    gate(sessionId: string): Gate {
      const existing = this.gates.get(sessionId);
      if (existing !== undefined) return existing;
      const created = gate();
      this.gates.set(sessionId, created);
      return created;
    }

    /** Lets a session's agent return, and waits for its loop to unwind. */
    async finish(session: Session): Promise<void> {
      this.gate(session.id).release();
      await this.builds.whenIdle(session.id);
    }

    building(): string[] {
      return listSessions(this.world.db, { status: 'building' }).map((s) => s.name);
    }

    /** The unified queue as session names, in FIFO order. */
    queue(): string[] {
      return listBuildQueue(this.world.db).map(
        (entry) => getSession(this.world.db, entry.refId)?.name ?? entry.refId,
      );
    }

    /** When a session joined the queue, or null when it is not in it. */
    queuedAt(sessionId: string): string | null {
      return getQueuedBuild(this.world.db, 'session', sessionId)?.queuedAt ?? null;
    }
  }

  it('builds several sessions at once, each in its own container', async () => {
    const fleet = new Fleet(2, ['add-billing']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');

    const first = await fleet.builds.start(login.id);
    const second = await fleet.builds.start(billing.id);

    assert.equal(first.status, 'building');
    assert.equal(second.status, 'building');
    assert.equal(second.activeBuilds, 2);
    assert.equal(second.maxConcurrentBuilds, 2);
    assert.deepEqual(fleet.building().sort(), ['add-billing', 'add-login']);

    // Both agents are inside an iteration at the same moment, in containers of
    // their own — the whole point of the story.
    await until('both agents are running', () => fleet.entered.length === 2);
    assert.equal(fleet.containers.get(login.id), 'container-add-login');
    assert.equal(fleet.containers.get(billing.id), 'container-add-billing');
    assert.equal(countSessionsByStatus(fleet.world.db, 'building'), 2);

    await fleet.finish(login);
    await fleet.finish(billing);
    assert.equal(fleet.world.status(login), 'finished');
    assert.equal(fleet.world.status(billing), 'finished');
  });

  it('queues a start beyond the cap instead of refusing it', async () => {
    const fleet = new Fleet(1, ['add-billing']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');

    await fleet.builds.start(login.id);
    const queued = await fleet.builds.start(billing.id);

    // The cap comes from the settings row, not from the environment default.
    assert.equal(fleet.world.config.maxConcurrentSessions, 3);
    assert.equal(queued.maxConcurrentBuilds, 1);
    // Queued is a sub-state of ready, persisted as a timestamp.
    assert.equal(queued.status, 'ready');
    assert.equal(queued.queued, true);
    assert.equal(queued.queuePosition, 1);
    assert.notEqual(fleet.queuedAt(billing.id), null);
    // Nothing at all was spawned for it.
    assert.deepEqual(
      fleet.world.containerStarts.filter((id) => id === billing.id),
      [],
    );
    assert.equal(fleet.entered.includes(billing.id), false);

    await fleet.finish(login);
    await fleet.finish(billing);
  });

  it('counts a session whose code review is running against the cap (US-002)', async () => {
    const fleet = new Fleet(1, ['add-billing']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');

    // What the delivery does while it reviews the draft pull request: the
    // session leaves `building`, but its review is an agent in its container
    // and the slot that agent is in is not free.
    updateSession(fleet.world.db, login.id, { status: 'reviewing' });
    assert.equal(fleet.builds.freeSlots(), 0);

    const queued = await fleet.builds.start(billing.id);
    assert.equal(queued.queued, true);
    assert.equal(queued.activeBuilds, 1);
    assert.deepEqual(fleet.world.containerStarts, []);
  });

  it('does not count a session waiting on its feedback run a second time (US-005)', () => {
    const fleet = new Fleet(1, ['add-billing']);
    const login = fleet.named('add-login');

    // A `fixing` session is waiting on a feedback run, and that run holds a
    // slot of its own through the `pr_runs` table. Counting the session too
    // would spend two slots on one agent.
    updateSession(fleet.world.db, login.id, { status: 'fixing' });
    assert.equal(fleet.builds.freeSlots(), 1);
  });

  it('counts a running conflict fix against the cap, as it does a feedback run', async () => {
    const fleet = new Fleet(1, []);
    const login = fleet.named('add-login');

    // A merge-conflict fix (US-005) is one more agent in one more container on
    // this host, and its row says `running` for as long as it holds the slot.
    createPrConflictFix(fleet.world.db, {
      repositoryId: fleet.world.repositoryId,
      prNumber: 61,
      prUrl: 'https://github.com/acme/demo/pull/61',
      prTitle: 'Booking totals in minor units',
      headBranch: 'chief/booking-minor-units',
      baseBranch: 'main',
      headSha: 'head1111',
      baseSha: 'base1111',
    });

    const queued = await fleet.builds.start(login.id);

    // The one slot is taken, so the session waits its turn rather than
    // oversubscribing the host alongside the fix.
    assert.equal(queued.queued, true);
    assert.equal(queued.status, 'ready');
    assert.deepEqual(fleet.world.containerStarts, []);
    assert.deepEqual(fleet.entered, []);
  });

  it('reports every slot the cap counts, with a label for each (US-006)', () => {
    const fleet = new Fleet(6, ['add-billing', 'add-search']);
    const db = fleet.world.db;
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');
    const search = fleet.named('add-search');

    // One of every kind of occupant: the three session statuses that hold a
    // slot, a feedback run, a review, a conflict fix and a start in flight.
    updateSession(db, login.id, { status: 'building' });
    updateSession(db, billing.id, { status: 'waiting' });
    updateSession(db, search.id, { status: 'reviewing' });
    const pr = (prNumber: number) => ({
      repositoryId: fleet.world.repositoryId,
      prNumber,
      prUrl: `https://github.com/acme/demo/pull/${String(prNumber)}`,
      prTitle: 'Booking totals in minor units',
      headBranch: 'chief/booking-minor-units',
      baseBranch: 'main',
    });
    const run = createPrRun(db, pr(12));
    updatePrRun(db, run.id, { status: 'running' });
    const review = createPrReview(db, pr(9));
    updatePrReview(db, review.id, { status: 'running' });
    createPrConflictFix(db, { ...pr(7), headSha: 'head1111', baseSha: 'base1111' });
    const release = fleet.builds.claimStart(
      'pr-review',
      prRefId(fleet.world.repositoryId, 21),
    );

    const pool = fleet.builds.pool();

    // The whole point of the story: the meter's number is the cap's number.
    assert.equal(pool.active, 7);
    assert.equal(pool.max, 6);
    assert.equal(pool.free, -1);
    assert.equal(pool.active, pool.max - fleet.builds.freeSlots());
    assert.equal(pool.slots.length, pool.active);

    const labels = new Map(pool.slots.map((slot) => [slot.refId, slot]));
    assert.equal(labels.get(login.id)?.label, 'add-login');
    assert.equal(labels.get(login.id)?.kind, 'session');
    assert.equal(labels.get(billing.id)?.label, 'add-billing');
    assert.equal(labels.get(search.id)?.label, 'add-search');
    const feedback = labels.get(prRefId(fleet.world.repositoryId, 12));
    assert.deepEqual([feedback?.kind, feedback?.label], ['pr-feedback', 'Feedback on PR #12']);
    const reviewing = labels.get(prRefId(fleet.world.repositoryId, 9));
    assert.deepEqual([reviewing?.kind, reviewing?.label], ['pr-review', 'Review of PR #9']);
    const fixing = labels.get(prRefId(fleet.world.repositoryId, 7));
    assert.deepEqual([fixing?.kind, fixing?.label], ['pr-conflict-fix', 'Conflict fix: PR #7']);
    const starting = labels.get(prRefId(fleet.world.repositoryId, 21));
    assert.deepEqual([starting?.kind, starting?.label], ['pr-review', 'Review of PR #21']);

    // The in-flight start gives its slot back the moment it is released.
    release();
    assert.equal(fleet.builds.pool().active, 6);
    assert.equal(fleet.builds.freeSlots(), 0);
  });

  it('counts work that is both starting and running as the one slot it is', () => {
    const fleet = new Fleet(2, []);
    const login = fleet.named('add-login');
    updateSession(fleet.world.db, login.id, { status: 'building' });

    // The window between the row going `building` and the claim being
    // released: one session, one container, one slot.
    const release = fleet.builds.claimStart('session', login.id);
    const pool = fleet.builds.pool();
    assert.equal(pool.active, 1);
    assert.equal(pool.slots.length, 1);
    assert.equal(fleet.builds.freeSlots(), 1);
    release();
  });

  it('reports the unified queue in FIFO order, with a label per entry (US-006)', async () => {
    const fleet = new Fleet(1, ['add-billing']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');

    await fleet.builds.start(login.id);
    await fleet.builds.start(billing.id);
    fleet.builds.enqueue('pr-review', prRefId(fleet.world.repositoryId, 12));
    fleet.builds.enqueue('pr-feedback', prRefId(fleet.world.repositoryId, 12));

    const pool = fleet.builds.pool();
    assert.equal(pool.queued, 3);
    assert.equal(pool.queue.length, pool.queued);
    assert.deepEqual(
      pool.queue.map((entry) => [entry.position, entry.kind, entry.label]),
      [
        [1, 'session', 'add-billing'],
        [2, 'pr-review', 'Review of PR #12'],
        [3, 'pr-feedback', 'Feedback on PR #12'],
      ],
    );

    await fleet.finish(login);
  });

  it('starts the queue in FIFO order as slots free', async () => {
    const fleet = new Fleet(1, ['add-billing', 'add-search']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');
    const search = fleet.named('add-search');

    await fleet.builds.start(login.id);
    await fleet.builds.start(billing.id);
    const third = await fleet.builds.start(search.id);
    assert.equal(third.queuePosition, 2);
    assert.deepEqual(fleet.queue(), ['add-billing', 'add-search']);

    // Finishing the running build hands its slot to the head of the queue,
    // with nobody having to ask.
    await fleet.finish(login);
    await until('the queued session started', () => fleet.building().length === 1);
    assert.deepEqual(fleet.building(), ['add-billing']);
    assert.deepEqual(fleet.queue(), ['add-search']);
    assert.equal(fleet.builds.status(search.id).queuePosition, 1);

    await fleet.finish(billing);
    await until('the last session started', () => fleet.building().length === 1);
    assert.deepEqual(fleet.building(), ['add-search']);

    await fleet.finish(search);
    assert.deepEqual(fleet.queue(), []);
    assert.deepEqual(fleet.entered, [login.id, billing.id, search.id]);
  });

  it('keeps a queued session in its place when start is pressed again', async () => {
    const fleet = new Fleet(1, ['add-billing', 'add-search']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');
    const search = fleet.named('add-search');

    await fleet.builds.start(login.id);
    await fleet.builds.start(billing.id);
    await fleet.builds.start(search.id);
    const queuedAt = fleet.queuedAt(billing.id);

    const again = await fleet.builds.start(billing.id);
    assert.equal(again.queuePosition, 1);
    assert.equal(fleet.queuedAt(billing.id), queuedAt);
    assert.deepEqual(fleet.queue(), ['add-billing', 'add-search']);

    await fleet.finish(login);
    await fleet.finish(billing);
    await fleet.finish(search);
  });

  it('spends a schedule the queue absorbed, so it cannot fire twice (US-017)', async () => {
    const fleet = new Fleet(1, ['add-billing']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');
    updateSession(fleet.world.db, billing.id, { scheduledStartAt: '2026-08-29T02:00:00.000Z' });

    await fleet.builds.start(login.id);
    const queued = await fleet.builds.start(billing.id);

    assert.equal(queued.queued, true);
    assert.equal(getSession(fleet.world.db, billing.id)?.scheduledStartAt, null);

    await fleet.finish(login);
    await fleet.finish(billing);
  });

  it('takes a session out of the queue on request', async () => {
    const fleet = new Fleet(1, ['add-billing']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');

    await fleet.builds.start(login.id);
    await fleet.builds.start(billing.id);

    const left = fleet.builds.dequeue(billing.id);
    assert.equal(left.queued, false);
    assert.equal(left.queuePosition, null);
    assert.equal(left.status, 'ready');
    assert.deepEqual(fleet.queue(), []);

    // A session that is not waiting has nothing to give back.
    assert.throws(
      () => fleet.builds.dequeue(billing.id),
      (error: unknown) =>
        error instanceof BuildError &&
        error.status === 409 &&
        error.code === 'session_not_queued',
    );

    // And the slot goes to nobody: it was never its turn.
    await fleet.finish(login);
    await until('the finished build released its slot', () => fleet.building().length === 0);
    assert.equal(fleet.world.status(billing), 'ready');
    assert.equal(fleet.entered.includes(billing.id), false);
  });

  it('picks the queue up again after a restart, from queued_at alone', async () => {
    const fleet = new Fleet(1, ['add-billing']);
    const billing = fleet.named('add-billing');
    // What a restart leaves behind: a row waiting for a slot, and no loop
    // anywhere that could ever free one.
    enqueueBuild(fleet.world.db, {
      kind: 'session',
      refId: billing.id,
      queuedAt: '2026-08-29T09:00:00.000Z',
    });

    await fleet.builds.pump();

    assert.deepEqual(fleet.building(), ['add-billing']);
    assert.equal(fleet.queuedAt(billing.id), null);
    await fleet.finish(billing);
    assert.equal(fleet.world.status(billing), 'finished');
  });

  it('drops a session that can no longer be built, and moves on to the next', async () => {
    const fleet = new Fleet(1, ['add-billing', 'add-search']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');
    const search = fleet.named('add-search');

    await fleet.builds.start(login.id);
    await fleet.builds.start(billing.id);
    await fleet.builds.start(search.id);

    // It went back to planning while it waited: its turn comes, and it cannot
    // take it.
    updateSession(fleet.world.db, billing.id, { status: 'pending' });
    await fleet.finish(login);
    await until('the next session started', () => fleet.building().length === 1);

    assert.deepEqual(fleet.building(), ['add-search']);
    assert.equal(fleet.queuedAt(billing.id), null);
    assert.match(fleet.world.error(billing) ?? '', /Only a ready or failed session/);

    await fleet.finish(search);
  });

  it('parks only the sessions on the refused account; another account keeps building (US-014)', async () => {
    // The second account is above the 95% failover ceiling, so the sessions on
    // the refused one have nowhere to move to and wait for their own.
    const usage = new Map<string, FailoverUsage>();
    const fleet = new Fleet(3, ['add-billing', 'add-payments', 'add-search'], {
      hold: (db) => new UsageLimitHold(db, null, { usage: (id) => usage.get(id) ?? null }),
    });
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');
    const payments = fleet.named('add-payments');
    // payments runs on a second signed-in account; the others are pinned to the default.
    const other = createClaudeAccount(fleet.world.db, { authMethod: 'claude.ai' }).id;
    usage.set(other, { fiveHour: { utilization: 97 }, sevenDay: null });
    setSetting(fleet.world.db, 'default_claude_account_id', fleet.world.accountId);
    updateSession(fleet.world.db, payments.id, { claudeAccountId: other });

    fleet.world.runner.behaviour = async (invocation): Promise<void> => {
      fleet.entered.push(invocation.sessionId);
      if (invocation.sessionId === login.id) {
        fleet.world.runner.result = {
          exitCode: 1,
          output: 'Claude AI usage limit reached|1756700000',
          timedOut: false,
        };
        return;
      }
      await fleet.gate(invocation.sessionId).promise;
      fleet.world.runner.result = { exitCode: 143, output: 'terminated', timedOut: false };
    };
    fleet.world.runner.stop = (sessionId: string): Promise<void> => {
      fleet.world.runner.stops.push(sessionId);
      fleet.gate(sessionId).release();
      return Promise.resolve();
    };

    await fleet.builds.start(billing.id);
    await fleet.builds.start(payments.id);
    await until('both other agents are running', () => fleet.entered.length === 2);
    await fleet.builds.start(login.id);
    await fleet.builds.whenIdle(login.id);
    await fleet.builds.whenIdle(billing.id);

    const hold = new UsageLimitHold(fleet.world.db);
    assert.notEqual(hold.until(fleet.world.accountId), null);
    assert.equal(hold.until(other), null);
    assert.equal(fleet.session(login.id).status, 'waiting');
    assert.equal(fleet.session(billing.id).status, 'waiting');
    // The session on the other account was never signalled and is still building.
    assert.equal(fleet.session(payments.id).status, 'building');
    assert.deepEqual(fleet.world.runner.stops, [billing.id]);

    // A start on the held account queues; one on the free account does not.
    const search = fleet.named('add-search');
    updateSession(fleet.world.db, search.id, { claudeAccountId: other });
    await fleet.builds.stop(payments.id);
    await fleet.builds.start(search.id);
    assert.equal(fleet.session(search.id).status, 'building');
    await fleet.builds.stop(search.id);
  });

  it('moves every running build off a refused account and keeps it building on another', async () => {
    const fleet = new Fleet(3, ['add-billing'], { routed: true });
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');
    const other = createClaudeAccount(fleet.world.db, { authMethod: 'claude.ai' }).id;
    const statuses = new Set<string>();

    // On the first account login is refused, and billing works until it is
    // signalled; on the other account both finish their PRD.
    fleet.world.runner.behaviour = async (invocation): Promise<AgentResult> => {
      fleet.entered.push(invocation.sessionId);
      for (const session of [login, billing]) statuses.add(fleet.session(session.id).status);
      const session = fleet.session(invocation.sessionId);
      if (!invocation.containerId.endsWith(other)) {
        if (session.id === login.id) return REFUSED;
        await fleet.gate(session.id).promise;
        return { exitCode: 143, output: 'terminated', timedOut: false };
      }
      fleet.world.markDone('US-002', session);
      fleet.world.markDone('US-001', session);
      fleet.world.runner.commit();
      return { exitCode: 0, output: '', timedOut: false };
    };
    fleet.world.runner.stop = (sessionId: string): Promise<void> => {
      fleet.world.runner.stops.push(sessionId);
      fleet.gate(sessionId).release();
      return Promise.resolve();
    };

    await fleet.builds.start(billing.id);
    await until('billing is running', () => fleet.entered.length === 1);
    await fleet.builds.start(login.id);
    await fleet.builds.whenIdle(login.id);
    await fleet.builds.whenIdle(billing.id);

    // Both finished on the other account, without ever waiting for the hold.
    assert.equal(fleet.session(login.id).status, 'finished');
    assert.equal(fleet.session(billing.id).status, 'finished');
    assert.equal(statuses.has('waiting'), false);
    const ran = (session: Session): string[] =>
      fleet.world.runner.invocations
        .filter((invocation) => invocation.sessionId === session.id)
        .map((invocation) => (invocation.containerId.endsWith(other) ? 'other' : 'first'));
    assert.deepEqual(ran(login), ['first', 'other']);
    assert.deepEqual(ran(billing), ['first', 'other']);
    // billing came off its agent once, because login was refused; nobody else did.
    assert.deepEqual(fleet.world.runner.stops, [billing.id]);
    // The refused account is held; the one the work moved to is not.
    const hold = new UsageLimitHold(fleet.world.db);
    assert.equal(hold.active(fleet.world.accountId), true);
    assert.equal(hold.active(other), false);
  });

  it('moves two builds refused on one account at the same moment without either waiting for the other', async () => {
    const fleet = new Fleet(3, ['add-billing'], { routed: true });
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');
    const other = createClaudeAccount(fleet.world.db, { authMethod: 'claude.ai' }).id;
    // Both meet the wall in the same tick, so each is refused before either
    // has taken the other off the account.
    const wall = gate();
    let onFirst = 0;
    fleet.world.runner.behaviour = async (invocation): Promise<AgentResult> => {
      const session = fleet.session(invocation.sessionId);
      if (!invocation.containerId.endsWith(other)) {
        onFirst += 1;
        if (onFirst === 2) wall.release();
        await wall.promise;
        return REFUSED;
      }
      fleet.world.markDone('US-002', session);
      fleet.world.markDone('US-001', session);
      fleet.world.runner.commit();
      return { exitCode: 0, output: '', timedOut: false };
    };

    await fleet.builds.start(login.id);
    await fleet.builds.start(billing.id);
    // Well inside the stop timeout either of them would otherwise sit out.
    await until('both builds finished', () =>
      [login, billing].every((session) => fleet.session(session.id).status === 'finished'),
    );
    await fleet.builds.whenIdle(login.id);
    await fleet.builds.whenIdle(billing.id);
    assert.equal(fleet.world.runner.invocations.filter((invocation) => invocation.containerId.endsWith(other)).length, 2);
  });

  it('resumes a held session on another account as soon as one is eligible (US-015)', async () => {
    const world = new World();
    const other = createClaudeAccount(world.db, { authMethod: 'claude.ai' }).id;
    const usage = new Map<string, FailoverUsage>([
      [other, { fiveHour: { utilization: 97 }, sevenDay: null }],
    ]);
    const hold = new UsageLimitHold(world.db, null, { usage: (id) => usage.get(id) ?? null });
    const builds = createBuildService(
      world.config,
      world.db,
      world.containers,
      world.runner,
      undefined,
      createBuildLogStore(world.config, world.db),
      hold,
    );
    let release = (): void => {};
    const parkedAgent = new Promise<void>((resolve) => {
      release = resolve;
    });
    world.runner.behaviour = () => parkedAgent;
    // Pinned to its account: an automatic session would not wait for it.
    setSetting(world.db, 'default_claude_account_id', world.accountId);
    const until = hold.arm(world.accountId);
    updateSession(world.db, world.session.id, { status: 'waiting', waitingUntil: until });

    // The only other account is above the 95% ceiling: nothing to fail over to.
    assert.equal(await builds.resumeHeld(), 0);
    assert.equal(getSession(world.db, world.session.id)?.status, 'waiting');

    // The next tick after it drops below the ceiling resumes the session, long
    // before its own hold lifts.
    usage.set(other, { fiveHour: { utilization: 40 }, sevenDay: null });
    assert.equal(await builds.resumeHeld(), 1);
    assert.equal(getSession(world.db, world.session.id)?.status, 'building');
    assert.equal(hold.until(world.accountId), until);

    world.runner.result = { exitCode: 143, output: 'terminated', timedOut: false };
    const stopped = builds.stop(world.session.id);
    release();
    await stopped;
  });

  it('brings a session parked on its failover account home once its own hold lifts (US-015)', async () => {
    const world = new World();
    const failover = createClaudeAccount(world.db, { authMethod: 'claude.ai' }).id;
    const hold = new UsageLimitHold(world.db);
    const builds = createBuildService(
      world.config,
      world.db,
      world.containers,
      world.runner,
      undefined,
      createBuildLogStore(world.config, world.db),
      hold,
    );
    let release = (): void => {};
    const parkedAgent = new Promise<void>((resolve) => {
      release = resolve;
    });
    world.runner.behaviour = () => parkedAgent;
    // It ran on the failover account, which then refused it; its own account
    // is no longer held.
    const until = hold.arm(failover);
    updateSession(world.db, world.session.id, {
      status: 'waiting',
      waitingUntil: until,
      failoverClaudeAccountId: failover,
    });

    assert.equal(await builds.resumeHeld(), 1);
    assert.equal(getSession(world.db, world.session.id)?.status, 'building');

    world.runner.result = { exitCode: 143, output: 'terminated', timedOut: false };
    const stopped = builds.stop(world.session.id);
    release();
    await stopped;
  });

  it('parks every building session when one of them is refused (US-005)', async () => {
    const fleet = new Fleet(3, ['add-billing', 'add-payments']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');
    const payments = fleet.named('add-payments');

    // Two agents sit in an iteration until they are signalled; the third comes
    // straight back with Claude's refusal.
    fleet.world.runner.behaviour = async (invocation): Promise<void> => {
      fleet.entered.push(invocation.sessionId);
      if (invocation.sessionId === login.id) {
        fleet.world.runner.result = {
          exitCode: 1,
          output: 'Claude AI usage limit reached|1756700000',
          timedOut: false,
        };
        return;
      }
      await fleet.gate(invocation.sessionId).promise;
      fleet.world.runner.result = { exitCode: 143, output: 'terminated', timedOut: false };
    };
    // Signalling the agent is what lets it return, as it is in the container.
    fleet.world.runner.stop = (sessionId: string): Promise<void> => {
      fleet.world.runner.stops.push(sessionId);
      fleet.gate(sessionId).release();
      return Promise.resolve();
    };

    await fleet.builds.start(billing.id);
    await fleet.builds.start(payments.id);
    await until('both other agents are running', () => fleet.entered.length === 2);
    const before = Date.now();
    await fleet.builds.start(login.id);
    await fleet.builds.whenIdle(login.id);
    await fleet.builds.whenIdle(billing.id);
    await fleet.builds.whenIdle(payments.id);

    // One session was refused; all three are held, on one expiry.
    const held = [login, billing, payments].map((session) => fleet.session(session.id));
    assert.deepEqual(
      held.map((session) => session.status),
      ['waiting', 'waiting', 'waiting'],
    );
    const shared = new UsageLimitHold(fleet.world.db).until(fleet.world.accountId);
    assert.notEqual(shared, null);
    for (const session of held) assert.equal(session.waitingUntil, shared);
    assert.ok(Date.parse(shared ?? '') >= before + USAGE_LIMIT_HOLD_MS);

    // The other two came off their agents rather than being abandoned there:
    // signalled, then reaped, before they were parked.
    assert.deepEqual(fleet.world.runner.stops.sort(), [billing.id, payments.id].sort());
    for (const session of [billing, payments]) {
      assert.ok(fleet.world.runner.reaps.filter((id) => id === session.id).length >= 2);
    }
    // Nobody discovered the wall for themselves: three iterations, one refusal.
    assert.equal(fleet.entered.length, 3);
    assert.equal(countSessionsByStatus(fleet.world.db, 'building'), 0);
  });

  it('queues the held sessions that do not fit when the hold lifts (US-006)', async () => {
    // One slot, two sessions parked on the same hold — the cap was lowered
    // while they waited, or a feedback run took the slot they were counted in.
    const fleet = new Fleet(1, ['add-billing']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');
    updateSession(fleet.world.db, login.id, {
      status: 'waiting',
      waitingUntil: '2026-08-29T09:00:00.000Z',
    });
    updateSession(fleet.world.db, billing.id, {
      status: 'waiting',
      waitingUntil: '2026-08-29T09:00:01.000Z',
    });

    assert.equal(await fleet.builds.resumeHeld(), 1);

    // The one that was held first got the slot; the other is on the queue in
    // the order it was waiting in, rather than starting into a cap of one.
    assert.deepEqual(fleet.building(), ['add-login']);
    assert.deepEqual(fleet.queue(), ['add-billing']);
    const queued = fleet.session(billing.id);
    assert.equal(queued.status, 'ready');
    assert.equal(queued.waitingUntil, null);
    assert.match(queued.lastError ?? '', /build queue/);
    await until('the resumed agent is running', () => fleet.entered.length === 1);
    assert.deepEqual(fleet.entered, [login.id]);

    // And the queue does the rest by itself, as it always has.
    await fleet.finish(login);
    await until('the queued session took the freed slot', () => fleet.building().length === 1);
    assert.deepEqual(fleet.building(), ['add-billing']);
    await fleet.finish(billing);
  });

  it('refuses a start while the hold is on and queues the session instead (US-005)', async () => {
    const fleet = new Fleet(3, []);
    const login = fleet.named('add-login');
    const hold = new UsageLimitHold(fleet.world.db);
    const until_ = hold.arm(fleet.world.accountId);

    await assert.rejects(
      () => fleet.builds.start(login.id),
      (cause: unknown) => {
        assert.ok(cause instanceof BuildError);
        assert.equal(cause.code, 'usage_limit_hold');
        assert.equal(cause.status, 429);
        // The operator is told when work resumes, not merely that it stopped.
        assert.ok(cause.message.includes(until_));
        return true;
      },
    );

    // Refused, but not failed: it is simply next in line.
    assert.deepEqual(fleet.queue(), ['add-login']);
    assert.equal(fleet.session(login.id).status, 'ready');
    assert.deepEqual(fleet.world.containerStarts, []);
    assert.equal(fleet.entered.length, 0);

    // And the pump leaves it there for as long as the hold is on.
    await fleet.builds.pump();
    assert.deepEqual(fleet.world.containerStarts, []);
    assert.deepEqual(fleet.queue(), ['add-login']);

    // Once the hold lifts, the queue it was put on is what starts it.
    hold.clear(fleet.world.accountId);
    await fleet.builds.pump();
    assert.deepEqual(fleet.building(), ['add-login']);
    await fleet.finish(login);
  });

  it('starts queued entries of every kind in one arrival order (US-001)', async () => {
    const fleet = new Fleet(1, ['add-billing']);
    const login = fleet.named('add-login');
    const billing = fleet.named('add-billing');

    // The two pull-request kinds are wired up from above in later stories; here
    // they only have to prove that the pump takes the head whatever it is.
    const started: string[] = [];
    for (const kind of ['pr-review', 'pr-feedback'] as const) {
      fleet.builds.registerStart(kind, {
        start: (entry) => {
          started.push(`${entry.kind} ${entry.refId}`);
          return Promise.resolve();
        },
      });
    }

    // One slot, taken by a session, and three things arriving behind it.
    await fleet.builds.start(login.id);
    fleet.builds.enqueue('pr-review', 'repo-1:7');
    await fleet.builds.start(billing.id);
    fleet.builds.enqueue('pr-feedback', 'repo-1:8');

    assert.deepEqual(fleet.queue(), ['repo-1:7', 'add-billing', 'repo-1:8']);
    assert.equal(fleet.builds.status(billing.id).queuePosition, 2);

    // The slot frees: the review was asked for first, so it goes first, and
    // the session behind it takes the slot the review does not hold.
    await fleet.finish(login);
    await until('the queued session started', () => fleet.building().length === 1);

    assert.deepEqual(started, ['pr-review repo-1:7']);
    assert.deepEqual(fleet.building(), ['add-billing']);
    assert.deepEqual(fleet.queue(), ['repo-1:8']);

    await fleet.finish(billing);
    await until('the last entry started', () => started.length === 2);
    assert.deepEqual(started, ['pr-review repo-1:7', 'pr-feedback repo-1:8']);
    assert.deepEqual(fleet.queue(), []);
  });

  it('drops a queued entry no kind knows how to start (US-001)', async () => {
    const fleet = new Fleet(1, ['add-billing']);
    const billing = fleet.named('add-billing');

    // Left by a newer version, or by a service that was not wired up. Nothing
    // can start it — and it must not sit at the head forever.
    enqueueBuild(fleet.world.db, {
      kind: 'pr-review',
      refId: 'repo-1:7',
      queuedAt: '2026-08-29T09:00:00.000Z',
    });
    fleet.builds.enqueue('session', billing.id);

    await fleet.builds.pump();

    assert.deepEqual(fleet.building(), ['add-billing']);
    assert.deepEqual(fleet.queue(), []);
    await fleet.finish(billing);
  });

  it('drops a queued entry whose referent is gone (US-001)', async () => {
    const fleet = new Fleet(1, ['add-billing']);
    const billing = fleet.named('add-billing');

    // The session was deleted while it waited. There is nobody to tell, and
    // the entry behind it is still owed a slot.
    enqueueBuild(fleet.world.db, {
      kind: 'session',
      refId: 'a-session-that-was-deleted',
      queuedAt: '2026-08-29T09:00:00.000Z',
    });
    fleet.builds.enqueue('session', billing.id);

    await fleet.builds.pump();

    assert.deepEqual(fleet.building(), ['add-billing']);
    assert.deepEqual(fleet.queue(), []);
    await fleet.finish(billing);
  });

  it('removes a queued entry whose start throws, and starts the next (US-001)', async () => {
    const fleet = new Fleet(1, ['add-billing']);
    const billing = fleet.named('add-billing');

    const failures: string[] = [];
    fleet.builds.registerStart('pr-feedback', {
      start: () => Promise.reject(new Error('the run container would not come up')),
      onFailed: (entry, message) => failures.push(`${entry.refId}: ${message}`),
    });
    enqueueBuild(fleet.world.db, {
      kind: 'pr-feedback',
      refId: 'repo-1:9',
      queuedAt: '2026-08-29T09:00:00.000Z',
    });
    fleet.builds.enqueue('session', billing.id);

    await fleet.builds.pump();

    // The failure is surfaced rather than swallowed, the entry is gone, and
    // the session behind it got the slot.
    assert.deepEqual(failures, ['repo-1:9: the run container would not come up']);
    assert.deepEqual(fleet.building(), ['add-billing']);
    assert.deepEqual(fleet.queue(), []);
    await fleet.finish(billing);
  });

  it('counts an in-flight start of any kind against the cap (US-001)', async () => {
    const fleet = new Fleet(1, []);
    const login = fleet.named('add-login');
    assert.equal(fleet.builds.freeSlots(), 1);

    // A review is booting: it holds nothing in the database yet, but its slot
    // is spoken for, so a session started right now waits instead of taking it.
    const started = fleet.builds.claimStart('pr-review', 'repo-1:7');
    assert.equal(fleet.builds.isStarting('pr-review', 'repo-1:7'), true);
    assert.equal(fleet.builds.freeSlots(), 0);

    const queued = await fleet.builds.start(login.id);
    assert.equal(queued.queued, true);
    assert.deepEqual(fleet.world.containerStarts, []);

    started();
    assert.equal(fleet.builds.isStarting('pr-review', 'repo-1:7'), false);
    assert.equal(fleet.builds.freeSlots(), 1);
    // Releasing the same claim twice must not hand out a second slot.
    started();
    assert.equal(fleet.builds.freeSlots(), 1);

    await fleet.builds.pump();
    assert.deepEqual(fleet.building(), ['add-login']);
    await fleet.finish(login);
  });

  it('never lets two sessions of one repository share a workspace or a branch', () => {
    const world = new World();
    const second = world.addSession('add-billing');

    assert.equal(world.session.repositoryId, second.repositoryId);
    assert.notEqual(world.repoDirOf(), world.repoDirOf(second));
    assert.ok(world.repoDirOf(second).includes(second.id));
    assert.notEqual(world.session.featureBranch, second.featureBranch);
    assert.equal(world.session.featureBranch, 'chief/add-login');
    assert.equal(second.featureBranch, 'chief/add-billing');
    // Two sessions of one repository cannot even be given the same name.
    assert.throws(
      () =>
        createSession(world.db, {
          repositoryId: world.repositoryId,
          name: 'add-login',
          baseBranch: 'main',
          prTargetBranch: 'main',
        }),
      /UNIQUE constraint failed/,
    );
  });
});

describe('the container agent runner', () => {
  let daemon: FakeDockerDaemon;
  let docker: DockerApi;

  before(async () => {
    daemon = await FakeDockerDaemon.start();
    daemon.addContainer({ id: 'container-1', name: 'chief-web-add-login' });
    docker = new DockerApi(daemon.socketPath);
  });

  after(async () => {
    await daemon.close();
  });

  it("renders the agent's stream-json into the log as it arrives", async () => {
    daemon.onExec = () => ({
      stdout:
        `${JSON.stringify({ type: 'system', subtype: 'init', model: 'opus', cwd: CONTAINER_REPO_DIR })}\n` +
        `${JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] },
        })}\n` +
        `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 3 })}\n`,
      stderr: 'a warning from the image\n',
      exitCode: 0,
    });
    const streamed: string[] = [];

    const result = await createAgentRunner(docker).run({
      sessionId: 'session-1',
      containerId: 'container-1',
      iteration: 1,
      prompt: 'do the thing',
      timeoutMs: 5000,
      onOutput: (text) => streamed.push(text),
    });

    const log = streamed.join('');
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    // stderr is passed through untouched; stdout is the rendered events.
    assert.ok(log.includes('a warning from the image\n'));
    assert.ok(log.includes(`[claude] started with opus in ${CONTAINER_REPO_DIR}\n`));
    assert.ok(log.includes('[tool] Bash: npm test\n'));
    assert.ok(log.includes('[claude] finished (3 turns)\n'));
    // What the session's error message would quote is what the log showed.
    assert.equal(result.output, log);

    const exec = lastAgentExec(daemon);
    assert.ok(exec);
    assert.equal(exec.cmd[3], 'chief-build');
    assert.ok(exec.cmd.includes('stream-json'));
    daemon.onExec = null;
  });

  it("threads the invocation's advisor into the argv it execs", async () => {
    await createAgentRunner(docker).run({
      sessionId: 'session-1',
      containerId: 'container-1',
      iteration: 2,
      prompt: 'do the thing',
      timeoutMs: 5000,
      model: 'sonnet',
      advisor: 'opus',
    });

    const withAdvisor = lastAgentExec(daemon);
    assert.ok(withAdvisor);
    assert.deepEqual(withAdvisor.cmd.slice(4, 9), [
      'claude',
      '--model',
      'sonnet',
      '--advisor',
      'opus',
    ]);

    await createAgentRunner(docker).run({
      sessionId: 'session-1',
      containerId: 'container-1',
      iteration: 3,
      prompt: 'do the thing',
      timeoutMs: 5000,
      model: 'sonnet',
    });

    const without = lastAgentExec(daemon);
    assert.ok(without);
    assert.equal(without.cmd.includes('--advisor'), false);
  });

  it("puts the CLI's advisor warning in the live log verbatim", async () => {
    // The pairing the CLI warns about is announced on *stderr*, not in the
    // stream-json — so nothing parses it, and nothing has to: stderr chunks
    // reach the log untouched. This pins that, because it is the operator's
    // only notice that the advisor they chose is not advising.
    const warning =
      '[AdvisorTool] "sonnet" cannot advise "opus" (the advisor must be at least as capable ' +
      'as the main model). The advisor will not be used for the main model.\n';
    daemon.onExec = () => ({
      stdout: `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false })}\n`,
      stderr: warning,
      exitCode: 0,
    });
    const streamed: string[] = [];

    const result = await createAgentRunner(docker).run({
      sessionId: 'session-1',
      containerId: 'container-1',
      iteration: 4,
      prompt: 'do the thing',
      timeoutMs: 5000,
      model: 'opus',
      advisor: 'sonnet',
      onOutput: (text) => streamed.push(text),
    });

    assert.equal(result.exitCode, 0);
    assert.ok(streamed.join('').includes(warning));
    daemon.onExec = null;
  });

  it('sweeps what the agent left running once its iteration is over', async () => {
    daemon.onExec = (exec) => ((exec.cmd[2] ?? '').includes(AGENT_TAG_VAR) && exec.cmd[3] !== 'chief-build'
      ? { stdout: `${AGENT_SIGNALLED}\n`, exitCode: 0 }
      : { exitCode: 0 });
    const before = daemon.execs().length;
    await createAgentRunner(docker, 5).run({
      sessionId: 'session-1',
      containerId: 'container-1',
      iteration: 7,
      prompt: 'do the thing',
      timeoutMs: 5000,
    });
    daemon.onExec = null;

    const sweeps = daemon.execs().slice(before).filter((exec) => exec.cmd[3] !== 'chief-build');
    assert.deepEqual(
      sweeps.map((exec) => exec.cmd[2] ?? ''),
      [leftoverSignalSpec('session-1-7', 'TERM').cmd[2], leftoverSignalSpec('session-1-7', 'KILL').cmd[2]],
    );
  });

  it('stops at one sweep when the agent left nothing running', async () => {
    const before = daemon.execs().length;
    await createAgentRunner(docker, 60_000).run({
      sessionId: 'session-1',
      containerId: 'container-1',
      iteration: 8,
      prompt: 'do the thing',
      timeoutMs: 5000,
    });

    const sweeps = daemon.execs().slice(before).filter((exec) => exec.cmd[3] !== 'chief-build');
    assert.equal(sweeps.length, 1);
  });

  it('reaps with SIGTERM, a grace period, and then SIGKILL', async () => {
    // An agent was there and answered the sweep.
    daemon.onExec = () => ({ stdout: `${AGENT_SIGNALLED}\n`, exitCode: 0 });
    const before = daemon.execs().length;
    // The grace is a constructor argument so this does not wait ten seconds
    // for what it is asserting about.
    await createAgentRunner(docker, 5).reap('session-1', 'container-1');
    daemon.onExec = null;

    const sent = daemon.execs().slice(before).map((exec) => exec.cmd[2] ?? '');
    assert.equal(sent.length, 2);
    assert.match(sent[0] ?? '', /kill -TERM/);
    assert.match(sent[1] ?? '', /kill -KILL/);
    // Only the pass that kills forgets the pid; the one before it has to leave
    // the record behind or the kill has nothing to aim at.
    assert.equal((sent[0] ?? '').includes('rm -f "$file"; else'), false);
    assert.ok((sent[1] ?? '').includes('rm -f "$file"; else'));
  });

  it('stops at the sweep when there was no agent to signal', async () => {
    const before = daemon.execs().length;
    // The sweep printed nothing, so there is nothing to come back and kill —
    // and no reason to make "Stop build" sit through the grace period.
    await createAgentRunner(docker, 60_000).reap('session-1', 'container-1');

    const sent = daemon.execs().slice(before);
    assert.equal(sent.length, 1);
    assert.match(sent[0]?.cmd[2] ?? '', /kill -TERM/);
  });

  it('never lets a failing daemon throw out of a reap', async () => {
    // The loop calls this on a path that has already given up on the agent;
    // a container that has gone away has no agent left in it either.
    await createAgentRunner(docker, 5).reap('session-1', 'no-such-container');
  });
});

describe('the dependency analysis at build start (async stories US-005)', () => {
  const THREE = `${PRD}
### US-003: Third story
**Status:** todo
**Priority:** 3
**Description:** As a user, I want the third thing.

**Acceptance Criteria:**
- [ ] It works too
`;
  const FOUR = `${THREE}
### US-004: Fourth story
**Status:** todo
**Priority:** 4
**Description:** As a user, I want the fourth thing.

**Acceptance Criteria:**
- [ ] It works as well
`;

  const isAnalysis = (invocation: AgentInvocation): boolean => invocation.prompt.startsWith('# Dependency Analysis');
  const analyses = (world: World): AgentInvocation[] => world.runner.invocations.filter(isAnalysis);
  const ok = (output: string): AgentResult => ({ exitCode: 0, output, timedOut: false });
  const logOf = (world: World): string =>
    fs.readFileSync(path.join(world.repoDir, '.chief/prds/add-login/agent.log'), 'utf8');

  /**
   * A parallel session whose analysis answers `analysis` and whose story
   * agents each finish their story. `onStory` runs before a story agent does.
   */
  function scripted(
    prd: string,
    analysis: AgentResult,
    onStory: (invocation: AgentInvocation) => void | Promise<void> = () => {},
  ): World {
    const world = new World(prd, 3);
    world.runner.behaviour = async (invocation): Promise<void> => {
      if (isAnalysis(invocation)) {
        world.runner.result = analysis;
        return;
      }
      world.runner.result = ok('');
      await onStory(invocation);
      world.markDone(/"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '');
      world.runner.commit();
    };
    return world;
  }

  it('runs one analysis before any story agent and stores the agent plan', async () => {
    const world = scripted(
      THREE,
      ok('[tool] Read: {"file_path": "/workspace/repo/x.ts"}\n{"dependencies": {"US-001": ["US-002"], "US-003": []}}\n[claude] finished (2.0s)'),
    );
    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    assert.equal(world.runner.invocations.length, 4);
    const [analysis] = world.runner.invocations;
    assert.ok(analysis !== undefined && isAnalysis(analysis), 'the analysis runs first');
    assert.equal(analysis.timeoutMs, 30 * 60_000);
    assert.equal(analysis.iteration, 0);
    assert.equal(analysis.mcpConfigFile, null);
    // The whole PRD, and the JSON-only answer.
    assert.ok(analysis.prompt.includes('### US-003: Third story'));
    assert.ok(analysis.prompt.includes('{"dependencies": {"US-002": ["US-001"], "US-003": []}}'));
    assert.match(analysis.prompt, /Do NOT create, edit, move or delete any file/);
    assert.match(analysis.prompt, /when you are unsure, mark the dependency/);

    assert.deepEqual(getDependencyPlanOrigin(world.db, world.session.id), { source: 'agent', reason: null });
    assert.deepEqual([...getDependencyPlan(world.db, world.session.id)], [['US-001', ['US-002']]]);
    assert.deepEqual(getDependencyPlanStoryIds(world.db, world.session.id), ['US-001', 'US-002', 'US-003']);

    const log = logOf(world);
    assert.match(log, /Dependency plan: agent\nUS-002 \(no dependencies\)\nUS-001 ← US-002\nUS-003 \(no dependencies\)\n/);
    // The story agents keep their own numbering: the analysis is not one.
    assert.match(log, /=== chief-web iteration 0 \| - \|/);
    assert.match(log, /=== chief-web iteration 1 \| US-002 \|/);
  });

  it('falls back to the sequential plan when the answer is not valid JSON', async () => {
    const world = scripted(THREE, ok('US-003 depends on nothing, I think.'));
    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished', 'the analysis never fails the build');
    assert.deepEqual(getDependencyPlanOrigin(world.db, world.session.id), {
      source: 'fallback',
      reason: 'the answer was not valid JSON',
    });
    assert.deepEqual(
      [...getDependencyPlan(world.db, world.session.id)],
      [
        ['US-001', ['US-002']],
        ['US-003', ['US-001']],
      ],
    );
    assert.match(
      logOf(world),
      /Dependency plan: fallback \(the answer was not valid JSON\)\nUS-002 \(no dependencies\)\nUS-001 ← US-002\nUS-003 ← US-001\n/,
    );
  });

  it('falls back on a cycle, and on a non-zero exit', async () => {
    const cyclic = scripted(THREE, ok('{"dependencies": {"US-001": ["US-003"], "US-003": ["US-001"]}}'));
    const builds = serviceFor(cyclic);
    await builds.start(cyclic.session.id);
    await builds.whenIdle(cyclic.session.id);
    assert.equal(cyclic.status(), 'finished');
    assert.deepEqual(getDependencyPlanOrigin(cyclic.db, cyclic.session.id), {
      source: 'fallback',
      reason: 'cycle: US-001, US-003',
    });

    const crashed = scripted(THREE, { exitCode: 2, output: '{"dependencies": {}}', timedOut: false });
    const crashedBuilds = serviceFor(crashed);
    await crashedBuilds.start(crashed.session.id);
    await crashedBuilds.whenIdle(crashed.session.id);
    assert.equal(crashed.status(), 'finished');
    assert.deepEqual(getDependencyPlanOrigin(crashed.db, crashed.session.id), {
      source: 'fallback',
      reason: 'the analysis agent exited with code 2',
    });
  });

  it('falls back when the analysis times out, and reaps the agent it left behind', async () => {
    const world = scripted(THREE, { exitCode: null, output: '', timedOut: true });
    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    assert.deepEqual(getDependencyPlanOrigin(world.db, world.session.id), {
      source: 'fallback',
      reason: 'the analysis timed out after 30 minutes',
    });
    // The sweep before the run, then the timed-out analysis.
    assert.deepEqual(world.runner.reaps.slice(0, 2), [world.session.id, world.session.id]);
    assert.match(logOf(world), /Dependency plan: fallback \(the analysis timed out after 30 minutes\)/);
  });

  /** Stops the build from inside its first story agent; resolves when it has. */
  function stopInFirstStory(world: World, builds: ReturnType<typeof serviceFor>): () => Promise<void> {
    let stopped: Promise<unknown> | null = null;
    let stories = 0;
    world.runner.behaviour = async (invocation): Promise<void> => {
      if (isAnalysis(invocation)) {
        world.runner.result = ok('{"dependencies": {"US-001": [], "US-002": [], "US-003": ["US-001"]}}');
        return;
      }
      world.runner.result = ok('');
      stories += 1;
      if (stories === 1) {
        stopped = builds.stop(world.session.id);
        await until('the agent was signalled', () => world.runner.stops.length > 0);
        return;
      }
      world.markDone(/"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '');
      world.runner.commit();
    };
    return async () => {
      await until('the stop was requested', () => stopped !== null);
      await stopped;
    };
  }

  it('reuses the stored plan when a stopped build resumes with the same stories', async () => {
    const world = new World(THREE, 3);
    const builds = serviceFor(world);
    const stopped = stopInFirstStory(world, builds);
    await builds.start(world.session.id);
    await stopped();
    assert.equal(world.status(), 'ready');
    assert.equal(analyses(world).length, 1);

    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    assert.equal(analyses(world).length, 1, 'the resume reused the plan');
    assert.deepEqual(getDependencyPlanOrigin(world.db, world.session.id), { source: 'agent', reason: null });
    const log = logOf(world);
    assert.match(log, /have not changed\)\nUS-002 \(no dependencies\)\nUS-001 \(no dependencies\)\nUS-003 ← US-001\n/);
    assert.equal(log.match(/Dependency plan: agent/g)?.length, 2);
  });

  it('analyses again when a resumed build finds the stories changed', async () => {
    const world = new World(THREE, 3);
    const builds = serviceFor(world);
    const stopped = stopInFirstStory(world, builds);
    await builds.start(world.session.id);
    await stopped();
    assert.equal(analyses(world).length, 1);

    fs.writeFileSync(world.prdFile, FOUR);
    world.sync();
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    assert.equal(analyses(world).length, 2);
    assert.ok(analyses(world)[1]?.prompt.includes('### US-004: Fourth story'));
    assert.deepEqual(getDependencyPlanStoryIds(world.db, world.session.id), ['US-001', 'US-002', 'US-003', 'US-004']);
    assert.match(logOf(world), /The stories in prd\.md changed since the stored plan was made/);
  });

  it('runs no analysis with a limit of 1, or with one story left', async () => {
    const sequential = scripted(THREE, ok('{"dependencies": {}}'));
    updateSession(sequential.db, sequential.session.id, { maxParallelStories: 1 });
    const builds = serviceFor(sequential);
    await builds.start(sequential.session.id);
    await builds.whenIdle(sequential.session.id);
    assert.equal(sequential.status(), 'finished');
    assert.equal(analyses(sequential).length, 0);
    assert.equal(getDependencyPlanOrigin(sequential.db, sequential.session.id).source, null);

    const lastOne = scripted(THREE, ok('{"dependencies": {}}'));
    lastOne.markDone('US-001');
    lastOne.markDone('US-002');
    lastOne.sync();
    const lastBuilds = serviceFor(lastOne);
    await lastBuilds.start(lastOne.session.id);
    await lastBuilds.whenIdle(lastOne.session.id);
    assert.equal(lastOne.status(), 'finished');
    assert.equal(analyses(lastOne).length, 0);
  });

  it('puts the session on the usage-limit hold instead of falling back', async () => {
    const world = scripted(THREE, { exitCode: 1, output: 'Claude AI usage limit reached|1756700000', timedOut: false });
    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'waiting');
    assert.equal(world.runner.invocations.length, 1, 'no story agent started');
    assert.equal(getDependencyPlanOrigin(world.db, world.session.id).source, null, 'no plan stored');
    assert.equal(new UsageLimitHold(world.db).until(world.accountId), getSession(world.db, world.session.id)?.waitingUntil);
    assert.match(logOf(world), /usage limit was reached/i);
  });

  it('throws away whatever the analysis agent changed', async () => {
    const world = scripted(THREE, ok('{"dependencies": {}}'));
    const restored: string[] = [];
    let status = '';
    world.runner.workspaceStatus = (): Promise<string | null> => Promise.resolve(status);
    world.runner.restoreWorkspace = (containerId: string): Promise<void> => {
      restored.push(containerId);
      status = '';
      return Promise.resolve();
    };
    const story = world.runner.behaviour;
    world.runner.behaviour = async (invocation, index): Promise<void> => {
      if (isAnalysis(invocation)) status = ' M src/index.ts\n';
      await story(invocation, index);
    };
    const builds = serviceFor(world);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.deepEqual(restored, ['container-add-login']);
    assert.equal(world.status(), 'finished');
    assert.equal(getDependencyPlanOrigin(world.db, world.session.id).source, 'agent');
    assert.match(logOf(world), /changed files it was told to leave alone; they were thrown away/);
  });
});

describe('story worktrees (async stories US-006)', () => {
  const WORKTREE = '/workspace/worktrees/US-002';
  const isAnalysis = (invocation: AgentInvocation): boolean => invocation.prompt.startsWith('# Dependency Analysis');
  const ok = (output: string): AgentResult => ({ exitCode: 0, output, timedOut: false });
  /** `/workspace/worktrees/<id>` as the server sees it on the data volume. */
  const worktreePrd = (world: World, storyId: string): string =>
    path.join(world.config.workspacesDir, world.session.id, 'worktrees', storyId, prdPathFor(world.session.name));
  const logOf = (world: World): string =>
    fs.readFileSync(path.join(world.repoDir, '.chief/prds/add-login/agent.log'), 'utf8');
  const statusIn = (file: string, storyId: string): string | undefined =>
    parsePrd(fs.readFileSync(file, 'utf8')).stories.find((story) => story.id === storyId)?.status;

  /** A runner that makes worktrees the way the container does: a copy of the PRD. */
  function withWorktrees(world: World): { added: string[]; removed: string[] } {
    const added: string[] = [];
    const removed: string[] = [];
    world.runner.addStoryWorktree = (containerId, sessionName, storyId): Promise<void> => {
      added.push(`${containerId} ${sessionName} ${storyId}`);
      const file = worktreePrd(world, storyId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(world.prdFile, file);
      return Promise.resolve();
    };
    world.runner.removeStoryWorktree = (_containerId, _sessionName, storyId): Promise<void> => {
      removed.push(storyId);
      return Promise.resolve();
    };
    return { added, removed };
  }

  function recordingCompletion(): BuildCompletion & { pushes: number } {
    return {
      pushes: 0,
      push(): Promise<void> {
        this.pushes += 1;
        return Promise.resolve();
      },
      complete(): Promise<void> {
        return Promise.resolve();
      },
    };
  }

  it('runs a parallel session story in its own worktree and judges it from there', async () => {
    const world = new World(PRD, 3);
    const { added, removed } = withWorktrees(world);
    const completion = recordingCompletion();
    const builds = serviceFor(world, completion);
    let stopped: Promise<unknown> | null = null;
    world.runner.behaviour = async (invocation): Promise<void> => {
      if (isAnalysis(invocation)) {
        world.runner.result = ok('{"dependencies": {"US-001": [], "US-002": []}}');
        return;
      }
      world.runner.result = ok('');
      const file = worktreePrd(world, 'US-002');
      // The mark went into the worktree's copy; the clone's is left alone.
      assert.equal(statusIn(file, 'US-002'), 'in-progress');
      assert.equal(statusIn(world.prdFile, 'US-002'), 'todo');
      // Done in the worktree's `prd.md` only. No merge exists yet (US-007), so
      // the test stops the build here rather than watching the clone re-run it.
      fs.writeFileSync(file, setStoryStatus(fs.readFileSync(file, 'utf8'), 'US-002', 'done').content);
      world.runner.commit();
      stopped = builds.stop(world.session.id);
      await until('the agent was signalled', () => world.runner.stops.length > 0);
    };

    await builds.start(world.session.id);
    await until('the stop was requested', () => stopped !== null);
    await stopped;

    assert.deepEqual(added, ['container-add-login add-login US-002']);
    const story = world.runner.invocations.find((invocation) => !isAnalysis(invocation));
    assert.ok(story);
    assert.deepEqual(story.story, { storyId: 'US-002', attempt: 1, workingDir: WORKTREE });
    assert.ok(story.prompt.includes(`${WORKTREE}/.chief/prds/add-login/prd.md`));
    assert.ok(story.prompt.includes(`${WORKTREE}/.chief/prds/add-login/progress.md`));
    assert.ok(story.prompt.includes('on the branch `chief-story/add-login/US-002`'));
    assert.match(story.prompt, /commit there, on `chief-story\/add-login\/US-002`/);
    assert.equal(story.prompt.includes(`${CONTAINER_REPO_DIR}/.chief/prds/add-login/prd.md`), false);
    // HEAD before and after, both read in the worktree.
    assert.deepEqual(world.runner.headDirs, [WORKTREE, WORKTREE]);
    // `done` was read from the worktree: the story was pushed and its commit kept.
    assert.equal(completion.pushes, 1);
    assert.equal(world.stories().find((row) => row.storyId === 'US-002')?.commitSha, 'sha-2');
    // A finished story keeps its worktree until it is merged.
    assert.deepEqual(removed, []);
  });

  it('merges each finished story into the session branch and moves on to the next (US-007)', async () => {
    const world = new World(PRD, 3);
    const { added, removed } = withWorktrees(world);
    const completion = recordingCompletion();
    const merges: string[] = [];
    world.runner.mergeStory = (_containerId, _sessionName, storyId, message): Promise<StoryMergeOutcome> => {
      merges.push(message);
      return Promise.resolve({ code: 'merged', mergeSha: `merge-${storyId}` });
    };
    const builds = serviceFor(world, completion);
    world.runner.behaviour = (invocation): void => {
      if (isAnalysis(invocation)) {
        // US-001 needs US-002: the merge of US-002 is what lets it start.
        world.runner.result = ok('{"dependencies": {"US-001": ["US-002"], "US-002": []}}');
        return;
      }
      world.runner.result = ok('');
      const storyId = invocation.story?.storyId ?? '';
      const file = worktreePrd(world, storyId);
      // The worktree of a later story was cut after the earlier merge.
      if (storyId === 'US-001') assert.equal(statusIn(file, 'US-002'), 'done');
      fs.writeFileSync(file, setStoryStatus(fs.readFileSync(file, 'utf8'), storyId, 'done').content);
      world.runner.commit();
    };

    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    // Two story agents and the analysis: no story ran twice.
    assert.equal(world.runner.invocations.length, 3);
    assert.deepEqual(merges, ['Merge US-002 - First story', 'Merge US-001 - Second story']);
    assert.deepEqual(added.map((entry) => entry.split(' ')[2]), ['US-002', 'US-001']);
    assert.deepEqual(removed, ['US-002', 'US-001'], 'each worktree is removed once its story is merged');
    assert.equal(completion.pushes, 2);
    const rows = world.stories();
    assert.deepEqual(
      rows.map((row) => [row.storyId, row.status, row.commitSha, row.mergeSha]),
      [
        ['US-002', 'done', 'sha-2', 'merge-US-002'],
        ['US-001', 'done', 'sha-3', 'merge-US-001'],
      ],
    );
    // The clone's own `prd.md` now says both are done.
    assert.equal(statusIn(world.prdFile, 'US-001'), 'done');
    assert.equal(statusIn(world.prdFile, 'US-002'), 'done');
    assert.match(logOf(world), /US-002: merged into the session branch as merge-US-002/);
  });

  it('sends a story whose merge failed back for another attempt (US-007)', async () => {
    const world = new World(PRD, 3);
    const { removed } = withWorktrees(world);
    const aborted: string[] = [];
    let refuse = true;
    world.runner.mergeStory = (_containerId, _sessionName, storyId): Promise<StoryMergeOutcome> => {
      if (refuse) {
        refuse = false;
        return Promise.resolve({ code: 'conflicted', files: ['src/a.ts'], message: 'CONFLICT' });
      }
      return Promise.resolve({ code: 'merged', mergeSha: `merge-${storyId}` });
    };
    world.runner.abortStoryMerge = (_containerId, _sessionName, storyId): Promise<void> => {
      aborted.push(storyId);
      return Promise.resolve();
    };
    const builds = serviceFor(world);
    world.runner.behaviour = (invocation): void => {
      world.runner.result = isAnalysis(invocation) ? ok('{"dependencies": {"US-001": ["US-002"]}}') : ok('');
      if (isAnalysis(invocation)) return;
      const storyId = invocation.story?.storyId ?? '';
      const file = worktreePrd(world, storyId);
      fs.writeFileSync(file, setStoryStatus(fs.readFileSync(file, 'utf8'), storyId, 'done').content);
      world.runner.commit();
    };

    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    assert.deepEqual(aborted, ['US-002']);
    const attempts = world.runner.invocations.filter((invocation) => !isAnalysis(invocation));
    assert.deepEqual(
      attempts.map((invocation) => invocation.story && [invocation.story.storyId, invocation.story.attempt]),
      [['US-002', 1], ['US-002', 2], ['US-001', 1]],
    );
    assert.deepEqual(removed, ['US-002', 'US-002', 'US-001']);
    assert.match(logOf(world), /US-002: merge conflict in src\/a\.ts\n\[US-002\] US-002: not resolved — retrying on the updated branch/);
  });

  describe('a conflicted merge (US-008)', () => {
    const isResolver = (invocation: AgentInvocation): boolean =>
      invocation.prompt.startsWith(STORY_CONFLICT_PROMPT_HEADING);
    const VERIFIED: VerifyResult = { ok: true, code: 'ok', message: 'Resolved 1 file and committed the merge.', stderr: '' };
    const MARKERS: VerifyResult = {
      ok: false,
      code: 'markers',
      message: 'Conflict markers were left behind in src/a.ts.',
      stderr: '',
    };

    /**
     * A parallel world whose US-002 merge conflicts `conflicts` times, and
     * whose resolution agent's work checks out as `verdict` says.
     */
    function conflicting(conflicts: number, verdict: VerifyResult) {
      const world = new World(PRD, 3);
      const { added, removed } = withWorktrees(world);
      const events: string[] = [];
      const verified: string[][] = [];
      let left = conflicts;
      world.runner.mergeStory = (_containerId, _sessionName, storyId): Promise<StoryMergeOutcome> => {
        if (storyId === 'US-002' && left > 0) {
          left -= 1;
          return Promise.resolve({ code: 'conflicted', files: ['src/a.ts'], message: 'CONFLICT' });
        }
        return Promise.resolve({ code: 'merged', mergeSha: `merge-${storyId}` });
      };
      world.runner.abortStoryMerge = (_containerId, _sessionName, storyId): Promise<void> => {
        events.push(`abort ${storyId}`);
        return Promise.resolve();
      };
      world.runner.verifyStoryMerge = (_containerId, _sessionName, _storyId, files): Promise<VerifyResult> => {
        verified.push([...files]);
        return Promise.resolve(verdict);
      };
      const add = world.runner.addStoryWorktree;
      world.runner.addStoryWorktree = (containerId, sessionName, storyId): Promise<void> => {
        const row = world.stories().find((candidate) => candidate.storyId === storyId);
        events.push(`add ${storyId} (${row?.status ?? 'gone'}, clone ${statusIn(world.prdFile, storyId) ?? 'gone'})`);
        return add?.(containerId, sessionName, storyId) ?? Promise.resolve();
      };
      world.runner.behaviour = (invocation): void => {
        world.runner.result = ok(isAnalysis(invocation) ? '{"dependencies": {"US-001": ["US-002"]}}' : '');
        if (isAnalysis(invocation)) return;
        if (isResolver(invocation)) {
          // The resolution agent's merge commit is the clone's new HEAD.
          world.runner.head = 'sha-resolved';
          return;
        }
        const storyId = invocation.story?.storyId ?? '';
        const file = worktreePrd(world, storyId);
        fs.writeFileSync(file, setStoryStatus(fs.readFileSync(file, 'utf8'), storyId, 'done').content);
        world.runner.commit();
      };
      return { world, added, removed, events, verified };
    }

    const storyAttempts = (world: World): (readonly [string, number] | null)[] =>
      world.runner.invocations
        .filter((invocation) => !isAnalysis(invocation) && !isResolver(invocation))
        .map((invocation) => (invocation.story ? ([invocation.story.storyId, invocation.story.attempt] as const) : null));

    it('has an agent resolve it in the clone, and merges the story', async () => {
      const { world, removed, events, verified } = conflicting(1, VERIFIED);
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await builds.whenIdle(world.session.id);

      assert.equal(world.status(), 'finished');
      const resolvers = world.runner.invocations.filter(isResolver);
      assert.equal(resolvers.length, 1);
      const resolver = resolvers[0];
      assert.ok(resolver);
      assert.deepEqual(resolver.story, { storyId: 'US-002', attempt: 0, workingDir: CONTAINER_REPO_DIR });
      assert.ok(resolver.prompt.includes('As a user, I want the first thing.'), 'the story description');
      assert.ok(resolver.prompt.includes('- `src/a.ts`'), 'the conflicting path');
      assert.equal(resolver.mcpConfigFile, null);
      assert.deepEqual(verified, [['src/a.ts']]);
      // Resolved: no abort, no second attempt.
      assert.equal(events.some((event) => event.startsWith('abort')), false);
      assert.deepEqual(storyAttempts(world), [['US-002', 1], ['US-001', 1]]);
      assert.deepEqual(removed, ['US-002', 'US-001']);
      const row = world.stories().find((candidate) => candidate.storyId === 'US-002');
      assert.equal(row?.status, 'done');
      assert.equal(row?.mergeSha, 'sha-resolved');
      assert.equal(statusIn(world.prdFile, 'US-002'), 'done');
      assert.match(
        logOf(world),
        /US-002: merge conflict in src\/a\.ts\n\[US-002\] US-002: resolved\n\[US-002\] \n\[US-002\] US-002: merged into the session branch as sha-resolved/,
      );
    });

    it('aborts a failed resolution and sends the story back to todo for another attempt', async () => {
      const { world, removed, events } = conflicting(1, MARKERS);
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await builds.whenIdle(world.session.id);

      assert.equal(world.status(), 'finished');
      // Aborted, the worktree removed, and the story back to `todo` before
      // its next attempt cut a fresh worktree off the updated session branch.
      assert.deepEqual(events, [
        'add US-002 (todo, clone todo)',
        'abort US-002',
        'add US-002 (todo, clone todo)',
        'add US-001 (todo, clone todo)',
      ]);
      assert.deepEqual(storyAttempts(world), [['US-002', 1], ['US-002', 2], ['US-001', 1]]);
      assert.deepEqual(removed, ['US-002', 'US-002', 'US-001']);
      assert.equal(world.runner.invocations.filter(isResolver).length, 1);
      assert.match(
        logOf(world),
        /US-002: merge conflict in src\/a\.ts\n\[US-002\] US-002: not resolved — retrying on the updated branch \(Conflict markers were left behind in src\/a\.ts\.\)/,
      );
      assert.match(logOf(world), /US-002: merged into the session branch as merge-US-002/);
    });

    it('aborts a resolution agent that ran out of time without checking its work', async () => {
      const { world, events, verified } = conflicting(1, VERIFIED);
      const behaviour = world.runner.behaviour;
      world.runner.behaviour = (invocation, index): void => {
        void behaviour(invocation, index);
        if (isResolver(invocation)) world.runner.result = { exitCode: null, output: '', timedOut: true };
      };
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await builds.whenIdle(world.session.id);

      assert.equal(world.status(), 'finished');
      assert.deepEqual(verified, [], 'a timed-out resolution is never committed');
      assert.ok(events.includes('abort US-002'));
      assert.ok(world.runner.reapScopes.includes('US-002'), 'the resolution agent was reaped');
      assert.deepEqual(storyAttempts(world), [['US-002', 1], ['US-002', 2], ['US-001', 1]]);
      assert.match(logOf(world), /US-002: not resolved — retrying on the updated branch \(the resolution agent ran out of time\)/);
    });

    it('fails the build on the third merge that cannot be resolved (blocking the story is US-010)', async () => {
      const { world, events } = conflicting(Number.POSITIVE_INFINITY, MARKERS);
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await builds.whenIdle(world.session.id);

      assert.equal(world.status(), 'failed');
      // MAX_RETRIES = 2: the first attempt and two retries, each one merge.
      assert.deepEqual(storyAttempts(world), [['US-002', 1], ['US-002', 2], ['US-002', 3]]);
      assert.equal(events.filter((event) => event === 'abort US-002').length, 3);
      assert.equal(world.runner.invocations.filter(isResolver).length, 3);
      assert.equal(world.stories().find((candidate) => candidate.storyId === 'US-002')?.status, 'todo');
      assert.match(
        world.error() ?? '',
        /^US-002 \("First story"\) could not be finished in 3 attempts\. .*its merge conflicted in src\/a\.ts: Conflict markers were left behind in src\/a\.ts\./,
      );
    });

    it('holds the session when the resolution agent hits the usage limit, without spending an attempt', async () => {
      const { world, events } = conflicting(1, VERIFIED);
      const behaviour = world.runner.behaviour;
      world.runner.behaviour = (invocation, index): void => {
        void behaviour(invocation, index);
        if (isResolver(invocation)) world.runner.result = { exitCode: 1, output: 'Claude AI usage limit reached|1756700000', timedOut: false };
      };
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await builds.whenIdle(world.session.id);

      assert.equal(world.status(), 'waiting');
      assert.ok(events.includes('abort US-002'));
      assert.equal(world.stories().find((candidate) => candidate.storyId === 'US-002')?.status, 'todo');
      assert.deepEqual(storyAttempts(world), [['US-002', 1]]);
    });
  });

  describe('the parallel scheduler (US-009)', () => {
    const THREE = `${PRD}
### US-003: Third story
**Status:** todo
**Priority:** 3
**Description:** As a user, I want the third thing.

**Acceptance Criteria:**
- [ ] It works too
`;

    /**
     * A parallel session whose analysis answers `plan`, and whose story agents
     * each wait on their story's gate and then finish it — unless `onStory`
     * returns a result of its own first. `events` records starts and merges in
     * the order they happened.
     */
    function scheduling(
      prd: string,
      limit: number,
      plan: string,
      onStory: (
        storyId: string,
        invocation: AgentInvocation,
      ) => AgentResult | null | Promise<AgentResult | null> = () => null,
    ) {
      const world = new World(prd, limit);
      const { added, removed } = withWorktrees(world);
      const events: string[] = [];
      const running = new Set<string>();
      const gates = new Map<string, Gate>();
      let peak = 0;
      const gateOf = (storyId: string): Gate => {
        const existing = gates.get(storyId);
        if (existing !== undefined) return existing;
        const created = gate();
        gates.set(storyId, created);
        return created;
      };
      world.runner.mergeStory = (_containerId, _sessionName, storyId): Promise<StoryMergeOutcome> => {
        events.push(`merge ${storyId}`);
        return Promise.resolve({ code: 'merged', mergeSha: `merge-${storyId}` });
      };
      world.runner.behaviour = async (invocation): Promise<AgentResult> => {
        if (isAnalysis(invocation)) return ok(plan);
        const storyId = invocation.story?.storyId ?? '';
        events.push(`start ${storyId}`);
        running.add(storyId);
        peak = Math.max(peak, running.size);
        try {
          const own = await onStory(storyId, invocation);
          if (own !== null) return own;
          await gateOf(storyId).promise;
          // Signalled by a stop or a hold: the agent leaves without finishing.
          if (world.runner.stops.length > 0) return ok('');
          const file = worktreePrd(world, storyId);
          fs.writeFileSync(file, setStoryStatus(fs.readFileSync(file, 'utf8'), storyId, 'done').content);
          world.runner.commit();
          return ok('');
        } finally {
          running.delete(storyId);
        }
      };
      return {
        world,
        added,
        removed,
        events,
        running,
        peak: (): number => peak,
        release: (storyId: string): void => {
          gateOf(storyId).release();
        },
      };
    }

    const statusOf = (world: World, storyId: string): string | undefined =>
      world.stories().find((row) => row.storyId === storyId)?.status;

    it('runs two independent stories at the same time, in one build slot', async () => {
      const { world, added, removed, events, running, release } = scheduling(PRD, 3, '{"dependencies": {}}');
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await until('both agents are running', () => running.size === 2);

      assert.deepEqual(events, ['start US-002', 'start US-001']);
      // Each marked in-progress in its own worktree and in the table; the
      // clone's prd.md is left alone until the merge.
      for (const storyId of ['US-001', 'US-002']) {
        assert.equal(statusIn(worktreePrd(world, storyId), storyId), 'in-progress');
        assert.equal(statusOf(world, storyId), 'in-progress');
        assert.equal(statusIn(world.prdFile, storyId), 'todo');
      }
      // Two agents, one session, one slot.
      assert.deepEqual(builds.slotsInUse().map((slot) => slot.refId), [world.session.id]);
      assert.equal(builds.status(world.session.id).activeBuilds, 1);
      assert.equal(world.status(), 'building');

      release('US-001');
      release('US-002');
      await builds.whenIdle(world.session.id);

      assert.equal(world.status(), 'finished');
      assert.deepEqual([...events].sort(), ['merge US-001', 'merge US-002', 'start US-001', 'start US-002']);
      assert.deepEqual(world.stories().map((row) => [row.storyId, row.status, row.mergeSha]), [
        ['US-002', 'done', 'merge-US-002'],
        ['US-001', 'done', 'merge-US-001'],
      ]);
      // No worktree is left behind.
      assert.deepEqual([...removed].sort(), added.map((entry) => entry.split(' ')[2]).sort());
      // The analysis and one attempt per story, each its own iteration.
      assert.deepEqual(
        world.runner.invocations.filter((invocation) => !isAnalysis(invocation)).map((invocation) => invocation.iteration).sort(),
        [1, 2],
      );
    });

    it("reports each story's dependencies, state and attempts, and the plan, in the build view (US-012)", async () => {
      const { world, events, release } = scheduling(THREE, 3, '{"dependencies": {"US-001": ["US-002"]}}');
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await until('the independent stories are running', () => events.length === 2);
      const view = builds.status(world.session.id);
      assert.equal(view.planSource, 'agent');
      assert.equal(view.planReason, null);
      assert.deepEqual(
        [...view.storyPlan].sort((a, b) => a.storyId.localeCompare(b.storyId)),
        [
          { storyId: 'US-001', dependsOn: ['US-002'], state: 'waiting on dependencies', attempts: 0 },
          { storyId: 'US-002', dependsOn: [], state: 'running', attempts: 0 },
          { storyId: 'US-003', dependsOn: [], state: 'running', attempts: 0 },
        ],
      );

      release('US-003');
      await until('US-003 is merged', () =>
        builds.status(world.session.id).storyPlan.some((entry) => entry.storyId === 'US-003' && entry.state === 'done'),
      );
      release('US-002');
      await until('US-001 started', () => events.includes('start US-001'));
      assert.equal(
        builds.status(world.session.id).storyPlan.find((entry) => entry.storyId === 'US-001')?.state,
        'running',
      );
      release('US-001');
      await builds.whenIdle(world.session.id);
      assert.deepEqual(
        builds.status(world.session.id).storyPlan.map((entry) => entry.state),
        ['done', 'done', 'done'],
      );
    });

    it('holds a dependent story back until its dependency is merged', async () => {
      const { world, events, release } = scheduling(THREE, 3, '{"dependencies": {"US-001": ["US-002"]}}');
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await until('the independent stories are running', () => events.length === 2);
      assert.deepEqual(events, ['start US-002', 'start US-003']);

      // A slot frees, but the only story left still waits on US-002.
      release('US-003');
      await until('US-003 is merged', () => events.includes('merge US-003'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(events.includes('start US-001'), false);
      assert.equal(statusOf(world, 'US-001'), 'todo');

      release('US-002');
      await until('US-001 started', () => events.includes('start US-001'));
      assert.ok(events.indexOf('merge US-002') < events.indexOf('start US-001'));
      // Its worktree was cut after the merge, so it has its dependency's work.
      assert.equal(statusIn(worktreePrd(world, 'US-001'), 'US-002'), 'done');

      release('US-001');
      await builds.whenIdle(world.session.id);
      assert.equal(world.status(), 'finished');
    });

    it('never runs more stories than the limit, and fills a freed place at once', async () => {
      const { world, events, running, peak, release } = scheduling(THREE, 2, '{"dependencies": {}}');
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await until('two agents are running', () => running.size === 2);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(events, ['start US-002', 'start US-001']);

      release('US-001');
      await until('US-003 took the freed place', () => events.includes('start US-003'));
      assert.deepEqual(events, ['start US-002', 'start US-001', 'merge US-001', 'start US-003']);

      release('US-002');
      release('US-003');
      await builds.whenIdle(world.session.id);
      assert.equal(world.status(), 'finished');
      assert.equal(peak(), 2);
    });

    it('spends only the failing story’s retries, and fails once the others are done', async () => {
      const { world, events, release } = scheduling(PRD, 3, '{"dependencies": {}}', (storyId) =>
        // US-002 never gets anywhere; US-001 waits on its gate.
        storyId === 'US-002' ? ok('') : null,
      );
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await until('US-002 used up its retries', () => events.filter((event) => event === 'start US-002').length === 3);
      await new Promise((resolve) => setTimeout(resolve, 20));
      // US-001 is still running, so the run has not ended yet.
      assert.equal(world.status(), 'building');
      assert.equal(events.filter((event) => event === 'start US-001').length, 1);

      release('US-001');
      await builds.whenIdle(world.session.id);

      assert.equal(world.status(), 'failed');
      assert.match(world.error() ?? '', /US-002 \("First story"\) made no progress in 3 attempts/);
      assert.equal(statusOf(world, 'US-001'), 'done');
      assert.equal(statusOf(world, 'US-002'), 'todo');
    });

    it('stops every agent, removes every worktree, and keeps what was merged', async () => {
      const { world, added, removed, events, running, release } = scheduling(THREE, 2, '{"dependencies": {}}');
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await until('two agents are running', () => running.size === 2);
      release('US-002');
      await until('US-003 is running', () => running.has('US-003'));
      assert.ok(events.includes('merge US-002'));

      const stopped = builds.stop(world.session.id);
      await until('the agents were signalled', () => world.runner.stops.length > 0);
      release('US-001');
      release('US-003');
      await stopped;
      await builds.whenIdle(world.session.id);

      assert.equal(world.status(), 'ready');
      // One signal for the whole session, and a session-wide reap after it.
      assert.deepEqual(world.runner.stops, [world.session.id]);
      assert.equal(world.runner.reapScopes.at(-1), undefined);
      assert.equal(statusOf(world, 'US-002'), 'done');
      assert.equal(statusOf(world, 'US-001'), 'todo');
      assert.equal(statusOf(world, 'US-003'), 'todo');
      assert.deepEqual([...removed].sort(), added.map((entry) => entry.split(' ')[2]).sort());
      assert.equal(events.includes('merge US-001') || events.includes('merge US-003'), false);
    });

    it('puts the whole session on the hold when one agent is refused, and stops the others', async () => {
      const { world, added, removed, events, running, release } = scheduling(
        PRD,
        3,
        '{"dependencies": {}}',
        async (storyId) => {
          if (storyId !== 'US-002') return null;
          await until('US-001 is running', () => running.has('US-001'));
          return { exitCode: 1, output: 'Claude AI usage limit reached|1756700000', timedOut: false };
        },
      );
      const builds = serviceFor(world);

      await builds.start(world.session.id);
      await until('the other agent was signalled', () => world.runner.stops.length > 0);
      // The gate stands in for the work a signalled agent walks away from.
      release('US-001');
      await builds.whenIdle(world.session.id);

      assert.equal(world.status(), 'waiting');
      assert.equal(new UsageLimitHold(world.db).until(world.accountId), getSession(world.db, world.session.id)?.waitingUntil);
      assert.equal(statusOf(world, 'US-001'), 'todo');
      assert.equal(statusOf(world, 'US-002'), 'todo');
      assert.deepEqual([...removed].sort(), added.map((entry) => entry.split(' ')[2]).sort());
      assert.equal(events.some((event) => event.startsWith('merge')), false);
    });

    it('moves the whole session to another account when one agent is refused, and finishes there', async () => {
      let other = '';
      const run = scheduling(PRD, 3, '{"dependencies": {}}', async (storyId, invocation) => {
        if (invocation.containerId.endsWith(other)) {
          // On the other account every story is finished.
          const file = worktreePrd(run.world, storyId);
          fs.writeFileSync(file, setStoryStatus(fs.readFileSync(file, 'utf8'), storyId, 'done').content);
          run.world.runner.commit();
          return ok('');
        }
        if (storyId !== 'US-002') return null;
        await until('US-001 is running', () => run.running.has('US-001'));
        return REFUSED;
      });
      const { world, events, release } = run;
      other = createClaudeAccount(world.db, { authMethod: 'claude.ai' }).id;
      const builds = routedServiceFor(world);

      await builds.start(world.session.id);
      await until('the other agent was signalled', () => world.runner.stops.length > 0);
      release('US-001');
      await builds.whenIdle(world.session.id);

      assert.equal(world.status(), 'finished');
      assert.equal(getSession(world.db, world.session.id)?.waitingUntil, null);
      // Both stories ran twice — on the first account, then on the other —
      // and were merged once, from the other.
      assert.equal(events.filter((event) => event === 'start US-002').length, 2);
      assert.equal(events.filter((event) => event === 'start US-001').length, 2);
      assert.deepEqual(events.filter((event) => event.startsWith('merge')).sort(), ['merge US-001', 'merge US-002']);
      const stories = world.runner.invocations.filter((invocation) => !isAnalysis(invocation));
      assert.deepEqual(
        stories.map((invocation) => invocation.containerId.endsWith(other)),
        [false, false, true, true],
      );
      // The iterations the hold cut short were given back.
      assert.deepEqual(stories.slice(2).map((invocation) => invocation.iteration).sort(), [1, 2]);
      assert.equal(new UsageLimitHold(world.db).active(world.accountId), true);
    });

    describe('one story failing or asking (US-010)', () => {
      const FOUR = `${THREE}
### US-004: Fourth story
**Status:** todo
**Priority:** 4
**Description:** As a user, I want the fourth thing.

**Acceptance Criteria:**
- [ ] It works as well
`;

      /**
       * The container side of a parallel run's questions: each story asks from
       * its own directory, so a request is only listed for the directory of
       * the story that wrote it.
       */
      class StoryAskingContainer extends AskingContainer {
        private readonly byDir = new Map<string, Record<string, unknown>[]>();
        /** The request id each story asked under. */
        readonly ids = new Map<string, string>();

        askFrom(storyId: string, question: string): void {
          const id = randomUUID();
          this.ids.set(storyId, id);
          this.byDir.set(storyAskDir(storyId), [{ id, question, createdAt: new Date().toISOString() }]);
        }

        override runExec(container: string, spec: ExecSpec): Promise<ExecOutput> {
          const command = spec.cmd.join(' ');
          if (!command.includes('.request')) return super.runExec(container, spec);
          const requests = [...this.byDir].filter(([dir]) => command.includes(`${dir}/*.request`)).flatMap(([, list]) => list);
          const stdout = requests.map((request) => `${JSON.stringify(request)}\n`).join('');
          return Promise.resolve({ exitCode: 0, stdout, stderr: '', timedOut: false });
        }
      }

      const watcherFor = (world: World, container: AskingContainer): DecisionWatcher =>
        new DecisionWatcher({ db: world.db, docker: container, timeoutMs: 60_000, discoveryMs: 500, pollMs: 5 });

      /** Story `asker` asks one question, then waits on its gate like the rest. */
      const askingStory =
        (world: World, container: StoryAskingContainer, asker: string) =>
        async (storyId: string, invocation: AgentInvocation): Promise<null> => {
          if (storyId !== asker) return null;
          assert.equal(invocation.mcpConfigFile, storyMcpConfigFile(storyId));
          invocation.deadline?.start(() => undefined);
          container.askFrom(storyId, `Which way for ${storyId}?`);
          invocation.onToolCall?.({ name: ASK_OPERATOR_TOOL, input: {} });
          await until('the question is recorded', () => world.status() === 'deciding');
          return null;
        };

      it('lets another story finish and merge while one waits on a question', async () => {
        const container = new StoryAskingContainer();
        const run = scheduling(PRD, 3, '{"dependencies": {}}', (storyId, invocation) =>
          askingStory(run.world, container, 'US-002')(storyId, invocation),
        );
        const { world } = run;
        const decisions = watcherFor(world, container);
        const builds = serviceFor(world, undefined, decisions);

        await builds.start(world.session.id);
        await until('US-002 waits on its question', () => decisions.waitingStories(world.session.id).length === 1);
        const asker = world.runner.invocations.find((invocation) => invocation.story?.storyId === 'US-002');
        assert.equal(asker?.deadline?.isRunning, false, 'the waiting agent’s clock is stopped');

        run.release('US-001');
        await until('US-001 is merged', () => statusOf(world, 'US-001') === 'done');
        assert.equal(world.status(), 'deciding', 'still deciding: the question is open');
        const view = builds.status(world.session.id);
        assert.deepEqual(
          view.decisions.map((decision) => [decision.id, decision.storyId, decision.waiting]),
          [[container.ids.get('US-002'), 'US-002', true]],
        );
        assert.equal(statusOf(world, 'US-002'), 'in-progress', 'the waiting story keeps its worktree');
        assert.equal(run.removed.includes('US-002'), false);

        const answered = await builds.answerDecision(world.session.id, 'The first way.', container.ids.get('US-002'));
        assert.equal(answered.status, 'building');
        assert.deepEqual(answered.decisions, []);
        assert.equal(asker?.deadline?.isRunning, true, 'working again, so its clock runs again');
        assert.deepEqual(container.answers, [{ id: container.ids.get('US-002'), answered: true, answer: 'The first way.' }]);

        run.release('US-002');
        await builds.whenIdle(world.session.id);
        assert.equal(world.status(), 'finished');
      });

      it('gives a waiting story’s place to another, and starts nothing more until it is below the limit again', async () => {
        const container = new StoryAskingContainer();
        const run = scheduling(FOUR, 2, '{"dependencies": {}}', (storyId, invocation) =>
          askingStory(run.world, container, 'US-002')(storyId, invocation),
        );
        const { world } = run;
        const decisions = watcherFor(world, container);
        const builds = serviceFor(world, undefined, decisions);

        await builds.start(world.session.id);
        // US-002 and US-001 start; US-002's question frees its place for US-003.
        await until('US-003 took the waiting story’s place', () => run.events.includes('start US-003'));
        assert.deepEqual(run.events, ['start US-002', 'start US-001', 'start US-003']);
        assert.equal(run.running.size, 3);
        assert.equal(world.status(), 'deciding');
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(run.events.includes('start US-004'), false, 'two count, and the limit is 2');

        // Answered: US-002 counts again, so three are active against a limit
        // of 2. Nothing is stopped, and nothing new starts.
        await builds.answerDecision(world.session.id, 'Go.', container.ids.get('US-002'));
        assert.equal(world.status(), 'building');
        run.release('US-001');
        await until('US-001 is merged', () => run.events.includes('merge US-001'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(run.events.includes('start US-004'), false, 'still two active: not below the limit');
        assert.equal(world.runner.stops.length, 0);

        run.release('US-003');
        await until('US-004 started once a place was free', () => run.events.includes('start US-004'));
        run.release('US-002');
        run.release('US-004');
        await builds.whenIdle(world.session.id);
        assert.equal(world.status(), 'finished');
      });

      it('blocks a story that used up its retries, never starts its dependents, and fails once the rest is merged; Retry resumes', async () => {
        let stuck = true;
        const run = scheduling(THREE, 3, '{"dependencies": {"US-003": ["US-002"]}}', (storyId) =>
          storyId === 'US-002' && stuck ? ok('Could not find the session store.') : null,
        );
        const { world, events } = run;
        const builds = serviceFor(world);

        await builds.start(world.session.id);
        await until('US-002 is blocked', () => events.filter((event) => event === 'start US-002').length === 3);
        await new Promise((resolve) => setTimeout(resolve, 20));
        // US-001 is still running, so the session has not failed yet, and the
        // story that waits on the blocked one was never started.
        assert.equal(world.status(), 'building');
        assert.equal(events.includes('start US-003'), false);

        run.release('US-001');
        await builds.whenIdle(world.session.id);
        assert.equal(world.status(), 'failed');
        assert.match(world.error() ?? '', /US-002 \("First story"\) made no progress in 3 attempts/);
        assert.match(world.error() ?? '', /Could not find the session store\./);
        assert.equal(statusOf(world, 'US-001'), 'done');
        assert.equal(events.includes('start US-003'), false);
        const analyses = world.runner.invocations.filter(isAnalysis).length;

        // Retry: US-001 stays done, US-002 has a fresh budget, and the plan is
        // reused rather than analysed again.
        stuck = false;
        await builds.start(world.session.id);
        await until('US-002 is running again', () => run.running.has('US-002'));
        assert.equal(statusOf(world, 'US-001'), 'done');
        run.release('US-002');
        await until('US-003 started after its dependency was merged', () => events.includes('start US-003'));
        run.release('US-003');
        await builds.whenIdle(world.session.id);

        assert.equal(world.status(), 'finished');
        assert.equal(world.runner.invocations.filter(isAnalysis).length, analyses);
        assert.equal(events.filter((event) => event === 'start US-001').length, 1);
        assert.equal(events.filter((event) => event === 'start US-002').length, 4);
      });

      it('lets the running agents finish when the iteration cap is reached, then fails', async () => {
        // The cap is at least MIN_ITERATIONS; US-002 spends it while US-001 runs.
        let left = 0;
        const run = scheduling(PRD, 3, '{"dependencies": {}}', (storyId) => {
          if (storyId !== 'US-002') return null;
          left += 1;
          // Progress every time (a commit, no status change), so retries never run out.
          world.runner.commit();
          return ok('');
        });
        const { world, events } = run;
        const builds = serviceFor(world);

        await builds.start(world.session.id);
        await until('the cap is reached', () => left > 0 && builds.status(world.session.id).iteration >= builds.status(world.session.id).maxIterations);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(world.status(), 'building', 'US-001 is still running');

        run.release('US-001');
        await builds.whenIdle(world.session.id);
        assert.equal(world.status(), 'failed');
        assert.match(world.error() ?? '', /The build was stopped after \d+ iterations/);
        assert.equal(statusOf(world, 'US-001'), 'done');
        assert.ok(events.includes('merge US-001'));
      });
    });

    it('cleans up what a restart left behind and resumes with the stored plan (US-011)', async () => {
      // Before the restart: US-002 was merged, US-001 and US-003 were running
      // in their worktrees, US-001's merge had stopped half-way, and US-003
      // was waiting on a question.
      const run = scheduling(THREE, 3, 'the analysis must not run again');
      const { world, events, running, release } = run;
      world.markDone('US-002');
      world.sync();
      updateStory(world.db, world.session.id, 'US-002', { mergeSha: 'merge-US-002' });
      updateStory(world.db, world.session.id, 'US-001', { status: 'in-progress', commitSha: 'only-on-its-branch' });
      updateStory(world.db, world.session.id, 'US-003', { status: 'in-progress' });
      replaceDependencyPlan(
        world.db,
        world.session.id,
        new Map([
          ['US-001', ['US-002']],
          ['US-003', ['US-002']],
        ]),
        'agent',
        null,
        ['US-001', 'US-002', 'US-003'],
      );
      const question = askDecision(world.db, {
        id: randomUUID(),
        sessionId: world.session.id,
        storyId: 'US-003',
        iteration: 3,
        question: 'Which way?',
      });
      const worktrees = path.join(world.config.workspacesDir, world.session.id, 'worktrees');
      for (const storyId of ['US-001', 'US-003']) {
        fs.mkdirSync(path.dirname(worktreePrd(world, storyId)), { recursive: true });
        fs.writeFileSync(worktreePrd(world, storyId), setStoryStatus(THREE, storyId, 'in-progress').content);
      }
      updateSession(world.db, world.session.id, { status: 'building' });

      const order: string[] = [];
      world.runner.recoverStoryWorkspaces = (_containerId, sessionName): Promise<StoryWorkspaceRecovery> => {
        // After the sweep, before anything else.
        order.push(`recover ${sessionName}`);
        assert.deepEqual(world.runner.reapScopes, [undefined], 'the session-wide sweep came first');
        assert.equal(world.runner.invocations.length, 0);
        assert.equal(run.added.length, 0);
        fs.rmSync(worktrees, { recursive: true, force: true });
        return Promise.resolve({
          abortedMerge: true,
          worktrees: ['US-001', 'US-003'],
          branches: [`chief-story/${sessionName}/US-001`, `chief-story/${sessionName}/US-003`],
          error: null,
        });
      };
      const builds = serviceFor(world, undefined, new DecisionWatcher({ db: world.db, docker: new AskingContainer() }));

      assert.equal(await builds.resumeOrphaned(), 1);
      await until('both reset stories are running again', () => running.size === 2);

      assert.deepEqual(order, [`recover ${world.session.name}`]);
      // Both started over, from the session branch, in fresh worktrees.
      assert.deepEqual([...events].sort(), ['start US-001', 'start US-003']);
      assert.deepEqual(run.added.map((entry) => entry.split(' ')[2]).sort(), ['US-001', 'US-003']);
      for (const storyId of ['US-001', 'US-003']) {
        assert.equal(statusIn(worktreePrd(world, storyId), 'US-002'), 'done', `${storyId} starts from the merged work`);
      }
      // The open question went with the agent that asked it.
      assert.deepEqual(
        listDecisions(world.db, world.session.id).map((decision) => [decision.id, decision.status]),
        [[question.id, 'abandoned']],
      );
      assert.equal(world.status(), 'building');
      // The stored plan carried on: no second analysis, and it is unchanged.
      assert.equal(world.runner.invocations.filter(isAnalysis).length, 0);
      assert.equal(getDependencyPlanOrigin(world.db, world.session.id).source, 'agent');
      assert.match(logOf(world), /Recovered what the previous run left behind:\n- aborted the story merge that was in progress in the clone\n- removed the worktrees of US-001, US-003\n/);
      assert.match(logOf(world), /- back to todo, starting again from the session branch: US-001, US-003\n/);

      release('US-001');
      release('US-003');
      await builds.whenIdle(world.session.id);
      assert.equal(world.status(), 'finished');
      assert.deepEqual(world.stories().map((row) => [row.storyId, row.status, row.mergeSha]), [
        ['US-002', 'done', 'merge-US-002'],
        ['US-001', 'done', 'merge-US-001'],
        ['US-003', 'done', 'merge-US-003'],
      ]);
    });
  });

  it('gives every attempt its own pid file, reaps only that story, and removes an abandoned worktree', async () => {
    const world = new World(PRD, 3);
    const { added, removed } = withWorktrees(world);
    const builds = serviceFor(world);
    world.runner.behaviour = (invocation): void => {
      world.runner.result = isAnalysis(invocation)
        ? ok('{"dependencies": {}}')
        : { exitCode: null, output: '', timedOut: true };
    };

    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'failed');
    const attempts = world.runner.invocations.filter((invocation) => !isAnalysis(invocation));
    assert.deepEqual(
      attempts.map((invocation) => invocation.story),
      [1, 2, 3].map((attempt) => ({ storyId: 'US-002', attempt, workingDir: WORKTREE })),
    );
    // Every attempt starts from a fresh worktree, and every one is abandoned.
    assert.equal(added.length, 3);
    assert.deepEqual(removed, ['US-002', 'US-002', 'US-002']);
    // The timed-out agents were reaped one story at a time; the sweep before
    // the run (and the analysis, which did not time out) is session-wide.
    assert.deepEqual(
      world.runner.reapScopes.filter((scope) => scope !== undefined),
      ['US-002', 'US-002', 'US-002'],
    );
  });

  it('creates no worktree with a limit of 1', async () => {
    const world = new World(PRD, 1);
    const { added } = withWorktrees(world);
    const builds = serviceFor(world);
    world.runner.behaviour = (invocation): void => {
      world.markDone(/"id": "(US-\d+)"/.exec(invocation.prompt)?.[1] ?? '');
      world.runner.commit();
    };

    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    assert.deepEqual(added, []);
    for (const invocation of world.runner.invocations) {
      assert.equal(invocation.story, null);
      assert.ok(invocation.prompt.includes(`${CONTAINER_REPO_DIR}/.chief/prds/add-login/prd.md`));
      assert.equal(invocation.prompt.includes('## chief-web: your worktree'), false);
    }
    assert.ok(world.runner.headDirs.every((dir) => dir === undefined));
  });

  it('adds the worktree off HEAD in the clone, after removing any leftover', () => {
    const spec = addStoryWorktreeSpec('add-login', 'US-002');
    const script = spec.cmd[2] ?? '';
    assert.equal(spec.workingDir, CONTAINER_REPO_DIR);
    assert.deepEqual(spec.env, [
      `CHIEF_WORKTREE=${WORKTREE}`,
      'CHIEF_STORY_BRANCH=chief-story/add-login/US-002',
      'CHIEF_WORKTREES=/workspace/worktrees',
      'CHIEF_PRD_DIR=.chief/prds/add-login',
      'CHIEF_EXCLUDE=/worktrees/',
      'CHIEF_WARM=/workspace/warm',
    ]);
    const add = script.indexOf('git worktree add "$CHIEF_WORKTREE" -b "$CHIEF_STORY_BRANCH" "$base"');
    assert.ok(add > 0);
    assert.ok(script.includes('base=$(git rev-parse --verify HEAD)'));
    assert.ok(script.indexOf('git worktree remove --force "$CHIEF_WORKTREE"') < add);
    assert.ok(script.indexOf('git branch -D "$CHIEF_STORY_BRANCH"') < add);
    assert.match(script, /\.git\/info\/exclude/);

    const remove = removeStoryWorktreeSpec('add-login', 'US-002');
    assert.equal(remove.workingDir, CONTAINER_REPO_DIR);
    assert.deepEqual(remove.env, spec.env.slice(0, 2));
    assert.match(remove.cmd[2] ?? '', /git worktree remove --force "\$CHIEF_WORKTREE"/);
    assert.match(remove.cmd[2] ?? '', /git branch -D "\$CHIEF_STORY_BRANCH"/);
    assert.equal((remove.cmd[2] ?? '').includes('CHIEF_WARM'), false, 'an abandoned attempt keeps nothing');

    const keep = removeStoryWorktreeSpec('add-login', 'US-002', { keepWarm: true });
    assert.equal(WARM_DIR, '/workspace/warm');
    assert.deepEqual(keep.env, [
      ...spec.env.slice(0, 2),
      'CHIEF_WARM=/workspace/warm',
      `CHIEF_WARM_PATHS=${WARM_PATHS.join(' ')}`,
    ]);
    const keepScript = keep.cmd[2] ?? '';
    assert.ok(keepScript.indexOf('$CHIEF_WARM_PATHS') < keepScript.indexOf('git worktree remove --force'));
  });

  it('really makes, re-makes and removes a worktree with git', () => {
    // The scripts run against a real repository, with `/workspace` moved to a
    // temporary directory: the one thing a spec assertion cannot show is that
    // the shell does what it says.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-worktree-'));
    tempDirs.push(root);
    const repo = path.join(root, 'repo');
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'chief/add-login');
    git('-c', 'user.email=chief@example.com', '-c', 'user.name=chief', 'commit', '-q', '--allow-empty', '-m', 'init');
    const prdDir = path.join(repo, '.chief/prds/add-login');
    fs.mkdirSync(prdDir, { recursive: true });
    fs.writeFileSync(path.join(prdDir, 'prd.md'), PRD);
    fs.writeFileSync(path.join(prdDir, 'progress.md'), '## Codebase Patterns\n');
    fs.writeFileSync(path.join(prdDir, 'agent.log'), 'live\n');
    const run = (spec: ExecSpec): void => {
      const env = Object.fromEntries(
        (spec.env ?? []).map((entry) => {
          const [key = '', value = ''] = entry.split(/=(.*)/s);
          return [key, value.replace('/workspace/', `${root}/`)];
        }),
      );
      execFileSync(spec.cmd[0] ?? '', spec.cmd.slice(1), { cwd: repo, env: { ...process.env, ...env }, stdio: 'pipe' });
    };
    const worktree = path.join(root, 'worktrees/US-002');

    run(addStoryWorktreeSpec('add-login', 'US-002'));
    // A leftover with the same name is replaced, not an error.
    fs.writeFileSync(path.join(worktree, 'half-finished.txt'), 'x');
    run(addStoryWorktreeSpec('add-login', 'US-002'));

    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: worktree, encoding: 'utf8' }).trim(), 'chief-story/add-login/US-002');
    assert.equal(fs.existsSync(path.join(worktree, 'half-finished.txt')), false);
    assert.equal(fs.readFileSync(path.join(worktree, '.chief/prds/add-login/prd.md'), 'utf8'), PRD);
    assert.ok(fs.existsSync(path.join(worktree, '.chief/prds/add-login/progress.md')));
    assert.equal(fs.existsSync(path.join(worktree, '.chief/prds/add-login/agent.log')), false);
    const exclude = fs.readFileSync(path.join(repo, '.git/info/exclude'), 'utf8').split('\n');
    assert.equal(exclude.filter((line) => line === '/worktrees/').length, 1, 'added once, however often it runs');

    run(removeStoryWorktreeSpec('add-login', 'US-002'));
    assert.equal(fs.existsSync(worktree), false);
    assert.equal(git('branch', '--list', 'chief-story/*').trim(), '');
  });

  it("hands a merged story's ignored dependencies and caches to the next worktree, and nothing else", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-warm-'));
    tempDirs.push(root);
    const repo = path.join(root, 'repo');
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    const write = (file: string, text: string): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'chief/add-login');
    // As a Laravel app has it: vendor/ ignored, a directory-only pattern for
    // node_modules/, and storage/framework/cache/ tracked for its .gitignore
    // files while what tools put in it is ignored.
    write(path.join(repo, '.gitignore'), '/vendor\nnode_modules/\n');
    write(path.join(repo, 'storage/framework/cache/.gitignore'), '*\n!data/\n!.gitignore\n');
    write(path.join(repo, 'storage/framework/cache/data/.gitignore'), '*\n!.gitignore\n');
    write(path.join(repo, 'app.php'), '<?php\n');
    git('add', '-A');
    git('-c', 'user.email=chief@example.com', '-c', 'user.name=chief', 'commit', '-q', '-m', 'init');
    const run = (spec: ExecSpec): string => {
      const env = Object.fromEntries(
        (spec.env ?? []).map((entry) => {
          const [key = '', value = ''] = entry.split(/=(.*)/s);
          return [key, value.replace('/workspace/', `${root}/`)];
        }),
      );
      return execFileSync(spec.cmd[0] ?? '', spec.cmd.slice(1), {
        cwd: repo,
        env: { ...process.env, ...env },
        encoding: 'utf8',
        stdio: 'pipe',
      });
    };
    const warm = path.join(root, 'warm');
    const kept = (): string[] => (fs.existsSync(warm) ? fs.readdirSync(warm).sort() : []);
    const first = path.join(root, 'worktrees/US-001');
    const second = path.join(root, 'worktrees/US-002');

    // The first story starts cold: there is nothing to take yet.
    assert.equal(run(addStoryWorktreeSpec('add-login', 'US-001')).includes('warm '), false);
    write(path.join(first, 'vendor/autoload.php'), 'autoload');
    write(path.join(first, 'node_modules/left-pad/index.js'), 'pad');
    write(path.join(first, 'storage/framework/cache/check-changed/phpstan/resultCache.php'), 'cache');
    write(path.join(first, 'storage/framework/cache/data/ab/cd'), 'app cache');
    write(path.join(first, 'notes.txt'), 'untracked, not ignored');
    write(path.join(first, 'app.php'), '<?php // edited\n');

    run(removeStoryWorktreeSpec('add-login', 'US-001', { keepWarm: true }));
    assert.equal(fs.existsSync(first), false);
    assert.equal(git('branch', '--list', 'chief-story/*').trim(), '');
    const [copy, ...more] = kept();
    assert.match(copy ?? '', /^\d+-US-001$/);
    assert.deepEqual(more, []);
    assert.deepEqual(fs.readFileSync(path.join(warm, copy ?? '', 'paths'), 'utf8').trim().split('\n'), [
      'vendor',
      'node_modules',
      'storage/framework/cache/check-changed',
    ]);

    const carried = run(addStoryWorktreeSpec('add-login', 'US-002'))
      .split('\n')
      .filter((line) => line.startsWith('warm '));
    assert.deepEqual(carried, ['warm vendor', 'warm node_modules', 'warm storage/framework/cache/check-changed']);
    assert.equal(fs.readFileSync(path.join(second, 'vendor/autoload.php'), 'utf8'), 'autoload');
    assert.equal(fs.readFileSync(path.join(second, 'node_modules/left-pad/index.js'), 'utf8'), 'pad');
    assert.equal(
      fs.readFileSync(path.join(second, 'storage/framework/cache/check-changed/phpstan/resultCache.php'), 'utf8'),
      'cache',
    );
    // Tracked files come from the branch, and nothing that was not ignored came along.
    assert.equal(fs.readFileSync(path.join(second, 'app.php'), 'utf8'), '<?php\n');
    assert.equal(fs.existsSync(path.join(second, 'notes.txt')), false);
    assert.equal(fs.existsSync(path.join(second, 'storage/framework/cache/data/ab')), false);
    assert.ok(fs.existsSync(path.join(second, 'storage/framework/cache/data/.gitignore')));
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: second, encoding: 'utf8' }), '');
    assert.deepEqual(kept(), [], 'the copy is used up, not shared');

    // An abandoned attempt keeps nothing.
    run(removeStoryWorktreeSpec('add-login', 'US-002'));
    assert.deepEqual(kept(), []);

    // Of two stories merged one after the other, only the newer copy is kept.
    for (const storyId of ['US-003', 'US-004']) {
      run(addStoryWorktreeSpec('add-login', storyId));
      write(path.join(root, 'worktrees', storyId, 'vendor/autoload.php'), storyId);
    }
    run(removeStoryWorktreeSpec('add-login', 'US-003', { keepWarm: true }));
    run(removeStoryWorktreeSpec('add-login', 'US-004', { keepWarm: true }));
    assert.equal(kept().length, 1);
    assert.match(kept()[0] ?? '', /-US-004$/);
    run(addStoryWorktreeSpec('add-login', 'US-005'));
    assert.equal(fs.readFileSync(path.join(root, 'worktrees/US-005/vendor/autoload.php'), 'utf8'), 'US-004');
  });

  describe('through the container', () => {
    let daemon: FakeDockerDaemon;
    let docker: DockerApi;

    before(async () => {
      daemon = await FakeDockerDaemon.start();
      daemon.addContainer({ id: 'container-1', name: 'chief-web-add-login' });
      docker = new DockerApi(daemon.socketPath);
    });

    after(async () => {
      await daemon.close();
    });

    it("execs a story's agent in its worktree, under the story's own pid file", async () => {
      await createAgentRunner(docker).run({
        sessionId: 'session-1',
        containerId: 'container-1',
        iteration: 4,
        prompt: 'do the thing',
        timeoutMs: 5000,
        story: { storyId: 'US-002', attempt: 2, workingDir: WORKTREE },
      });
      const exec = lastAgentExec(daemon);
      assert.ok(exec);
      assert.equal(exec.workingDir, WORKTREE);
      assert.ok((exec.cmd[2] ?? '').includes(`> ${storyAgentPidFile('session-1', 'US-002', 2)};`));
      assert.equal(storyAgentPidFile('session-1', 'US-002', 2), '/tmp/.chief-build/session-1-US-002-2.pid');
    });

    it('creates and removes worktrees, and reads HEAD, in the right directories', async () => {
      const runner = createAgentRunner(docker);
      assert.ok(runner.addStoryWorktree && runner.removeStoryWorktree);
      const before = daemon.execs().length;
      await runner.addStoryWorktree('container-1', 'add-login', 'US-002');
      await runner.headSha('container-1', WORKTREE);
      await runner.removeStoryWorktree('container-1', 'add-login', 'US-002');

      const [add, head, remove] = daemon.execs().slice(before);
      assert.equal(add?.workingDir, CONTAINER_REPO_DIR);
      assert.ok(add?.cmd.join(' ').includes('git worktree add "$CHIEF_WORKTREE" -b "$CHIEF_STORY_BRANCH"'));
      assert.ok(add?.env.includes(`CHIEF_WORKTREE=${WORKTREE}`));
      assert.ok(add?.env.includes('CHIEF_STORY_BRANCH=chief-story/add-login/US-002'));
      assert.deepEqual(head?.cmd, ['git', 'rev-parse', 'HEAD']);
      assert.equal(head?.workingDir, WORKTREE);
      assert.equal(remove?.workingDir, CONTAINER_REPO_DIR);
      assert.ok(remove?.cmd.join(' ').includes('git worktree remove --force "$CHIEF_WORKTREE"'));
    });

    it('rejects when the worktree could not be made', async () => {
      daemon.onExec = () => ({ stdout: '', stderr: 'fatal: invalid reference\n', exitCode: 128 });
      await assert.rejects(
        createAgentRunner(docker).addStoryWorktree?.('container-1', 'add-login', 'US-002') ?? Promise.resolve(),
        /creating the worktree of US-002 failed \(exit 128\): fatal: invalid reference/,
      );
      daemon.onExec = null;
    });

    it("stops and reaps one story's agents without touching the others", async () => {
      const before = daemon.execs().length;
      await createAgentRunner(docker).stop('session-1', 'container-1', 'US-002');
      daemon.onExec = () => ({ stdout: `${AGENT_SIGNALLED}\n`, exitCode: 0 });
      await createAgentRunner(docker, 5).reap('session-1', 'container-1', 'US-002');
      daemon.onExec = null;

      const scripts = daemon.execs().slice(before).map((exec) => exec.cmd[2] ?? '');
      assert.equal(scripts.length, 3);
      for (const script of scripts) {
        assert.ok(script.includes('for file in /tmp/.chief-build/session-1-US-002-*.pid; do'), script);
      }
      // Without a story it is still the whole session: the restart sweep.
      assert.ok((agentSignalSpec('session-1', 'TERM').cmd[2] ?? '').includes('/tmp/.chief-build/session-1*.pid'));
    });
  });
});

describe('the test story in the build loop (docs/testing.md)', () => {
  /** US-001 at 2 and TEST-001 at 1: the test story must still run last. */
  const TESTED_PRD = `# PRD: Demo

## Introduction

A feature with a test story.

### TEST-001: Test the change in the running app
**Status:** todo
**Priority:** 1
**Description:** As the reviewer, I want it tried.

**Acceptance Criteria:**
- [ ] Every scenario has a screenshot, and the test report is written

### US-001: Build it
**Status:** todo
**Priority:** 2
**Description:** As a user, I want it.

**Acceptance Criteria:**
- [ ] It works
`;

  /** Records the loop's calls; the environment always starts. */
  class FakeTestRuns implements TestRunHooks {
    readonly calls: string[] = [];
    readonly attempts: number[] = [];
    failPrepare = false;
    private runs = 0;
    prepare(start: TestRunStart): Promise<PreparedTestRun> {
      this.calls.push(`prepare ${start.story.storyId} in ${start.workingDir}`);
      if (this.failPrepare) return Promise.reject(new Error('docker is down'));
      return Promise.resolve({
        env: ['DOCKER_HOST=tcp://127.0.0.1:2375'],
        mcpServers: { playwright: { type: 'stdio', command: 'playwright-mcp', args: [] } },
        prompt: (browser) => `\n\n## TEST SECTION browser=${String(browser)}`,
        dockerStarted: true,
        attempt: ++this.runs,
      });
    }
    finish(finish: TestRunFinish): Promise<null> {
      this.calls.push(`finish ${finish.story.storyId}`);
      this.attempts.push(finish.prepared.attempt);
      return Promise.resolve(null);
    }
    discard(sessionId: string): Promise<void> {
      this.calls.push(`discard ${sessionId}`);
      return Promise.resolve();
    }
  }

  const storyOf = (invocation: AgentInvocation) => /"id": "([A-Z]+-\d+)"/.exec(invocation.prompt)?.[1] ?? '';

  function testedService(world: World, testRuns: FakeTestRuns) {
    return createBuildService(
      world.config,
      world.db,
      world.containers,
      world.runner,
      undefined,
      createBuildLogStore(world.config, world.db),
      undefined,
      null,
      null,
      testRuns,
    );
  }

  it('runs the test story last, with Docker, its prompt section and an hour at least', async () => {
    const world = new World(TESTED_PRD);
    const testRuns = new FakeTestRuns();
    world.runner.behaviour = (invocation) => {
      world.markDone(storyOf(invocation));
      world.runner.commit();
    };
    const builds = testedService(world, testRuns);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.error(), null);
    assert.equal(world.status(), 'finished');
    const [build, test] = world.runner.invocations;
    assert.deepEqual([build, test].map((invocation) => invocation && storyOf(invocation)), ['US-001', 'TEST-001']);

    assert.equal(build?.env ?? null, null);
    assert.doesNotMatch(build?.prompt ?? '', /TEST SECTION/);
    assert.deepEqual(test?.env, ['DOCKER_HOST=tcp://127.0.0.1:2375']);
    assert.match(test?.prompt ?? '', /TEST SECTION browser=false/, 'no decisions, so no MCP config and no browser');
    assert.ok((test?.timeoutMs ?? 0) >= TEST_STORY_MIN_TIMEOUT_MS);
    assert.ok((build?.timeoutMs ?? Infinity) < TEST_STORY_MIN_TIMEOUT_MS);

    assert.deepEqual(testRuns.calls, [
      `prepare TEST-001 in ${CONTAINER_REPO_DIR}`,
      'finish TEST-001',
      `discard ${world.session.id}`,
    ]);
  });

  it('finishes every attempt of a test story that is retried, also one that committed a fix', async () => {
    const world = new World(TESTED_PRD);
    const testRuns = new FakeTestRuns();
    let testAttempts = 0;
    world.runner.behaviour = (invocation) => {
      const id = storyOf(invocation);
      // The first test attempt finds a bug, commits a fix and leaves the story open.
      if (id !== 'TEST-001' || ++testAttempts > 1) world.markDone(id);
      world.runner.commit();
    };
    const builds = testedService(world, testRuns);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    assert.deepEqual(testRuns.attempts, [1, 2]);
    assert.equal(testRuns.calls.filter((call) => call.startsWith('prepare')).length, 2);
  });

  it('still runs the test story when its environment cannot be prepared', async () => {
    const world = new World(TESTED_PRD);
    const testRuns = new FakeTestRuns();
    testRuns.failPrepare = true;
    world.runner.behaviour = (invocation) => {
      world.markDone(storyOf(invocation));
      world.runner.commit();
    };
    const builds = testedService(world, testRuns);
    await builds.start(world.session.id);
    await builds.whenIdle(world.session.id);

    assert.equal(world.status(), 'finished');
    const test = world.runner.invocations.at(-1);
    assert.equal(test && storyOf(test), 'TEST-001');
    assert.equal(test?.env ?? null, null);
    assert.doesNotMatch(test?.prompt ?? '', /TEST SECTION/);
    assert.ok(!testRuns.calls.includes('finish TEST-001'), 'nothing prepared, nothing to finish');
  });
});

describe('a session built after another one (docs/sessions.md#building-after-another-session)', () => {
  function stackedWorld(prepare?: (session: Session) => Promise<Session>) {
    const world = new World();
    const parent = world.session;
    const child = updateSession(world.db, world.addSession('add-logout').id, { parentSessionId: parent.id }) ?? (undefined as never);
    const prepared: string[] = [];
    const builds = createBuildService(
      world.config,
      world.db,
      world.containers,
      world.runner,
      undefined,
      createBuildLogStore(world.config, world.db),
      undefined,
      null,
      null,
      null,
      {
        prepare: (session: Session, containerId: string): Promise<Session> => {
          prepared.push(`${session.name}@${containerId}`);
          if (prepare !== undefined) return prepare(session);
          return Promise.resolve(updateSession(world.db, session.id, { stackedOn: parent.featureBranch }) ?? session);
        },
      },
    );
    /** The agent finishes the whole PRD of whichever session it runs for. */
    world.runner.behaviour = (invocation): void => {
      const session = getSession(world.db, invocation.sessionId) ?? (undefined as never);
      world.markDone('US-002', session);
      world.markDone('US-001', session);
      world.runner.commit();
    };
    return { world, parent, child, builds, prepared };
  }

  it('queues a start until the parent is built, without taking a slot', async () => {
    const { world, parent, child, builds } = stackedWorld();

    const view = await builds.start(child.id);

    assert.equal(view.status, 'ready');
    assert.equal(view.queued, true);
    assert.deepEqual(view.waitingForParent, { id: parent.id, name: 'add-login', status: 'ready' });
    await builds.pump();
    assert.deepEqual(world.containerStarts, [], 'the pump leaves it waiting');
    assert.equal(builds.freeSlots(), builds.pool().max);
    assert.equal(world.status(child), 'ready');
  });

  it('serves the queue behind it while it waits', async () => {
    const { world, child, builds } = stackedWorld();
    const other = world.addSession('add-signup');
    await builds.start(child.id);
    builds.enqueue('session', other.id);

    await builds.pump();
    await builds.whenIdle(other.id);

    assert.ok(world.containerStarts.includes(other.id));
    assert.ok(!world.containerStarts.includes(child.id), 'the waiting session was not started');
    assert.equal(world.status(other), 'finished');
    assert.equal(world.status(child), 'ready');
  });

  it("starts by itself once the parent is built, from the parent's branch", async () => {
    const { world, parent, child, builds, prepared } = stackedWorld();
    await builds.start(child.id);

    updateSession(world.db, parent.id, { status: 'pr-open' });
    await builds.pump();
    await builds.whenIdle(child.id);

    assert.deepEqual(prepared, ['add-logout@container-add-logout']);
    assert.equal(getSession(world.db, child.id)?.stackedOn, 'chief/add-login');
    assert.equal(world.status(child), 'finished');
    assert.equal(builds.status(child.id).waitingForParent, null);
  });

  it('never waits again once its branch is on the parent, whatever the parent does', async () => {
    const { world, parent, child, builds } = stackedWorld();
    updateSession(world.db, child.id, { stackedOn: parent.featureBranch, status: 'failed' });

    await builds.start(child.id);
    await builds.whenIdle(child.id);

    assert.equal(world.status(child), 'finished');
  });

  it('refuses to start when the branch cannot be put on the parent, and stays ready', async () => {
    const { world, parent, child, builds } = stackedWorld(() => Promise.reject(new Error('CONFLICT (content): app.ts')));
    updateSession(world.db, parent.id, { status: 'pr-open' });

    await assert.rejects(builds.start(child.id), (error: unknown) => {
      assert.ok(error instanceof BuildError);
      assert.equal(error.code, 'stack_failed');
      assert.match(error.message, /CONFLICT \(content\): app\.ts/);
      return true;
    });
    assert.equal(world.status(child), 'ready');
    assert.deepEqual(world.runner.invocations, []);
  });
});
