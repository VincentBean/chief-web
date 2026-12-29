import { logger } from '../lib/logger.js';

/** How the start a create asked for went, as `GET /api/agent/sessions/:id` shows it. */
export type AgentCreationStart =
  | { readonly state: 'running' }
  | ({ readonly state: 'done' } & Readonly<Record<string, unknown>>);

/** How many finished starts are remembered; the oldest go first. */
const REMEMBERED_STARTS = 500;

/**
 * The setups (and starts) that `POST /api/agent/sessions` left running after
 * it answered. The setup itself is tracked by the session service; this keeps
 * what only the agent API knows: that a start was asked for, and how it went.
 *
 * It lives in memory. After a restart the session's own fields (status, queue,
 * setup error) still tell the story; only the `start` summary is gone.
 */
export class AgentCreations {
  private readonly starts = new Map<string, AgentCreationStart>();
  private readonly inFlight = new Map<string, Promise<void>>();

  /**
   * Runs a create's background work. `work` returns the start's summary, or
   * `null` when no start was asked for. It must not throw; if it does anyway,
   * the failure is logged and shown as a failed start.
   */
  run(id: string, start: boolean, work: () => Promise<Record<string, unknown> | null>): void {
    if (start) this.remember(id, { state: 'running' });
    const run = work()
      .then((summary) => {
        if (summary !== null) this.remember(id, { state: 'done', ...summary });
      })
      .catch((cause: unknown) => {
        logger.error('the background setup of an agent session failed', { session: id, error: String(cause) });
        if (start) {
          this.remember(id, {
            state: 'done',
            ok: false,
            error: 'session_request_failed',
            message: `Setting up or starting the session failed: ${String(cause)}`,
          });
        }
      })
      .finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, run);
  }

  /** Whether the background work of a create is still running (setup or start). */
  running(id: string): boolean {
    return this.inFlight.has(id);
  }

  /** The start a create asked for, if this server ran it. */
  start(id: string): AgentCreationStart | null {
    return this.starts.get(id) ?? null;
  }

  private remember(id: string, start: AgentCreationStart): void {
    this.starts.delete(id);
    this.starts.set(id, start);
    while (this.starts.size > REMEMBERED_STARTS) {
      const oldest = this.starts.keys().next().value;
      if (oldest === undefined) break;
      this.starts.delete(oldest);
    }
  }
}
