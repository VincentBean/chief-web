/** Thrown when the server rejects a request; carries the HTTP status. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** Human-readable explanation from the server, when it sent one. */
    readonly detail: string | null = null,
  ) {
    super(detail ?? `${code} (HTTP ${status})`);
    this.name = 'ApiError';
  }
}

/**
 * `fetch` wrapper that speaks the server's JSON error shape and turns an
 * expired session into a redirect back to the login page.
 */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    },
  });

  // 204 (e.g. DELETE) has no body to parse.
  if (response.ok) return response.status === 204 ? (undefined as T) : ((await response.json()) as T);

  let code = `http_${response.status}`;
  let detail: string | null = null;
  try {
    const body = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof body.error === 'string') code = body.error;
    if (typeof body.message === 'string') detail = body.message;
  } catch {
    // Non-JSON error body; keep the status-derived code.
  }
  throw new ApiError(response.status, code, detail);
}

export async function login(password: string): Promise<void> {
  await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ password }) });
}

export async function logout(): Promise<void> {
  await api('/api/auth/logout', { method: 'POST' });
}

/**
 * Models an agent can be run on, mirroring the server's `AGENT_MODELS`.
 *
 * Claude Code's own `--model` aliases, so each keeps meaning the latest model
 * of its family. The empty string is the form the `<select>` uses for "no
 * choice" and is sent as `null`.
 */
export const AGENT_MODELS = ['opus', 'sonnet', 'haiku', 'fable'] as const;

export type AgentModel = (typeof AGENT_MODELS)[number];

/**
 * Models Claude Code accepts as an `--advisor`, mirroring the server's
 * `ADVISOR_MODELS`. A strict subset of {@link AGENT_MODELS}: Haiku is absent
 * because the CLI refuses it as an advisor and refuses at launch, which would
 * kill the whole build iteration.
 */
export const ADVISOR_MODELS = ['opus', 'sonnet', 'fable'] as const;

export type AdvisorModel = (typeof ADVISOR_MODELS)[number];

/**
 * Thinking effort levels Claude Code accepts as `--effort`, mirroring the
 * server's `EFFORT_LEVELS`. The `<select>` uses `''` for "CLI default", which
 * is sent as `null`.
 */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** Mirrors the server's `AppSettings`: the token is masked to its last 4 chars. */
export interface Settings {
  githubToken: { configured: boolean; last4: string | null };
  /** The Sentry auth token, masked the same way (US-002). */
  sentryToken: { configured: boolean; last4: string | null };
  /** How often Sentry is polled for new unresolved issues (US-002). */
  sentryPollIntervalMinutes: number;
  /** Model the triage-and-plan call runs on; never `null`, defaults to haiku. */
  sentryModel: AgentModel;
  /** How many issues one planning pass may plan, across repositories (US-010). */
  sentryPlansPerTick: number;
  /** Root of the Sentry API; self-hosted installs point this at themselves. */
  sentryBaseUrl: string;
  maxConcurrentSessions: number;
  /** Cap on one headless agent iteration, in minutes (US-019). */
  agentTimeoutMinutes: number;
  /** How often open pull requests are re-checked against GitHub (US-004). */
  prSyncIntervalMinutes: number;
  /** How often open pull requests are scanned for merge conflicts (US-004). */
  prConflictIntervalMinutes: number;
  /** Whether the merge conflict fixer may scan and push at all (US-004). */
  conflictFixEnabled: boolean;
  /**
   * Whether planners end a PRD with a TEST-001 story, and that story gets a
   * Docker daemon of its own (docs/testing.md).
   */
  testInRunningApp: boolean;
  /** Model the planning terminal runs on; `null` lets Claude Code choose. */
  planningModel: AgentModel | null;
  /** Model each build iteration runs on; `null` lets Claude Code choose. */
  buildModel: AgentModel | null;
  /** Model the pull request review runs on; `null` lets Claude Code choose. */
  reviewModel: AgentModel | null;
  /** Second model advising each build iteration; `null` means no advisor. */
  advisorModel: AdvisorModel | null;
  /** Thinking effort for planning and build when a session has none; `null` leaves it to Claude Code. */
  defaultEffort: EffortLevel | null;
  /** Whether new sessions start with their code-review flag on (US-004). */
  codeReviewDefault: boolean;
  /** One-click questions offered in the planning terminal; `[]` shows none. */
  planningQuestions: string[];
  /** Commit identity used by agents inside session containers (US-006). */
  gitAuthorName: string;
  gitAuthorEmail: string;
  /** Voice provider keys, masked like the GitHub token (voice US-001). */
  openrouterApiKey: { configured: boolean; last4: string | null };
  elevenlabsApiKey: { configured: boolean; last4: string | null };
  voice: VoiceSettings;
  /** The Plane integration (Plane B1); its token is masked like the others. */
  plane: PlaneSettings;
  /** Scribe's credits per minute, measured after a Scribe call (voice US-023); null before one. */
  voiceScribeCreditsPerMin: number | null;
  /** The account the operator made the default; null when the fallback applies. */
  defaultClaudeAccountId: string | null;
  /** The account PR review, feedback and conflict fixes run on; null follows the default. */
  prAutomationClaudeAccountId: string | null;
  /** The account Sentry plans and fixes run on; null follows the default. */
  sentryClaudeAccountId: string | null;
}

/** Mirrors the server's `VOICE_STT_PROVIDERS` and the other voice enums. */
export const VOICE_STT_PROVIDERS = ['openrouter', 'elevenlabs-realtime', 'browser'] as const;
export const VOICE_TTS_MODELS = ['eleven_flash_v2_5', 'eleven_turbo_v2_5', 'eleven_multilingual_v2'] as const;
export const VOICE_BARGE_IN_MODES = ['on', 'careful', 'off'] as const;
export const VOICE_EVENT_VERBOSITIES = ['important', 'all', 'none'] as const;
export const VOICE_LIVE_CAPTIONS = ['off', 'browser'] as const;

/** Mirrors the server's `VoiceSettings` (docs/voice-plan.md §14.1). */
export interface VoiceSettings {
  enabled: boolean;
  sttProvider: (typeof VOICE_STT_PROVIDERS)[number];
  /** OpenRouter speech-to-text slug. */
  orSttModel: string;
  /** ISO 639-1. */
  language: string;
  /** ISO 639-1, or `null` for none. */
  secondaryLanguage: string | null;
  keytermsEnabled: boolean;
  ttsModel: (typeof VOICE_TTS_MODELS)[number];
  /** ElevenLabs speaking speed, 70–120 (percent of the voice's own pace). */
  ttsSpeedPercent: number;
  /** ElevenLabs voice every agent speaks with; `null` until one is picked. */
  voiceId: string | null;
  orTtsModel: string;
  orTtsVoice: string;
  orTtsSampleRate: number;
  chiefModel: string;
  sessionModel: AgentModel;
  vadSilenceMs: number;
  bargeIn: (typeof VOICE_BARGE_IN_MODES)[number];
  eventVerbosity: (typeof VOICE_EVENT_VERBOSITIES)[number];
  /** IANA. */
  timezone: string;
  pronunciations: Record<string, string>;
  transcriptRetentionDays: number;
  pttGlobal: boolean;
  liveCaptions: (typeof VOICE_LIVE_CAPTIONS)[number];
  speculativeChief: boolean;
}

export interface SettingsUpdate {
  /** Omit to leave the stored token untouched; `null` removes it. */
  githubToken?: string | null;
  /** The same rules as `githubToken`, for Sentry (US-002). */
  sentryToken?: string | null;
  sentryPollIntervalMinutes?: number;
  /** No "let Claude Code choose" here — the planning pass always has a model. */
  sentryModel?: AgentModel;
  sentryPlansPerTick?: number;
  /** `null` restores Sentry's own hosted API. */
  sentryBaseUrl?: string | null;
  maxConcurrentSessions?: number;
  agentTimeoutMinutes?: number;
  prSyncIntervalMinutes?: number;
  prConflictIntervalMinutes?: number;
  conflictFixEnabled?: boolean;
  testInRunningApp?: boolean;
  /** `null` hands the choice back to Claude Code's own default. */
  planningModel?: AgentModel | null;
  buildModel?: AgentModel | null;
  reviewModel?: AgentModel | null;
  /** `null` turns the advisor off again; it is off unless chosen. */
  advisorModel?: AdvisorModel | null;
  /** `null` hands the effort back to Claude Code's own default. */
  defaultEffort?: EffortLevel | null;
  codeReviewDefault?: boolean;
  /** Trimmed and blank entries dropped by the server; `null` restores the defaults. */
  planningQuestions?: string[] | null;
  /** `null` restores the built-in default (`chief-web`/`chief-web@localhost`). */
  gitAuthorName?: string | null;
  gitAuthorEmail?: string | null;
  /** Omit to leave the stored key untouched; `null` removes it. */
  openrouterApiKey?: string | null;
  elevenlabsApiKey?: string | null;
  voice?: Partial<VoiceSettings>;
  plane?: PlaneSettingsUpdate;
  /** An existing account id; `null` hands the choice to the fallback. */
  defaultClaudeAccountId?: string | null;
  /** An existing account id; `null` follows the default account. */
  prAutomationClaudeAccountId?: string | null;
  sentryClaudeAccountId?: string | null;
}

export async function fetchSettings(signal?: AbortSignal): Promise<Settings> {
  return api<Settings>('/api/settings', signal ? { signal } : {});
}

export async function saveSettings(update: SettingsUpdate): Promise<Settings> {
  return api<Settings>('/api/settings', { method: 'PUT', body: JSON.stringify(update) });
}

/**
 * Checks a token against `GET /user`. Pass the freshly typed token to validate
 * before saving; omit it to validate the one already stored.
 */
export async function validateGithubToken(token?: string): Promise<{ login: string }> {
  return api<{ login: string }>('/api/settings/github/validate', {
    method: 'POST',
    body: JSON.stringify(token === undefined ? {} : { token }),
  });
}

/** The agent API token as Settings sees it (send-to-chief US-002); never the token itself. */
export interface AgentTokenStatus {
  configured: boolean;
  createdAt: string | null;
  lastUsedAt: string | null;
}

/** The one response that carries the plaintext; `publicUrl` is `PUBLIC_URL`, empty when unset. */
export interface GeneratedAgentToken {
  token: string;
  createdAt: string;
  publicUrl: string;
}

export async function fetchAgentToken(signal?: AbortSignal): Promise<AgentTokenStatus> {
  return api<AgentTokenStatus>('/api/settings/agent-token', signal ? { signal } : {});
}

/** Generates or regenerates: the previous token stops working at once. */
export async function generateAgentToken(): Promise<GeneratedAgentToken> {
  return api<GeneratedAgentToken>('/api/settings/agent-token', { method: 'POST' });
}

export async function revokeAgentToken(): Promise<void> {
  await api<void>('/api/settings/agent-token', { method: 'DELETE' });
}

/** One voice of the operator's ElevenLabs library (voice US-001). */
export interface ElevenLabsVoice {
  voiceId: string;
  name: string;
  category: string | null;
  previewUrl: string | null;
  labels: Record<string, string>;
}

/** Mirrors the server's `VoiceStatus` (`GET /api/voice/status`, voice US-007). */
export interface VoiceStatus {
  configured: boolean;
  /** `voice_disabled`, `openrouter_key_missing`, … while not configured. */
  reason: string | null;
  providers: {
    stt: string;
    tts: 'elevenlabs' | 'openrouter';
    chiefModel: string;
    openrouter: boolean;
    elevenlabs: boolean;
  };
  elBalance: { remaining: number; limit: number; resetsAt: string | null } | null;
  activeCallId: string | null;
}

export async function fetchVoiceStatus(signal?: AbortSignal): Promise<VoiceStatus> {
  return api<VoiceStatus>('/api/voice/status', signal ? { signal } : {});
}

/** A past call in the history (voice US-024; `GET /api/voice/calls`). */
export interface VoiceCallSummary {
  id: string;
  startedAt: string;
  endedAt: string | null;
  durationSeconds: number;
  endReason: 'hangup' | 'idle' | 'error' | 'taken_over' | null;
  /** The call running right now; the server refuses to delete it. */
  active: boolean;
  providers: { stt: string; tts: string };
  cost: { elChars: number; sttSeconds: number; scribeSeconds: number; orCostUsd: number; claudeTurns: number };
}

