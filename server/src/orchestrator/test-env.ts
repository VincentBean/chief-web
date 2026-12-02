/**
 * The test environment: a Docker daemon a test story can start the app in
 * (docs/testing.md).
 *
 * A session container has no Docker socket, and must never get the host's:
 * that is root on the machine. What a test story gets instead is a
 * Docker-in-Docker sidecar of its own, started for the one iteration that
 * tests and removed when it ends:
 *
 * - **It shares the session container's network namespace**
 *   (`--network container:<id>`). Ports the app publishes inside it are then
 *   on the session container's `localhost`, which is where the agent's browser
 *   and `curl` look, and where most dev setups expect to be opened.
 * - **Its daemon listens on 127.0.0.1:2375 only**, so it is reachable from the
 *   session container and nowhere else. The agent gets it as `DOCKER_HOST`.
 * - **It mounts the session's workspace at the same path, `/workspace`.** A
 *   compose file's `./src:/app` is resolved by the daemon, on the daemon's own
 *   filesystem; with the same path on both sides it finds the same files.
 * - **Its bridge and compose networks use 10.209/10.210**, not Docker's
 *   default 172.17.0.0/16: that is the range the session container itself
 *   sits on, and the two would fight over the route.
 * - **New inbound connections on the session's own interface are dropped.**
 *   Compose publishes on 0.0.0.0, which in a shared namespace means "reachable
 *   from every other container on the host bridge". Nothing ever connects into
 *   a session container (the server only execs), so nothing is lost.
 *
 * It runs privileged unless `TEST_ENV_RUNTIME` names a runtime that can run
 * Docker without it (sysbox). The trade-off is in docs/security.md.
 *
 * The daemon's data (`/var/lib/docker`) is a named volume per session, so a
 * retried test does not pull every image again. It is removed with the
 * session, and once the build hands off to delivery.
 */
import type { Config } from '../config.js';
import type {
  ContainerSpec,
  ContainerSummary,
  ExecOutput,
  ExecSpec,
  ListContainersOptions,
  VolumeDetails,
} from '../docker/index.js';
import type { Session } from '../db/index.js';
import { logger } from '../lib/logger.js';
import { RUNNER_WORKSPACE_DIR } from '../runner/index.js';

import { ROLE_LABEL, SESSION_NAME_LABEL } from './container.js';
import { HostPaths } from './host-paths.js';
import { ensureSessionWorkspace } from './workspace.js';

/** Carries the session id. Deliberately not `chief-web.session`: reconciliation would take it for the session container. */
export const TEST_ENV_LABEL = 'chief-web.test-env';
export const TEST_ENV_ROLE = 'test-env';

/** What the agent's `DOCKER_HOST` is set to. */
export const TEST_ENV_DOCKER_HOST = 'tcp://127.0.0.1:2375';
/** The sidecar's own `docker0`. */
export const TEST_ENV_BRIDGE = '10.209.0.1/24';
/** Where compose networks are carved from. */
export const TEST_ENV_ADDRESS_POOL = 'base=10.210.0.0/16,size=24';
/** The runner's unprivileged user, which must own everything in the workspace afterwards. */
const RUNNER_UID = '1000';

/** How long the daemon may take to answer after its container starts. */
export const TEST_ENV_READY_TIMEOUT_MS = 90_000;
const READY_POLL_MS = 1_000;
const EXEC_TIMEOUT_MS = 30_000;
/** Removing everything the test started and handing the workspace back; a large tree on a slow disk takes a while. */
const CLEANUP_TIMEOUT_MS = 5 * 60_000;

type SessionIdentity = Pick<Session, 'id' | 'name'>;

/** `chief-web-testenv-<session name>-<first 8 of the id>`, like the session container's own name. */
export function testEnvContainerName(session: SessionIdentity): string {
  return `chief-web-testenv-${session.name}-${session.id.slice(0, 8)}`;
}

/** The named volume holding the sidecar's images and containers. */
export function testEnvVolumeName(sessionId: string): string {
  return `chief-web-testenv-${sessionId}`;
}

/**
 * `dockerd` with every listener named, so the image's entrypoint adds none of
 * its own: without TLS it would otherwise also listen on 0.0.0.0:2375.
 */
export function testEnvDaemonCommand(): string[] {
  return [
    'dockerd',
    `--host=${TEST_ENV_DOCKER_HOST}`,
    '--host=unix:///var/run/docker.sock',
    `--bip=${TEST_ENV_BRIDGE}`,
    `--default-address-pool=${TEST_ENV_ADDRESS_POOL}`,
  ];
}

export interface TestEnvSpecInput {
  readonly session: SessionIdentity;
  readonly image: string;
  /** Empty for privileged on the default runtime. */
  readonly runtime: string;
  readonly sessionContainerId: string;
  /** The session workspace, as a path on the host. */
  readonly workspaceHostDir: string;
  readonly memoryLimitMb: number;
}

