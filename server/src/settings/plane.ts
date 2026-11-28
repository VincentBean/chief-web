import {
  type Database,
  deleteSetting,
  getRepository,
  getSetting,
  getSettingNumber,
  setSetting,
  setSettingNumber,
  type SettingKey,
  withTransaction,
} from '../db/index.js';

import { type GithubTokenView, maskToken, SettingsError } from './service.js';

/**
 * The Plane integration's settings (Plane B1). One global set: a token, a
 * workspace, one project, the three states a story moves through, and the
 * repository its sessions are created in.
 *
 * Kept out of `service.ts`'s big `AppSettings` switch on purpose: it is one
 * nested `plane` object in the view and in the update, read and written here,
 * so the Plane code has one place to ask and the settings route one parser
 * to call.
 */

/** Plane's own cloud API; a self-hosted install points this at itself. */
export const DEFAULT_PLANE_BASE_URL = 'https://api.plane.so/api/v1/';

/** Bounds and default for the Plane poll interval, in minutes. */
export const MIN_PLANE_POLL_INTERVAL_MINUTES = 1;
export const MAX_PLANE_POLL_INTERVAL_MINUTES = 1440;
export const DEFAULT_PLANE_POLL_INTERVAL_MINUTES = 5;

/**
 * Bounds and default for how many stories one tick picks up. Every pick is a
 * session plus a headless planner, so the ceiling is low on purpose.
 */
export const MIN_PLANE_PICKS_PER_TICK = 1;
export const MAX_PLANE_PICKS_PER_TICK = 10;
export const DEFAULT_PLANE_PICKS_PER_TICK = 1;

const MAX_PLANE_ID_CHARS = 100;
const MS_PER_MINUTE = 60_000;

export interface PlaneSettings {
  readonly token: GithubTokenView;
  readonly baseUrl: string;
  readonly workspaceSlug: string | null;
  readonly projectId: string | null;
  readonly pickupStateId: string | null;
  readonly inProgressStateId: string | null;
  readonly reviewStateId: string | null;
  readonly repositoryId: string | null;
  readonly pollIntervalMinutes: number;
  readonly picksPerTick: number;
  /** Whether stories are picked up at all; the moves and comments always run. */
  readonly enabled: boolean;
}

/** Every field optional; `null` clears a stored value. */
export interface PlaneSettingsUpdate {
  readonly token?: string | null;
  readonly baseUrl?: string | null;
  readonly workspaceSlug?: string | null;
  readonly projectId?: string | null;
  readonly pickupStateId?: string | null;
  readonly inProgressStateId?: string | null;
  readonly reviewStateId?: string | null;
  readonly repositoryId?: string | null;
  readonly pollIntervalMinutes?: number;
  readonly picksPerTick?: number;
  readonly enabled?: boolean;
}

/** What the poller needs to pick stories up; `null` until all of it is set. */
export interface PlanePickupConfig {
  readonly projectId: string;
  readonly pickupStateId: string;
  readonly inProgressStateId: string;
  readonly reviewStateId: string;
  readonly repositoryId: string;
}

type IdField =
  | 'workspaceSlug'
  | 'projectId'
  | 'pickupStateId'
  | 'inProgressStateId'
  | 'reviewStateId'
  | 'repositoryId';

const ID_KEYS: Record<IdField, SettingKey> = {
  workspaceSlug: 'plane_workspace_slug',
  projectId: 'plane_project_id',
  pickupStateId: 'plane_pickup_state_id',
  inProgressStateId: 'plane_in_progress_state_id',
  reviewStateId: 'plane_review_state_id',
  repositoryId: 'plane_repository_id',
};

const ID_NOUNS: Record<IdField, string> = {
  workspaceSlug: 'The workspace slug',
  projectId: 'The project id',
  pickupStateId: 'The pick-up state',
  inProgressStateId: 'The in-progress state',
  reviewStateId: 'The review state',
  repositoryId: 'The repository',
};

export function getPlaneToken(db: Database): string | null {
  return getSetting(db, 'plane_token');
}

/** An absolute http(s) URL, the same check as Sentry's. */
export function isValidPlaneBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'http:' || url.protocol === 'https:';
}

/** The API root, always ending in `/` so paths can be appended. */
export function getPlaneBaseUrl(db: Database): string {
  const stored = getSetting(db, 'plane_base_url');
  const url = stored !== null && isValidPlaneBaseUrl(stored) ? stored : DEFAULT_PLANE_BASE_URL;
  return url.endsWith('/') ? url : `${url}/`;
}

export function getPlaneWorkspaceSlug(db: Database): string | null {
  return getSetting(db, 'plane_workspace_slug');
}