/** One stored transcript row (`GET /api/voice/calls/:id`). */
export interface VoiceTurn {
  id: number;
  turn: number;
  speaker: 'user' | 'chief' | 'session' | 'event' | 'agent';
  sessionId: string | null;
  sessionName: string | null;
  text: string;
  interrupted: boolean;
  tools: { name: string; status: string; summary: string }[];
  latency: {
    speechEnd: string | null;
    transcript: string | null;
    firstToken: string | null;
    firstChunk: string | null;
    firstAudioSent: string | null;
    firstAudioPlayed: string | null;
  };
  createdAt: string;
}

export async function fetchVoiceCalls(limit = 100, signal?: AbortSignal): Promise<VoiceCallSummary[]> {
  const { calls } = await api<{ calls: VoiceCallSummary[] }>(
    `/api/voice/calls?limit=${String(limit)}`,
    signal ? { signal } : {},
  );
  return calls;
}

export async function fetchVoiceCall(
  id: string,
  signal?: AbortSignal,
): Promise<{ call: VoiceCallSummary; turns: VoiceTurn[] }> {
  return api(`/api/voice/calls/${encodeURIComponent(id)}`, signal ? { signal } : {});
}

export async function deleteVoiceCall(id: string): Promise<void> {
  await api<void>(`/api/voice/calls/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** The ElevenLabs voice list, fetched by the server with the stored key. */
export async function fetchVoiceVoices(signal?: AbortSignal): Promise<ElevenLabsVoice[]> {
  const { voices } = await api<{ voices: ElevenLabsVoice[] }>('/api/voice/voices', signal ? { signal } : {});
  return voices;
}

/** The four OpenRouter names Settings → Voice holds. */
export interface OpenRouterSlugs {
  orSttModel: string;
  chiefModel: string;
  orTtsModel: string;
  orTtsVoice: string;
}

export interface OpenRouterKeyCheck {
  /** `null` when only the models were checked. */
  key: {
    label: string | null;
    usage: number | null;
    limit: number | null;
    limitRemaining: number | null;
    isFreeTier: boolean;
  } | null;
  models: { field: keyof OpenRouterSlugs; value: string; ok: boolean; problem: string | null }[];
}

/**
 * Checks an OpenRouter key and validates the slugs against the catalog. Pass
 * a typed key and typed slugs to check them before saving; omitted ones fall
 * back to what is stored.
 */
export async function checkOpenRouterKey(input: { key?: string; models?: Partial<OpenRouterSlugs>; modelsOnly?: boolean }): Promise<OpenRouterKeyCheck> {
  return api<OpenRouterKeyCheck>('/api/voice/test/openrouter-key', { method: 'POST', body: JSON.stringify(input) });
}

export interface ElevenLabsKeyCheck {
  tier: string | null;
  characterCount: number;
  characterLimit: number;
  remaining: number;
  resetsAt: string | null;
}

export async function checkElevenLabsKey(key?: string): Promise<ElevenLabsKeyCheck> {
  return api<ElevenLabsKeyCheck>('/api/voice/test/elevenlabs-key', {
    method: 'POST',
    body: JSON.stringify(key === undefined ? {} : { key }),
  });
}

export interface SttTestResult {
  /** What OpenRouter heard; empty when it was silence or a known hallucination. */
  text: string;
  /** Server-side round trip of the transcription, in milliseconds. */
  ms: number;
}

/** Settings → "Test microphone" (voice US-004): a 16 kHz WAV through the server's STT. */
export async function testSpeechToText(wav: ArrayBuffer): Promise<SttTestResult> {
  return api<SttTestResult>('/api/voice/test/stt', {
    method: 'POST',
    body: wav,
    headers: { 'content-type': 'audio/wav' },
  });
}

export interface TtsTestAudio {
  /** Raw PCM16 LE mono. */
  pcm: ArrayBuffer;
  sampleRate: number;
}

/** Settings → "Play test voice" (voice US-006): one sentence through one provider. */
export async function testTextToSpeech(text: string, provider: 'elevenlabs' | 'openrouter'): Promise<TtsTestAudio> {
  const response = await fetch('/api/voice/test/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, provider }),
  });
  if (!response.ok) {
    let code = `http_${response.status}`;
    let detail: string | null = null;
    try {
      const body = (await response.json()) as { error?: unknown; message?: unknown };
      if (typeof body.error === 'string') code = body.error;
      if (typeof body.message === 'string') detail = body.message;
    } catch {
      // Non-JSON error body; keep the status-derived code.
    }
    throw new ApiError(response.status, code, detail);
  }
  return { pcm: await response.arrayBuffer(), sampleRate: Number(response.headers.get('x-sample-rate') ?? '24000') || 24000 };
}

/** Mirrors the server's `ClaudeAuthStatus` (US-008). */
export interface ClaudeAuthStatus {
  authenticated: boolean;
  authMethod: string | null;
  account: string | null;
  organization: string | null;
  subscription: string | null;
  checkedAt: string;
  /** Why the check could not run; `authenticated` is then always false. */
  error: string | null;
}

/** The temporary `claude auth login` container and its terminal, if running. */
export interface ClaudeLogin {
  active: boolean;
  /** The account being signed in; null when no login is open. */
  accountId: string | null;
  terminalId: string | null;
  containerId: string | null;
  containerName: string | null;
}

/** Mirrors the server's `ClaudeAccountStatusView` (multiple accounts US-004). */
export interface ClaudeAccountStatus {
  id: string;
  nickname: string | null;
  /** The last probed profile; kept while the account is signed out. */
  email: string | null;
  organization: string | null;
  subscription: string | null;
  authenticated: boolean;
  /** Why the check could not run; `authenticated` is then always false. */
  error: string | null;
  checkedAt: string;
  /** 5-hour and 7-day plan usage as last fetched (US-005); null before the first fetch. */
  usage: ClaudeUsage | null;
}

/** One rolling limit window (multiple accounts US-005). */
export interface ClaudeUsageWindow {
  /** Percentage used, 0–100. */
  utilization: number;
  /** When it resets; null when nothing has been used in it yet. */
  resetsAt: string | null;
}

/** Mirrors the server's `ClaudeUsage`. A window is null when the account has none (API-key logins). */
export interface ClaudeUsage {
  fiveHour: ClaudeUsageWindow | null;
  sevenDay: ClaudeUsageWindow | null;
  fetchedAt: string;
  error: string | null;
}

/** The usage error that means only a new login helps; the refresh token is gone. */
export const CLAUDE_SIGN_IN_AGAIN = 'sign in again';

export function claudeNeedsSignIn(usage: ClaudeUsage | null | undefined): boolean {
  return usage?.error === CLAUDE_SIGN_IN_AGAIN;
}

/** "5h 42% · 7d 10%", leaving out a window the account does not have; null when there is neither. */
export function describeClaudeUsage(usage: ClaudeUsage | null | undefined): string | null {
  if (usage == null) return null;
  const parts: string[] = [];
  if (usage.fiveHour !== null) parts.push(`5h ${String(Math.round(usage.fiveHour.utilization))}%`);
  if (usage.sevenDay !== null) parts.push(`7d ${String(Math.round(usage.sevenDay.utilization))}%`);
  return parts.length === 0 ? null : parts.join(' · ');
}

export interface ClaudeState {
  /** Every account in display order. */
  accounts: ClaudeAccountStatus[];
  /**
   * The pinned default when `defaultIsExplicit`; otherwise only a stand-in (the
   * first signed-in account), because work that follows the default is then
   * placed automatically. Null when no account exists.
   */
  defaultAccountId: string | null;
  /** True when the operator pinned a default; false when accounts are chosen automatically. */
  defaultIsExplicit: boolean;
  login: ClaudeLogin;
}

/** The nickname, else the email, else the bare id of an account never signed in. */
export function claudeAccountName(account: Pick<ClaudeAccountStatus, 'id' | 'nickname' | 'email'>): string {
  return account.nickname ?? account.email ?? `Account ${account.id.slice(0, 8)}`;
}

/** Sessions can launch once any account is signed in. */
export function claudeSignedIn(state: ClaudeState): boolean {
  return state.accounts.some((account) => account.authenticated);
}

/** One account's entry in the state, or null when it is not listed. */
export function claudeAccountStatus(
  state: ClaudeState,
  accountId: string | null,
): ClaudeAccountStatus | null {
  return state.accounts.find((account) => account.id === accountId) ?? null;
}

/** Mirrors the server's `ClaudeAccount` row. */
export interface ClaudeAccount {
  id: string;
  nickname: string | null;
  email: string | null;
  organization: string | null;
  subscription: string | null;
  authMethod: string | null;
  position: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Starting or ending one account's login. `account` is null when closing an
 * abandoned "add account" login deleted the account it had created.
 */
export interface ClaudeAccountLogin {
  account: ClaudeAccount | null;
  status: ClaudeAuthStatus | null;
  login: ClaudeLogin;
}

/**
 * `refresh` skips the server's cached probe result — worth paying the extra
 * container start for right after a login, not on every page load.
 */
export async function fetchClaudeState(
  options: { refresh?: boolean; signal?: AbortSignal } = {},
): Promise<ClaudeState> {
  const path = options.refresh === true ? '/api/claude?refresh=1' : '/api/claude';
  return api<ClaudeState>(path, options.signal ? { signal: options.signal } : {});
}

/** Adds a Claude account and opens the terminal that signs it in. */
export async function addClaudeAccount(): Promise<ClaudeAccountLogin> {
  return api<ClaudeAccountLogin>('/api/claude/accounts', { method: 'POST' });
}

/** Opens the login terminal of an existing account, to sign it in again. */
export async function startClaudeLogin(accountId: string): Promise<ClaudeAccountLogin> {
  return api<ClaudeAccountLogin>(`/api/claude/accounts/${encodeURIComponent(accountId)}/login`, {
    method: 'POST',
  });
}

/** Closes an account's login terminal, removes the container, and re-probes it. */
export async function stopClaudeLogin(accountId: string): Promise<ClaudeAccountLogin> {
  return api<ClaudeAccountLogin>(`/api/claude/accounts/${encodeURIComponent(accountId)}/login`, {
    method: 'DELETE',
  });
}

/** Sets or clears (`null`, show the email) an account's nickname (US-006). */
export async function renameClaudeAccount(accountId: string, nickname: string | null): Promise<ClaudeAccount> {
  return api<ClaudeAccount>(`/api/claude/accounts/${encodeURIComponent(accountId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ nickname }),
  });
}

/** Makes an account the one launches use unless told otherwise. */
export async function makeDefaultClaudeAccount(accountId: string): Promise<{ defaultAccountId: string | null }> {
  return api<{ defaultAccountId: string | null }>(
    `/api/claude/accounts/${encodeURIComponent(accountId)}/default`,
    { method: 'POST' },
  );
}

/** Re-probes one account, skipping the cached status. */
export async function checkClaudeAccount(accountId: string): Promise<ClaudeAccountStatus> {
  return api<ClaudeAccountStatus>(`/api/claude/accounts/${encodeURIComponent(accountId)}/check`, {
    method: 'POST',
  });
}

/** How many sessions and recurring tasks name the account explicitly. */
export interface ClaudeAccountBindings {
  sessions: number;
  recurringTasks: number;
}

export async function fetchClaudeAccountBindings(accountId: string): Promise<ClaudeAccountBindings> {
  return api<ClaudeAccountBindings>(`/api/claude/accounts/${encodeURIComponent(accountId)}/bindings`);
}

/**
 * Removes an account and its credentials. Refused with 409 `account_is_default`
 * while it is the default and others exist, and `account_in_use` while a
 * container mounting it runs.
 */
