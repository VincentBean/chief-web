/**
 * The build loop's side of a test story (docs/testing.md).
 *
 * Before the story's agent starts, {@link TestRunService.prepare} empties the
 * report directory, starts the session's test environment (a Docker daemon of
 * its own, `orchestrator/test-env.ts`) when the setting allows it, and hands
 * back what the launch needs on top of an ordinary iteration: `DOCKER_HOST`,
 * a browser MCP server, and the prompt section. After the agent ends, however
 * it ended, {@link TestRunService.finish} tears the environment down and
 * stores the report the agent wrote, if any.
 *
 * Nothing here can fail the story. A test environment that does not start is
 * a test without Docker, and the agent is told why; a report that is missing
 * is logged, and the story's own status says what happened.
 */
import path from 'node:path';

import type { Config } from '../config.js';
import { type Database, getTestReport, saveTestReport, type Session, type Story, type StoredTestReport } from '../db/index.js';
import type { ExecOutput, ExecSpec } from '../docker/index.js';
import { logger } from '../lib/logger.js';
import { sessionRepoDir, type TestEnvStart } from '../orchestrator/index.js';
import { testRunDirFor } from '../prd/index.js';
import { CONTAINER_REPO_DIR } from '../sessions/index.js';
import { getTestInRunningApp } from '../settings/index.js';

import { type TestDocker, testStoryPrompt } from './prompt.js';
import { readTestReport } from './report.js';

/**
 * A test story gets at least this long, whatever the iteration timeout is:
 * bringing a dev environment up from nothing (images, dependencies, a
 * database, a front-end build) on a busy machine can take most of half an
 * hour before the first page is even opened.
 */
export const TEST_STORY_MIN_TIMEOUT_MS = 60 * 60_000;

/** Chromium in the runner image (`apk add chromium`). */
export const TEST_BROWSER_EXECUTABLE = '/usr/bin/chromium';
/** The runner's unprivileged user, which owns the report directory. */
const RUNNER_USER = '1000';
const EXEC_TIMEOUT_MS = 30_000;

/** The browser a test story's agent drives: Playwright MCP launching its own headless Chromium. */
export function testBrowserServer(outputDir: string): Record<string, unknown> {
  return {
    type: 'stdio',
    command: 'playwright-mcp',
    args: [
      '--headless',
      '--no-sandbox',
      '--isolated',
      '--executable-path',
      TEST_BROWSER_EXECUTABLE,
      '--viewport-size',
      '1280x800',
      '--output-dir',
      outputDir,
    ],
  };
}

/** Empties the report directory, as the runner, so the report and screenshots are this attempt's. */
export function resetTestRunDirSpec(dir: string): ExecSpec {
  return {
    cmd: ['/bin/sh', '-c', 'rm -rf "$1" && mkdir -p "$1"', 'chief-test-dir', dir],
    user: RUNNER_USER,
    tty: false,
    attachStdin: false,
  };
}

/** The slice of the test environment the service drives. */
export interface TestEnvironmentControl {
  start(session: Pick<Session, 'id' | 'name'>, sessionContainerId: string): Promise<TestEnvStart>;
  stop(sessionId: string): Promise<void>;
  discard(sessionId: string): Promise<void>;
}

export interface TestRunExec {
  runExec(container: string, spec: ExecSpec, timeoutMs?: number): Promise<ExecOutput>;
}

export interface TestRunStart {
  readonly session: Session;
  readonly story: Story;
  readonly containerId: string;
  /** Where the agent runs: the clone, or the story's worktree. */
  readonly workingDir: string;
  /** The iteration's log. */
  readonly write: (text: string) => void;
}

export interface PreparedTestRun {
  /** `KEY=value` entries for the agent's process. */
  readonly env: readonly string[];
  /** MCP servers to add to the iteration's config, by name. */
  readonly mcpServers: Readonly<Record<string, unknown>>;
  /** The prompt section, once it is known whether the MCP config (and so the browser) made it. */
  readonly prompt: (browser: boolean) => string;
  /** Whether a test environment was started, and so has to be stopped. */
  readonly dockerStarted: boolean;
  /** Which run of the test story this is in the session, 1-based. */
  readonly attempt: number;
}

export interface TestRunFinish {
  readonly session: Session;
  readonly story: Story;
  readonly prepared: PreparedTestRun;
  readonly write: (text: string) => void;
}

