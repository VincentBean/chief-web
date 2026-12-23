import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';

import { describeError, redirectIfUnauthorised } from './data.tsx';
import { Icon } from './Icon.tsx';
import { Notice, VisuallyHidden } from './ui.tsx';

/**
 * Ticking several rows of a list and acting on all of them (US-001): the
 * selection, the run over it, and the bar that offers the actions. The session
 * list and the Sentry page are both built from these, so they behave the same.
 *
 *   const selection = useSelection(rows.map((row) => row.id));
 *   const bulk = useBulkRun(selection);
 *
 *   <TickAll selection={selection} label="Select all" disabled={bulk.running} />
 *   …each row: <TickRow selection={selection} id={row.id} label={row.name} disabled={bulk.running} />
 *   <BulkBar selection={selection} bulk={bulk}>…buttons…</BulkBar>
 *
 * `BulkBar` sticks to the bottom of what it is rendered in, so it goes after
 * the list, not above it.
 */

/* --------------------------------------------------------------- selection */

export interface Selection {
  /** The ticked ids that are on screen, in the order the rows are listed. */
  readonly selected: readonly string[];
  /** Every id that can be ticked now. */
  readonly onScreen: readonly string[];
  has(id: string): boolean;
  toggle(id: string, on: boolean): void;
  /** Ticks every row on screen. */
  tickAll(): void;
  untick(ids: readonly string[]): void;
  clear(): void;
}

/**
 * Which rows are ticked. `onScreen` is the ids of the rows shown that may be
 * ticked; leave out the ones that may not.
 *
 * The ticks are filtered against it on every render, so an id that has left the
 * list is never counted or acted on. It is also forgotten rather than hidden: a
 * row that a filter took away and brings back returns unticked, because nobody
 * remembers having ticked it.
 */
export function useSelection(onScreen: readonly string[]): Selection {
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const selected = onScreen.filter((id) => ticked.has(id));
  // Adjusting state while rendering: React renders again at once with the
  // pruned set, before anything is painted.
  if (selected.length !== ticked.size) setTicked(new Set(selected));

  return {
    selected,
    onScreen,
    has: (id) => selected.includes(id),
    toggle: (id, on) =>
      setTicked((current) => {
        const next = new Set(current);
        if (on) next.add(id);
        else next.delete(id);
        return next;
      }),
    tickAll: () => setTicked(new Set(onScreen)),
    untick: (ids) => setTicked((current) => new Set([...current].filter((id) => !ids.includes(id)))),
    clear: () => setTicked(new Set()),
  };
}

/** The checkbox of one row. `label` is read out, not shown: name the row in it. */
export function TickRow({
  selection,
  id,
  label,
  disabled = false,
}: {
  readonly selection: Selection;
  readonly id: string;
  readonly label: string;
  readonly disabled?: boolean;
}) {
  return (
    <label className="checkbox checkbox--bare">
      <input
        type="checkbox"
        checked={selection.has(id)}
        disabled={disabled}
        onChange={(event) => selection.toggle(id, event.target.checked)}
        aria-label={label}
      />
    </label>
  );
}