export function testEnvContainerSpec(input: TestEnvSpecInput): ContainerSpec {
  return {
    image: input.image,
    cmd: testEnvDaemonCommand(),
    labels: {
      [TEST_ENV_LABEL]: input.session.id,
      [ROLE_LABEL]: TEST_ENV_ROLE,
      [SESSION_NAME_LABEL]: input.session.name,
    },
    binds: [
      `${input.workspaceHostDir}:${RUNNER_WORKSPACE_DIR}`,
      `${testEnvVolumeName(input.session.id)}:/var/lib/docker`,
    ],
    networkMode: `container:${input.sessionContainerId}`,
    ...(input.runtime === '' ? { privileged: true } : { runtime: input.runtime }),
    ...(input.memoryLimitMb > 0 ? { memoryBytes: input.memoryLimitMb * 1024 * 1024 } : {}),
  };
}

/** `docker version` against the sidecar's own socket: zero once the daemon answers. */
export function testEnvReadySpec(): ExecSpec {
  return {
    cmd: ['docker', 'version', '--format', '{{.Server.Version}}'],
    tty: false,
    attachStdin: false,
  };
}

/**
 * Drops new inbound connections on the session's outward interface, both to
 * the namespace itself and to what the daemon forwards to its containers.
 * Prints what it could not do; the caller logs that and carries on.
 */
export function testEnvFirewallSpec(): ExecSpec {
  const script = [
    'dev=$(ip route show default 2>/dev/null | awk \'{print $5; exit}\')',
    '[ -n "$dev" ] || dev=eth0',
    'for t in iptables ip6tables; do',
    '  command -v $t >/dev/null 2>&1 || continue',
    '  $t -I INPUT -i "$dev" -m conntrack --ctstate NEW -j DROP 2>/dev/null || echo "$t INPUT"',
    '  $t -I DOCKER-USER -i "$dev" -m conntrack --ctstate NEW -j DROP 2>/dev/null ||',
    '    $t -I FORWARD -i "$dev" -m conntrack --ctstate NEW -j DROP 2>/dev/null || echo "$t FORWARD"',
    'done',
    'true',
  ].join('\n');
  return { cmd: ['/bin/sh', '-c', script], tty: false, attachStdin: false };
}

/**
 * Everything the test started is removed — containers, their volumes and
 * networks, but not the images, which are what a retry would otherwise pull
 * again — and every file a container wrote into the workspace as root is
 * given back to the runner, which could not delete or check out over it.
 */
export function testEnvCleanupSpec(): ExecSpec {
  const script = [
    'docker ps -aq | xargs -r docker rm -f >/dev/null 2>&1',
    'docker volume prune -af >/dev/null 2>&1 || docker volume prune -f >/dev/null 2>&1',
    'docker network prune -f >/dev/null 2>&1',
    `find ${RUNNER_WORKSPACE_DIR} -xdev ! -user ${RUNNER_UID} -exec chown -h ${RUNNER_UID}:${RUNNER_UID} {} + 2>/dev/null`,
    'true',
  ].join('\n');
  return { cmd: ['/bin/sh', '-c', script], tty: false, attachStdin: false };
}

/** The slice of `DockerApi` the test environment needs. */
export interface TestEnvDocker {
  listContainers(options?: ListContainersOptions): Promise<ContainerSummary[]>;
  createContainer(name: string, spec: ContainerSpec): Promise<string>;
  startContainer(id: string): Promise<void>;
  removeContainer(id: string, options?: { force?: boolean }): Promise<void>;
  runExec(container: string, spec: ExecSpec, timeoutMs?: number): Promise<ExecOutput>;
  inspectVolume(name: string): Promise<VolumeDetails>;
  imageExists(reference: string): Promise<boolean>;
  pullImage(reference: string): Promise<void>;
  removeVolume(name: string): Promise<void>;
}

export type TestEnvStart =
  | { readonly ok: true; readonly dockerHost: string; readonly version: string }
  | { readonly ok: false; readonly reason: string };

export class TestEnvironments {
  private readonly hostPaths: HostPaths;

  constructor(
    private readonly config: Pick<
      Config,
      'workspacesDir' | 'dataDir' | 'dataVolume' | 'testEnvImage' | 'testEnvRuntime' | 'containerMemoryLimitMb'
    >,
    private readonly docker: TestEnvDocker,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.hostPaths = new HostPaths(config, docker);
  }

