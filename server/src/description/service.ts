import fs from 'node:fs';
import path from 'node:path';

import type { AgentRunner } from '../build/index.js';
import type { Config } from '../config.js';
import type { Database, Session, Story } from '../db/index.js';
import { logger } from '../lib/logger.js';
import { isUsageLimitRefusal } from '../limits/index.js';
import { sessionRepoDir, sessionWorkspaceDir } from '../orchestrator/index.js';
import { prdPathFor, readPrdDocument } from '../prd/index.js';
import type { SessionContainers, SessionExecutor } from '../sessions/index.js';
import { getAgentTimeoutMs } from '../settings/index.js';
import { pullRequestBase } from '../stack/rules.js';
import { readBranchDiff } from './diff.js';
import { cleanDescription, cleanTestInstructions } from './output.js';
import {
  CONTAINER_DESCRIPTION_PATH,
  CONTAINER_TEST_INSTRUCTIONS_PATH,
  descriptionPrompt,
  type StoryCriteria,
} from './prompts.js';

/**
 * One headless pass that writes the functional description of a session's
 * branch (US-001).
 *
 * The smallest of the feature agents: read the branch diff out of the clone,
 * hand it to one `claude -p` fenced as untrusted data, read back the markdown
 * it wrote. No stories, no iteration, no retry — and no failure that matters,
 * because everything that consumes a description opens its pull request with
 * or without one. Every way this can go wrong is reported as a code and a
 * sentence; nothing here throws.
 *
 * The runner is the build loop's {@link AgentRunner}, unchanged: the pid file,
 * the stream rendering, the reap after a timeout and the `--model` handling are
 * all the plumbing an iteration uses, so this agent is exactly as interruptible
 * and exactly as reapable as a build.
 */

/** Why a pass ended; `ok` is the only one that carries a description. */
export type DescriptionCode =
  | 'ok'
  | 'container_unavailable'
  | 'diff_unavailable'
  | 'agent_timed_out'
  | 'usage_limit'
  | 'agent_failed'
  | 'empty_description';

export interface DescriptionResult {
  readonly ok: boolean;
  readonly sessionId: string;
  readonly code: DescriptionCode;
  /** What an operator is told; what the delivery log quotes on a failure. */
  readonly message: string;
  /** The markdown, or `null` whenever `ok` is false. */
  readonly description: string | null;
  /**
   * The numbered steps for testing the change by hand, or `null` when the
   * agent wrote none. Only ever set alongside a description.
   */
  readonly testInstructions: string | null;
  /** The tail of the agent's output, for the failure the operator reads. */
  readonly output: string;
}

/** What {@link DescriptionService.describeInContainer} is pointed at. */
export interface DescriptionSubject {
  /** The workspace and pid-file key: the session id. */
  readonly id: string;
  /** The name the operator gave the work; the pull request's title. */
  readonly name: string;
  readonly containerId: string;
  /** The branch the pull request merges into; the left side of the diff. */
  readonly targetBranch: string;
  /** The session's branch, checked out in the container. */
  readonly featureBranch: string;
  /** Titles of the finished stories, given to the agent as context. */
  readonly storyTitles: readonly string[];
  /** The finished stories' acceptance criteria, for the test steps. */
  readonly acceptanceCriteria?: readonly StoryCriteria[];
}

/**
 * The pid-file slot this pass uses.
 *
 * Build iterations are numbered from 1 and the review pass took 0, so -1 is
 * the next number no other agent of this session can be addressed by; the
 * sweep in `build/agent.ts` globs on the session id and reaps it with the rest.
 */
export const DESCRIPTION_ITERATION = -1;

/**
 * The longest this pass may take, whatever the build timeout is set to.
 *
 * A build iteration is allowed an hour because it is writing code. This one
 * reads a diff it was handed and writes 150 words, and it runs inside a
 * delivery that a person is waiting on — so it gets the smaller of the two.
 */
export const MAX_DESCRIPTION_TIMEOUT_MS = 300_000;

