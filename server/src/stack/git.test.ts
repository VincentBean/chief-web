import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import type { ExecOutput, ExecSpec } from '../docker/index.js';
import type { SessionExecutor } from '../sessions/index.js';
import { runCatchUp, runStack } from './git.js';

/**
 * The stack and catch-up scripts against real git: a bare `origin`, and a
 * session clone at `<workspace>/repo` standing in for `/workspace/repo`.
 */

const identity = {
  GIT_AUTHOR_NAME: 'chief',
  GIT_AUTHOR_EMAIL: 'chief@example.com',
  GIT_COMMITTER_NAME: 'chief',
  GIT_COMMITTER_EMAIL: 'chief@example.com',
};

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

interface World {
  readonly exec: SessionExecutor;
  /** git in the session clone. */
  readonly git: (...args: string[]) => string;
  /** git in a second clone, standing in for the parent session and GitHub. */
  readonly other: (...args: string[]) => string;
  readonly repo: string;
  readonly otherRepo: string;
}

function world(): World {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chief-stack-'));
  tempDirs.push(root);
  const origin = path.join(root, 'origin.git');
  const ws = path.join(root, 'workspace');
  const repo = path.join(ws, 'repo');
  const otherRepo = path.join(root, 'other');
  const run = (cwd: string) => (...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...identity } }).trim();

  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, otherRepo], { env: { ...process.env, ...identity }, stdio: 'pipe' });
  const other = run(otherRepo);
  other('checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(otherRepo, 'app.txt'), 'line one\nline two\nline three\n');
  fs.writeFileSync(path.join(otherRepo, '.gitignore'), '.chief/\n');
  other('add', '.');
  other('commit', '-q', '-m', 'init');
  other('push', '-q', 'origin', 'main');

  // The session's clone, set up the way session setup does it: the base
  // branch cloned, the feature branch cut from `origin/main`.
  fs.mkdirSync(ws, { recursive: true });
  execFileSync('git', ['clone', '-q', '--origin', 'origin', '--branch', 'main', origin, repo], {
    env: { ...process.env, ...identity },
  });
  const git = run(repo);
  git('checkout', '-q', '-b', 'chief/child', 'origin/main');
  fs.mkdirSync(path.join(repo, '.chief/prds/child'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.chief/prds/child/prd.md'), '# PRD: Child\n');

  const rewrite = (value: string): string => value.replace(/^\/workspace(?=\/|$)/, ws);
  const exec: SessionExecutor = {
    runExec: (_container: string, spec: ExecSpec): Promise<ExecOutput> => {
      const env = Object.fromEntries(
        (spec.env ?? []).map((entry) => {
          const [key = '', value = ''] = entry.split(/=(.*)/s);
          return [key, rewrite(value)];
        }),
      );
      return new Promise((resolve) => {
        execFile(
          spec.cmd[0] ?? '',
          spec.cmd.slice(1),
          { cwd: rewrite(spec.workingDir ?? '/workspace/repo'), env: { ...process.env, ...identity, ...env } },
          (error, stdout, stderr) => {
            const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
            resolve({ exitCode: code, stdout, stderr, timedOut: false });
          },
        );
      });
    },
  };
  return { exec, git, other, repo, otherRepo };
}

/** The parent session builds: one commit on `chief/parent`, pushed. */
function buildParent(w: World): string {
  w.other('checkout', '-q', '-b', 'chief/parent', 'origin/main');
  fs.writeFileSync(path.join(w.otherRepo, 'parent.txt'), 'from the parent\n');
  w.other('add', 'parent.txt');
  w.other('commit', '-q', '-m', 'feat: parent');
  w.other('push', '-q', 'origin', 'chief/parent');
  return w.other('rev-parse', 'HEAD');
}

const stackInput = { featureBranch: 'chief/child', baseBranch: 'main', ontoBranch: 'chief/parent', timeoutMs: 30_000 };

describe('runStack', () => {
  it("moves a branch with no commits of its own onto the parent's branch, keeping .chief/", async () => {
    const w = world();
    const parentTip = buildParent(w);

    const result = await runStack(w.exec, 'c', stackInput);

    assert.equal(result.ok, true, result.output);
    assert.equal(w.git('rev-parse', 'HEAD'), parentTip);
    assert.equal(w.git('rev-parse', '--abbrev-ref', 'HEAD'), 'chief/child');
    assert.equal(fs.readFileSync(path.join(w.repo, '.chief/prds/child/prd.md'), 'utf8'), '# PRD: Child\n');
  });

  it('replays commits the branch already had on top of the parent', async () => {
    const w = world();
    const parentTip = buildParent(w);
    fs.writeFileSync(path.join(w.repo, 'child.txt'), 'from the child\n');
    w.git('add', 'child.txt');
    w.git('commit', '-q', '-m', 'feat: child');

    const result = await runStack(w.exec, 'c', stackInput);

    assert.equal(result.ok, true, result.output);
    assert.equal(w.git('rev-parse', 'HEAD~1'), parentTip);
    assert.equal(w.git('log', '-1', '--format=%s'), 'feat: child');
  });

  it('fails and leaves the branch as it was when a commit does not apply', async () => {
    const w = world();
    // The parent rewrites line two; the child already changed the same line.
    w.other('checkout', '-q', '-b', 'chief/parent', 'origin/main');
    fs.writeFileSync(path.join(w.otherRepo, 'app.txt'), 'line one\nparent two\nline three\n');
    w.other('commit', '-q', '-am', 'feat: parent');
    w.other('push', '-q', 'origin', 'chief/parent');
    fs.writeFileSync(path.join(w.repo, 'app.txt'), 'line one\nchild two\nline three\n');
    w.git('commit', '-q', '-am', 'feat: child');
    const before = w.git('rev-parse', 'HEAD');

    const result = await runStack(w.exec, 'c', stackInput);

    assert.equal(result.ok, false);
    assert.match(result.message, /could not be put on top of "chief\/parent"/);
    assert.equal(w.git('rev-parse', 'HEAD'), before);
    assert.equal(fs.existsSync(path.join(w.repo, '.git/rebase-merge')), false, 'no rebase left in progress');
  });

  it('starts from the fresh base branch when the parent is already merged', async () => {
    const w = world();
    buildParent(w);
    w.other('checkout', '-q', 'main');
    w.other('merge', '-q', '--squash', 'chief/parent');
    w.other('commit', '-q', '-m', 'Parent (#1)');
    w.other('push', '-q', 'origin', 'main');
    const mainTip = w.other('rev-parse', 'HEAD');

    const result = await runStack(w.exec, 'c', { ...stackInput, ontoBranch: 'main' });

    assert.equal(result.ok, true, result.output);
    assert.equal(w.git('rev-parse', 'HEAD'), mainTip);
  });
});

describe('runCatchUp', () => {
  /** The child built on the parent and pushed; then the parent is squash-merged. */
  async function stackedAndSquashed(w: World): Promise<void> {
    buildParent(w);
    assert.equal((await runStack(w.exec, 'c', stackInput)).ok, true);
    fs.writeFileSync(path.join(w.repo, 'child.txt'), 'from the child\n');
    w.git('add', 'child.txt');
    w.git('commit', '-q', '-m', 'feat: child');
    w.git('push', '-q', '--set-upstream', 'origin', 'chief/child');
    w.other('checkout', '-q', 'main');
    w.other('pull', '-q', 'origin', 'main');
    w.other('merge', '-q', '--squash', 'origin/chief/parent');
    w.other('commit', '-q', '-m', 'Parent (#1)');
    w.other('push', '-q', 'origin', 'main');
  }

  const catchUpInput = { featureBranch: 'chief/child', targetBranch: 'main', timeoutMs: 30_000 };

  it('merges the target in, so the branch shows only its own change against it', async () => {
    const w = world();
    await stackedAndSquashed(w);
    assert.match(w.git('diff', '--name-only', 'origin/main...chief/child'), /parent\.txt/, 'polluted before');

    const result = await runCatchUp(w.exec, 'c', catchUpInput);

    assert.equal(result.ok, true, result.output);
    w.git('fetch', '-q', 'origin');
    assert.equal(w.git('diff', '--name-only', 'origin/main...chief/child'), 'child.txt');
    // A merge, never a rewrite: the pushed commit is still in the history.
    assert.equal(w.git('merge-base', '--is-ancestor', 'origin/chief/child', 'chief/child'), '');
  });

  it('picks up what another container pushed to the branch before merging', async () => {
    const w = world();
    await stackedAndSquashed(w);
    // A review's feedback run pushes a fix from its own clone.
    w.other('fetch', '-q', 'origin');
    w.other('checkout', '-q', '-b', 'fix', 'origin/chief/child');
    fs.writeFileSync(path.join(w.otherRepo, 'fix.txt'), 'review fix\n');
    w.other('add', 'fix.txt');
    w.other('commit', '-q', '-m', 'fix: review');
    w.other('push', '-q', 'origin', 'fix:chief/child');

    const result = await runCatchUp(w.exec, 'c', catchUpInput);

    assert.equal(result.ok, true, result.output);
    assert.ok(fs.existsSync(path.join(w.repo, 'fix.txt')), 'the pushed fix is in the clone');
  });

  it('is a no-op when the branch already contains the target', async () => {
    const w = world();
    const result = await runCatchUp(w.exec, 'c', catchUpInput);
    assert.equal(result.ok, true, result.output);
    assert.match(result.output, /already contains main/);
  });

  it('aborts a conflicting merge and says so', async () => {
    const w = world();
    fs.writeFileSync(path.join(w.repo, 'app.txt'), 'line one\nchild two\nline three\n');
    w.git('commit', '-q', '-am', 'feat: child');
    w.other('checkout', '-q', 'main');
    fs.writeFileSync(path.join(w.otherRepo, 'app.txt'), 'line one\nmain two\nline three\n');
    w.other('commit', '-q', '-am', 'feat: main');
    w.other('push', '-q', 'origin', 'main');
    const before = w.git('rev-parse', 'HEAD');

    const result = await runCatchUp(w.exec, 'c', catchUpInput);

    assert.equal(result.ok, false);
    assert.equal(result.conflicted, true);
    assert.equal(w.git('rev-parse', 'HEAD'), before);
    assert.equal(fs.existsSync(path.join(w.repo, '.git/MERGE_HEAD')), false, 'no merge left in progress');
  });
});