/** Ticks or unticks every row on screen; half-ticked when only some are. */
export function TickAll({
  selection,
  label,
  labelHidden = false,
  disabled = false,
}: {
  readonly selection: Selection;
  readonly label: string;
  /** Only reads the label out, for a table header with no room for it. */
  readonly labelHidden?: boolean;
  readonly disabled?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const count = selection.selected.length;
  const all = count > 0 && count === selection.onScreen.length;
  const some = count > 0 && !all;

  // `indeterminate` exists only as a DOM property, and a click resets it, so
  // it is set after every render rather than when it changes.
  useEffect(() => {
    if (ref.current !== null) ref.current.indeterminate = some;
  });

  return (
    <label className={`checkbox${labelHidden ? ' checkbox--bare' : ''}`}>
      <input
        ref={ref}
        type="checkbox"
        checked={all}
        disabled={disabled || selection.onScreen.length === 0}
        onChange={() => (all ? selection.clear() : selection.tickAll())}
      />
      {labelHidden ? <VisuallyHidden>{label}</VisuallyHidden> : label}
    </label>
  );
}

/* --------------------------------------------------------------------- run */

export interface BulkFailure<T> {
  readonly item: T;
  readonly message: string;
}

export interface BulkResult<T> {
  readonly succeeded: readonly T[];
  readonly failed: readonly BulkFailure<T>[];
  /**
   * The run did not get through its items: the login expired and the browser is
   * on its way to the login page, or another run was still going. There is
   * nothing to report to the operator.
   */
  readonly stopped: boolean;
}

/**
 * Calls `action` for every item, one after the other. A failure is noted and
 * the run carries on; only a `401` ends it, because every later call would get
 * the same answer.
 *
 * `onProgress` is told which item is being worked on, counting from 1.
 */
export async function runBulk<T>(
  items: readonly T[],
  action: (item: T) => Promise<unknown>,
  onProgress: (current: number, total: number) => void,
): Promise<BulkResult<T>> {
  const succeeded: T[] = [];
  const failed: BulkFailure<T>[] = [];
  for (const [index, item] of items.entries()) {
    onProgress(index + 1, items.length);
    try {
      await action(item);
      succeeded.push(item);
    } catch (cause: unknown) {
      if (redirectIfUnauthorised(cause)) return { succeeded, failed, stopped: true };
      // An action may throw an `Error` of its own around a refusal that came
      // back as a 200; its message is the reason, without the "Error: ".
      failed.push({ item, message: cause instanceof Error ? cause.message : describeError(cause) });
    }
  }
  return { succeeded, failed, stopped: false };
}

export interface BulkRequest<T> {
  /** What the bar says is happening, before "3 of 8": "Deleting". */
  readonly label: string;
  readonly items: readonly T[];
  /** The rows an item stands for: usually its own id, several for a batch. */
  readonly idsOf: (item: T) => readonly string[];
  /** What the failure list calls it. */
  readonly nameOf: (item: T) => string;
  readonly action: (item: T) => Promise<unknown>;
}

export interface Bulk {
  readonly running: boolean;
  readonly progress: { readonly label: string; readonly current: number; readonly total: number } | null;
  /** What the last run could not do, until it is dismissed or another run starts. */
  readonly failures: readonly { readonly name: string; readonly message: string }[];
  dismissFailures(): void;
  run<T>(request: BulkRequest<T>): Promise<BulkResult<T>>;
}

/**
 * {@link runBulk} with its progress and failures as state for {@link BulkBar}.
 *
 * Afterwards the items that succeeded are unticked. The failed ones stay
 * ticked, so pressing the button again is the whole retry, and so do ticked
 * rows the action did not apply to.
 */
export function useBulkRun(selection: Pick<Selection, 'untick'>): Bulk {
  const [progress, setProgress] = useState<Bulk['progress']>(null);
  const [failures, setFailures] = useState<Bulk['failures']>([]);
  // State is a render behind a double click; this is not.
  const busy = useRef(false);

  const dismissFailures = useCallback((): void => setFailures([]), []);

  const run = async <T,>({ label, items, idsOf, nameOf, action }: BulkRequest<T>): Promise<BulkResult<T>> => {
    if (busy.current) return { succeeded: [], failed: [], stopped: true };
    busy.current = true;
    setFailures([]);
    try {
      const result = await runBulk(items, action, (current, total) => setProgress({ label, current, total }));
      selection.untick(result.succeeded.flatMap((item) => [...idsOf(item)]));
      setFailures(result.failed.map(({ item, message }) => ({ name: nameOf(item), message })));
      return result;
    } finally {
      busy.current = false;
      setProgress(null);
    }
  };

  return { running: progress !== null, progress, failures, dismissFailures, run };
}

/* --------------------------------------------------------------------- bar */

/**
 * How many rows are ticked and what can be done with them. It is there while
 * something is ticked, while a run is going — its rows may leave the list one
 * by one — and until the failures of the last run are dismissed.
 *
 * The buttons are the page's own, passed as children; the fieldset disables
 * them all during a run.
 */
export function BulkBar({
  selection,
  bulk,
  children,
}: {
  readonly selection: Selection;
  readonly bulk: Bulk;
  readonly children: ReactNode;
}) {
  const { progress, failures, running } = bulk;
  const count = selection.selected.length;
  if (count === 0 && !running && failures.length === 0) return null;

  return (
    <div className="bulkbar" role="region" aria-label="Bulk actions">
      {failures.length > 0 && (
        <Notice kind="error">
          <div className="bulkbar__failures-head">
            <strong>
              {failures.length === 1 ? '1 item failed' : `${String(failures.length)} items failed`}
            </strong>
            <button type="button" className="button button--small button--quiet" onClick={bulk.dismissFailures}>
              Dismiss
            </button>
          </div>
          {/* Scrolls when it is long, so it has to be reachable by keyboard. */}
          <ul className="bulkbar__failures" tabIndex={0} aria-label="What failed">
            {failures.map((failure, index) => (
              <li key={index}>
                <strong>{failure.name}</strong>: {failure.message}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      <div className="toolbar">
        <span className="bulkbar__count">{String(count)} selected</span>
        <span className="bulkbar__progress" role="status">
          {progress !== null && `${progress.label} ${String(progress.current)} of ${String(progress.total)}…`}
        </span>
        <div className="toolbar__spacer" />
        <fieldset className="toolbar bulkbar__actions" disabled={running} aria-label="Actions for the selected rows">
          {children}
          <button type="button" className="button button--quiet" onClick={selection.clear} disabled={count === 0}>
            <Icon name="x" />
            Clear
          </button>
        </fieldset>
      </div>
    </div>
  );
}
