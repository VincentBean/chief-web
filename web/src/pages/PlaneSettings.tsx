import { useCallback, useEffect, useState } from 'react';

import {
  fetchPlaneProjects,
  fetchPlaneStates,
  type PlaneConnection,
  type PlaneProject,
  type PlaneSettings,
  type PlaneSettingsUpdate,
  type PlaneState,
  type Repository,
  testPlaneConnection,
} from '../api.ts';
import { describeError } from '../data.tsx';
import { Link } from '../router.tsx';
import { Badge, Panel } from '../ui.tsx';

/** The hosted API; a blank base URL field means this one. */
export const DEFAULT_PLANE_BASE_URL = 'https://api.plane.so/api/v1/';

/** The Plane panel's fields as the inputs hold them (numbers as typed text). */
export interface PlaneForm {
  baseUrl: string;
  workspaceSlug: string;
  projectId: string;
  pickupStateId: string;
  inProgressStateId: string;
  reviewStateId: string;
  repositoryId: string;
  pollIntervalMinutes: string;
  picksPerTick: string;
  enabled: boolean;
}

export function toPlaneForm(plane: PlaneSettings): PlaneForm {
  return {
    baseUrl: plane.baseUrl === DEFAULT_PLANE_BASE_URL ? '' : plane.baseUrl,
    workspaceSlug: plane.workspaceSlug ?? '',
    projectId: plane.projectId ?? '',
    pickupStateId: plane.pickupStateId ?? '',
    inProgressStateId: plane.inProgressStateId ?? '',
    reviewStateId: plane.reviewStateId ?? '',
    repositoryId: plane.repositoryId ?? '',
    pollIntervalMinutes: String(plane.pollIntervalMinutes),
    picksPerTick: String(plane.picksPerTick),
    enabled: plane.enabled,
  };
}

/** The update the form stands for, or what is wrong with it. The token is added by the caller. */
export function fromPlaneForm(form: PlaneForm): { plane: PlaneSettingsUpdate } | { error: string } {
  const interval = Number.parseInt(form.pollIntervalMinutes, 10);
  if (!Number.isInteger(interval) || interval < 1 || interval > 1440) {
    return { error: 'The Plane poll interval must be a whole number of minutes between 1 and 1440.' };
  }
  const picks = Number.parseInt(form.picksPerTick, 10);
  if (!Number.isInteger(picks) || picks < 1 || picks > 10) {
    return { error: 'Plane stories per poll must be a whole number between 1 and 10.' };
  }
  const states = [form.pickupStateId, form.inProgressStateId, form.reviewStateId].filter((id) => id !== '');
  if (new Set(states).size !== states.length) {
    return { error: 'The three Plane states must all be different.' };
  }
  const orNull = (value: string): string | null => (value.trim() === '' ? null : value.trim());
  return {
    plane: {
      baseUrl: orNull(form.baseUrl),
      workspaceSlug: orNull(form.workspaceSlug),
      projectId: orNull(form.projectId),
      pickupStateId: orNull(form.pickupStateId),
      inProgressStateId: orNull(form.inProgressStateId),
      reviewStateId: orNull(form.reviewStateId),
      repositoryId: orNull(form.repositoryId),
      pollIntervalMinutes: interval,
      picksPerTick: picks,
      enabled: form.enabled,
    },
  };
}

interface PlanePanelProps {
  readonly settings: PlaneSettings;
  readonly form: PlaneForm;
  readonly setForm: (change: (current: PlaneForm) => PlaneForm) => void;
  readonly token: string;
  readonly setToken: (token: string) => void;
  readonly repositories: readonly Repository[];
  readonly busy: boolean;
  readonly removing: boolean;
  readonly onRemoveToken: () => void;
}

type Loaded<T> = { state: 'idle' } | { state: 'loading' } | { state: 'ok'; items: T[] } | { state: 'error'; message: string };

/**
 * Settings → Plane (Plane B5). Part of the page's one form: Save sends these
 * fields with the rest. The project and state dropdowns are filled from
 * Plane itself, with whatever token, URL and workspace the form holds right
 * now, so a new setup can be picked through before anything is saved.
 */