/** What the build loop calls; {@link TestRunService} in production. */
export interface TestRunHooks {
  prepare(start: TestRunStart): Promise<PreparedTestRun>;
  finish(finish: TestRunFinish): Promise<StoredTestReport | null>;
  /** The session will not test again: its environment's volume can go. */
  discard(sessionId: string): Promise<void>;
}

export class TestRunService implements TestRunHooks {
  /**
   * Runs of the test story per session. Counted here rather than taken from
   * the build loop, whose attempt count starts again after any iteration that
   * committed, as a test that fixed something did.
   */
  private readonly runs = new Map<string, number>();

  constructor(
    private readonly config: Pick<Config, 'workspacesDir'>,
    private readonly db: Database,
    private readonly exec: TestRunExec,
    private readonly environments: TestEnvironmentControl,
  ) {}

  async prepare(start: TestRunStart): Promise<PreparedTestRun> {
    const { session, containerId, write } = start;
    const reportDir = `${CONTAINER_REPO_DIR}/${testRunDirFor(session.name)}`;
    const attempt = (this.runs.get(session.id) ?? this.previousRuns(session.id, start.story.storyId)) + 1;
    this.runs.set(session.id, attempt);
    try {
      const reset = await this.exec.runExec(containerId, resetTestRunDirSpec(reportDir), EXEC_TIMEOUT_MS);
      if (reset.exitCode !== 0) {
        logger.warn('could not empty the test report directory', { session: session.id, stderr: reset.stderr.trim() });
      }
    } catch (cause) {
      logger.warn('could not empty the test report directory', { session: session.id, error: String(cause) });
    }

    let docker: TestDocker;
    let dockerStarted = false;
    if (!getTestInRunningApp(this.db)) {
      docker = { available: false, reason: '"Test in a running app" is switched off in chief-web\'s settings' };
      write('Test environment: off in Settings, so this test runs without Docker.\n');
    } else {
      write('Starting the test environment (a Docker daemon for this story)…\n');
      const started = await this.environments.start(session, containerId);
      if (started.ok) {
        dockerStarted = true;
        docker = { available: true, host: started.dockerHost };
        write(`Test environment: Docker ${started.version}, DOCKER_HOST=${started.dockerHost}\n`);
      } else {
        docker = { available: false, reason: `it could not be started (${started.reason})` };
        write(`Test environment: not available — ${started.reason}\n`);
      }
    }

    return {
      env: docker.available ? [`DOCKER_HOST=${docker.host}`] : [],
      mcpServers: { playwright: testBrowserServer(reportDir) },
      prompt: (browser) =>
        testStoryPrompt({
          storyId: start.story.storyId,
          reportDir,
          workingDir: start.workingDir,
          docker,
          browser,
        }),
      dockerStarted,
      attempt,
    };
  }

  /** After a restart: the runs the stored report already counted, for the same story. */
  private previousRuns(sessionId: string, storyId: string): number {
    const stored = getTestReport(this.db, sessionId);
    return stored !== null && stored.storyId === storyId ? stored.attempt : 0;
  }

  async finish(finish: TestRunFinish): Promise<StoredTestReport | null> {
    const { session, story, write } = finish;
    if (finish.prepared.dockerStarted) await this.environments.stop(session.id);

    const dir = path.join(sessionRepoDir(this.config, session.id), testRunDirFor(session.name));
    const report = readTestReport(dir);
    if (report === null) {
      write('\nThe test agent wrote no report.json.\n');
      return null;
    }
    const stored = saveTestReport(this.db, {
      sessionId: session.id,
      storyId: story.storyId,
      report,
      attempt: finish.prepared.attempt,
    });
    const failed = report.checks.filter((check) => check.result === 'failed').length;
    write(
      `\nTest report: ${outcomeLabel(report.outcome)} — ${String(report.checks.length)} check(s), ` +
        `${String(failed)} failed, ${String(report.fixes.length)} fix(es), ${String(report.screenshots.length)} screenshot(s)\n` +
        `${report.summary}\n`,
    );
    logger.info('test report stored', {
      session: session.id,
      story: story.storyId,
      outcome: report.outcome,
      checks: report.checks.length,
      screenshots: report.screenshots.length,
    });
    return stored;
  }

  async discard(sessionId: string): Promise<void> {
    this.runs.delete(sessionId);
    await this.environments.discard(sessionId);
  }
}

export function outcomeLabel(outcome: StoredTestReport['outcome']): string {
  switch (outcome) {
    case 'passed':
      return 'passed';
    case 'failed':
      return 'failed';
    case 'not_possible':
      return 'could not be tested';
  }
}