export function getPlanePollIntervalMinutes(db: Database): number {
  const stored = getSettingNumber(db, 'plane_poll_interval_minutes', 0);
  if (stored <= 0) return DEFAULT_PLANE_POLL_INTERVAL_MINUTES;
  return Math.min(MAX_PLANE_POLL_INTERVAL_MINUTES, Math.max(MIN_PLANE_POLL_INTERVAL_MINUTES, stored));
}

export function getPlanePollIntervalMs(db: Database): number {
  return getPlanePollIntervalMinutes(db) * MS_PER_MINUTE;
}

export function getPlanePicksPerTick(db: Database): number {
  const stored = getSettingNumber(db, 'plane_picks_per_tick', 0);
  if (stored <= 0) return DEFAULT_PLANE_PICKS_PER_TICK;
  return Math.min(MAX_PLANE_PICKS_PER_TICK, Math.max(MIN_PLANE_PICKS_PER_TICK, stored));
}

/** Off unless the operator switched it on: picking up creates sessions. */
export function getPlaneEnabled(db: Database): boolean {
  return getSetting(db, 'plane_enabled') === '1';
}

/** The ids the sync works with, or `null` while any of them is missing. */
export function getPlanePickupConfig(db: Database): PlanePickupConfig | null {
  const projectId = getSetting(db, 'plane_project_id');
  const pickupStateId = getSetting(db, 'plane_pickup_state_id');
  const inProgressStateId = getSetting(db, 'plane_in_progress_state_id');
  const reviewStateId = getSetting(db, 'plane_review_state_id');
  const repositoryId = getSetting(db, 'plane_repository_id');
  if (
    projectId === null ||
    pickupStateId === null ||
    inProgressStateId === null ||
    reviewStateId === null ||
    repositoryId === null
  ) {
    return null;
  }
  return { projectId, pickupStateId, inProgressStateId, reviewStateId, repositoryId };
}

export function readPlaneSettings(db: Database): PlaneSettings {
  const token = getPlaneToken(db);
  return {
    token: token === null ? { configured: false, last4: null } : maskToken(token),
    baseUrl: getPlaneBaseUrl(db),
    workspaceSlug: getPlaneWorkspaceSlug(db),
    projectId: getSetting(db, 'plane_project_id'),
    pickupStateId: getSetting(db, 'plane_pickup_state_id'),
    inProgressStateId: getSetting(db, 'plane_in_progress_state_id'),
    reviewStateId: getSetting(db, 'plane_review_state_id'),
    repositoryId: getSetting(db, 'plane_repository_id'),
    pollIntervalMinutes: getPlanePollIntervalMinutes(db),
    picksPerTick: getPlanePicksPerTick(db),
    enabled: getPlaneEnabled(db),
  };
}

/**
 * Checks what only the stored state can tell: the repository exists, and the
 * three states — as they will be once this update is saved — are distinct. A
 * pick-up state equal to the in-progress one would pick the same story up
 * forever; one equal to review would skip the work entirely.
 */
export function validatePlaneSettingsUpdate(db: Database, update: PlaneSettingsUpdate): void {
  if (typeof update.repositoryId === 'string' && getRepository(db, update.repositoryId) === null) {
    throw new SettingsError(400, 'invalid_plane_repository_id', `No repository has the id ${update.repositoryId}.`);
  }
  const current = readPlaneSettings(db);
  const pick = (value: string | null | undefined, stored: string | null): string | null =>
    value === undefined ? stored : value;
  const states = [
    pick(update.pickupStateId, current.pickupStateId),
    pick(update.inProgressStateId, current.inProgressStateId),
    pick(update.reviewStateId, current.reviewStateId),
  ].filter((state): state is string => state !== null);
  if (new Set(states).size !== states.length) {
    throw new SettingsError(
      400,
      'invalid_plane_states',
      'The pick-up, in-progress and review states must be three different states.',
    );
  }
}

/** Writes the update; call {@link validatePlaneSettingsUpdate} first. */
export function writePlaneSettings(db: Database, update: PlaneSettingsUpdate): void {
  withTransaction(db, () => {
    if (update.token === null) deleteSetting(db, 'plane_token');
    else if (update.token !== undefined) setSetting(db, 'plane_token', update.token);

    if (update.baseUrl === null) deleteSetting(db, 'plane_base_url');
    else if (update.baseUrl !== undefined) setSetting(db, 'plane_base_url', update.baseUrl);

    for (const field of Object.keys(ID_KEYS) as IdField[]) {
      const value = update[field];
      if (value === null) deleteSetting(db, ID_KEYS[field]);
      else if (value !== undefined) setSetting(db, ID_KEYS[field], value);
    }

    if (update.pollIntervalMinutes !== undefined) {
      setSettingNumber(db, 'plane_poll_interval_minutes', update.pollIntervalMinutes);
    }
    if (update.picksPerTick !== undefined) {
      setSettingNumber(db, 'plane_picks_per_tick', update.picksPerTick);
    }
    if (update.enabled !== undefined) setSetting(db, 'plane_enabled', update.enabled ? '1' : '0');
  });
}