export class DescriptionService {
  constructor(
    private readonly config: Config,
    private readonly db: Database,
    private readonly containers: SessionContainers,
    private readonly exec: SessionExecutor,
    private readonly runner: AgentRunner,
  ) {}

  /**
   * Describes a session's branch, starting its container if it is not running.
   * Never throws: see the class note.
   */
  async describe(session: Session, stories: readonly Story[]): Promise<DescriptionResult> {
    let containerId: string;
    try {
      containerId = (await this.containers.start(session, { agentWork: true })).id;
    } catch (cause) {
      return this.failed(session.id, session.name, 'container_unavailable', {
        message: `The description could not be started: ${describeError(cause)}`,
        output: '',
      });
    }

    return this.describeInContainer({
      id: session.id,
      name: session.name,
      containerId,
      // The pull request's own base: a session built after another one is
      // described against its parent's branch while that one is unmerged, so
      // the description covers only what this session adds.
      targetBranch: pullRequestBase(this.db, session),
      featureBranch: session.featureBranch,
      storyTitles: doneStoryTitles(stories),
      acceptanceCriteria: this.doneStoryCriteria(session, stories),
    });
  }

  /**
   * The acceptance criteria of the finished stories, read from the PRD in the
   * clone. Empty when the PRD cannot be read: the steps then come from the diff.
   */
  private doneStoryCriteria(session: Session, stories: readonly Story[]): StoryCriteria[] {
    const done = new Set(stories.filter((story) => story.status === 'done').map((story) => story.storyId));
    const file = path.join(sessionRepoDir(this.config, session.id), prdPathFor(session.name));
    const parsed = readPrdDocument(file, prdPathFor(session.name)).parsed;
    if (parsed === null) return [];
    return parsed.stories
      .filter((story) => done.has(story.id))
      .map((story) => ({ title: story.title, criteria: story.acceptanceCriteria.map((criterion) => criterion.text) }));
  }

  /** The pass itself, in a container the caller already has. */
  async describeInContainer(subject: DescriptionSubject): Promise<DescriptionResult> {
    const { id, name, containerId } = subject;
    // Read now rather than cached, so a timeout changed on the settings page
    // applies to the next delivery without a restart.
    const timeoutMs = Math.min(
      getAgentTimeoutMs(this.db, this.config),
      MAX_DESCRIPTION_TIMEOUT_MS,
    );

    const diff = await this.readDiff(subject, timeoutMs);
    if (!diff.ok) {
      return this.failed(id, name, 'diff_unavailable', {
        message: `The description was skipped: ${diff.message}.`,
        output: '',
      });
    }

    this.clearDescription(id);
    const result = await this.runner.run({
      sessionId: id,
      containerId,
      iteration: DESCRIPTION_ITERATION,
      prompt: descriptionPrompt({
        sessionName: name,
        targetBranch: subject.targetBranch,
        featureBranch: subject.featureBranch,
        storyTitles: subject.storyTitles,
        acceptanceCriteria: subject.acceptanceCriteria ?? [],
        diff: diff.diff,
        timeoutMs,
      }),
      timeoutMs,
      // No `--model`: the CLI's own default writes the description, the same
      // way an absent planning model is passed straight through.
      model: null,
    });

    if (result.timedOut) {
      // The timeout closed chief-web's end of the exec and nothing else, so
      // the agent is still in the container and has to be reaped before the
      // delivery moves on to the pull request.
      await this.runner.reap(id, containerId);
      return this.failed(id, name, 'agent_timed_out', {
        message: 'The description agent ran out of time before it wrote anything.',
        output: result.output,
      });
    }
    if (isUsageLimitRefusal(result)) {
      await this.runner.reap(id, containerId);
      return this.failed(id, name, 'usage_limit', {
        message: 'The description agent stopped on a usage limit.',
        output: result.output,
      });
    }

    // The file the prompt asked for, falling back to what the agent printed: a
    // pass that answered in its reply instead of writing the file has still
    // written the description. The fallback is only trusted for an agent that
    // exited cleanly — the output of a crashed one is a stack trace, and a
    // stack trace at the top of a pull request is worse than no description.
    const written = this.readDescription(id) ?? (result.exitCode === 0 ? result.output : null);
    const description = written === null ? null : cleanDescription(written);
    if (description === null) {
      const code = result.exitCode === 0 ? 'empty_description' : 'agent_failed';
      return this.failed(id, name, code, {
        message:
          result.exitCode === 0
            ? 'The description agent produced no text.'
            : `The description agent exited with code ${String(result.exitCode)} and wrote nothing.`,
        output: result.output,
      });
    }

    // Only the file: unlike the description there is no reply to fall back
    // on, because the reply is the description's fallback.
    const steps = this.readFile(id, CONTAINER_TEST_INSTRUCTIONS_PATH);
    const testInstructions = steps === null ? null : cleanTestInstructions(steps);

    logger.info('pull request description written', {
      session: id,
      name,
      words: description.split(/\s+/).filter((word) => word !== '').length,
      testInstructions: testInstructions !== null,
    });

    return {
      ok: true,
      sessionId: id,
      code: 'ok',
      message: 'The pull request description was written.',
      description,
      testInstructions,
      output: result.output,
    };
  }