export function PlanePanel({ settings, form, setForm, token, setToken, repositories, busy, removing, onRemoveToken }: PlanePanelProps) {
  const [projects, setProjects] = useState<Loaded<PlaneProject>>({ state: 'idle' });
  const [states, setStates] = useState<Loaded<PlaneState>>({ state: 'idle' });
  const [test, setTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [testing, setTesting] = useState(false);

  const connection = useCallback((): PlaneConnection => {
    const typed: PlaneConnection = { baseUrl: form.baseUrl.trim() === '' ? DEFAULT_PLANE_BASE_URL : form.baseUrl.trim() };
    if (token.trim() !== '') typed.token = token.trim();
    if (form.workspaceSlug.trim() !== '') typed.workspaceSlug = form.workspaceSlug.trim();
    return typed;
  }, [form.baseUrl, form.workspaceSlug, token]);

  const canAsk = (token.trim() !== '' || settings.token.configured) && form.workspaceSlug.trim() !== '';

  const loadProjects = useCallback((): void => {
    setProjects({ state: 'loading' });
    fetchPlaneProjects(connection())
      .then((items) => setProjects({ state: 'ok', items }))
      .catch((error: unknown) => setProjects({ state: 'error', message: describeError(error) }));
  }, [connection]);

  // A saved setup fills its dropdowns on its own; a new one waits for the button.
  useEffect(() => {
    if (settings.token.configured && settings.workspaceSlug !== null) loadProjects();
    // Only on the saved settings, not on every keystroke in the form.
  }, [settings.token.configured, settings.workspaceSlug]);

  const projectId = form.projectId;
  useEffect(() => {
    if (projectId === '' || !canAsk) {
      setStates({ state: 'idle' });
      return;
    }
    let live = true;
    setStates({ state: 'loading' });
    fetchPlaneStates(connection(), projectId)
      .then((items) => {
        if (live) setStates({ state: 'ok', items });
      })
      .catch((error: unknown) => {
        if (live) setStates({ state: 'error', message: describeError(error) });
      });
    return () => {
      live = false;
    };
    // The states follow the project; a changed token is picked up by "Load projects".
  }, [projectId]);

  const onTest = (): void => {
    setTesting(true);
    setTest(null);
    testPlaneConnection(connection())
      .then((result) => {
        setTest({ ok: true, message: `Connected: the token sees ${String(result.projects)} project${result.projects === 1 ? '' : 's'}.` });
        loadProjects();
      })
      .catch((error: unknown) => setTest({ ok: false, message: describeError(error) }))
      .finally(() => setTesting(false));
  };

  const set = <K extends keyof PlaneForm>(key: K, value: PlaneForm[K]): void => setForm((current) => ({ ...current, [key]: value }));

  const projectOptions = projects.state === 'ok' ? projects.items : [];
  const stateOptions = states.state === 'ok' ? states.items : [];
  const stateSelect = (id: string, key: 'pickupStateId' | 'inProgressStateId' | 'reviewStateId', label: string, hint: string) => (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <select id={id} name={id} value={form[key]} onChange={(event) => set(key, event.target.value)} className="field__input" disabled={form.projectId === ''}>
        <option value="">{form.projectId === '' ? 'Pick a project first' : 'Not set'}</option>
        {form[key] !== '' && !stateOptions.some((state) => state.id === form[key]) && <option value={form[key]}>{states.state === 'loading' ? 'Loading…' : form[key]}</option>}
        {stateOptions.map((state) => (
          <option key={state.id} value={state.id}>
            {state.name} ({state.group})
          </option>
        ))}
      </select>
      <p className="field__hint">{hint}</p>
    </div>
  );

  return (
    <Panel
      title="Plane"
      icon="tasklist"
      id="plane"
      meta={settings.token.configured ? <Badge tone="done">token ····{settings.token.last4 ?? ''}</Badge> : <Badge tone="danger">no token</Badge>}
    >
      <div className="field">
        <label className="field__label" htmlFor="plane-token">
          API token
        </label>
        <div className="field__pair">
          <input
            id="plane-token"
            name="plane-token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={settings.token.configured ? 'Leave blank to keep the current token' : 'plane_api_…'}
            value={token}
            onChange={(event) => setToken(event.target.value)}
            className="field__input mono"
          />
          <button type="button" className="button" onClick={onTest} disabled={busy || testing || !canAsk}>
            {testing ? 'Testing…' : 'Test connection'}
          </button>
          {settings.token.configured && (
            <button type="button" className="button button--quiet button--danger" onClick={onRemoveToken} disabled={busy}>
              {removing ? 'Removing…' : 'Remove'}
            </button>
          )}
        </div>
        {test !== null && <p className={test.ok ? 'field__hint' : 'field__error'}>{test.message}</p>}
        <p className="field__hint">
          A personal API token from Plane's profile settings. It reads the project's stories, moves them between the three states below and comments on them. Stored write-only. Without a token and a workspace nothing is polled.
        </p>
      </div>

      <div className="field__row">
        <div className="field">
          <label className="field__label" htmlFor="plane-workspace">
            Workspace slug
          </label>
          <input id="plane-workspace" name="plane-workspace" type="text" autoComplete="off" spellCheck={false} placeholder="acme" value={form.workspaceSlug} onChange={(event) => set('workspaceSlug', event.target.value)} className="field__input mono" />
          <p className="field__hint">
            The part after <code className="mono">app.plane.so/</code> in a Plane URL.
          </p>
        </div>
        <div className="field">
          <label className="field__label" htmlFor="plane-base-url">
            API base URL
          </label>
          <input id="plane-base-url" name="plane-base-url" type="text" autoComplete="off" spellCheck={false} placeholder={DEFAULT_PLANE_BASE_URL} value={form.baseUrl} onChange={(event) => set('baseUrl', event.target.value)} className="field__input mono" />
          <p className="field__hint">Only for self-hosted Plane. Blank restores the hosted API.</p>
        </div>
      </div>

      <div className="field">
        <label className="field__label" htmlFor="plane-project">
          Project
        </label>
        <div className="field__pair">
          <select id="plane-project" name="plane-project" value={form.projectId} onChange={(event) => setForm((current) => ({ ...current, projectId: event.target.value, pickupStateId: '', inProgressStateId: '', reviewStateId: '' }))} className="field__input">
            <option value="">Not set</option>
            {form.projectId !== '' && !projectOptions.some((project) => project.id === form.projectId) && (
              <option value={form.projectId}>{projects.state === 'loading' ? 'Loading…' : form.projectId}</option>
            )}
            {projectOptions.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name} ({project.identifier})
              </option>
            ))}
          </select>
          <button type="button" className="button" onClick={loadProjects} disabled={busy || !canAsk || projects.state === 'loading'}>
            {projects.state === 'loading' ? 'Loading…' : 'Load projects'}
          </button>
        </div>
        {projects.state === 'error' && <p className="field__error">{projects.message}</p>}
        {states.state === 'error' && <p className="field__error">{states.message}</p>}
        <p className="field__hint">The one project whose stories chief-web picks up. Changing it clears the three states.</p>
      </div>

      <div className="field__row">
        {stateSelect('plane-pickup-state', 'pickupStateId', 'Pick up from', 'A story moved here becomes a session with a planning draft.')}
        {stateSelect('plane-in-progress-state', 'inProgressStateId', 'In progress', 'Where it moves once its session exists.')}
        {stateSelect('plane-review-state', 'reviewStateId', 'Review', 'Where it moves once the pull request opens.')}
      </div>

      <div className="field">
        <label className="field__label" htmlFor="plane-repository">
          Repository
        </label>
        <select id="plane-repository" name="plane-repository" value={form.repositoryId} onChange={(event) => set('repositoryId', event.target.value)} className="field__input">
          <option value="">Not set</option>
          {repositories.map((repository) => (
            <option key={repository.id} value={repository.id}>
              {repository.name}
            </option>
          ))}
        </select>
        <p className="field__hint">Where every picked-up story's session is created, on the repository's default branch.</p>
      </div>

      <div className="field__row">
        <div className="field">
          <label className="field__label" htmlFor="plane-interval">
            Poll every (minutes)
          </label>
          <input id="plane-interval" name="plane-interval" type="number" min={1} max={1440} step={1} value={form.pollIntervalMinutes} onChange={(event) => set('pollIntervalMinutes', event.target.value)} className="field__input field__input--narrow" />
          <p className="field__hint">How often the project is checked; a change applies from the next poll.</p>
        </div>
        <div className="field">
          <label className="field__label" htmlFor="plane-picks">
            Stories per poll
          </label>
          <input id="plane-picks" name="plane-picks" type="number" min={1} max={10} step={1} value={form.picksPerTick} onChange={(event) => set('picksPerTick', event.target.value)} className="field__input field__input--narrow" />
          <p className="field__hint">Each one starts a planning draft on Claude, lowest story number first. Nothing is built until you start it.</p>
        </div>
      </div>

      <div className="field">
        <label className="checkbox">
          <input type="checkbox" checked={form.enabled} onChange={(event) => set('enabled', event.target.checked)} />
          Pick up new stories
        </label>
        <p className="field__hint">
          Off pauses picking up without losing the setup. Stories already picked up keep moving to review and getting their comments either way. See <Link href="/plane">Plane</Link> for what has been picked up.
        </p>
      </div>
    </Panel>
  );
}
