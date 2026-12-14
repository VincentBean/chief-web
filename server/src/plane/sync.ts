/**
 * The Plane poller (Plane B4): picks stories up, and keeps Plane told.
 *
 * One tick does two passes, in this order:
 *
 * 1. **What Plane is owed.** For every tracked story: the move to the
 *    in-progress state, the move to review once its session has a pull
 *    request, and one comment when the session failed, was deleted, or ended
 *    without a pull request before review. Each is a flag on the
 *    `plane_issues` row, set only once Plane accepted the call, so a call that
 *    failed is simply made again on the next tick. The session's own status is
 *    the answer, as in `sentry/complete.ts`: nothing has to be remembered
 *    between ticks, and a session that ended while the stack was down is
 *    caught by the first tick after boot.
 * 2. **Picking up.** Only while the integration is switched on and fully
 *    configured. Every live work item in the pick-up state that is not
 *    tracked yet becomes a row first (the dedupe), then a session in the
 *    configured repository with the story written to
 *    `.chief/prds/<name>/brief/`, then a headless planning draft.
 *
 * A story is only ever picked once: moving it back to the pick-up state does
 * nothing until an operator presses "Pick up again" on the Plane page, which
 * forgets the row. Starting the build stays a person's job.
 *
 * Plane allows 60 requests a minute. A 429 pauses the poller for as long as
 * Plane asked, and the work left over is exactly where the next tick expects
 * it.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { Config } from '../config.js';
import {
  createPlaneIssue,
  type Database,
  deletePlaneIssue,
  findPlaneIssueByWorkItem,
  getPlaneIssue,
  getRepository,
  getSession,
  getTestReport,
  listPlaneIssues,
  listSessions,
  type PlaneIssue,
  type Session,
  updatePlaneIssue,
} from '../db/index.js';
import { logger } from '../lib/logger.js';
import { sessionRepoDir, writeSessionFile } from '../orchestrator/index.js';
import { prdDirFor, testRunDirFor } from '../prd/index.js';
import { closedPullRequestExplanation, failedSessionExplanation } from '../sentry/complete.js';
import { prTargetBranchFor } from '../sentry/fix.js';
import { uniqueFixSessionName } from '../sentry/prd.js';
import type { CreateSessionRequest, SessionSetupView } from '../sessions/index.js';
import {
  getPlaneBaseUrl,
  getPlaneEnabled,
  getPlanePickupConfig,
  getPlanePicksPerTick,
  getPlanePollIntervalMs,
  getPlaneWorkspaceSlug,
  type PlanePickupConfig,
} from '../settings/index.js';

import { type BriefAfter, buildBrief, type BriefGateway, type BriefParent, type Downloader } from './brief.js';
import { escapeHtml, markdownToCommentHtml, paragraph } from './html.js';
import {
  createPlaneClient,
  downloadFile,
  MAX_UPLOAD_BYTES,
  PlaneApiError,
  type PlaneProject,
  type PlaneUpload,
  type PlaneWorkItem,
  workItemWebUrl,
} from './client.js';
import {
  imageContentType,
  readUploadedAssets,
  type TestReportImage,
  testReportComment,
  testReportDue,
  writeUploadedAssets,
} from './test-report.js';

/** The slice of {@link import('./client.js').PlaneClient} the poller uses. */
export interface PlaneGateway extends BriefGateway {
  getProject(projectId: string): Promise<PlaneProject>;
  listWorkItems(projectId: string): Promise<PlaneWorkItem[]>;
  setState(projectId: string, itemId: string, stateId: string): Promise<void>;
  addComment(projectId: string, itemId: string, html: string): Promise<void>;
  /**
   * Attaches a file and returns its asset id (docs/testing.md). Optional: a
   * gateway without it posts test reports without their screenshots.
   */
  uploadAttachment?(projectId: string, itemId: string, file: PlaneUpload): Promise<string>;
}