  /** The branch diff, or the reason there is none; never throws. */
  private async readDiff(
    subject: DescriptionSubject,
    timeoutMs: number,
  ): Promise<{ ok: boolean; diff: string; message: string }> {
    try {
      return await readBranchDiff(this.exec, subject.containerId, {
        targetBranch: subject.targetBranch,
        featureBranch: subject.featureBranch,
        timeoutMs,
      });
    } catch (cause) {
      return { ok: false, diff: '', message: describeError(cause) };
    }
  }

  /** Where a file the agent writes lands on the host; the volume's side of it. */
  private hostPath(sessionId: string, containerPath: string): string {
    return path.join(sessionWorkspaceDir(this.config, sessionId), path.basename(containerPath));
  }

  /**
   * Deletes any description left by an earlier delivery.
   *
   * Without this a retry whose agent wrote nothing would read — and publish —
   * the description of an older state of the branch.
   */
  private clearDescription(sessionId: string): void {
    try {
      fs.rmSync(this.hostPath(sessionId, CONTAINER_DESCRIPTION_PATH), { force: true });
      fs.rmSync(this.hostPath(sessionId, CONTAINER_TEST_INSTRUCTIONS_PATH), { force: true });
    } catch (cause) {
      logger.warn('could not clear the previous pull request description', {
        session: sessionId,
        error: describeError(cause),
      });
    }
  }

  /** The agent's markdown, read off the data volume rather than through an exec. */
  private readDescription(sessionId: string): string | null {
    return this.readFile(sessionId, CONTAINER_DESCRIPTION_PATH);
  }

  private readFile(sessionId: string, containerPath: string): string | null {
    try {
      return fs.readFileSync(this.hostPath(sessionId, containerPath), 'utf8');
    } catch {
      return null;
    }
  }

  private failed(
    id: string,
    name: string,
    code: Exclude<DescriptionCode, 'ok'>,
    detail: { message: string; output: string },
  ): DescriptionResult {
    logger.warn('no pull request description was written', {
      session: id,
      name,
      code,
      error: detail.message,
    });
    return {
      ok: false,
      sessionId: id,
      code,
      message: detail.message,
      description: null,
      testInstructions: null,
      output: detail.output,
    };
  }
}

export function createDescriptionService(
  config: Config,
  db: Database,
  containers: SessionContainers,
  exec: SessionExecutor,
  runner: AgentRunner,
): DescriptionService {
  return new DescriptionService(config, db, containers, exec, runner);
}

/** The titles of the stories the build actually finished, in priority order. */
export function doneStoryTitles(stories: readonly Story[]): string[] {
  return [...stories]
    .filter((story) => story.status === 'done')
    .sort((left, right) => left.priority - right.priority || left.storyId.localeCompare(right.storyId))
    .map((story) => story.title);
}

function describeError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
