import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { ContainerSpec, ContainerSummary, ExecOutput, ExecSpec } from '../docker/index.js';
import {
  TEST_ENV_DOCKER_HOST,
  TEST_ENV_LABEL,
  type TestEnvDocker,
  TestEnvironments,
  testEnvCleanupSpec,
  testEnvContainerName,
  testEnvContainerSpec,
  testEnvDaemonCommand,
  testEnvVolumeName,
} from './test-env.js';

const SESSION = { id: '0123456789abcdef', name: 'invoice-export' };

describe('test environment specs (docs/testing.md)', () => {
  it('names the sidecar and its volume after the session', () => {
    assert.equal(testEnvContainerName(SESSION), 'chief-web-testenv-invoice-export-01234567');
    assert.equal(testEnvVolumeName(SESSION.id), 'chief-web-testenv-0123456789abcdef');
  });

  it('listens on loopback and the socket only, off the session bridge range', () => {
    const cmd = testEnvDaemonCommand();
    assert.deepEqual(
      cmd.filter((arg) => arg.startsWith('--host=')),
      ['--host=tcp://127.0.0.1:2375', '--host=unix:///var/run/docker.sock'],
    );
    assert.equal(TEST_ENV_DOCKER_HOST, 'tcp://127.0.0.1:2375');
    for (const arg of cmd) assert.doesNotMatch(arg, /0\.0\.0\.0|172\.17\./, arg);
    assert.ok(cmd.includes('--bip=10.209.0.1/24'));
    assert.ok(cmd.includes('--default-address-pool=base=10.210.0.0/16,size=24'));
  });

  it('shares the session container’s network and mounts the workspace at the same path', () => {
    const spec = testEnvContainerSpec({
      session: SESSION,
      image: 'docker:dind',
      runtime: '',
      sessionContainerId: 'abc123',
      workspaceHostDir: '/srv/data/workspaces/s1',
      memoryLimitMb: 0,
    });
    assert.equal(spec.networkMode, 'container:abc123');
    assert.equal(spec.privileged, true);
    assert.equal(spec.runtime, undefined);
    assert.deepEqual(spec.binds, [
      '/srv/data/workspaces/s1:/workspace',
      'chief-web-testenv-0123456789abcdef:/var/lib/docker',
    ]);
    assert.equal(spec.labels?.[TEST_ENV_LABEL], SESSION.id);
    // Reconciliation takes anything carrying this label for the session container.
    assert.equal(spec.labels?.['chief-web.session'], undefined);
    assert.equal(spec.memoryBytes, undefined);
  });

  it('runs on a named runtime instead of privileged, and takes the memory cap', () => {
    const spec = testEnvContainerSpec({
      session: SESSION,
      image: 'docker:dind',
      runtime: 'sysbox-runc',
      sessionContainerId: 'abc123',
      workspaceHostDir: '/w',
      memoryLimitMb: 2048,
    });
    assert.equal(spec.privileged, undefined);
    assert.equal(spec.runtime, 'sysbox-runc');
    assert.equal(spec.memoryBytes, 2048 * 1024 * 1024);
  });

  it('cleans up containers but keeps images, and hands files back to the runner', () => {
    const script = testEnvCleanupSpec().cmd.join(' ');
    assert.match(script, /docker ps -aq \| xargs -r docker rm -f/);
    assert.doesNotMatch(script, /image prune|rmi/);
    assert.match(script, /find \/workspace -xdev ! -user 1000 -exec chown -h 1000:1000/);
  });
});

/** Just enough Docker for the lifecycle: containers by label, scripted execs. */
class FakeTestEnvDocker implements TestEnvDocker {
  containers: { id: string; name: string; spec: ContainerSpec; running: boolean }[] = [];
  execs: { container: string; cmd: readonly string[] }[] = [];
  images = new Set<string>();
  pulled: string[] = [];
  removedVolumes: string[] = [];
  /** How many `docker version` calls fail before the daemon answers; Infinity never answers. */
  readyAfter = 0;
  failCreate: Error | null = null;
  private versionCalls = 0;
  private next = 1;

  listContainers(options?: { all?: boolean; labels?: readonly string[] }): Promise<ContainerSummary[]> {
    const wanted = options?.labels ?? [];
    return Promise.resolve(
      this.containers
        .filter((container) =>
          wanted.every((label) => {
            const [key, value] = label.split('=');
            const actual = container.spec.labels?.[key ?? ''];
            return value === undefined ? actual !== undefined : actual === value;
          }),
        )
        .map(
          (container) =>
            ({
              id: container.id,
              name: container.name,
              image: container.spec.image,
              state: container.running ? 'running' : 'exited',
              status: '',
              labels: { ...container.spec.labels },
            }) as unknown as ContainerSummary,
        ),
    );
  }