export async function removeClaudeAccount(accountId: string): Promise<void> {
  await api<void>(`/api/claude/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' });
}

/** Mirrors the server's `RepositoryView`: the private key is never included. */
export interface Repository {
  id: string;
  name: string;
  sshUrl: string;
  githubSlug: string;
  defaultBaseBranch: string;
  /** The deploy key line to paste into GitHub; null for imported PEM keys. */
  publicKey: string | null;
  keyFingerprint: string | null;
  keySource: 'generated' | 'imported' | null;
  keyConfigured: boolean;
  /** The linked Sentry project; both slugs are set, or both are null. */
  sentryOrg: string | null;
  sentryProject: string | null;
  /** Markdown folded into this repository's AI code review prompt; null if unset. */
  reviewContext: string | null;
  /** The starting value of "open a pull request" on a new session for this repository. */
  openPullRequestDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RepositoryInput {
  name?: string;
  sshUrl?: string;
  /** Omit to let the server derive it from the SSH URL. */
  githubSlug?: string;
  defaultBaseBranch?: string;
  /** Omit on create to have the server generate an ed25519 keypair. */
  privateKey?: string;
  /** `null` unlinks Sentry; both slugs are set together or not at all. */
  sentryOrg?: string | null;
  sentryProject?: string | null;
  /** `null` or an empty string clears the review context. */
  reviewContext?: string | null;
  openPullRequestDefault?: boolean;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  stderr: string;
}

export async function fetchRepositories(signal?: AbortSignal): Promise<Repository[]> {
  const body = await api<{ repositories: Repository[] }>(
    '/api/repositories',
    signal ? { signal } : {},
  );
  return body.repositories;
}

export async function createRepository(input: RepositoryInput): Promise<Repository> {
  return api<Repository>('/api/repositories', { method: 'POST', body: JSON.stringify(input) });
}

export async function updateRepository(id: string, input: RepositoryInput): Promise<Repository> {
  return api<Repository>(`/api/repositories/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

export async function deleteRepository(id: string): Promise<void> {
  await api<void>(`/api/repositories/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Mirrors the server's `RepositoryLoginView`: the password is never returned. */
export interface RepositoryLogin {
  id: string;
  label: string;
  url: string;
  username: string;
  created_at: string;
}

export interface RepositoryLoginInput {
  /** Omit or leave blank for the URL's host plus the username. */
  label?: string;
  url: string;
  username: string;
  password: string;
}

export async function fetchRepositoryLogins(repositoryId: string, signal?: AbortSignal): Promise<RepositoryLogin[]> {
  const body = await api<{ logins: RepositoryLogin[] }>(
    `/api/repositories/${encodeURIComponent(repositoryId)}/logins`,
    signal ? { signal } : {},
  );
  return body.logins;
}

export async function createRepositoryLogin(repositoryId: string, input: RepositoryLoginInput): Promise<RepositoryLogin> {
  return api<RepositoryLogin>(`/api/repositories/${encodeURIComponent(repositoryId)}/logins`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function deleteRepositoryLogin(repositoryId: string, loginId: string): Promise<void> {
  await api<void>(
    `/api/repositories/${encodeURIComponent(repositoryId)}/logins/${encodeURIComponent(loginId)}`,
    { method: 'DELETE' },
  );
}

/** Runs `git ls-remote` in a runner container; a failed remote still resolves. */
export async function testRepositoryConnection(id: string): Promise<ConnectionTestResult> {
  return api<ConnectionTestResult>(
    `/api/repositories/${encodeURIComponent(id)}/test-connection`,
    { method: 'POST' },
  );
}

/**
 * Mirrors `SESSION_STATUSES` on the server, which this tuple has to be kept
 * in step with by hand. `finished` means the build ended without a pull
 * request; a delivered session runs through `reviewing` and `fixing` while
 * its pull request is still a draft, is `pr-open` from the moment that pull
 * request is ready for review until the sync sees it merged, and `merged`
 * after that.
 *
 * A tuple rather than a bare union because the session list enumerates it to
 * offer one filter option per status (US-007); the order is the lifecycle.
 */
export const SESSION_STATUSES = [
  'pending',
  'ready',
  'building',
  'waiting',
  'deciding',
  'failed',
  'finished',
  'reviewing',
  'fixing',
  'pr-open',
  'merged',
] as const;

export type SessionStatus = (typeof SESSION_STATUSES)[number];

/** Mirrors the server's `SessionView` (US-010). */
export interface Session {
  id: string;
  repositoryId: string;
  repositoryName: string;
  name: string;
  status: SessionStatus;
  baseBranch: string;
  featureBranch: string;
  prTargetBranch: PrTargetBranch;
  /** UTC ISO-8601, or null when the session is unscheduled. */
  scheduledStartAt: string | null;
  /**
   * The scheduled moment passed while the session was still pending, so
   * nothing started it. Marking it ready starts it there and then.
   */
  scheduleMissed: boolean;
  /**
   * The session's headless planning draft, if it has one (headless planning
   * A5): the list shows "N questions" while it waits on the operator.
   */
  planningDraft: { state: PlanningDraftState; openQuestions: number } | null;
  /** The Plane story this session was picked up from; null for any other. */
  plane: { ref: string; url: string | null } | null;
  queuedAt: string | null;
  /** 1-based place in the FIFO build queue (US-018); null when not waiting. */
  queuePosition: number | null;
  containerId: string | null;
  /** The recurring task this session is a run of; null for a hand-made one. */
  recurringTaskId: string | null;
  /** That task's name, for the link back to it; null whenever the id is. */
  recurringTaskName: string | null;
  prUrl: string | null;
  lastError: string | null;
  /** Which step a failed session failed at (US-019); null when it has not. */
  failureStage: FailureStage | null;
  /**
   * When a session held by Claude's usage limit may resume (US-003); null when
   * it is not held.
   */
  waitingUntil: string | null;
  /** Story progress for the dashboard; both 0 until the PRD has been parsed. */
  stories: { total: number; done: number };
  /** Whether `/workspace/repo` is a clone — i.e. whether setup finished. */
  cloned: boolean;
  /** Whether the pull request this session opens is reviewed automatically. */
  codeReview: boolean;
  /** Whether delivery opens a pull request, or only pushes the branch. */
  openPullRequest: boolean;
  /** Whether the delivery pushed the branch and stopped, pull request off. */
  pushedOnly: boolean;
  /** The feedback the session was started from; null when it was not. */
  feedback: string | null;
  /** The session's own thinking effort; null follows the global default. */
  effort: EffortLevel | null;
  /** The session's own Claude account; null follows the default account. */
  claudeAccountId: string | null;
  /**
   * The account it runs on, failover aside: its own, else the pinned default,
   * else the account the automatic choice last launched it on. Null for an
   * automatic session that has not launched yet.
   */
  effectiveClaudeAccountId: string | null;
  /** True while it is pinned to no account, so each launch chooses one automatically. */
  automaticClaudeAccount: boolean;
  /**
   * The account the session runs on while its own is on hold (failover,
   * US-015); null when it runs on its own account.
   */
  failoverClaudeAccountId: string | null;
  /** How many of its stories run at once (async stories US-001), 1 to 10. */
  maxParallelStories: number;
  /**
   * The session this one builds after (docs/sessions.md#building-after-another-session),
   * or null. It starts only once that one is built, branches off its branch,
   * and keeps its pull request a draft until that one is merged.
   */
  parent: SessionLink | null;
  /** The sessions that build after this one, oldest first. */
  children: SessionLink[];
  /** The branch the feature branch was put on top of when its first build started, or null. */
  stackedOn: string | null;
  /** True while a start waits for the parent to be built; it is queued meanwhile. */
  waitingForParent: boolean;
  /** True while the open pull request is kept a draft until the parent is merged. */
  draftHeldForParent: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Another session as a session links to it: its parent or one of its children. */
export interface SessionLink {
  id: string;
  name: string;
  status: SessionStatus;
  featureBranch: string;
  prUrl: string | null;
}

export type PrTargetBranch = 'develop' | 'main';

/** Mirrors the server's `FailureStage` (US-019): where a session failed. */
export type FailureStage =
  | 'agent'
  | 'prd'
  | 'push'
  | 'pull_request'
  | 'review'
  | 'feedback'
  | 'container_lost';

/** What each stage is called on screen. */
export function failureStageLabel(stage: FailureStage): string {
  switch (stage) {
    case 'agent':
      return 'the agent';
    case 'prd':
      return 'the PRD';
    case 'push':
      return 'the push';
    case 'pull_request':
      return 'the pull request';
    case 'review':
      return 'the code review';
    case 'feedback':
      return 'the feedback run';
    case 'container_lost':
      return 'the container';
  }
}

/**
 * Mirrors the server's `isDeliveryStage`: the stages after the build, whose
 * retry re-runs delivery from the step that failed and never a story.
 */
export function isDeliveryStage(stage: FailureStage | null): boolean {
  return (
    stage === 'push' || stage === 'pull_request' || stage === 'review' || stage === 'feedback'
  );
}

export interface SessionInput {
  repositoryId: string;
  name: string;
  /** Omit to use the repository's default base branch. */
  baseBranch?: string;
  prTargetBranch: PrTargetBranch;
  /** UTC ISO-8601; omit or null for "start it by hand". */
  scheduledStartAt?: string | null;
  /** Omit to fall back to the global "code review by default" setting. */
  codeReview?: boolean;
  /** Omit to fall back to the repository's "open a pull request by default". */
  openPullRequest?: boolean;
  /**
   * What a user reported; planning then opens on it. At most
   * `MAX_FEEDBACK_LENGTH` characters once trimmed, or the server answers 400.
   */
  feedback?: string;
  /** Omit or null to follow the global default thinking effort. */
  effort?: EffortLevel | null;
  /** Omit or null to run on the default Claude account. */
  claudeAccountId?: string | null;
  /**
   * How many stories may build at the same time, `MIN_PARALLEL_STORIES` to
   * `MAX_PARALLEL_STORIES`; omit for the server default of 3.
   */
  maxParallelStories?: number;
  /** The session of the same repository to build after; omit to build on its own. */
  parentSessionId?: string | null;
}

/** Mirror the server's parallel-story bounds and default (db/sessions.ts). */
export const MIN_PARALLEL_STORIES = 1;
export const MAX_PARALLEL_STORIES = 10;
export const DEFAULT_PARALLEL_STORIES = 3;

/** Mirrors the server's `MAX_FEEDBACK_LENGTH` (sessions/service.ts). */
export const MAX_FEEDBACK_LENGTH = 4000;

/** The clone's outcome; `ok: false` is an answer, not a failed request. */
export interface SessionSetup {
  ok: boolean;
  code: string;
  message: string;
  /** git's own output, worth showing verbatim when something went wrong. */
  stderr: string;
}

export interface SessionWithSetup {
  session: Session;
  setup: SessionSetup;
}

/** The feature branch a session name will produce; mirrors the server. */
export function featureBranchFor(name: string): string {
  return `chief/${name}`;
}

export async function fetchSessions(signal?: AbortSignal): Promise<Session[]> {
  const body = await api<{ sessions: Session[] }>('/api/sessions', signal ? { signal } : {});
  return body.sessions;
}

/**
 * Creates the session and clones the repository into its container. Resolves
 * even when the clone failed — read `setup.ok`.
 */
export async function createSession(input: SessionInput): Promise<SessionWithSetup> {
  return api<SessionWithSetup>('/api/sessions', { method: 'POST', body: JSON.stringify(input) });
}

/**
 * Deletes the session, its container and its workspace (US-015). The feature
 * branch on the remote and its pull request are deliberately left alone.
 */
export async function deleteSession(id: string): Promise<void> {
  await api<void>(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** "Retry setup" on a pending session whose clone did not finish. */
export async function retrySessionSetup(id: string): Promise<SessionWithSetup> {
  return api<SessionWithSetup>(`/api/sessions/${encodeURIComponent(id)}/setup`, { method: 'POST' });
}

/** A container the operator can open a terminal in (US-007). */
export interface Container {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
}

/** Mirrors the server's `TerminalView`. */
export interface Terminal {
  id: string;
  container: string;
  containerName: string;
  command: string[];
  status: 'running' | 'exited';
  exitCode: number | null;
  cols: number;
  rows: number;
  clients: number;
  scrollbackBytes: number;
  createdAt: string;
  lastActivityAt: string;
}

export interface TerminalInput {
  container: string;
  /** Omit to let the server start a login shell (bash, falling back to sh). */
  command?: string[];
  cwd?: string;
  cols?: number;
  rows?: number;
}

export async function fetchContainers(signal?: AbortSignal): Promise<Container[]> {
  const body = await api<{ containers: Container[] }>('/api/containers', signal ? { signal } : {});
  return body.containers;
}

export async function fetchTerminals(signal?: AbortSignal): Promise<Terminal[]> {
  const body = await api<{ terminals: Terminal[] }>('/api/terminals', signal ? { signal } : {});
  return body.terminals;
}

export async function createTerminal(input: TerminalInput): Promise<Terminal> {
  return api<Terminal>('/api/terminals', { method: 'POST', body: JSON.stringify(input) });
}

/** Kills the process inside the container and forgets the terminal. */
export async function closeTerminal(id: string): Promise<void> {
  await api<void>(`/api/terminals/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * WebSocket URL for a terminal's PTY. Same origin as the page, so the session
 * cookie is sent with the handshake and the gateway can authenticate it.
 */
export function terminalSocketUrl(id: string): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}/api/terminals/${encodeURIComponent(id)}/stream`;
}

/** A problem the PRD parser found; `line` is 1-based, or 0 for the whole file. */
export interface PrdParseError {
  line: number;
  message: string;
}

/** Mirrors the server's `PrdStatus` (US-011): the state of `prd.md` on disk. */
export interface PrdStatus {
  /** Path relative to the repository root. */
  path: string;
  exists: boolean;
  /** True only when the file exists and has no parse errors. */
  parses: boolean;
  storyCount: number;
  /** Unanswered bullets under `## Open Questions`. */
  openQuestions: number;
  errors: PrdParseError[];
  updatedAt: string | null;
  bytes: number;
}

export type PlanningMode = 'create' | 'edit' | 'decide';

/** Mirrors the server's `PlanningView` (US-011). */
export interface Planning {
  sessionId: string;
  sessionName: string;
  status: Session['status'];
  /** Terminal to attach to, or null when planning has never been started. */
  terminalId: string | null;
  running: boolean;
  exitCode: number | null;
  /** Which prompt the current (or last) terminal was started with. */
  mode: PlanningMode | null;
  /** Which prompt starting one now would use: `edit` once a PRD exists. */
  nextMode: PlanningMode;
  /**
   * Whether a terminal can be opened right now, and which conversation it
   * would be: `plan` while the session is pending, `decide` while its build
   * waits for an answer (decisions US-010), `null` otherwise.
   */
  canStart: 'plan' | 'decide' | null;
  cwd: string;
  prd: PrdStatus;
  /** The standard questions from Settings, re-read on every request. */
  readonly questions: string[];
  /** The headless planning draft (headless planning A4); `null` when none was asked for. */
  readonly draft: PlanningDraft | null;
}

/** Mirrors the server's `PlanningDraftState`. */
export type PlanningDraftState = 'queued' | 'drafting' | 'questions' | 'done' | 'failed' | 'interrupted' | 'held';

/** One question the headless planner left open; mirrors the server's `PlanningQuestion`. */
export interface PlanningQuestion {
  id: string;
  round: number;
  position: number;
  question: string;
  context: string | null;
  /** Two to four options, or none for a free-text question. */
  options: string[];
  /** One of `options` when there are any; free text otherwise. */
  recommendation: string | null;
  status: 'open' | 'answered' | 'dismissed';
  answer: string | null;
  askedAt: string;
  answeredAt: string | null;
}

/** Mirrors the server's `PlanningDraftView`. */
export interface PlanningDraft {
  state: PlanningDraftState;
  round: number;
  lastError: string | null;
  startedAt: string;
  updatedAt: string;
  /** Open questions, and the history of answered and dismissed ones. */
  questions: PlanningQuestion[];
  /** The PRD's `## TL;DR`: what will be built, in a few sentences; `null` without one. */
  summary: string | null;
}

/** "Draft it for me": a headless Claude researches and writes the PRD, then lists what it could not decide. */
export async function startPlanningDraft(id: string, context?: string): Promise<Planning> {
  return api<Planning>(`/api/sessions/${encodeURIComponent(id)}/planning/draft`, {
    method: 'POST',
    body: JSON.stringify(context === undefined || context === '' ? {} : { context }),
  });
}

/** Answers every open question of the round at once; the planner resumes on them. */
export async function answerPlanningDraft(
  id: string,
  answers: { questionId: string; answer: string }[],
  note?: string,
): Promise<Planning> {
  return api<Planning>(`/api/sessions/${encodeURIComponent(id)}/planning/answers`, {
    method: 'POST',
    body: JSON.stringify({ answers, ...(note === undefined || note === '' ? {} : { note }) }),
  });
}

/** "Request changes" on the draft: free text the planner applies to the PRD. */
export async function revisePlanningDraft(id: string, note: string): Promise<Planning> {
  return api<Planning>(`/api/sessions/${encodeURIComponent(id)}/planning/revise`, {
    method: 'POST',
    body: JSON.stringify({ note }),
  });
}

/** Runs a failed, interrupted or held draft again, carrying on where it stopped. */
export async function retryPlanningDraft(id: string): Promise<Planning> {
  return api<Planning>(`/api/sessions/${encodeURIComponent(id)}/planning/draft/retry`, { method: 'POST' });
}

export async function fetchSession(id: string, signal?: AbortSignal): Promise<Session> {
  return api<Session>(`/api/sessions/${encodeURIComponent(id)}`, signal ? { signal } : {});
}

/** Polled by the session page: it is a file stat plus a parse, never a Docker call. */
export async function fetchPlanning(id: string, signal?: AbortSignal): Promise<Planning> {
  return api<Planning>(`/api/sessions/${encodeURIComponent(id)}/planning`, signal ? { signal } : {});
}

/** One story of `prd.md`, as parsed; mirrors the server's `SessionPrdStoryView`. */
export interface SessionPrdStory {
  /** Identifier from the PRD, e.g. `US-001`. */
  id: string;
  title: string;
  description: string;
  priority: number;
  status: 'todo' | 'in-progress' | 'done';
  acceptanceCriteria: { text: string; checked: boolean }[];
}

/**
 * Mirrors the server's `SessionPrdView`: the session's `prd.md`, parsed. A
 * missing or unparsable PRD is still a 200 — `status` says which, and the
 * parsed fields are then `null` or empty.
 */
export interface SessionPrd {
  status: PrdStatus;
  /** From `# PRD: Name`. */
  project: string | null;
  /** The paragraph under the title. */
  description: string | null;
  stories: SessionPrdStory[];
  /** Unanswered bullets under `## Open Questions`. */
  openQuestions: string[];
}

export async function fetchPrd(id: string, signal?: AbortSignal): Promise<SessionPrd> {
  return api<SessionPrd>(`/api/sessions/${encodeURIComponent(id)}/prd`, signal ? { signal } : {});
}

/** The last test of the session's running app (docs/testing.md). */
export type TestOutcome = 'passed' | 'failed' | 'not_possible';

export interface TestReport {
  outcome: TestOutcome;
  summary: string;
  /** How the agent started the app. */
  environment: string | null;
  checks: { name: string; result: 'passed' | 'failed' | 'skipped'; details: string | null; screenshots: string[] }[];
  /** What the agent fixed and committed while testing. */
  fixes: string[];
  screenshots: { file: string; caption: string | null }[];
}

export interface StoredTestReport {
  sessionId: string;
  storyId: string;
  outcome: TestOutcome;
  report: TestReport;
  /** The story attempt that wrote it, 1-based. */
  attempt: number;
  reportedAt: string;
}

export async function fetchTestReport(id: string, signal?: AbortSignal): Promise<StoredTestReport | null> {
  const body = await api<{ report: StoredTestReport | null }>(
    `/api/sessions/${encodeURIComponent(id)}/test-report`,
    signal ? { signal } : {},
  );
  return body.report;
}

export function testScreenshotUrl(id: string, file: string): string {
  return `/api/sessions/${encodeURIComponent(id)}/test-report/screenshots/${encodeURIComponent(file)}`;
}

/**
 * Starts the interactive `claude` that writes the PRD. `context` fills chief's
 * `{{CONTEXT}}` slot and is only used when no `prd.md` exists yet — otherwise
 * the server starts chief's edit prompt instead.
 */
export async function startPlanning(
  id: string,
  context?: string,
  options: { stopVoiceAgent?: boolean; intent?: 'plan' | 'decide' } = {},
): Promise<Planning> {
  return api<Planning>(`/api/sessions/${encodeURIComponent(id)}/planning`, {
    method: 'POST',
    body: JSON.stringify({
      ...(context === undefined || context === '' ? {} : { context }),
      // The operator's yes to closing the session's voice agent first (voice US-025).
      ...(options.stopVoiceAgent === true ? { stopVoiceAgent: true } : {}),
      // "Discuss this": a read-only terminal on the open question (decisions US-010).
      ...(options.intent === 'decide' ? { intent: 'decide' } : {}),
    }),
  });
}

/** Ends the conversation and kills the process. */
export async function stopPlanning(id: string): Promise<Planning> {
  return api<Planning>(`/api/sessions/${encodeURIComponent(id)}/planning`, { method: 'DELETE' });
}

/** One row of the `stories` table: a story from the PRD, as parsed (US-012). */
export interface Story {
  /** Surrogate row id; the PRD identifier is `storyId`. */
  id: number;
  sessionId: string;
  /** Identifier from the PRD, e.g. `US-001`. */
  storyId: string;
  title: string;
  priority: number;
  status: 'todo' | 'in-progress' | 'done';
  commitSha: string | null;
  /** The merge commit of a parallel story on the session branch; null otherwise. */
  mergeSha: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Mirrors the server's `ReadyResult` (US-012). A PRD that does not parse comes
 * back with `ok: false` and the line-numbered errors in `prd.errors` — a result
 * to show, not a failed request.
 */
export interface Readiness {
  ok: boolean;
  /** True when a missed schedule was honoured as part of this call (US-017). */
  started: boolean;
  session: Session;
  prd: PrdStatus;
  stories: Story[];
}

export async function fetchStories(id: string, signal?: AbortSignal): Promise<Story[]> {
  const body = await api<{ stories: Story[] }>(
    `/api/sessions/${encodeURIComponent(id)}/stories`,
    signal ? { signal } : {},
  );
  return body.stories;
}

/** "Mark ready": parses `prd.md` and, if it is usable, syncs and promotes. */
export async function markSessionReady(id: string): Promise<Readiness> {
  return api<Readiness>(`/api/sessions/${encodeURIComponent(id)}/ready`, { method: 'POST' });
}

/**
 * Sets, changes or clears the scheduled start (US-017). Allowed while the
 * session is pending or ready; `null` removes the schedule.
 */
export async function setSessionSchedule(
  id: string,
  scheduledStartAt: string | null,
): Promise<Session> {
  return api<Session>(`/api/sessions/${encodeURIComponent(id)}/schedule`, {
    method: 'PUT',
    body: JSON.stringify({ scheduledStartAt }),
  });
}

/**
 * Turns the automatic code review of this session's pull request on or off
 * (US-005). Allowed until the session is finished, after which the review has
 * either run or missed its chance.
 */
export async function setSessionCodeReview(id: string, codeReview: boolean): Promise<Session> {
  return api<Session>(`/api/sessions/${encodeURIComponent(id)}/code-review`, {
    method: 'PUT',
    body: JSON.stringify({ codeReview }),
  });
}

/**
 * Sets this session’s thinking effort, or `null` to follow the global
 * default (US-005). A running build picks it up from its next iteration;
 * refused once the session is finished.
 */
export async function setSessionEffort(id: string, effort: EffortLevel | null): Promise<Session> {
  return api<Session>(`/api/sessions/${encodeURIComponent(id)}/effort`, {
    method: 'PUT',
    body: JSON.stringify({ effort }),
  });
}

/**
 * Sets how many of this session's stories may build at the same time. It
 * applies from the next story the build starts; refused (409) once the
 * stories are built, and (400) outside 1–10.
 */
export async function setSessionMaxParallelStories(id: string, maxParallelStories: number): Promise<Session> {
  return api<Session>(`/api/sessions/${encodeURIComponent(id)}/max-parallel-stories`, {
    method: 'PUT',
    body: JSON.stringify({ maxParallelStories }),
  });
}

/**
 * Sets the session this one builds after, or with `null` lets it build on its
 * own (docs/sessions.md#building-after-another-session). A new parent is
 * refused (409) once the first build started; clearing is not.
 */
export async function setSessionParent(id: string, parentSessionId: string | null): Promise<Session> {
  return api<Session>(`/api/sessions/${encodeURIComponent(id)}/parent`, {
    method: 'PUT',
    body: JSON.stringify({ parentSessionId }),
  });
}

/**
 * Binds the session to a Claude account, or with `null` back to the default
 * account (multiple accounts US-012). Refused once no agent runs again.
 */
export async function setSessionClaudeAccount(id: string, claudeAccountId: string | null): Promise<Session> {
  return api<Session>(`/api/sessions/${encodeURIComponent(id)}/account`, {
    method: 'PATCH',
    body: JSON.stringify({ claudeAccountId }),
  });
}

/**
 * Turns opening a pull request for this session on or off (US-008). Refused
 * once the pull request exists or the delivery is over.
 */
export async function setSessionOpenPullRequest(id: string, openPullRequest: boolean): Promise<Session> {
  return api<Session>(`/api/sessions/${encodeURIComponent(id)}/open-pull-request`, {
    method: 'PUT',
    body: JSON.stringify({ openPullRequest }),
  });
}

/** "Back to planning": returns a ready session to pending so the PRD can change. */
export async function backToPlanning(id: string): Promise<Readiness> {
  return api<Readiness>(`/api/sessions/${encodeURIComponent(id)}/ready`, { method: 'DELETE' });
}

/** Mirrors the server's `BuildView` (US-013): the state of the Ralph loop. */
export interface Build {
  sessionId: string;
  sessionName: string;
  status: Session['status'];
  /** True while the server is driving a loop for this session. */
  running: boolean;
  /** Iterations started in the current run; 0 when none is running. */
  iteration: number;
  /** The dynamic cap the run aborts at: remaining stories + 50%, min 10. */
  maxIterations: number;
  /** The story the current iteration is implementing. */
  currentStoryId: string | null;
  /** Consecutive fruitless iterations on that story; 2 retries are allowed. */
  attempts: number;
  stories: Story[];
  prd: PrdStatus;
  lastError: string | null;
  /** Which step a failed session failed at (US-019). */
  failureStage: FailureStage | null;
  /** The per-iteration agent timeout in force, in milliseconds (US-019). */
  agentTimeoutMs: number;
  startedAt: string | null;
  /** Waiting for a build slot: ready, in the queue, nothing spawned yet. */
  queued: boolean;
  /** Its 1-based place in that queue — shown as "Queued (#2)" — or null. */
  queuePosition: number | null;
  /**
   * The parent a queued session waits for (docs/sessions.md#building-after-another-session):
   * it starts by itself once that one is built. Null when nothing holds it back.
   */
  waitingForParent: { id: string; name: string; status: SessionStatus } | null;
  /** Build slots in use right now, of every kind, across the server (US-006). */
  activeBuilds: number;
  /** The cap they are counted against, from the settings page. */
  maxConcurrentBuilds: number;
  /** The question the agent stopped to ask (decisions US-010); null when none. */
  decision: Decision | null;
  /**
   * Every open question, oldest first (async stories US-010): a build running
   * stories in parallel can have one per story waiting at once.
   */
  decisions: Decision[];
  /** How long a question stands before the agent gives up on it. */
  decisionTimeoutMs: number | null;
  /** Every story as the scheduler sees it (async stories US-012). */
  storyPlan: StoryPlan[];
  /** Where the dependency plan came from; null while there is none yet. */
  planSource: 'agent' | 'fallback' | null;
  /** Why the plan fell back to the sequential chain; null for an agent plan. */
  planReason: string | null;
}

/** Where one story stands in the build; mirrors the server's `StoryPlanState`. */
export type StoryPlanState = 'waiting on dependencies' | 'ready' | 'running' | 'merging' | 'deciding' | 'blocked' | 'done';

/** One story of `Build.storyPlan`; mirrors the server's `StoryPlanView`. */
export interface StoryPlan {
  storyId: string;
  /** The stories it waits on, in priority order. */
  dependsOn: string[];
  state: StoryPlanState;
  /** Failed attempts it has spent in the current run. */
  attempts: number;
}

/**
 * One question a build agent asked the operator (decisions US-010). Mirrors
 * the server's `DecisionView`.
 */
export interface Decision {
  id: string;
  question: string;
  /** The choices the agent offered, in its own order; may be empty. */
  options: string[];
  /** What it had established, and why the question matters. */
  context: string | null;
  /** Which option it would take if nobody answered. */
  recommendation: string | null;
  /** The story its iteration was on. */
  storyId: string | null;
  askedAt: string;
  /** When the agent stops waiting; null once nothing is waiting any more. */
  waitingUntil: string | null;
  /**
   * False once the agent that asked has gone — a restart, a stopped build.
   * The question is then a record of what was asked, not something to answer.
   */
  waiting: boolean;
}

/** Polled by the session page while a build runs; a file read plus a map lookup. */
export async function fetchBuild(id: string, signal?: AbortSignal): Promise<Build> {
  return api<Build>(`/api/sessions/${encodeURIComponent(id)}/build`, signal ? { signal } : {});
}

/** "Start build": promotes a ready session to `building` and starts the loop. */
export async function startBuild(id: string): Promise<Build> {
  return api<Build>(`/api/sessions/${encodeURIComponent(id)}/build`, { method: 'POST' });
}

/**
 * The decision, in the operator's own words, handed to the agent that is
 * waiting for it (decisions US-010). The build is `building` again by the time
 * this answers.
 */
export async function answerDecision(id: string, answer: string, decisionId?: string): Promise<Build> {
  return api<Build>(`/api/sessions/${encodeURIComponent(id)}/decision`, {
    method: 'POST',
    body: JSON.stringify(decisionId === undefined ? { answer } : { answer, decisionId }),
  });
}

/** "Stop build": signals the agent and returns the session to `ready`. */
export async function stopBuild(id: string): Promise<Build> {
  return api<Build>(`/api/sessions/${encodeURIComponent(id)}/build`, { method: 'DELETE' });
}

/**
 * "Resume now": lifts Claude's usage-limit hold before its hour is up and puts
 * every held session back to work (US-008), not only the one being looked at —
 * the hold is on the account, so there is nothing narrower to lift. Answers
 * with how many sessions were actually started; the rest are on the queue.
 */
export async function clearUsageLimitHold(): Promise<{ resumed: number }> {
  return api<{ ok: true; resumed: number }>('/api/limits/hold/clear', { method: 'POST' });
}

/** The global usage-limit hold, if one is in force (US-002). */
export async function fetchHold(signal?: AbortSignal): Promise<{ until: string | null }> {
  return api<{ until: string | null }>('/api/limits/hold', signal ? { signal } : {});
}

/* -------------------------------------------------------------------- stats */

/** One calendar day (UTC) of activity, from the server's `DayActivity`. */
export interface DayActivity {
  /** `YYYY-MM-DD`. */
  day: string;
  storiesDone: number;
  sessionsFinished: number;
  sessionsCreated: number;
}

export interface RepositoryStats {
  repositoryId: string;
  name: string;
  sessions: number;
  storiesDone: number;
  storiesTotal: number;
  finished: number;
  failed: number;
  active: number;
}

/** One build slot in use, and what is holding it (US-006). */
export interface BuildSlot {
  kind: 'session' | 'pr-review' | 'pr-feedback' | 'pr-conflict-fix';
  /** A session id, or `<repositoryId>:<prNumber>` for the pull-request kinds. */
  refId: string;
  /** For a person: a session name, "Review of PR #12", "Conflict fix: PR #7". */
  label: string;
}

/** One entry of the unified build queue, in FIFO order (US-006). */
export interface QueuedBuild {
  kind: 'session' | 'pr-review' | 'pr-feedback';
  refId: string;
  label: string;
  /** 1-based place in the queue: the "#2" the UI shows. */
  position: number;
  queuedAt: string;
}

/** What kind of work is holding a build slot, in the operator's words. */
export function buildSlotKindLabel(kind: BuildSlot['kind']): string {
  switch (kind) {
    case 'session':
      return 'Session';
    case 'pr-review':
      return 'PR review';
    case 'pr-feedback':
      return 'PR feedback';
    case 'pr-conflict-fix':
      return 'Conflict fix';
  }
}

/**
 * The whole pool as one tooltip: the count, every occupied slot, and whatever
 * is waiting behind them. The meter in the sidebar and the one on the overview
 * both hang this off `title`, so hovering answers "why is nothing starting?".
 */
export function describeBuildSlots(builds: Stats['builds']): string {
  const lines = [`${String(builds.active)} of ${String(builds.max)} build slots in use`];
  for (const slot of builds.slots) lines.push(`• ${buildSlotKindLabel(slot.kind)}: ${slot.label}`);
  if (builds.slots.length === 0) lines.push('• nothing is building');
  if (builds.queue.length > 0) {
    lines.push(`${String(builds.queue.length)} queued, in the order they were asked for`);
    for (const entry of builds.queue) {
      lines.push(`• #${String(entry.position)} ${buildSlotKindLabel(entry.kind)}: ${entry.label}`);
    }
  }
  return lines.join('\n');
}

/** Mirrors the server's `StatsView`: everything the overview page shows. */
export interface Stats {
  generatedAt: string;
  sessions: { total: number; byStatus: Record<Session['status'], number> };
  stories: { total: number; done: number; inProgress: number; todo: number };
  prRuns: { total: number; running: number; finished: number; failed: number };
  pullRequestsOpened: number;
  builds: {
    /** Build slots in use, of every kind — what the cap actually counts. */
    active: number;
    queued: number;
    max: number;
    free: number;
    slots: BuildSlot[];
    queue: QueuedBuild[];
  };
  hold: { until: string | null };
  /**
   * The machine the server runs on. `cpu` is the busy fraction (0–1) since the
   * previous poll, and is null on the first read after a restart, when there is
   * no earlier sample to measure against. Memory is in bytes.
   */
  host: { cpu: number | null; cores: number; memory: { used: number; total: number } };
  /** Voice calls this calendar month (UTC); ElevenLabs credits include Scribe once its rate was measured. */
  voice: { enabled: boolean; calls: number; minutes: number; elCredits: number; orCostUsd: number };
  /**
   * What the sidebar's Sentry badge reads. `configured` is whether a Sentry token
   * is saved; `awaitingDecision` counts issues with local status `planned`: a fix
   * plan waiting on the operator.
   */
  sentry: { configured: boolean; awaitingDecision: number };
  /** Every Claude account's cached usage and hold, in display order (multiple accounts US-005). */
  accounts: { id: string; usage: ClaudeUsage | null; holdUntil: string | null }[];
  /**
   * The account the automatic choice would start new work on right now, or
   * null when no account can take work.
   */
  automaticAccountId: string | null;
  /** Oldest first. */
  activity: DayActivity[];
  repositories: RepositoryStats[];
}

/** Polled by the overview and the app shell; aggregates over the database only. */
export async function fetchStats(signal?: AbortSignal, days = 14): Promise<Stats> {
  return api<Stats>(`/api/stats?days=${String(days)}`, signal ? { signal } : {});
}

/**
 * "Leave queue": takes a waiting session back to plain `ready` (US-018).
 * Nothing was spawned for it, so there is nothing to unwind.
 */
export async function leaveQueue(id: string): Promise<Build> {
  return api<Build>(`/api/sessions/${encodeURIComponent(id)}/queue`, { method: 'DELETE' });
}

/** One iteration's section of the build log (US-016). */
export interface BuildLogIteration {
  iteration: number;
  storyId: string | null;
  startedAt: string;
  /** `null` while the iteration is still running. */
  endedAt: string | null;
  exitCode: number | null;
  text: string;
}

/** Everything the server had when the socket attached. */
export interface BuildLogHistory {
  /** Where the file lives in the clone, as the UI names it. */
  path: string;
  iterations: BuildLogIteration[];
  /** True when older output was dropped because the file is long. */
  truncated: boolean;
}

/** What the server reports as the log grows. */
export type BuildLogEvent =
  | { type: 'begin'; iteration: number; storyId: string | null; startedAt: string }
  | { type: 'append'; text: string }
  | { type: 'end'; exitCode: number | null; endedAt: string };

/** Mirrors the server's `BuildLogMessage`: replay first, then live events. */
export type BuildLogMessage = { type: 'attached'; history: BuildLogHistory } | BuildLogEvent;

/**
 * WebSocket URL for a session's build log. Same origin as the page, so the
 * session cookie rides along with the handshake (see {@link terminalSocketUrl}).
 */
export function buildLogSocketUrl(id: string): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}/api/sessions/${encodeURIComponent(id)}/build/log`;
}

/**
 * Mirrors the server's `DeliveryResult` (US-014): the outcome of pushing the
 * feature branch and opening the pull request.
 */
export interface Delivery {
  ok: boolean;
  sessionId: string;
  status: Session['status'];
  prUrl: string | null;
  /** True when an open pull request already existed and was adopted. */
  adopted: boolean;
  code: string;
  message: string;
  /** git's output when the push is what failed; empty otherwise. */
  stderr: string;
}

/**
 * "Retry push & PR": re-attempts only the delivery of a session whose stories
 * are all done. Nothing is rebuilt, and no story is run again.
 */
export async function retryDelivery(id: string): Promise<Delivery> {
  return api<Delivery>(`/api/sessions/${encodeURIComponent(id)}/delivery`, { method: 'POST' });
}

/**
 * Mirrors the server's `RetryPlan` (US-019): what "Retry" would do to a failed
 * session, so the button can say so before it is pressed.
 */
export interface RetryPlan {
  action: 'build' | 'delivery';
  stage: FailureStage | null;
  reason: string;
}

/** Mirrors the server's `RetryResult`: the plan, plus whichever view it ran. */
export interface Retry extends RetryPlan {
  ok: boolean;
  sessionId: string;
  status: Session['status'];
  prUrl: string | null;
  message: string;
  build: Build | null;
  delivery: Delivery | null;
}

/**
 * "Retry" on a failed session. The server picks the resumption point from the
 * stage the session failed at: the loop starts again at the first story that is
 * not done, or the push and pull request re-run on their own. Neither redoes
 * work that is already committed.
 */
export async function retrySession(id: string): Promise<Retry> {
  return api<Retry>(`/api/sessions/${encodeURIComponent(id)}/retry`, { method: 'POST' });
}

/** The session detail page, which is where planning happens. */
export function sessionPath(id: string): string {
  return `/sessions/${encodeURIComponent(id)}`;
}

/* --------------------------------------------------------- recurring tasks */

/**
 * Mirrors the server's `RECURRING_TASK_OUTCOMES` (US-001): how a task's most
 * recent occurrence ended. `started` is a run that is still going.
 */
export const RECURRING_TASK_OUTCOMES = [
  'started',
  'skipped',
  'fire-failed',
  'pr-opened',
  'pushed',
  'clean',
  'failed',
] as const;

export type RecurringTaskOutcome = (typeof RECURRING_TASK_OUTCOMES)[number];

/** Mirrors the server's `RecurringTaskView` (US-003): one task definition. */
export interface RecurringTask {
  id: string;
  repositoryId: string;
  repositoryName: string;
  name: string;
  prompt: string;
  cronExpression: string;
  /**
   * The schedule in words — "At 03:00, only on Monday". The server owns cron
   * semantics, so nothing here parses the expression; `null` only for a row
   * whose expression stopped being valid, which the API refuses to store.
   */
  scheduleDescription: string | null;
  baseBranch: string;
  prTarget: PrTargetBranch;
  runCodeReview: boolean;
  paused: boolean;
  /** The account every run is created on; null follows the default account. */
  claudeAccountId: string | null;
  /** UTC ISO-8601 of the next occurrence; null while the task is paused. */
  nextRunAt: string | null;
  lastOutcome: RecurringTaskOutcome | null;
  /** The outcome in the operator's words, straight from the server. */
  lastOutcomeLabel: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Every editable field, all optional: `PUT` is one endpoint for edits and for
 * pause/resume, and the server recomputes `nextRunAt` when the schedule or
 * `paused` actually changed.
 */
export interface RecurringTaskInput {
  name?: string;
  prompt?: string;
  cronExpression?: string;
  baseBranch?: string;
  prTarget?: PrTargetBranch;
  runCodeReview?: boolean;
  paused?: boolean;
  /** `null` hands the task back to the default account. */
  claudeAccountId?: string | null;
}

export async function fetchRecurringTasks(signal?: AbortSignal): Promise<RecurringTask[]> {
  const body = await api<{ recurringTasks: RecurringTask[] }>(
    '/api/recurring-tasks',
    signal ? { signal } : {},
  );
  return body.recurringTasks;
}

export async function updateRecurringTask(
  id: string,
  input: RecurringTaskInput,
): Promise<RecurringTask> {
  return api<RecurringTask>(`/api/recurring-tasks/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

export async function deleteRecurringTask(id: string): Promise<void> {
  await api<void>(`/api/recurring-tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * Everything `POST /api/recurring-tasks` insists on, plus the fields it will
 * default. Separate from `RecurringTaskInput` — whose fields are all optional
 * because `PUT` is edits *and* pause/resume — so the create form cannot
 * compile without a repository, a name, a prompt and a schedule.
 */
export interface CreateRecurringTaskInput {
  repositoryId: string;
  name: string;
  prompt: string;
  cronExpression: string;
  baseBranch?: string;
  prTarget?: PrTargetBranch;
  runCodeReview?: boolean;
  paused?: boolean;
  claudeAccountId?: string | null;
}

export async function createRecurringTask(input: CreateRecurringTaskInput): Promise<RecurringTask> {
  return api<RecurringTask>('/api/recurring-tasks', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/**
 * One task, for the edit form. The server also sends the occurrence history
 * from this endpoint; the form has no use for it, and US-009's detail page is
 * where that half gets a type.
 */
export async function fetchRecurringTask(id: string, signal?: AbortSignal): Promise<RecurringTask> {
  return api<RecurringTask>(
    `/api/recurring-tasks/${encodeURIComponent(id)}`,
    signal ? { signal } : {},
  );
}

/** Mirrors the server's `RecurringTaskRunView` (US-003): the session a run made. */
export interface RecurringTaskRun {
  id: string;
  name: string;
  status: Session['status'];
  prUrl: string | null;
}

/**
 * Mirrors the server's `RecurringTaskOccurrenceView` (US-003): one row of a
 * task's history.
 *
 * `session` is null for an occurrence that never made one — a skip, a failure
 * to fire — and for a run whose session has since been deleted. `detail` is
 * the reason in the server's words: why it was skipped, why it could not
 * start, what it failed on, or (for `pr-opened`) the pull request's URL.
 */
export interface RecurringTaskOccurrence {
  id: number;
  occurredAt: string;
  outcome: RecurringTaskOutcome;
  outcomeLabel: string;
  detail: string | null;
  session: RecurringTaskRun | null;
}

/**
 * Mirrors the server's `RECURRING_TASK_HISTORY_LIMIT`: how many occurrences the
 * detail endpoint returns, so the page can say when it is showing a window of a
 * longer history rather than the whole of it.
 */
export const RECURRING_TASK_HISTORY_LIMIT = 100;

/**
 * Mirrors the server's `RecurringTaskDetailView`: the task plus the newest
 * {@link RECURRING_TASK_HISTORY_LIMIT} of its occurrences.
 */
export interface RecurringTaskDetail extends RecurringTask {
  occurrences: RecurringTaskOccurrence[];
}

/** One task with its run history, for the detail page (US-009). */
export async function fetchRecurringTaskDetail(
  id: string,
  signal?: AbortSignal,
): Promise<RecurringTaskDetail> {
  return api<RecurringTaskDetail>(
    `/api/recurring-tasks/${encodeURIComponent(id)}`,
    signal ? { signal } : {},
  );
}

/** The recurring task detail page, which is where its run history lives. */
export function recurringTaskPath(id: string): string {
  return `/recurring-tasks/${encodeURIComponent(id)}`;
}

/**
 * Mirrors the server's `CronPreview` (US-008): an expression judged without
 * anything being stored, so the form can say what a schedule means while it is
 * still being typed. The server owns cron semantics; nothing here parses one.
 */
export interface CronPreview {
  /** Echoed back, so a late answer can be matched against what is in the box. */
  expression: string;
  valid: boolean;
  /** "At 03:00, only on Monday"; null when the expression is not valid. */
  description: string | null;
  /** UTC ISO-8601, shown on the visitor's own clock; null when invalid. */
  nextRunAt: string | null;
  /** Why it was rejected, in the cron module's words; null when it was not. */
  message: string | null;
}

export async function previewCron(expression: string, signal?: AbortSignal): Promise<CronPreview> {
  return api<CronPreview>(
    `/api/cron/preview?expression=${encodeURIComponent(expression)}`,
    signal ? { signal } : {},
  );
}

/* ------------------------------------------------------------ pull requests */

/** Mirrors the server's `PullRequestView`: one open pull request. */
export interface PullRequest {
  number: number;
  title: string;
  /** The `html_url`, for the "GitHub" link. */
  url: string;
  headRef: string;
  baseRef: string;
  draft: boolean;
  /**
   * The head branch lives on another repository. chief-web pushes with this
   * repository's deploy key, which cannot write there, so a fork cannot be
   * processed (US-021).
   */
  fromFork: boolean;
  authorLogin: string | null;
  updatedAt: string;
  /** The session that opened it, when chief-web did; null otherwise. */
  sessionId: string | null;
  /** The last feedback run against it, when there has been one. */
  run: PrRun | null;
  /** The last code review started on it by hand, when there has been one. */
  review: PrReview | null;
  /**
   * What the merge conflict fixer has made of it (US-006): null when it has
   * never conflicted, or nothing has been tried on it yet.
   */
  conflictFix: PrConflictFix | null;
}

/**
 * One repository's answer. Grouped rather than flat because each group is one
 * GitHub call: a repository whose call failed carries its own error and the
 * rest of the page still renders.
 */
export interface RepositoryPullRequests {
  repositoryId: string;
  repositoryName: string;
  githubSlug: string;
  pullRequests: PullRequest[];
  error: string | null;
  message: string | null;
  /** More pages existed than were read; this is not all of them. */
  truncated: boolean;
}

export interface PullRequestList {
  repositories: RepositoryPullRequests[];
  /** When GitHub was actually asked; a cached answer keeps its original time. */
  fetchedAt: string;
}

/**
 * Every open pull request across the configured repositories.
 *
 * Slow and rate limited — one GitHub call per repository — so this is never
 * polled: the page loads it once, refreshes on demand, and revalidates when the
 * tab becomes visible again.
 */
export async function fetchPullRequests(
  options: { refresh?: boolean; signal?: AbortSignal } = {},
): Promise<PullRequestList> {
  const path = options.refresh === true ? '/api/pull-requests?refresh=1' : '/api/pull-requests';
  return api<PullRequestList>(path, options.signal ? { signal: options.signal } : {});
}

/** One comment on a review thread. */
export interface ReviewComment {
  /** REST id; the only comment a reply may target is the thread's first. */
  databaseId: number | null;
  authorLogin: string | null;
  /** `User`, `Bot`… Shown, never filtered on — bot reviews are the point. */
  authorType: string | null;
  body: string;
  url: string;
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  /** Its lines have changed since it was written. */
  isOutdated: boolean;
  viewerCanReply: boolean;
  viewerCanResolve: boolean;
  path: string | null;
  line: number | null;
  comments: ReviewComment[];
}

/** The body of an approve / request-changes / comment review. */
export interface ReviewSummary {
  id: string;
  authorLogin: string | null;
  authorType: string | null;
  state: string;
  body: string;
  url: string;
  submittedAt: string | null;
}

/** Mirrors the server's `PullRequestFeedback`: what a run would be sent. */
export interface PullRequestFeedback {
  slug: string;
  number: number;
  title: string;
  url: string;
  state: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  fromFork: boolean;
  threads: ReviewThread[];
  reviews: ReviewSummary[];
  truncated: boolean;
}

/** Read only when a row is expanded: one GraphQL call per pull request. */
export async function fetchPullRequestFeedback(
  repositoryId: string,
  number: number,
  signal?: AbortSignal,
): Promise<PullRequestFeedback> {
  return api<PullRequestFeedback>(
    `/api/pull-requests/${encodeURIComponent(repositoryId)}/${String(number)}/feedback`,
    signal ? { signal } : {},
  );
}

/** Stable key for a pull request in React lists and per-row state. */
export function pullRequestKey(repositoryId: string, number: number): string {
  return `${repositoryId}#${String(number)}`;
}

/** Where a live feedback run is; null once it is over. */
export type PrRunPhase =
  | 'starting'
  | 'fetching-feedback'
  | 'checking-out'
  | 'running-agent'
  | 'pushing'
  | 'replying';

export type PrRunStatus = 'pending' | 'running' | 'finished' | 'failed';

export type PrFailureStage =
  | 'feedback'
  | 'checkout'
  | 'agent'
  | 'outcome'
  | 'push'
  | 'reply'
  | 'container_lost';

export interface PrThread {
  threadId: string;
  key: string;
  kind: 'thread' | 'review';
  outcome: 'addressed' | 'skipped' | 'unreported' | null;
  summary: string | null;
  replied: boolean;
  replyUrl: string | null;
  resolved: boolean;
  error: string | null;
}

/** Mirrors the server's `PrRunView`: one pass over a pull request's feedback. */
export interface PrRun {
  id: string;
  repositoryId: string;
  prNumber: number;
  prUrl: string;
  prTitle: string;
  headBranch: string;
  status: PrRunStatus;
  /** True while the server is driving it right now. */
  running: boolean;
  phase: PrRunPhase | null;
  /** Passes made so far; quoted in the reply footer. */
  attempt: number;
  failureStage: PrFailureStage | null;
  /** True while it is waiting in the build queue for a slot. */
  queued: boolean;
  /** Its 1-based place in that queue; null when it is not in it. */
  queuePosition: number | null;
  lastError: string | null;
  /** The commit the last successful push delivered. */
  headSha: string | null;
  threads: PrThread[];
  startedAt: string | null;
  finishedAt: string | null;
}

/** What the operator is told each phase means, while it is happening. */
export function prPhaseLabel(phase: PrRunPhase): string {
  switch (phase) {
    case 'starting':
      return 'starting';
    case 'fetching-feedback':
      return 'reading comments';
    case 'checking-out':
      return 'checking out';
    case 'running-agent':
      return 'agent running';
    case 'pushing':
      return 'pushing';
    case 'replying':
      return 'answering on GitHub';
  }
}

/** What the UI calls a failure stage. */
export function prFailureStageLabel(stage: PrFailureStage): string {
  switch (stage) {
    case 'feedback':
      return 'reading the comments';
    case 'checkout':
      return 'the checkout';
    case 'agent':
      return 'the agent';
    case 'outcome':
      return 'the agent’s report';
    case 'push':
      return 'the push';
    case 'reply':
      return 'answering on GitHub';
    case 'container_lost':
      return 'the container';
  }
}

/**
 * "Process feedback comments".
 *
 * Pushes to the pull request's own branch and writes replies on GitHub under
 * the token's account, so this is only ever called from the confirmation.
 */
export async function startPrRun(repositoryId: string, number: number): Promise<PrRun> {
  return api<PrRun>(
    `/api/pull-requests/${encodeURIComponent(repositoryId)}/${String(number)}/run`,
    { method: 'POST' },
  );
}

export async function fetchPrRun(runId: string, signal?: AbortSignal): Promise<PrRun> {
  return api<PrRun>(`/api/pull-requests/runs/${encodeURIComponent(runId)}`, signal ? { signal } : {});
}

/** Signals the agent; anything already committed and pushed is kept. */
export async function stopPrRun(runId: string): Promise<PrRun> {
  return api<PrRun>(`/api/pull-requests/runs/${encodeURIComponent(runId)}`, { method: 'DELETE' });
}

/* ------------------------------------------------------------ pr reviews */

/** Where a live review is; null once it is over. */
export type PrReviewPhase = 'starting' | 'checking-out' | 'reviewing' | 'publishing';

export type PrReviewFailureStage = 'checkout' | 'agent' | 'findings' | 'publish' | 'container_lost';

/** Mirrors the server's `PrReviewView`: one code review of a pull request. */
export interface PrReview {
  id: string;
  repositoryId: string;
  prNumber: number;
  prUrl: string;
  prTitle: string;
  headBranch: string;
  baseBranch: string;
  status: PrRunStatus;
  /** True while the server is driving it right now. */
  running: boolean;
  phase: PrReviewPhase | null;
  /** How many times the review has been started by hand. */
  attempt: number;
  /** Which of the three passes of this start is running; null once over. */
  pass: number | null;
  failureStage: PrReviewFailureStage | null;
  /** True while it is waiting in the build queue for a slot. */
  queued: boolean;
  /** Its 1-based place in that queue; null when it is not in it. */
  queuePosition: number | null;
  lastError: string | null;
  /** The commit the review was read at. */
  headSha: string | null;
  /** The posted review on GitHub; null until a pass has posted one. */
  reviewUrl: string | null;
  inlineComments: number | null;
  foldedFindings: number | null;
  /** What became of the hand-off to the feedback run, when there was one. */
  solverMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export function prReviewPhaseLabel(phase: PrReviewPhase): string {
  switch (phase) {
    case 'starting':
      return 'starting';
    case 'checking-out':
      return 'checking out';
    case 'reviewing':
      return 'reviewing';
    case 'publishing':
      return 'posting review';
  }
}

export function prReviewFailureStageLabel(stage: PrReviewFailureStage): string {
  switch (stage) {
    case 'checkout':
      return 'the checkout';
    case 'agent':
      return 'the agent';
    case 'findings':
      return 'the agent’s findings';
    case 'publish':
      return 'posting to GitHub';
    case 'container_lost':
      return 'the container';
  }
}

/**
 * "Review": posts one review on the pull request under the token's account,
 * so this is only ever called from the confirmation.
 */
export async function startPrReview(repositoryId: string, number: number): Promise<PrReview> {
  return api<PrReview>(
    `/api/pull-requests/${encodeURIComponent(repositoryId)}/${String(number)}/review`,
    { method: 'POST' },
  );
}

export async function fetchPrReview(reviewId: string, signal?: AbortSignal): Promise<PrReview> {
  return api<PrReview>(
    `/api/pull-requests/reviews/${encodeURIComponent(reviewId)}`,
    signal ? { signal } : {},
  );
}

/** Signals the review agent; nothing is posted for a stopped review. */
export async function stopPrReview(reviewId: string): Promise<PrReview> {
  return api<PrReview>(`/api/pull-requests/reviews/${encodeURIComponent(reviewId)}`, {
    method: 'DELETE',
  });
}

/* ------------------------------------------------------ conflict fixes */

/** Where a live conflict fix is; null once it is over. */
export type PrConflictFixPhase =
  | 'starting'
  | 'checking-out'
  | 'merging'
  | 'resolving'
  | 'verifying'
  | 'pushing';

export type PrConflictFixStatus = 'running' | 'succeeded' | 'failed';

export type PrConflictFixFailureStage =
  | 'checkout'
  | 'merge'
  | 'agent'
  | 'verify'
  | 'push'
  | 'container_lost';

/**
 * Mirrors the server's `PrConflictFixView`: what the merge conflict fixer has
 * made of one pull request (US-006).
 *
 * The scan starts these on its own timer; the page can also ask for one now
 * with `startPrConflictFix`. `failed` is the state the operator has to act on:
 * three attempts were spent and the conflicts are still there.
 */
export interface PrConflictFix {
  id: string;
  repositoryId: string;
  prNumber: number;
  prUrl: string;
  prTitle: string;
  headBranch: string;
  baseBranch: string;
  status: PrConflictFixStatus;
  /** True while the server is driving it right now. */
  running: boolean;
  phase: PrConflictFixPhase | null;
  /** How many of the three attempts have been started. */
  attempts: number;
  failureStage: PrConflictFixFailureStage | null;
  /** The failing stage in words, from the server; null unless it failed. */
  failureStageLabel: string | null;
  lastError: string | null;
  /** The merge commit that was pushed; null unless it succeeded. */
  mergeSha: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/**
 * Mirrors the server's `FixNowResult` when it went ahead: the fix was started
 * and runs in the background; the row's `conflictFix` shows its progress.
 */
export interface PrConflictFixStarted {
  ok: true;
  prNumber: number;
  headBranch: string;
  baseBranch: string;
}

export function prConflictFixPhaseLabel(phase: PrConflictFixPhase): string {
  switch (phase) {
    case 'starting':
      return 'starting';
    case 'checking-out':
      return 'checking out';
    case 'merging':
      return 'merging the base';
    case 'resolving':
      return 'resolving conflicts';
    case 'verifying':
      return 'verifying';
    case 'pushing':
      return 'pushing';
  }
}

export function prConflictFixFailureStageLabel(stage: PrConflictFixFailureStage): string {
  switch (stage) {
    case 'checkout':
      return 'the checkout';
    case 'merge':
      return 'the merge';
    case 'agent':
      return 'the agent';
    case 'verify':
      return 'verifying the resolution';
    case 'push':
      return 'pushing to GitHub';
    case 'container_lost':
      return 'the container';
  }
}

/**
 * "Fix conflicts": starts the merge conflict fixer on one pull request now
 * instead of waiting for the next scan. A refusal (not conflicted, a fix
 * already running, ...) rejects with the server's sentence as the message.
 */
export async function startPrConflictFix(
  repositoryId: string,
  number: number,
): Promise<PrConflictFixStarted> {
  return api<PrConflictFixStarted>(
    `/api/pull-requests/${encodeURIComponent(repositoryId)}/${String(number)}/conflict-fix`,
    { method: 'POST' },
  );
}

/* ------------------------------------------------------------------ stacks */

/** How GitHub merges a pull request; mirrors the server's `MERGE_METHODS`. */
export type MergeMethod = 'squash' | 'merge' | 'rebase';

export const MERGE_METHOD_LABELS: Record<MergeMethod, string> = {
  squash: 'Squash and merge',
  merge: 'Create a merge commit',
  rebase: 'Rebase and merge',
};

/** One session of a stack, in merge order. */
export interface StackMember {
  id: string;
  name: string;
  status: SessionStatus;
  prUrl: string | null;
  prNumber: number | null;
  parentSessionId: string | null;
  /** 0 for the first session, 1 for one that builds after it, … */
  depth: number;
}

export type StackMergePhase = 'releasing' | 'waiting' | 'merging';

/** Where a merge of a stack is, or how it ended. */
export interface StackMerge {
  id: string;
  running: boolean;
  method: MergeMethod;
  current: { id: string; name: string; phase: StackMergePhase } | null;
  merged: string[];
  error: string | null;
  waitingOn: string | null;
  startedAt: string;
  finishedAt: string | null;
}

/**
 * Sessions built one after another (docs/sessions.md#merging-a-stack): the
 * first one, and every session that builds after it, parents first.
 */
export interface Stack {
  rootSessionId: string;
  repositoryId: string;
  sessions: StackMember[];
  /** The last merge of this stack since the server started; null when there was none. */
  merge: StackMerge | null;
}

/** Every stack with a pull request in it. Local data only: no GitHub call. */
export async function fetchStacks(signal?: AbortSignal): Promise<Stack[]> {
  const body = await api<{ stacks: Stack[] }>('/api/stacks', signal ? { signal } : {});
  return body.stacks;
}

/** "Merge all in order": starts merging a stack in the background. */
export async function startStackMerge(rootSessionId: string, method: MergeMethod): Promise<{ stack: Stack; merge: StackMerge }> {
  return api<{ stack: Stack; merge: StackMerge }>(`/api/stacks/${encodeURIComponent(rootSessionId)}/merge`, {
    method: 'POST',
    body: JSON.stringify({ method }),
  });
}

/** One stack merge, followed until it is over. */
export async function fetchStackMerge(id: string): Promise<StackMerge> {
  return api<StackMerge>(`/api/stack-merges/${encodeURIComponent(id)}`);
}

/* --------------------------------------------------------------- merge all */

/** One pull request a Merge all would merge; mirrors the server's `PlannedPullRequest`. */
export interface PlannedMerge {
  number: number;
  title: string;
  url: string;
  headBranch: string;
  /** The branch it is merged into; a stacked one is moved there first. */
  targetBranch: string;
  sessionId: string | null;
  /** The pull request earlier in the list that it builds on; null when there is none. */
  parentNumber: number | null;
}

/** What "Merge all" on a repository would do right now. */
export interface RepositoryMergePlan {
  repositoryId: string;
  /** True when GitHub has more open pull requests than were read. */
  truncated: boolean;
  /** In merge order. */
  merge: PlannedMerge[];
  leftOut: {
    number: number;
    title: string;
    url: string;
    reason: 'busy' | 'draft' | 'base' | 'parent';
    /** The reason as a sentence to show. */
    message: string;
  }[];
  /** Open pull requests on other branches or from a fork, which are never touched. */
  others: number;
}

export type RepositoryMergePhase = 'preparing' | 'waiting' | 'fixing' | 'merging';

export interface RepositoryMergeEntry {
  number: number;
  title: string;
  url: string;
}

/** Where a Merge all is, or how it ended; mirrors the server's `RepositoryMergeJobView`. */
export interface RepositoryMerge {
  id: string;
  repositoryId: string;
  running: boolean;
  /** True once Stop was pressed; it is over when `running` is false too. */
  stopRequested: boolean;
  method: MergeMethod;
  current: (RepositoryMergeEntry & { phase: RepositoryMergePhase }) | null;
  /** What GitHub or the conflict fixer last said about the current one. */
  waitingOn: string | null;
  merged: (RepositoryMergeEntry & {
    conflictsFixed: boolean;
    /** Somebody else merged it before chief-web could. */
    elsewhere: boolean;
  })[];
  skipped: (RepositoryMergeEntry & { reason: string })[];
  /** Still to come, in order; after a stop, what was not merged. */
  remaining: RepositoryMergeEntry[];
  startedAt: string;
  finishedAt: string | null;
}

/** What a Merge all would merge and leave out. Reads GitHub on every call. */
export async function fetchRepositoryMergePlan(
  repositoryId: string,
  signal?: AbortSignal,
): Promise<{ plan: RepositoryMergePlan; job: RepositoryMerge | null }> {
  return api<{ plan: RepositoryMergePlan; job: RepositoryMerge | null }>(
    `/api/pull-requests/${encodeURIComponent(repositoryId)}/merge-all`,
    signal ? { signal } : {},
  );
}

/** Starts merging in the background. Only the pull requests in `numbers` are merged. */
export async function startRepositoryMerge(
  repositoryId: string,
  method: MergeMethod,
  numbers: readonly number[],
): Promise<RepositoryMerge> {
  return api<RepositoryMerge>(`/api/pull-requests/${encodeURIComponent(repositoryId)}/merge-all`, {
    method: 'POST',
    body: JSON.stringify({ method, numbers }),
  });
}

/** The last Merge all of each repository since the server started. No GitHub call. */
export async function fetchRepositoryMerges(): Promise<RepositoryMerge[]> {
  const body = await api<{ merges: RepositoryMerge[] }>('/api/repository-merges');
  return body.merges;
}

/** One Merge all, followed until it is over. */
export async function fetchRepositoryMerge(id: string): Promise<RepositoryMerge> {
  return api<RepositoryMerge>(`/api/repository-merges/${encodeURIComponent(id)}`);
}

/** Ends it before its next merge; the answer can still be `running`. */
export async function stopRepositoryMerge(id: string): Promise<RepositoryMerge> {
  return api<RepositoryMerge>(`/api/repository-merges/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/* ------------------------------------------------------------------ sentry */

/** Mirrors the server's `SENTRY_ISSUE_STATUSES`. */
export const SENTRY_ISSUE_STATUSES = [
  'pending',
  'planned',
  'approved',
  'working',
  'fixed',
  'cannot_fix',
] as const;

export type SentryIssueStatus = (typeof SENTRY_ISSUE_STATUSES)[number];

/** Mirrors the server's `SentryIssueView`: one tracked Sentry issue. */
export interface SentryIssue {
  id: string;
  repositoryId: string;
  repositoryName: string;
  sentryIssueId: string;
  /** The human-facing `PROJECT-1AB` id. */
  shortId: string;
  title: string;
  culprit: string | null;
  /** Where the issue lives in Sentry; the external link on every row. */
  permalink: string;
  level: string | null;
  eventCount: number;
  firstSeen: string;
  lastSeen: string;
  status: SentryIssueStatus;
  /** Why the issue cannot be fixed; shown inline on every `cannot_fix` row. */
  explanation: string | null;
  /** The proposed fix plan the operator judges; null until one is written. */
  plan: string | null;
  /** When the classifier proposed the plan; null while there is none. */
  planProposedAt: string | null;
  /** When the operator approved or rejected it; null while undecided. */
  planDecidedAt: string | null;
  sessionId: string | null;
  /** Null when there is no session, or it has been deleted. */
  sessionName: string | null;
  resolvedInSentry: boolean;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

/** Mirrors the server's `PlaneSettings` (Plane B1). */
export interface PlaneSettings {
  token: { configured: boolean; last4: string | null };
  baseUrl: string;
  workspaceSlug: string | null;
  projectId: string | null;
  pickupStateId: string | null;
  inProgressStateId: string | null;
  reviewStateId: string | null;
  repositoryId: string | null;
  pollIntervalMinutes: number;
  picksPerTick: number;
  /** Whether stories are picked up at all; the moves and comments always run. */
  enabled: boolean;
}

/** Every field optional; `null` clears a stored value, an omitted token is kept. */
export interface PlaneSettingsUpdate {
  token?: string | null;
  baseUrl?: string | null;
  workspaceSlug?: string | null;
  projectId?: string | null;
  pickupStateId?: string | null;
  inProgressStateId?: string | null;
  reviewStateId?: string | null;
  repositoryId?: string | null;
  pollIntervalMinutes?: number;
  picksPerTick?: number;
  enabled?: boolean;
}

/**
 * What the settings form holds while it asks Plane for its dropdowns. Fields
 * left out fall back to the saved ones; the saved token only ever goes to the
 * saved base URL.
 */
export interface PlaneConnection {
  token?: string;
  baseUrl?: string;
  workspaceSlug?: string;
}

export interface PlaneProject {
  id: string;
  name: string;
  identifier: string;
}

export interface PlaneState {
  id: string;
  name: string;
  /** `backlog`, `unstarted`, `started`, `completed` or `cancelled`. */
  group: string;
  color: string;
}

export async function fetchPlaneProjects(connection: PlaneConnection): Promise<PlaneProject[]> {
  const answer = await api<{ projects: PlaneProject[] }>('/api/plane/projects', {
    method: 'POST',
    body: JSON.stringify(connection),
  });
  return answer.projects;
}

export async function fetchPlaneStates(connection: PlaneConnection, projectId: string): Promise<PlaneState[]> {
  const answer = await api<{ states: PlaneState[] }>('/api/plane/states', {
    method: 'POST',
    body: JSON.stringify({ ...connection, projectId }),
  });
  return answer.states;
}

/** "Test connection": how many projects the token can see. */
export async function testPlaneConnection(connection: PlaneConnection): Promise<{ ok: true; projects: number }> {
  return api<{ ok: true; projects: number }>('/api/plane/test', { method: 'POST', body: JSON.stringify(connection) });
}

/** Mirrors the server's `PlaneIssueView`: one story chief-web picked up. */
export interface PlaneIssue {
  id: string;
  workItemId: string;
  projectId: string;
  ref: string;
  title: string;
  url: string | null;
  /** Null when the session was deleted, or never made (see `sessionName`). */
  sessionId: string | null;
  /** Set once a session was made; kept after it is deleted. */
  sessionName: string | null;
  pickedAt: string;
  inProgressSynced: boolean;
  reviewSynced: boolean;
  /** The comment with the pull request and the test steps, posted after the move to review. */
  reviewCommentPosted: boolean;
  endedCommentPosted: boolean;
  lastError: string | null;
  attempts: number;
  sessionStatus: SessionStatus | null;
  prUrl: string | null;
}

export interface PlaneIssueList {
  issues: PlaneIssue[];
  /** Whether a token and workspace are saved; without them nothing is polled. */
  configured: boolean;
  generatedAt: string;
}

export async function fetchPlaneIssues(signal?: AbortSignal): Promise<PlaneIssueList> {
  return api<PlaneIssueList>('/api/plane/issues', signal ? { signal } : {});
}

/** Forgets a story whose session is gone, so the next poll picks it up again. */
export async function pickUpPlaneIssueAgain(id: string): Promise<void> {
  await api<undefined>(`/api/plane/issues/${encodeURIComponent(id)}/pick-up-again`, { method: 'POST' });
}

/** Gives a story's session creation its attempts back and polls now. */
export async function retryPlaneIssue(id: string): Promise<void> {
  await api<undefined>(`/api/plane/issues/${encodeURIComponent(id)}/retry`, { method: 'POST' });
}

/** Mirrors the server's `SentryIssueList`. */
export interface SentryIssueList {
  issues: SentryIssue[];
  /** Without a token nothing is ever polled, so an empty list means nothing. */
  tokenConfigured: boolean;
  generatedAt: string;
}

/**
 * Every Sentry issue chief-web is tracking.
 *
 * A database read, so it is cheap — but the pipeline behind it moves on a
 * fifteen-minute tick, so the page loads it once and refreshes on demand
 * rather than joining the global poll.
 */
export async function fetchSentryIssues(signal?: AbortSignal): Promise<SentryIssueList> {
  return api<SentryIssueList>('/api/sentry/issues', signal ? { signal } : {});
}

/**
 * The longest plan or rejection reason the server will take, mirroring the
 * classifier's own `MAX_PLAN_CHARS`. An edit past it is a 400, so the
 * textarea says so before the request is made.
 */
export const MAX_SENTRY_PLAN_CHARS = 4000;

/**
 * Approves the proposed plan (US-004), optionally replacing its text first.
 *
 * Editing and approving are one request on purpose: whatever is stored when
 * the decision lands is what the fix session is given, so an operator who
 * corrects a plan cannot approve the version they just rewrote away.
 */
export async function approveSentryPlan(id: string, plan?: string): Promise<SentryIssue> {
  return api<SentryIssue>(`/api/sentry/issues/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    body: JSON.stringify(plan === undefined ? {} : { plan }),
  });
}

/**
 * Replaces the plan of a planned or approved issue without deciding anything;
 * the fix session is given whatever is stored when it is created.
 */
export async function saveSentryPlan(id: string, plan: string): Promise<SentryIssue> {
  return api<SentryIssue>(`/api/sentry/issues/${encodeURIComponent(id)}/plan`, {
    method: 'PUT',
    body: JSON.stringify({ plan }),
  });
}

/** Moves an approved issue back to awaiting a decision, plan and all. */
export async function unapproveSentryPlan(id: string): Promise<SentryIssue> {
  return api<SentryIssue>(`/api/sentry/issues/${encodeURIComponent(id)}/unapprove`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

/**
 * Rejects a proposed or approved plan; the optional reason becomes part of the
 * issue's explanation and the issue is also owed a resolve call to Sentry.
 */
export async function rejectSentryPlan(id: string, reason?: string): Promise<SentryIssue> {
  return api<SentryIssue>(`/api/sentry/issues/${encodeURIComponent(id)}/reject`, {
    method: 'POST',
    body: JSON.stringify(reason === undefined ? {} : { reason }),
  });
}

/**
 * Most issues one fix session may cover, mirroring the server's
 * `MAX_FIX_BATCH`. A longer batch is a 400, so the page splits
 * what is ticked into several sessions.
 */
export const MAX_SENTRY_FIX_BATCH = 10;

/** Mirrors the server's `FixSessionCreatedView`: the session the batch became. */
export interface SentryFixSession {
  id: string;
  name: string;
}

/**
 * Starts one fix session covering a batch of approved issues (US-006).
 *
 * Unlike the two decisions, this answers with the *session* rather than with
 * the issues, so the caller reloads the list afterwards: every issue in the
 * batch has moved to `working` and carries the new session's id.
 */
export async function createSentryFixSession(issueIds: readonly string[]): Promise<SentryFixSession> {
  return api<SentryFixSession>('/api/sentry/fix-sessions', {
    method: 'POST',
    body: JSON.stringify({ issueIds }),
  });
}

/** What the operator reads for each pipeline state. */
export function sentryIssueStatusLabel(status: SentryIssueStatus): string {
  switch (status) {
    case 'pending':
      return 'awaiting plan';
    case 'planned':
      return 'plan proposed';
    case 'approved':
      return 'approved, awaiting a session';
    case 'working':
      return 'session running';
    case 'fixed':
      return 'fixed';
    case 'cannot_fix':
      return 'cannot fix';
  }
}
