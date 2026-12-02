/**
 * Reading back what a test story's agent left behind (docs/testing.md).
 *
 * The agent writes `report.json` next to its screenshots. It is an agent's
 * JSON, so nothing in it is trusted as is: unknown values fall back, text is
 * clipped, and a screenshot is only named when it is a plain file name that
 * is really in the directory. What comes out is a {@link TestReport} the
 * database, the session page and the Plane comment can all rely on.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  TEST_CHECK_RESULTS,
  TEST_OUTCOMES,
  type TestCheck,
  type TestCheckResult,
  type TestOutcome,
  type TestReport,
  type TestScreenshot,
} from '../db/index.js';

export const MAX_SUMMARY_CHARS = 2000;
export const MAX_ENVIRONMENT_CHARS = 2000;
export const MAX_CHECKS = 30;
export const MAX_CHECK_NAME_CHARS = 300;
export const MAX_CHECK_DETAILS_CHARS = 2000;
export const MAX_FIXES = 20;
export const MAX_FIX_CHARS = 500;
export const MAX_SCREENSHOTS = 20;
export const MAX_CAPTION_CHARS = 300;

/** What a screenshot may be called: a file name, no directory, an image extension. */
const SCREENSHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.(png|jpe?g|webp)$/i;

export function isScreenshotName(name: string): boolean {
  return SCREENSHOT_NAME.test(name) && !name.includes('..');
}

/** The screenshots in `dir`, by name; empty when the directory is not there. */
export function screenshotsIn(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && isScreenshotName(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/**
 * The report in `dir` (`report.json`), normalised; `null` when the agent
 * wrote none, or wrote something that is not a JSON object.
 */
export function readTestReport(dir: string): TestReport | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dir, 'report.json'), 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return normalizeTestReport(parsed, screenshotsIn(dir));
}

/**
 * `value` as a {@link TestReport}, given the screenshots that are really on
 * disk. Screenshots the report names come first, in its order and with its
 * captions; the ones it forgot to name follow, uncaptioned, so nothing the
 * agent took is lost.
 */
export function normalizeTestReport(value: unknown, onDisk: readonly string[]): TestReport | null {
  const record = asRecord(value);
  if (record === null) return null;
  const present = new Set(onDisk);
  const known = (file: unknown): string | null =>
    typeof file === 'string' && isScreenshotName(file.trim()) && present.has(file.trim()) ? file.trim() : null;

  const checks: TestCheck[] = asArray(record['checks'])
    .map((entry): TestCheck | null => {
      const check = asRecord(entry);
      const name = clip(check?.['name'], MAX_CHECK_NAME_CHARS);
      if (check === null || name === null) return null;
      return {
        name,
        result: oneOf(check['result'], TEST_CHECK_RESULTS, 'skipped'),
        details: clip(check['details'], MAX_CHECK_DETAILS_CHARS),
        screenshots: unique(asArray(check['screenshots']).map(known)),
      };
    })
    .filter((check): check is TestCheck => check !== null)
    .slice(0, MAX_CHECKS);

  const screenshots: TestScreenshot[] = [];
  const named = new Set<string>();
  for (const entry of asArray(record['screenshots'])) {
    const item = asRecord(entry);
    const file = known(typeof entry === 'string' ? entry : item?.['file']);
    if (file === null || named.has(file)) continue;
    named.add(file);
    screenshots.push({ file, caption: clip(item?.['caption'], MAX_CAPTION_CHARS) });
  }
  for (const check of checks) {
    for (const file of check.screenshots) {
      if (named.has(file)) continue;
      named.add(file);
      screenshots.push({ file, caption: check.name.slice(0, MAX_CAPTION_CHARS) });
    }
  }
  for (const file of onDisk) {
    if (named.has(file)) continue;
    named.add(file);
    screenshots.push({ file, caption: null });
  }

  return {
    outcome: outcomeOf(record['outcome'], checks),
    summary: clip(record['summary'], MAX_SUMMARY_CHARS) ?? 'The test agent wrote no summary.',
    environment: clip(record['environment'], MAX_ENVIRONMENT_CHARS),
    checks,
    fixes: asArray(record['fixes'])
      .map((fix) => clip(fix, MAX_FIX_CHARS))
      .filter((fix): fix is string => fix !== null)
      .slice(0, MAX_FIXES),
    screenshots: screenshots.slice(0, MAX_SCREENSHOTS),
  };
}

/**
 * The outcome the report gives, accepting the spellings an agent reaches for.
 * A report with no usable outcome is read from its checks: a failed check
 * means failed, any check at all means passed, none means it was not tested.
 */
function outcomeOf(value: unknown, checks: readonly TestCheck[]): TestOutcome {
  const text = typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  const aliases: Record<string, TestOutcome> = {
    pass: 'passed',
    success: 'passed',
    fail: 'failed',
    failure: 'failed',
    not_testable: 'not_possible',
    impossible: 'not_possible',
    skipped: 'not_possible',
  };
  const outcome = (TEST_OUTCOMES as readonly string[]).includes(text) ? (text as TestOutcome) : aliases[text];
  if (outcome !== undefined) {
    // A "passed" with a check that failed is not a pass, whatever it says.
    return outcome === 'passed' && checks.some((check) => check.result === 'failed') ? 'failed' : outcome;
  }
  if (checks.some((check) => check.result === 'failed')) return 'failed';
  return checks.length > 0 ? 'passed' : 'not_possible';
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if ((allowed as readonly string[]).includes(text)) return text as T;
  const aliases: Record<string, TestCheckResult> = { pass: 'passed', ok: 'passed', fail: 'failed', skip: 'skipped' };
  const alias = aliases[text];
  return alias !== undefined && (allowed as readonly string[]).includes(alias) ? (alias as T) : fallback;
}

function clip(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\r/g, '').trim();
  if (trimmed === '') return null;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function unique(values: readonly (string | null)[]): string[] {
  return [...new Set(values.filter((value): value is string => value !== null))];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