  /**
   * Starts the sidecar next to `sessionContainerId` and waits for its daemon.
   * Never throws: a test without Docker is still a test, so the caller tells
   * the agent why there is none and lets it carry on.
   */
  async start(session: SessionIdentity, sessionContainerId: string): Promise<TestEnvStart> {
    try {
      // One per session: whatever an earlier iteration left is in the wrong
      // namespace by now, or holding the volume.
      await this.removeContainers(session.id);
      const image = this.config.testEnvImage;
      if (!(await this.docker.imageExists(image))) {
        logger.info('pulling the test environment image', { session: session.id, image });
        await this.docker.pullImage(image);
      }
      const workspaceDir = ensureSessionWorkspace(this.config, session.id);
      const spec = testEnvContainerSpec({
        session,
        image,
        runtime: this.config.testEnvRuntime,
        sessionContainerId,
        workspaceHostDir: await this.hostPaths.translate(workspaceDir),
        memoryLimitMb: this.config.containerMemoryLimitMb,
      });
      const id = await this.docker.createContainer(testEnvContainerName(session), spec);
      await this.docker.startContainer(id);

      const version = await this.waitForDaemon(id);
      if (version === null) {
        await this.removeContainers(session.id);
        return { ok: false, reason: `its Docker daemon did not answer within ${String(TEST_ENV_READY_TIMEOUT_MS / 1000)} seconds` };
      }
      const firewall = await this.docker.runExec(id, testEnvFirewallSpec(), EXEC_TIMEOUT_MS);
      if (firewall.stdout.trim() !== '') {
        logger.warn('the test environment could not close every inbound port', {
          session: session.id,
          missing: firewall.stdout.trim().split('\n'),
        });
      }
      logger.info('test environment started', { session: session.id, container: id, docker: version });
      return { ok: true, dockerHost: TEST_ENV_DOCKER_HOST, version };
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      logger.warn('could not start the test environment', { session: session.id, error: reason });
      await this.removeContainers(session.id).catch(() => undefined);
      return { ok: false, reason };
    }
  }

  /**
   * Tears the test down and removes the sidecar. The volume and its images
   * stay for the next attempt. Never throws.
   */
  async stop(sessionId: string): Promise<void> {
    let containers: ContainerSummary[];
    try {
      containers = await this.containersFor(sessionId);
    } catch (cause) {
      logger.warn('could not list the test environment', { session: sessionId, error: String(cause) });
      return;
    }
    for (const container of containers) {
      if (container.state === 'running') {
        try {
          await this.docker.runExec(container.id, testEnvCleanupSpec(), CLEANUP_TIMEOUT_MS);
        } catch (cause) {
          logger.warn('could not clean up after the test environment', { session: sessionId, error: String(cause) });
        }
      }
      await this.remove(container.id, sessionId);
    }
    if (containers.length > 0) logger.info('test environment stopped', { session: sessionId });
  }

  /** {@link stop}, and the volume with it: nothing will test in this session again. Never throws. */
  async discard(sessionId: string): Promise<void> {
    await this.stop(sessionId);
    try {
      await this.docker.removeVolume(testEnvVolumeName(sessionId));
    } catch (cause) {
      logger.warn('could not remove the test environment volume', { session: sessionId, error: String(cause) });
    }
  }

  /**
   * On startup: a sidecar only lives for one iteration, and no iteration
   * survives a restart, so every one still there is left over.
   */
  async reconcile(): Promise<number> {
    const containers = await this.docker.listContainers({ all: true, labels: [TEST_ENV_LABEL] });
    for (const container of containers) {
      logger.info('reconcile: removing a test environment left behind', { container: container.name });
      await this.remove(container.id, container.labels[TEST_ENV_LABEL] ?? null);
    }
    return containers.length;
  }

  private async waitForDaemon(containerId: string): Promise<string | null> {
    // Both bounds: the clock for a slow exec, the count for a sleep that does not wait.
    const deadline = Date.now() + TEST_ENV_READY_TIMEOUT_MS;
    for (let attempt = 0; attempt < TEST_ENV_READY_TIMEOUT_MS / READY_POLL_MS && Date.now() < deadline; attempt++) {
      try {
        const answer = await this.docker.runExec(containerId, testEnvReadySpec(), EXEC_TIMEOUT_MS);
        if (answer.exitCode === 0 && answer.stdout.trim() !== '') return answer.stdout.trim();
      } catch {
        // The container may still be starting; ask again.
      }
      await this.sleep(READY_POLL_MS);
    }
    return null;
  }

  private containersFor(sessionId: string): Promise<ContainerSummary[]> {
    return this.docker.listContainers({ all: true, labels: [`${TEST_ENV_LABEL}=${sessionId}`] });
  }

  private async removeContainers(sessionId: string): Promise<void> {
    for (const container of await this.containersFor(sessionId)) await this.remove(container.id, sessionId);
  }

  private async remove(containerId: string, sessionId: string | null): Promise<void> {
    try {
      await this.docker.removeContainer(containerId, { force: true });
    } catch (cause) {
      logger.warn('could not remove the test environment container', {
        session: sessionId,
        container: containerId,
        error: String(cause),
      });
    }
  }
}
