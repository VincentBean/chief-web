/**
 * The comment a Plane story gets when its session's app was tested
 * (docs/testing.md): what was tried, what passed and failed, what was fixed,
 * and the screenshots, shown inline and attached to the story.
 *
 * Everything the agent wrote is escaped; the only markup is the comment's
 * own. A screenshot is shown with Plane's `<image-component>`, by the asset id
 * Plane gave it when it was attached, so the image never leaves Plane.
 */
import { listStories, type Database, type Session, type StoredTestReport } from '../db/index.js';
import { isTestStory } from '../prd/index.js';

import { escapeHtml } from './html.js';

/** A screenshot as the comment shows it: attached (with its asset id), or not. */
export interface TestReportImage {
  readonly file: string;
  readonly caption: string | null;
  /** Null when it could not be attached; the comment then names it instead. */
  readonly assetId: string | null;
}

const HEADLINES: Record<StoredTestReport['outcome'], string> = {
  passed: 'chief-web tested this change in the running app: everything passed ✅',
  failed: 'chief-web tested this change in the running app: something still fails ❌',
  not_possible: 'chief-web could not test this change in a running app ⚠️',
};

const MARKS = { passed: '✅', failed: '❌', skipped: '⏭️' } as const;

/**
 * Whether the report is settled enough to post: the test story it belongs to
 * is done, or the session gave up. A report from an attempt the build loop is
 * about to retry is not news yet; the next attempt writes its own.
 */
export function testReportDue(db: Database, session: Session, report: StoredTestReport): boolean {
  if (session.status === 'failed') return true;
  return listStories(db, session.id).some(
    (story) => isTestStory(story.storyId) && story.storyId === report.storyId && story.status === 'done',
  );
}

export function testReportComment(
  stored: StoredTestReport,
  images: readonly TestReportImage[],
  sessionLink: string | null,
): string {
  const report = stored.report;
  const parts: string[] = [`<p><strong>${escapeHtml(HEADLINES[stored.outcome])}</strong></p>`];
  parts.push(`<p>${escapeHtml(report.summary)}</p>`);
  if (report.environment !== null) {
    parts.push(`<p><strong>How the app was started:</strong> ${escapeHtml(report.environment)}</p>`);
  }

  if (report.checks.length > 0) {
    parts.push('<p><strong>What was tried</strong></p>');
    parts.push(
      `<ul>${report.checks
        .map((check) => {
          const details = check.details === null ? '' : ` — ${escapeHtml(check.details)}`;
          return `<li>${MARKS[check.result]} <strong>${escapeHtml(check.name)}</strong>${details}</li>`;
        })
        .join('')}</ul>`,
    );
  }

  if (report.fixes.length > 0) {
    parts.push('<p><strong>Fixed while testing</strong> (committed to the branch)</p>');
    parts.push(`<ul>${report.fixes.map((fix) => `<li>${escapeHtml(fix)}</li>`).join('')}</ul>`);
  }

  const attached = images.filter((image) => image.assetId !== null);
  const missing = images.filter((image) => image.assetId === null);
  if (attached.length > 0) {
    parts.push('<p><strong>Screenshots</strong> (also attached to this story)</p>');
    for (const image of attached) {
      const id = escapeHtml(image.assetId ?? '');
      parts.push(`<p>${escapeHtml(image.caption ?? image.file)}</p>`);
      parts.push(
        `<image-component src="${id}" id="${id}" width="640px" height="auto" alignment="left" status="uploaded"></image-component>`,
      );
    }
  }
  if (missing.length > 0) {
    parts.push(
      `<p>${String(missing.length)} screenshot${missing.length === 1 ? '' : 's'} could not be attached: ${missing
        .map((image) => escapeHtml(image.file))
        .join(', ')}.${sessionLink === null ? '' : ' They are on the session page.'}</p>`,
    );
  }

  if (sessionLink !== null && /^https?:\/\//.test(sessionLink)) {
    const href = escapeHtml(sessionLink);
    parts.push(`<p>The full report is on the session: <a href="${href}">${href}</a></p>`);
  }
  return parts.join('');
}

/** `{ "for": reportedAt, "assets": { file: assetId } }`, for the report it was written for; empty otherwise. */
export function readUploadedAssets(stored: string | null, reportedAt: string): Map<string, string> {
  if (stored === null) return new Map();
  try {
    const value = JSON.parse(stored) as { for?: unknown; assets?: unknown };
    if (value.for !== reportedAt || typeof value.assets !== 'object' || value.assets === null) return new Map();
    return new Map(
      Object.entries(value.assets as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  } catch {
    return new Map();
  }
}

export function writeUploadedAssets(reportedAt: string, assets: ReadonlyMap<string, string>): string {
  return JSON.stringify({ for: reportedAt, assets: Object.fromEntries(assets) });
}

export function imageContentType(file: string): string {
  const extension = file.toLowerCase().split('.').pop();
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg';
  if (extension === 'webp') return 'image/webp';
  return 'image/png';
}
