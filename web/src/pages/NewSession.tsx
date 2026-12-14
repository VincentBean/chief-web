import { type FormEvent, useEffect, useState } from 'react';

import { AccountPicker } from '../AccountPicker.tsx';
import {
  ApiError,
  claudeSignedIn,
  createSession,
  DEFAULT_PARALLEL_STORIES,
  EFFORT_LEVELS,
  type EffortLevel,
  featureBranchFor,
  fetchSettings,
  MAX_FEEDBACK_LENGTH,
  MAX_PARALLEL_STORIES,
  MIN_PARALLEL_STORIES,
  type PrTargetBranch,
  type SessionInput,
  sessionPath,
} from '../api.ts';
import { describeError, useAppData } from '../data.tsx';
import { Icon } from '../Icon.tsx';
import { Link, navigate, useLocation } from '../router.tsx';
import { fromLocalParts, normaliseTime } from '../schedule.ts';
import { useToast } from '../toast.tsx';
import { Notice, PageHeader, Panel, Skeleton } from '../ui.tsx';

/** Session names become branch names and directories, so keep them to a slug. */
const SESSION_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Refusals about the chosen account, which belong next to its field. */
const ACCOUNT_ERRORS = new Set(['claude_account_unknown', 'claude_account_not_authenticated']);

/**
 * Creating a session: the form on the left, what it does on the right. Its
 * own page rather than a form folded into the list, so the URL can be handed
 * out and the keyboard shortcut has somewhere to go.
 */
