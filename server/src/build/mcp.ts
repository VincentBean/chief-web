import type { ExecSpec } from '../docker/index.js';
import { AGENT_PID_DIR } from './agent.js';

/**
 * The one MCP server a build iteration gets: `chief`, offering `ask_operator`
 * and nothing else (decisions US-003).
 *
 * The session voice agent's config (`voice/session-agent/process.ts`) is the
 * model for this, and deliberately not reused. That one hands its agent a
 * browser and, while planning, `start_build`; a build iteration has no
 * business with either — it is already building, and there is nobody watching
 * a browser with it. What it does need is a way to ask a question, so the
 * `chief` server is started with `CHIEF_MCP_ASK_OPERATOR=1`, which is also
 * what makes that server hide its browser tool (`runner/chief-mcp.js`).
 *
 * Every iteration is launched with `--mcp-config` pointing at the file below,
 * written into the container immediately before the launch so a timeout
 * changed on the settings page reaches the next iteration rather than the next
 * restart.
 */

/** Where the `ask_operator` request and answer files meet, next to the pid files. */
export const DECISION_ASK_DIR = `${AGENT_PID_DIR}/ask`;

/** The `--mcp-config` file of a build iteration. */
export const BUILD_MCP_CONFIG_FILE = `${AGENT_PID_DIR}/mcp.json`;

/**
 * One story's own ask directory in a parallel run (async stories US-010).
 * Two agents asking at once would otherwise write their requests side by
 * side, and the newest-unseen file is no proof of which agent wrote it.
 */
export function storyAskDir(storyId: string): string {
  return `${DECISION_ASK_DIR}/${storyId}`;
}

/** The `--mcp-config` file of one story's agent in a parallel run (async stories US-010). */
export function storyMcpConfigFile(storyId: string): string {
  return `${AGENT_PID_DIR}/mcp-${storyId}.json`;
}

/** The build agent's user, and so its MCP server's: the runner image's `node`. */
export const BUILD_AGENT_USER = '1000';

/** `node /usr/local/lib/chief-web/chief-mcp.js`, as the runner image ships it. */
export const CHIEF_MCP_COMMAND: readonly string[] = ['node', '/usr/local/lib/chief-web/chief-mcp.js'];

export interface BuildMcpConfigOptions {
  /**
   * How long `ask_operator` waits for an answer. The same number stops the
   * iteration's own clock (`build/decisions.ts`), so it is passed in from
   * there rather than defaulted twice.
   */
  readonly askTimeoutMs: number;
  /** Where the request and answer files meet; {@link DECISION_ASK_DIR} by default. */
  readonly askDir?: string;
  /** Where the config is written; {@link BUILD_MCP_CONFIG_FILE} by default. */
  readonly file?: string;
  /** Only `__fixtures__` and tests swap the argv. */
  readonly command?: readonly string[];
  /**
   * More servers for this one iteration, by name: a test story's browser
   * (docs/testing.md). `chief` is always the one above; a server of that
   * name here is ignored.
   */
  readonly extraServers?: Readonly<Record<string, unknown>>;
}

/**
 * How much longer than the question's own wait the CLI gives the call, so
 * the tool's "nobody answered" is what ends it, never the CLI's abort.
 */
export const ASK_CALL_TIMEOUT_MARGIN_MS = 5 * 60_000;

/** The `--mcp-config` JSON: one stdio server, with `ask_operator` turned on. */
export function buildMcpConfig(options: BuildMcpConfigOptions): string {
  const argv = options.command ?? CHIEF_MCP_COMMAND;
  const extra = { ...(options.extraServers ?? {}) };
  delete extra['chief'];
  return JSON.stringify({
    mcpServers: {
      ...extra,
      chief: {
        type: 'stdio',
        command: argv[0] as string,
        args: argv.slice(1),
        // Claude Code drops a stdio call that is silent for 30 minutes, and a
        // question waits for hours. The tool reports progress while it waits,
        // which keeps the call alive; this per-server timeout raises the idle
        // limit as well, so the question still stands if progress ever stops
        // counting. It is also a hard cap on the call, hence the margin.
        timeout: options.askTimeoutMs + ASK_CALL_TIMEOUT_MARGIN_MS,
        env: {
          CHIEF_MCP_ASK_OPERATOR: '1',
          CHIEF_MCP_ASK_DIR: options.askDir ?? DECISION_ASK_DIR,
          CHIEF_MCP_ASK_TIMEOUT_MS: String(options.askTimeoutMs),
          // Said out loud as well, though the server enforces it: a build
          // iteration is not a voice call — no browser, and nothing to build
          // that it is not already inside.
          CHIEF_MCP_START_BUILD: '0',
        },
      },
    },
  });
}

/**
 * Writes {@link buildMcpConfig} to {@link BUILD_MCP_CONFIG_FILE} as the build
 * agent's own user. The JSON goes in as a positional argument and is printed
 * with `printf '%s'`, so nothing in it is ever re-parsed by the shell.
 *
 * It also clears the ask directory of files an earlier agent left behind. An
 * agent killed while it waited never deletes its request, and the server
 * takes the newest request it has not seen as the question just asked. After
 * a restart it has seen none, so a stale request could be shown as this
 * agent's question. Only this agent uses the directory, and it has not
 * started yet.
 */
export function buildMcpConfigWriteSpec(options: BuildMcpConfigOptions): ExecSpec {
  const askDir = options.askDir ?? DECISION_ASK_DIR;
  return {
    cmd: [
      '/bin/sh',
      '-c',
      `mkdir -p ${askDir} && rm -f ${askDir}/*.request ${askDir}/*.answer ${askDir}/*.tmp && ` +
        `printf '%s' "$1" > ${options.file ?? BUILD_MCP_CONFIG_FILE}`,
      'chief-build-mcp',
      buildMcpConfig(options),
    ],
    user: BUILD_AGENT_USER,
  };
}