  createContainer(name: string, spec: ContainerSpec): Promise<string> {
    if (this.failCreate !== null) return Promise.reject(this.failCreate);
    const id = `c${String(this.next++)}`;
    this.containers.push({ id, name, spec, running: false });
    return Promise.resolve(id);
  }

  startContainer(id: string): Promise<void> {
    const container = this.containers.find((entry) => entry.id === id);
    if (container !== undefined) container.running = true;
    return Promise.resolve();
  }

  removeContainer(id: string): Promise<void> {
    this.containers = this.containers.filter((entry) => entry.id !== id);
    return Promise.resolve();
  }

  runExec(container: string, spec: ExecSpec): Promise<ExecOutput> {
    this.execs.push({ container, cmd: spec.cmd });
    if (spec.cmd[0] === 'docker' && spec.cmd[1] === 'version') {
      this.versionCalls += 1;
      return Promise.resolve(
        this.versionCalls > this.readyAfter
          ? { exitCode: 0, stdout: '29.9.3\n', stderr: '', timedOut: false }
          : { exitCode: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon', timedOut: false },
      );
    }
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
  }

  inspectVolume(): Promise<never> {
    return Promise.reject(new Error('not used: DATA_VOLUME is empty'));
  }

  imageExists(reference: string): Promise<boolean> {
    return Promise.resolve(this.images.has(reference));
  }

  pullImage(reference: string): Promise<void> {
    this.pulled.push(reference);
    this.images.add(reference);
    return Promise.resolve();
  }

  removeVolume(name: string): Promise<void> {
    this.removedVolumes.push(name);
    return Promise.resolve();
  }
}

describe('TestEnvironments (docs/testing.md)', () => {
  let dir: string;
  let docker: FakeTestEnvDocker;
  let environments: TestEnvironments;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-testenv-'));
    docker = new FakeTestEnvDocker();
    environments = new TestEnvironments(
      {
        workspacesDir: path.join(dir, 'workspaces'),
        dataDir: dir,
        dataVolume: '',
        testEnvImage: 'docker:dind',
        testEnvRuntime: '',
        containerMemoryLimitMb: 0,
      },
      docker,
      () => Promise.resolve(),
    );
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('pulls the image once, starts the daemon next to the session and closes inbound ports', async () => {
    docker.readyAfter = 2;
    const started = await environments.start(SESSION, 'session-container');
    assert.deepEqual(started, { ok: true, dockerHost: TEST_ENV_DOCKER_HOST, version: '29.9.3' });
    assert.deepEqual(docker.pulled, ['docker:dind']);
    assert.equal(docker.containers.length, 1);
    assert.equal(docker.containers[0]?.spec.networkMode, 'container:session-container');
    assert.ok(docker.execs.some((exec) => exec.cmd.join(' ').includes('conntrack --ctstate NEW -j DROP')));

    // A retry reuses the image and replaces the sidecar rather than adding one.
    await environments.start(SESSION, 'session-container-2');
    assert.deepEqual(docker.pulled, ['docker:dind']);
    assert.equal(docker.containers.length, 1);
    assert.equal(docker.containers[0]?.spec.networkMode, 'container:session-container-2');
  });

  it('gives up on a daemon that never answers, and leaves nothing behind', async () => {
    docker.images.add('docker:dind');
    docker.readyAfter = Infinity;
    const started = await environments.start(SESSION, 'session-container');
    assert.equal(started.ok, false);
    assert.match(started.ok ? '' : started.reason, /did not answer/);
    assert.equal(docker.containers.length, 0);
  });

  it('reports a sidecar that cannot be created instead of throwing', async () => {
    docker.images.add('docker:dind');
    docker.failCreate = new Error('privileged mode is disabled');
    const started = await environments.start(SESSION, 'session-container');
    assert.deepEqual(started, { ok: false, reason: 'privileged mode is disabled' });
  });

  it('cleans up and removes the sidecar on stop, keeping the volume until discard', async () => {
    docker.images.add('docker:dind');
    await environments.start(SESSION, 'session-container');
    await environments.stop(SESSION.id);
    assert.equal(docker.containers.length, 0);
    assert.ok(docker.execs.some((exec) => exec.cmd.join(' ').includes('xargs -r docker rm -f')));
    assert.deepEqual(docker.removedVolumes, []);

    await environments.discard(SESSION.id);
    assert.deepEqual(docker.removedVolumes, [testEnvVolumeName(SESSION.id)]);
  });

  it('leaves other sessions’ sidecars alone, and removes every one on reconcile', async () => {
    docker.images.add('docker:dind');
    await environments.start(SESSION, 'a');
    await environments.start({ id: 'fedcba9876543210', name: 'other' }, 'b');
    await environments.stop(SESSION.id);
    assert.equal(docker.containers.length, 1);
    assert.equal(await environments.reconcile(), 1);
    assert.equal(docker.containers.length, 0);
  });
});