export function NewSession() {
  const { sessions, repositories, claude, refresh } = useAppData();
  const toast = useToast();
  const { search } = useLocation();
  const usable = (repositories ?? []).filter((repository) => repository.keyConfigured);
  /** `?after=<session id>`: "New session after this one" on a session page. */
  const after = (sessions ?? []).find((session) => session.id === new URLSearchParams(search).get('after')) ?? null;

  const [repositoryId, setRepositoryId] = useState('');
  /** The session to build after; `''` builds on its own, null follows `?after=`. */
  const [parentSessionId, setParentSessionId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [prTargetBranch, setPrTargetBranch] = useState<PrTargetBranch>('main');
  const [schedule, setSchedule] = useState(false);
  const [day, setDay] = useState('');
  const [time, setTime] = useState('');
  const [feedback, setFeedback] = useState('');
  /** null until the global default has loaded, so an early create can omit it. */
  const [codeReview, setCodeReview] = useState<boolean | null>(null);
  /** null until the operator ticks or unticks it: it then follows the repository. */
  const [openPullRequest, setOpenPullRequest] = useState<boolean | null>(null);
  /** `''` follows the global default, which the server resolves at launch. */
  const [effort, setEffort] = useState<EffortLevel | ''>('');
  /** The global default for the "Default" label; undefined until it has loaded. */
  const [defaultEffort, setDefaultEffort] = useState<EffortLevel | null | undefined>(undefined);
  /** Kept as typed so the field can be cleared while editing. */
  const [maxParallelStories, setMaxParallelStories] = useState(String(DEFAULT_PARALLEL_STORIES));
  /** null follows the default account, which the server resolves at launch. */
  const [claudeAccountId, setClaudeAccountId] = useState<string | null>(null);
  /** The server refusing the chosen account, shown under the picker. */
  const [accountError, setAccountError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stderr, setStderr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // "Code review by default" only seeds the checkbox: once it has loaded, or
  // once the operator has touched the box, their choice is what is sent.
  useEffect(() => {
    const controller = new AbortController();
    fetchSettings(controller.signal)
      .then((settings) => {
        setCodeReview((current) => current ?? settings.codeReviewDefault);
        setDefaultEffort(settings.defaultEffort);
      })
      .catch(() => {
        // A convenience, not a requirement: an unreadable setting leaves it off
        // here and the server resolves the default itself.
      });
    return () => controller.abort();
  }, []);

  // The first usable repository is the default, and the base branch follows
  // the repository until the operator overrides it.
  const selected =
    usable.find((r) => r.id === (repositoryId === '' ? after?.repositoryId : repositoryId)) ?? usable[0] ?? null;
  const effectiveBase = baseBranch === '' ? (selected?.defaultBaseBranch ?? 'main') : baseBranch;
  const effectiveOpenPullRequest = openPullRequest ?? selected?.openPullRequestDefault ?? true;
  // A session can build after any of its repository's sessions that is not
  // merged yet; once merged, its work is simply in the base branch.
  const parentChoices = (sessions ?? []).filter(
    (session) => session.repositoryId === selected?.id && session.status !== 'merged',
  );
  const parent = parentChoices.find((session) => session.id === (parentSessionId ?? after?.id)) ?? null;
  const trimmedName = name.trim();
  const trimmedFeedback = feedback.trim();
  const feedbackTooLong = trimmedFeedback.length > MAX_FEEDBACK_LENGTH;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    setError(null);
    setAccountError(null);
    setStderr(null);
    if (selected === null) {
      setError('Choose a repository.');
      return;
    }
    if (!SESSION_NAME_PATTERN.test(trimmedName)) {
      setError('The session name may only contain letters, numbers, hyphens and underscores.');
      return;
    }
    if ((sessions ?? []).some((s) => s.repositoryId === selected.id && s.name === trimmedName)) {
      setError('That repository already has a session with this name.');
      return;
    }
    const input: SessionInput = {
      repositoryId: selected.id,
      name: trimmedName,
      prTargetBranch,
      openPullRequest: effectiveOpenPullRequest,
    };
    // A review needs a pull request to comment on, so without one it is off.
    if (!effectiveOpenPullRequest) input.codeReview = false;
    // Still loading: say nothing and let the server apply the global default.
    else if (codeReview !== null) input.codeReview = codeReview;
    if (effort !== '') input.effort = effort;
    const parallel = Number(maxParallelStories);
    if (
      maxParallelStories.trim() === '' ||
      !Number.isInteger(parallel) ||
      parallel < MIN_PARALLEL_STORIES ||
      parallel > MAX_PARALLEL_STORIES
    ) {
      setError(`Parallel stories must be a whole number from ${MIN_PARALLEL_STORIES} to ${MAX_PARALLEL_STORIES}.`);
      return;
    }
    input.maxParallelStories = parallel;
    if (claudeAccountId !== null) input.claudeAccountId = claudeAccountId;
    if (parent !== null) input.parentSessionId = parent.id;
    if (effectiveBase.trim() !== '') input.baseBranch = effectiveBase.trim();
    if (feedbackTooLong) {
      setError(`Feedback can be at most ${MAX_FEEDBACK_LENGTH.toLocaleString()} characters.`);
      return;
    }
    if (trimmedFeedback !== '') input.feedback = trimmedFeedback;
    if (schedule) {
      const at = fromLocalParts(day, time);
      if (at === null) {
        setError(day === '' ? 'Pick a day as well as a time.' : 'Write the time as HH:mm on a 24-hour clock, such as 07:30.');
        return;
      }
      input.scheduledStartAt = at;
    }

    setBusy(true);
    createSession(input)
      .then(async (result) => {
        await refresh();
        if (result.setup.ok) {
          toast.ok(`Created ${result.session.name} on ${result.session.featureBranch}.`);
          navigate(sessionPath(result.session.id));
          return;
        }
        // The session exists but its clone failed: show git's words here,
        // where the form still has the values that produced them.
        setError(result.setup.message);
        setStderr(result.setup.stderr === '' ? null : result.setup.stderr);
        toast.warn(`${result.session.name} was created but could not be cloned.`);
      })
      .catch((cause: unknown) => {
        if (cause instanceof ApiError && ACCOUNT_ERRORS.has(cause.code)) setAccountError(cause.message);
        else setError(describeError(cause));
      })
      .finally(() => setBusy(false));
  };

  const blocked = claude !== null && !claudeSignedIn(claude);

  return (
    <div className="page page--narrow">
      <PageHeader
        back={{ href: '/sessions', label: 'Sessions' }}
        title="New session"
        subtitle="A container, a clone and a branch of its own. Planning starts on the next page."
      />

      {blocked && (
        <Notice kind="error">
          Claude Code is not signed in, so a session cannot be created yet.{' '}
          <Link className="link" href="/settings#claude">
            Sign in from Settings
          </Link>
          .
        </Notice>
      )}

      <div className="grid grid--form">
        <form className="panel" onSubmit={submit}>
          <div className="panel__body form">
            {repositories === null ? (
              <Skeleton lines={4} />
            ) : usable.length === 0 ? (
              <Notice kind="info">
                No repository has a deploy key yet.{' '}
                <Link className="link" href="/repositories">
                  Add one
                </Link>{' '}
                first.
              </Notice>
            ) : (
              <>
                <div className="field">
                  <label className="field__label" htmlFor="session-repository">
                    Repository
                  </label>
                  <select
                    id="session-repository"
                    className="field__input"
                    value={selected?.id ?? ''}
                    onChange={(event) => {
                      setRepositoryId(event.target.value);
                      setBaseBranch('');
                      setParentSessionId('');
                    }}
                  >
                    {usable.map((repository) => (
                      <option key={repository.id} value={repository.id}>
                        {repository.name} · {repository.githubSlug}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field">
                  <label className="field__label" htmlFor="session-name">
                    Name
                  </label>
                  <input
                    id="session-name"
                    className="field__input"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="add-login"
                    autoComplete="off"
                    spellCheck={false}
                    autoFocus
                    aria-describedby="session-name-hint"
                  />
                  <p className="field__hint" id="session-name-hint">
                    Letters, numbers, hyphens and underscores. Branch:{' '}
                    <code className="mono">{featureBranchFor(trimmedName === '' ? '<name>' : trimmedName)}</code>
                  </p>
                </div>

                <div className="field__row">
                  <div className="field">
                    <label className="field__label" htmlFor="session-base-branch">
                      Base branch
                    </label>
                    <input
                      id="session-base-branch"
                      className="field__input"
                      value={effectiveBase}
                      onChange={(event) => setBaseBranch(event.target.value)}
                      placeholder="main"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <p className="field__hint">What the feature branch is created from.</p>
                  </div>
                  <div className="field">
                    <label className="field__label" htmlFor="session-pr-target">
                      Pull request into
                    </label>
                    <select
                      id="session-pr-target"
                      className="field__input"
                      value={prTargetBranch}
                      onChange={(event) => setPrTargetBranch(event.target.value as PrTargetBranch)}
                    >
                      <option value="main">main</option>
                      <option value="develop">develop</option>
                    </select>
                    <p className="field__hint">Opened when the last story is done.</p>
                  </div>
                </div>

                <div className="field">
                  <label className="field__label" htmlFor="session-parent">
                    Builds after
                  </label>
                  <select
                    id="session-parent"
                    className="field__input"
                    value={parent?.id ?? ''}
                    onChange={(event) => setParentSessionId(event.target.value)}
                    aria-describedby="session-parent-hint"
                  >
                    <option value="">Nothing: builds on its own</option>
                    {parentChoices.map((session) => (
                      <option key={session.id} value={session.id}>
                        {session.name} · {session.status}
                      </option>
                    ))}
                  </select>
                  <p className="field__hint" id="session-parent-hint">
                    {parent === null ? (
                      'Pick a session to build this one on top of it.'
                    ) : (
                      <>
                        Starts once <strong>{parent.name}</strong> is built, from{' '}
                        <code className="mono">{parent.featureBranch}</code>. Its pull request stays a draft until that
                        one is merged.
                      </>
                    )}
                  </p>
                </div>

                <div className="field__row">
                  <div className="field">
                    <label className="field__label" htmlFor="session-effort">
                      Thinking effort
                    </label>
                    <select
                      id="session-effort"
                      className="field__input"
                      value={effort}
                      onChange={(event) => setEffort(event.target.value as EffortLevel | '')}
                    >
                      <option value="">
                        {defaultEffort === undefined
                          ? 'Default'
                          : `Default (${defaultEffort ?? 'CLI default'})`}
                      </option>
                      {EFFORT_LEVELS.map((level) => (
                        <option key={level} value={level}>
                          {level}
                        </option>
                      ))}
                    </select>
                    <p className="field__hint">For planning and build. Default follows the setting on the Settings page.</p>
                  </div>
                  <div className="field">
                    <label className="field__label" htmlFor="session-max-parallel-stories">
                      Parallel stories
                    </label>
                    <input
                      id="session-max-parallel-stories"
                      className="field__input"
                      type="number"
                      min={MIN_PARALLEL_STORIES}
                      max={MAX_PARALLEL_STORIES}
                      step={1}
                      value={maxParallelStories}
                      onChange={(event) => setMaxParallelStories(event.target.value)}
                    />
                    <p className="field__hint">How many stories may build at the same time. 1 builds one story after another.</p>
                  </div>
                </div>

                <div className="field">
                  <label className="field__label" htmlFor="session-claude-account">
                    Claude account
                  </label>
                  <AccountPicker
                    id="session-claude-account"
                    value={claudeAccountId}
                    onChange={(id) => {
                      setClaudeAccountId(id);
                      setAccountError(null);
                    }}
                    accounts={claude?.accounts ?? []}
                    defaultAccountId={claude?.defaultAccountId ?? null}
                    disabled={claude === null || blocked}
                  />
                  <p className={accountError === null ? 'field__hint' : 'field__error'} role={accountError === null ? undefined : 'alert'}>
                    {accountError ?? 'The subscription its agents run on. Default follows the setting on the Settings page.'}
                  </p>
                </div>

                <div className="field">
                  <label className="field__label" htmlFor="session-feedback">
                    Feedback
                  </label>
                  <textarea
                    id="session-feedback"
                    className="field__input field__textarea"
                    value={feedback}
                    onChange={(event) => setFeedback(event.target.value)}
                    rows={4}
                    placeholder="The invoice total on /invoices/12 ignores the discount…"
                    aria-describedby="session-feedback-hint"
                    aria-invalid={feedbackTooLong}
                  />
                  <p className={feedbackTooLong ? 'field__error' : 'field__hint'} id="session-feedback-hint">
                    Optional. What a user reported, word for word; planning then opens on it instead of asking what to
                    build. {trimmedFeedback.length.toLocaleString()}/{MAX_FEEDBACK_LENGTH.toLocaleString()} characters.
                  </p>
                </div>

                <div className="field">
                  <label className="checkbox">
                    <input type="checkbox" checked={schedule} onChange={(event) => setSchedule(event.target.checked)} />
                    Start the build at a set time
                  </label>
                  {schedule && (
                    <div className="field__pair">
                      <input
                        className="field__input"
                        type="date"
                        value={day}
                        onChange={(event) => setDay(event.target.value)}
                        aria-label="Day the build starts"
                      />
                      <input
                        className="field__input field__input--narrow"
                        type="text"
                        inputMode="numeric"
                        placeholder="HH:mm"
                        maxLength={5}
                        value={time}
                        onChange={(event) => setTime(event.target.value)}
                        onBlur={() => {
                          const tidy = normaliseTime(time);
                          if (tidy !== null) setTime(tidy);
                        }}
                        aria-label="Time the build starts, 24-hour clock"
                        aria-invalid={time !== '' && normaliseTime(time) === null}
                      />
                    </div>
                  )}
                  <p className="field__hint">
                    {schedule
                      ? 'Your timezone, 24-hour clock. The PRD has to be marked ready by then, or the start is missed.'
                      : 'Leave off to start it by hand once the PRD is ready.'}
                  </p>
                </div>

                <div className="field">
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={effectiveOpenPullRequest}
                      onChange={(event) => setOpenPullRequest(event.target.checked)}
                    />
                    Open pull request
                  </label>
                  <p className="field__hint">
                    {effectiveOpenPullRequest
                      ? 'Opened when the last story is done.'
                      : 'The feature branch is pushed, but no pull request is opened.'}
                  </p>
                </div>

                <div className="field">
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={effectiveOpenPullRequest && (codeReview ?? false)}
                      disabled={!effectiveOpenPullRequest}
                      onChange={(event) => setCodeReview(event.target.checked)}
                    />
                    Code review
                  </label>
                  <p className="field__hint">
                    {effectiveOpenPullRequest
                      ? 'The review runs automatically after the pull request is created and posts its comments to GitHub.'
                      : 'A review needs a pull request to comment on, so it is off while no pull request is opened.'}
                  </p>
                </div>

                {error !== null && <Notice kind="error">{error}</Notice>}
                {stderr !== null && <pre className="output">{stderr}</pre>}

                <div className="field__actions">
                  <button type="submit" className="button button--primary" disabled={busy || blocked || trimmedName === '' || feedbackTooLong}>
                    <Icon name="plus" />
                    {busy ? 'Creating and cloning…' : 'Create session'}
                  </button>
                  <Link className="button button--quiet" href="/sessions">
                    Cancel
                  </Link>
                </div>
              </>
            )}
          </div>
        </form>

        <Panel title="What happens next" icon="info" className="panel--aside">
          <ol className="steps steps--plain">
            <li className="step">
              <span className="step__marker">1</span>
              <div className="step__main">
                <span className="step__title">Clone</span>
                <span className="step__body">
                  A container starts and clones the repository with its deploy key, on a branch cut from the base.
                </span>
              </div>
            </li>
            <li className="step">
              <span className="step__marker">2</span>
              <div className="step__main">
                <span className="step__title">Plan</span>
                <span className="step__body">
                  You talk to Claude in a browser terminal until it has written a PRD of user stories.
                </span>
              </div>
            </li>
            <li className="step">
              <span className="step__marker">3</span>
              <div className="step__main">
                <span className="step__title">Build</span>
                <span className="step__body">
                  Mark it ready. One fresh agent per story, one commit per story, in priority order.
                </span>
              </div>
            </li>
            <li className="step">
              <span className="step__marker">4</span>
              <div className="step__main">
                <span className="step__title">Pull request</span>
                <span className="step__body">The branch is pushed and a pull request opened when the last story is done.</span>
              </div>
            </li>
          </ol>
        </Panel>
      </div>
    </div>
  );
}