/** A rejected field: an error code and what to tell the operator. */
interface Invalid {
  readonly error: string;
  readonly message: string;
}

/**
 * Parses the `plane` object of a settings update. An unknown field is
 * rejected rather than ignored, like the voice settings, so a typo in a
 * script does not silently save nothing.
 */
export function parsePlaneSettingsUpdate(raw: unknown): PlaneSettingsUpdate | Invalid {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { error: 'invalid_plane', message: 'The Plane settings must be a JSON object.' };
  }
  const input = raw as Record<string, unknown>;
  const known = new Set<string>([
    'token',
    'baseUrl',
    'pollIntervalMinutes',
    'picksPerTick',
    'enabled',
    ...Object.keys(ID_KEYS),
  ]);
  for (const name of Object.keys(input)) {
    if (!known.has(name)) return { error: 'invalid_plane', message: `Unknown Plane setting "${name}".` };
  }
  const update: { -readonly [K in keyof PlaneSettingsUpdate]: PlaneSettingsUpdate[K] } = {};

  if (input.token !== undefined) {
    if (input.token === null) update.token = null;
    else if (typeof input.token !== 'string') {
      return { error: 'invalid_plane_token', message: 'The token must be a string.' };
    } else {
      const token = input.token.trim();
      if (token === '') {
        return {
          error: 'invalid_plane_token',
          message: 'The token must not be empty. Send null to remove the stored token.',
        };
      }
      update.token = token;
    }
  }

  if (input.baseUrl !== undefined) {
    if (input.baseUrl === null) update.baseUrl = null;
    else if (typeof input.baseUrl !== 'string') {
      return { error: 'invalid_plane_base_url', message: 'The base URL must be a string.' };
    } else {
      const url = input.baseUrl.trim();
      if (url === '') update.baseUrl = null;
      else if (!isValidPlaneBaseUrl(url)) {
        return {
          error: 'invalid_plane_base_url',
          message: 'The base URL must be an absolute http(s) URL, such as https://api.plane.so/api/v1/.',
        };
      } else update.baseUrl = url;
    }
  }

  for (const field of Object.keys(ID_KEYS) as IdField[]) {
    const value = input[field];
    if (value === undefined) continue;
    const code = `invalid_plane_${ID_KEYS[field].replace(/^plane_/, '')}`;
    if (value === null) {
      update[field] = null;
      continue;
    }
    if (typeof value !== 'string') return { error: code, message: `${ID_NOUNS[field]} must be a string.` };
    const trimmed = value.trim();
    if (trimmed === '') {
      update[field] = null;
      continue;
    }
    if (trimmed.length > MAX_PLANE_ID_CHARS || !/^[A-Za-z0-9_.-]+$/.test(trimmed)) {
      return {
        error: code,
        message: `${ID_NOUNS[field]} may only hold letters, digits, ".", "_" and "-", up to ${String(MAX_PLANE_ID_CHARS)} characters.`,
      };
    }
    update[field] = trimmed;
  }

  if (input.pollIntervalMinutes !== undefined) {
    const value = input.pollIntervalMinutes;
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < MIN_PLANE_POLL_INTERVAL_MINUTES ||
      value > MAX_PLANE_POLL_INTERVAL_MINUTES
    ) {
      return {
        error: 'invalid_plane_poll_interval_minutes',
        message: `The Plane poll interval must be a whole number of minutes between ${String(MIN_PLANE_POLL_INTERVAL_MINUTES)} and ${String(MAX_PLANE_POLL_INTERVAL_MINUTES)}.`,
      };
    }
    update.pollIntervalMinutes = value;
  }

  if (input.picksPerTick !== undefined) {
    const value = input.picksPerTick;
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < MIN_PLANE_PICKS_PER_TICK ||
      value > MAX_PLANE_PICKS_PER_TICK
    ) {
      return {
        error: 'invalid_plane_picks_per_tick',
        message: `Stories per poll must be a whole number between ${String(MIN_PLANE_PICKS_PER_TICK)} and ${String(MAX_PLANE_PICKS_PER_TICK)}.`,
      };
    }
    update.picksPerTick = value;
  }

  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') {
      return { error: 'invalid_plane_enabled', message: 'enabled must be true or false.' };
    }
    update.enabled = input.enabled;
  }

  return update;
}