/** Null means "Plane is not set up": no token or no workspace. */
export type PlaneGatewayFactory = (db: Database) => PlaneGateway | null;

/** The slice of {@link import('../sessions/index.js').SessionService} this drives. */
export interface PlaneSessionService {
  create(request: CreateSessionRequest): Promise<SessionSetupView>;
  delete(id: string): Promise<void>;
}

/** The slice of the headless planner that starts a draft. */
export interface PlaneDraftStarter {
  begin(sessionId: string, input: { readonly briefPath?: string | null }): unknown;
}

/** How many times a story's session may fail to be created before Plane is told. */
export const MAX_PICKUP_ATTEMPTS = 3;
/** The pause after a 429 that did not say how long to wait. */
const DEFAULT_RATE_LIMIT_PAUSE_MS = 60_000;
/** Room left in the 60-character session name for the title after the ref. */
const MAX_SESSION_NAME_LENGTH = 60;

/** What the Plane page shows of one tracked story. */
export interface PlaneIssueView extends PlaneIssue {
  readonly sessionStatus: Session['status'] | null;
  readonly prUrl: string | null;
}

export class PlaneSyncError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PlaneSyncError';
  }
}

export class PlaneSyncService {
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private pausedUntil = 0;
  private loggedIdle = false;

  constructor(
    private readonly config: Pick<Config, 'workspacesDir' | 'publicUrl'>,
    private readonly db: Database,
    private readonly sessions: PlaneSessionService,
    /** A thunk: the planner is built after the sessions it would plan. */
    private readonly drafts: () => PlaneDraftStarter | null,
    private readonly clients: PlaneGatewayFactory = createPlaneClient,
    private readonly download: Downloader = downloadFile,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    if (this.timer !== null) return;
    this.arm(this.intervalMs());
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** One tick; a tick already running is shared, never doubled. */
  tick(): Promise<void> {
    if (this.ticking !== null) return this.ticking;
    const run = this.runTick()
      .catch((cause: unknown) => {
        logger.error('the Plane sync tick failed', { error: describe(cause) });
      })
      .finally(() => {
        this.ticking = null;
      });
    this.ticking = run;
    return run;
  }

  /** Every tracked story, newest pick first, with its session's state. */
  list(): PlaneIssueView[] {
    return listPlaneIssues(this.db).map((issue) => {
      const session = issue.sessionId === null ? null : getSession(this.db, issue.sessionId);
      return { ...issue, sessionStatus: session?.status ?? null, prUrl: session?.prUrl ?? null };
    });
  }

  /**
   * Forgets a story whose session is gone or was never made, so the next tick
   * picks it up again if it is still in the pick-up state.
   */
  pickUpAgain(id: string): void {
    const issue = this.requireIssue(id);
    if (issue.sessionId !== null) {
      throw new PlaneSyncError(409, 'plane_issue_has_session', 'This story still has a session. Delete the session first.');
    }
    deletePlaneIssue(this.db, issue.id);
    logger.info('a Plane story will be picked up again', { ref: issue.ref });
    void this.tick();
  }

  /** Gives a story's session creation its attempts back and runs a tick now. */
  retry(id: string): void {
    const issue = this.requireIssue(id);
    updatePlaneIssue(this.db, issue.id, { attempts: 0, lastError: null });
    void this.tick();
  }

  private requireIssue(id: string): PlaneIssue {
    const issue = getPlaneIssue(this.db, id);
    if (issue === null) throw new PlaneSyncError(404, 'plane_issue_not_found', 'No tracked Plane story has that id.');
    return issue;
  }

  private intervalMs(): number {
    try {
      return getPlanePollIntervalMs(this.db);
    } catch {
      return 5 * 60_000;
    }
  }

  private arm(intervalMs: number): void {
    this.timer = setTimeout(() => {
      this.arm(this.intervalMs());
      void this.tick();
    }, intervalMs);
    // The HTTP listener keeps the process alive; the poller must never be why.
    this.timer.unref();
  }

  private async runTick(): Promise<void> {
    if (this.now() < this.pausedUntil) return;
    const client = this.clients(this.db);
    if (client === null) {
      if (!this.loggedIdle) logger.debug('Plane sync has nothing to do: no Plane token or workspace is configured');
      this.loggedIdle = true;
      return;
    }
    this.loggedIdle = false;
    const config = getPlanePickupConfig(this.db);

    try {
      await this.syncTracked(client, config);
      if (config !== null && getPlaneEnabled(this.db)) await this.pickUp(client, config);
    } catch (cause) {
      if (cause instanceof PlaneApiError && cause.code === 'plane_rate_limited') {
        const pause = cause.retryAfterMs ?? DEFAULT_RATE_LIMIT_PAUSE_MS;
        this.pausedUntil = this.now() + pause;
        logger.warn('Plane rate-limited the sync; pausing it', { pauseMs: pause });
        return;
      }
      throw cause;
    }
  }

  /* --- What Plane is owed ------------------------------------------------ */

  private async syncTracked(client: PlaneGateway, config: PlanePickupConfig | null): Promise<void> {
    for (const issue of listPlaneIssues(this.db)) {
      await this.syncIssue(client, config, issue);
    }
  }

  private async syncIssue(client: PlaneGateway, config: PlanePickupConfig | null, issue: PlaneIssue): Promise<void> {
    const session = issue.sessionId === null ? null : getSession(this.db, issue.sessionId);
    // First, so the findings land on the story before "the pull request is open".
    if (session !== null) await this.postTestReport(client, issue, session);

    if (session !== null && config !== null) {
      if (session.prUrl !== null) {
        let moved = issue.reviewSynced;
        if (!moved && (await this.write(issue, 'move it to review', () => client.setState(issue.projectId, issue.workItemId, config.reviewStateId)))) {
          updatePlaneIssue(this.db, issue.id, { reviewSynced: true, inProgressSynced: true, lastError: null });
          logger.info('a Plane story moved to review: its pull request is open', { ref: issue.ref, prUrl: session.prUrl });
          moved = true;
        }
        // After the move, so the comment never says "review" on a story that is not there.
        if (moved && !issue.reviewCommentPosted) {
          const comment = reviewComment(session.prUrl, session.testInstructions);
          if (await this.write(issue, 'comment on it', () => client.addComment(issue.projectId, issue.workItemId, comment))) {
            updatePlaneIssue(this.db, issue.id, { reviewCommentPosted: true, lastError: null });
          }
        }
        return;
      }
      if (!issue.inProgressSynced && !issue.reviewSynced) {
        if (await this.write(issue, 'move it to in progress', () => client.setState(issue.projectId, issue.workItemId, config.inProgressStateId))) {
          updatePlaneIssue(this.db, issue.id, { inProgressSynced: true, lastError: null });
        }
      }
    }

    // A story already in review has had its say: whatever its pull request
    // does next is the review's business, not a failure to report.
    if (issue.reviewSynced) return;
    const ending = this.endingOf(issue, session);
    if (ending === null) {
      // Back at work (a failed build retried): the next ending is news again.
      if (issue.endedCommentPosted || issue.endedCommentOwed !== null) {
        updatePlaneIssue(this.db, issue.id, { endedCommentOwed: null, endedCommentPosted: false });
      }
      return;
    }
    if (issue.endedCommentPosted) return;
    if (issue.endedCommentOwed !== ending) updatePlaneIssue(this.db, issue.id, { endedCommentOwed: ending });
    if (await this.write(issue, 'comment on it', () => client.addComment(issue.projectId, issue.workItemId, paragraph(ending)))) {
      updatePlaneIssue(this.db, issue.id, { endedCommentPosted: true, lastError: null });
      logger.info('told Plane a story’s session ended without a pull request', { ref: issue.ref, ending });
    }
  }

  /**
   * The session's test report (docs/testing.md), once it is settled and not
   * yet posted: each screenshot is attached to the story first, and recorded
   * on the row as it is, so a comment that fails is retried without
   * attaching them twice. A screenshot Plane will not take is named in the
   * comment rather than holding it up.
   */
  private async postTestReport(client: PlaneGateway, issue: PlaneIssue, session: Session): Promise<void> {
    const stored = getTestReport(this.db, session.id);
    if (stored === null || stored.reportedAt === issue.testReportPostedFor) return;
    if (!testReportDue(this.db, session, stored)) return;

    const dir = path.join(sessionRepoDir(this.config, session.id), testRunDirFor(session.name));
    const assets = readUploadedAssets(issue.testReportAssets, stored.reportedAt);
    const images: TestReportImage[] = [];
    for (const shot of stored.report.screenshots) {
      let assetId = assets.get(shot.file) ?? null;
      if (assetId === null && client.uploadAttachment !== undefined) {
        assetId = await this.attach(client, issue, path.join(dir, shot.file), shot.file);
        if (assetId !== null) {
          assets.set(shot.file, assetId);
          updatePlaneIssue(this.db, issue.id, { testReportAssets: writeUploadedAssets(stored.reportedAt, assets) });
        }
      }
      images.push({ file: shot.file, caption: shot.caption, assetId });
    }

    const link = this.config.publicUrl === '' ? null : `${this.config.publicUrl}/sessions/${session.id}`;
    const comment = testReportComment(stored, images, link);
    if (await this.write(issue, 'post the test report', () => client.addComment(issue.projectId, issue.workItemId, comment))) {
      updatePlaneIssue(this.db, issue.id, { testReportPostedFor: stored.reportedAt, testReportAssets: null, lastError: null });
      logger.info('posted the test report on a Plane story', {
        ref: issue.ref,
        outcome: stored.outcome,
        screenshots: images.filter((image) => image.assetId !== null).length,
      });
    }
  }

  /** One screenshot attached to the story; null when it could not be. A rate limit pauses the tick. */
  private async attach(client: PlaneGateway, issue: PlaneIssue, file: string, name: string): Promise<string | null> {
    let data: Buffer;
    try {
      data = fs.readFileSync(file);
    } catch {
      return null;
    }
    if (data.byteLength === 0 || data.byteLength > MAX_UPLOAD_BYTES) return null;
    try {
      return (await client.uploadAttachment?.(issue.projectId, issue.workItemId, { name, contentType: imageContentType(name), data })) ?? null;
    } catch (cause) {
      if (cause instanceof PlaneApiError && cause.code === 'plane_rate_limited') throw cause;
      logger.warn('could not attach a test screenshot to a Plane story', { ref: issue.ref, file: name, error: describe(cause) });
      return null;
    }
  }

  /** What to tell Plane about how the session ended, or null while it has not. */
  private endingOf(issue: PlaneIssue, session: Session | null): string | null {
    if (session === null) {
      if (issue.sessionName !== null) {
        return `chief-web stopped working on this story: its session ${issue.sessionName} was deleted. The story's state was left alone.`;
      }
      if (issue.attempts >= MAX_PICKUP_ATTEMPTS) {
        return `chief-web could not create a session for this story after ${String(issue.attempts)} attempts${issue.lastError === null ? '' : `: ${issue.lastError}`}. The story's state was left alone.`;
      }
      return null;
    }
    if (session.prUrl !== null) return null;
    if (session.status === 'failed') {
      return `chief-web's ${failedSessionExplanation(session.failureStage, session.lastError)}. The story's state was left alone.`;
    }
    if (session.status === 'finished') {
      return `chief-web's ${closedPullRequestExplanation(null)}. The story's state was left alone.`;
    }
    return null;
  }

  /**
   * One write to Plane. A rate limit is rethrown to pause the whole tick;
   * any other failure is recorded on the row and retried next tick.
   */
  private async write(issue: PlaneIssue, what: string, call: () => Promise<void>): Promise<boolean> {
    try {
      await call();
      return true;
    } catch (cause) {
      if (cause instanceof PlaneApiError && cause.code === 'plane_rate_limited') throw cause;
      const message = `Could not ${what} in Plane: ${describe(cause)}`;
      updatePlaneIssue(this.db, issue.id, { lastError: message });
      logger.warn('a Plane write failed; it is retried on the next tick', { ref: issue.ref, error: describe(cause) });
      return false;
    }
  }

  /* --- Picking up -------------------------------------------------------- */

  private async pickUp(client: PlaneGateway, config: PlanePickupConfig): Promise<void> {
    const repository = getRepository(this.db, config.repositoryId);
    if (repository === null) {
      logger.warn('the Plane repository is gone; nothing is picked up', { repository: config.repositoryId });
      return;
    }
    const items = await client.listWorkItems(config.projectId);
    const tracked = new Map(listPlaneIssues(this.db).map((issue) => [issue.workItemId, issue]));
    // A story with sub-items is the feature, not a piece of work: its
    // sub-items are what get built, each with its text in the brief.
    const parents = new Set(items.flatMap((item) => (item.parentId === null ? [] : [item.parentId])));
    const waiting = items
      .filter((item) => item.stateId === config.pickupStateId)
      .filter((item) => !parents.has(item.id))
      .filter((item) => {
        const issue = tracked.get(item.id);
        // Tracked and never made into a session: retried until its attempts run out.
        return issue === undefined || (issue.sessionId === null && issue.sessionName === null && issue.attempts < MAX_PICKUP_ATTEMPTS);
      })
      // Sub-items are picked up in number order, so each can build after the
      // one before it: one waits while an earlier sibling in the pick-up
      // state has not become a session yet.
      .filter((item) => !this.earlierSiblingPending(item, items, tracked, config))
      .sort((a, b) => a.sequenceId - b.sequenceId)
      .slice(0, getPlanePicksPerTick(this.db));
    if (waiting.length === 0) return;

    const project = await client.getProject(config.projectId);
    for (const item of waiting) await this.pickUpItem(client, config, project, item, items);
  }

  /**
   * Whether a sub-item has an earlier sibling (same Plane parent, lower
   * number) in the pick-up state that has not become a session yet. A
   * sibling whose session was deleted does not hold it up; one that failed
   * to become a session does, until it is retried or moved out of the
   * pick-up state, so the order is never broken behind the operator's back.
   */
  private earlierSiblingPending(
    item: PlaneWorkItem,
    items: readonly PlaneWorkItem[],
    tracked: ReadonlyMap<string, PlaneIssue>,
    config: PlanePickupConfig,
  ): boolean {
    if (item.parentId === null) return false;
    return items.some((sibling) => {
      if (sibling.parentId !== item.parentId || sibling.sequenceId >= item.sequenceId) return false;
      if (sibling.stateId !== config.pickupStateId) return false;
      const issue = tracked.get(sibling.id);
      return issue === undefined || (issue.sessionId === null && issue.sessionName === null);
    });
  }

  /**
   * The session a sub-item builds after: that of the nearest earlier sibling
   * chief-web made a session for, whatever its state. Null for a story with
   * no parent, and for the first sub-item chief-web picks up.
   */
  private previousSibling(item: PlaneWorkItem, items: readonly PlaneWorkItem[]): { issue: PlaneIssue; session: Session } | null {
    if (item.parentId === null) return null;
    const earlier = items
      .filter((sibling) => sibling.parentId === item.parentId && sibling.sequenceId < item.sequenceId)
      .sort((a, b) => b.sequenceId - a.sequenceId);
    for (const sibling of earlier) {
      const issue = findPlaneIssueByWorkItem(this.db, sibling.id);
      if (issue === null || issue.sessionId === null) continue;
      const session = getSession(this.db, issue.sessionId);
      if (session !== null) return { issue, session };
    }
    return null;
  }

  /** The Plane parent of a sub-item, as its brief shows it; null for any other story. */
  private briefParent(project: PlaneProject, item: PlaneWorkItem, items: readonly PlaneWorkItem[]): BriefParent | null {
    if (item.parentId === null) return null;
    const parent = items.find((candidate) => candidate.id === item.parentId);
    if (parent === undefined) return null;
    const ref = `${project.identifier || 'PLANE'}-${String(parent.sequenceId)}`;
    const workspace = getPlaneWorkspaceSlug(this.db) ?? '';
    return {
      item: parent,
      ref,
      url: workItemWebUrl(getPlaneBaseUrl(this.db), workspace, ref),
      subItems: items
        .filter((sibling) => sibling.parentId === parent.id)
        .sort((a, b) => a.sequenceId - b.sequenceId)
        .map((sibling) => ({ ref: `${project.identifier || 'PLANE'}-${String(sibling.sequenceId)}`, title: sibling.name })),
    };
  }

  private async pickUpItem(
    client: PlaneGateway,
    config: PlanePickupConfig,
    project: PlaneProject,
    item: PlaneWorkItem,
    items: readonly PlaneWorkItem[] = [],
  ): Promise<void> {
    const ref = `${project.identifier || 'PLANE'}-${String(item.sequenceId)}`;
    const workspace = getPlaneWorkspaceSlug(this.db) ?? '';
    const url = workItemWebUrl(getPlaneBaseUrl(this.db), workspace, ref);
    // The row first: whatever happens next, this story is not picked twice.
    const issue =
      createPlaneIssue(this.db, { workItemId: item.id, projectId: config.projectId, ref, title: item.name, url }) ??
      findPlaneIssueByWorkItem(this.db, item.id);
    if (issue === null) return;

    const repository = getRepository(this.db, config.repositoryId);
    if (repository === null) return;
    const name = this.sessionName(repository.id, ref, item.name);
    // A sub-item builds after the one before it (docs/plane.md#sub-items).
    const previous = this.previousSibling(item, items);
    const after: BriefAfter | null =
      previous === null
        ? null
        : {
            ref: previous.issue.ref,
            title: previous.issue.title,
            sessionName: previous.session.name,
            branch: previous.session.featureBranch,
          };

    let brief: Awaited<ReturnType<typeof buildBrief>>;
    try {
      brief = await buildBrief(client, this.download, {
        project,
        item,
        ref,
        url,
        parent: this.briefParent(project, item, items),
        after,
      });
    } catch (cause) {
      if (cause instanceof PlaneApiError && cause.code === 'plane_rate_limited') throw cause;
      this.attemptFailed(issue, `the story could not be read from Plane: ${describe(cause)}`);
      return;
    }

    let setup: SessionSetupView;
    try {
      setup = await this.sessions.create({
        repositoryId: repository.id,
        name,
        baseBranch: repository.defaultBaseBranch,
        prTargetBranch: prTargetBranchFor(repository.defaultBaseBranch),
        ...(previous === null ? {} : { parentSessionId: previous.session.id }),
      });
    } catch (cause) {
      this.attemptFailed(issue, describe(cause));
      return;
    }
    const sessionId = setup.session.id;
    if (!setup.setup.ok) {
      await this.discard(sessionId);
      this.attemptFailed(issue, `the repository could not be cloned: ${setup.setup.message}`);
      return;
    }

    const briefDir = `${prdDirFor(setup.session.name)}/brief`;
    try {
      writeSessionFile(this.config, sessionId, `${briefDir}/brief.md`, brief.markdown);
      for (const file of brief.files) writeSessionFile(this.config, sessionId, `${briefDir}/${file.path}`, file.data);
    } catch (cause) {
      await this.discard(sessionId);
      this.attemptFailed(issue, `the story brief could not be written: ${describe(cause)}`);
      return;
    }

    updatePlaneIssue(this.db, issue.id, { sessionId, sessionName: setup.session.name, attempts: 0, lastError: null });
    logger.info('a Plane story became a session', {
      ref,
      session: sessionId,
      name: setup.session.name,
      ...(previous === null ? {} : { buildsAfter: previous.issue.ref, parentSession: previous.session.id }),
    });

    if (await this.write(issue, 'move it to in progress', () => client.setState(config.projectId, item.id, config.inProgressStateId))) {
      updatePlaneIssue(this.db, issue.id, { inProgressSynced: true });
    }
    const link = this.config.publicUrl === '' ? null : `${this.config.publicUrl}/sessions/${sessionId}`;
    const buildsAfter = previous === null ? '' : ` It builds after ${previous.issue.ref}, on top of its branch.`;
    const comment = link === null
      ? paragraph(`chief-web picked this story up as session ${setup.session.name} and is drafting a plan.${buildsAfter}`)
      : `<p>chief-web picked this story up and is drafting a plan: <a href="${escapeHtml(link)}">${escapeHtml(setup.session.name)}</a>.${escapeHtml(buildsAfter)}</p>`;
    // Courtesy only: a lost hello is not worth a retry.
    await this.write(issue, 'comment on it', () => client.addComment(config.projectId, item.id, comment));

    try {
      this.drafts()?.begin(sessionId, { briefPath: `${briefDir}/brief.md` });
    } catch (cause) {
      updatePlaneIssue(this.db, issue.id, { lastError: `The planning draft could not be started: ${describe(cause)}` });
      logger.warn('a Plane story’s planning draft could not be started', { ref, session: sessionId, error: describe(cause) });
    }
  }

  /** `leo-198-add-the-login-form`, unique in the repository. */
  private sessionName(repositoryId: string, ref: string, title: string): string {
    const prefix = slug(ref);
    const room = MAX_SESSION_NAME_LENGTH - prefix.length - 4;
    const rest = slug(title).slice(0, Math.max(0, room)).replace(/-+$/, '');
    const base = rest === '' ? prefix : `${prefix}-${rest}`;
    const taken = new Set(listSessions(this.db, { repositoryId }).map((session) => session.name));
    return uniqueFixSessionName(base, taken);
  }

  private attemptFailed(issue: PlaneIssue, reason: string): void {
    const current = getPlaneIssue(this.db, issue.id) ?? issue;
    updatePlaneIssue(this.db, issue.id, { attempts: current.attempts + 1, lastError: reason });
    logger.warn('a Plane story could not be made into a session', {
      ref: issue.ref,
      attempt: current.attempts + 1,
      error: reason,
    });
  }

  private async discard(sessionId: string): Promise<void> {
    try {
      await this.sessions.delete(sessionId);
    } catch (cause) {
      logger.warn('a half-created Plane session could not be deleted', { session: sessionId, error: describe(cause) });
    }
  }
}

export function createPlaneSync(
  config: Pick<Config, 'workspacesDir' | 'publicUrl'>,
  db: Database,
  sessions: PlaneSessionService,
  drafts: () => PlaneDraftStarter | null,
  clients: PlaneGatewayFactory = createPlaneClient,
): PlaneSyncService {
  return new PlaneSyncService(config, db, sessions, drafts, clients);
}

/** Lowercase letters, digits and single hyphens: a valid session name. */
export function slug(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * What Plane is told when the story moves to review: the pull request, and
 * how to test the change by hand when the description pass wrote the steps.
 */
export function reviewComment(prUrl: string, testInstructions: string | null): string {
  const link = /^https?:\/\//.test(prUrl) ? `<a href="${escapeHtml(prUrl)}">${escapeHtml(prUrl)}</a>` : escapeHtml(prUrl);
  const steps = (testInstructions ?? '').trim();
  if (steps === '') {
    return `<p>The pull request is open: ${link}. chief-web could not write test steps for this change, so check it against the story.</p>`;
  }
  return `<p>The pull request is open: ${link}. How to test it:</p>${markdownToCommentHtml(steps)}`;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
