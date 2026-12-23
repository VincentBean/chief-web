import type { Config } from '../config.js';
import { type Database, getRepository } from '../db/index.js';
import { isValidGithubSlug } from '../lib/git-url.js';
import { GithubApiError } from '../lib/github.js';
import { listOpenPullRequestsAcross, type RepositoryPullRequests } from '../lib/github-review.js';
import { getGithubToken } from '../settings/index.js';
import { type MergePlan, planMerge } from './plan.js';

/**
 * "Merge all" for one repository: every open `chief/` pull request, whether or
 * not they are stacked on each other. What goes in and in which order is
 * decided in `plan.ts`.
 */

/** The slice of the GitHub API this needs; tests pass a stub. */
export interface RepositoryMergeGithub {
  list(token: string, slugs: readonly string[]): Promise<RepositoryPullRequests[]>;
}

export class GithubRepositoryMerge implements RepositoryMergeGithub {
  constructor(private readonly config: Pick<Config, 'githubApiUrl'>) {}

  list(token: string, slugs: readonly string[]): Promise<RepositoryPullRequests[]> {
    return listOpenPullRequestsAcross(token, this.config.githubApiUrl, slugs);
  }
}

/** A request the route has to refuse, with its HTTP status and error code. */
export class RepositoryMergeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RepositoryMergeError';
  }
}

export interface RepositoryMergePlan extends MergePlan {
  readonly repositoryId: string;
  /** True when GitHub has more open pull requests than were read, so the plan does not cover them all. */
  readonly truncated: boolean;
}

export class RepositoryMergeService {
  constructor(
    private readonly db: Database,
    private readonly github: RepositoryMergeGithub,
  ) {}

  /**
   * What a Merge all would do right now, from a fresh listing. Throws a
   * {@link RepositoryMergeError} when the pull requests cannot be read, so a
   * failure is never taken for a repository with nothing to merge.
   */
  async plan(repositoryId: string): Promise<RepositoryMergePlan> {
    const repository = getRepository(this.db, repositoryId);
    if (repository === null) throw new RepositoryMergeError(404, 'repository_not_found', 'No such repository.');
    if (!isValidGithubSlug(repository.githubSlug)) {
      throw new RepositoryMergeError(400, 'invalid_github_slug', `"${repository.githubSlug}" is not a GitHub owner/repo slug.`);
    }
    const token = getGithubToken(this.db);
    if (token === null) {
      throw new RepositoryMergeError(
        400,
        'github_token_missing',
        'No GitHub token is configured, so pull requests cannot be read. Add one on the settings page.',
      );
    }

    const listing = await this.list(token, repository.githubSlug);
    return {
      repositoryId,
      truncated: listing.truncated,
      ...planMerge(this.db, repositoryId, listing.pullRequests),
    };
  }

  private async list(token: string, slug: string): Promise<RepositoryPullRequests> {
    let answer: RepositoryPullRequests | undefined;
    try {
      [answer] = await this.github.list(token, [slug]);
    } catch (cause) {
      throw unreadable(
        cause instanceof GithubApiError ? cause.code : 'github_error',
        cause instanceof Error ? cause.message : String(cause),
      );
    }
    if (answer === undefined) throw unreadable('github_error', 'GitHub gave no answer.');
    if (answer.error !== null) throw unreadable(answer.error, answer.message ?? 'GitHub gave no reason.');
    return answer;
  }
}

/** The status the pull requests page answers for the same failures. */
function unreadable(code: string, detail: string): RepositoryMergeError {
  return new RepositoryMergeError(
    code === 'github_unreachable' ? 502 : 400,
    code,
    `The open pull requests could not be read: ${detail}`,
  );
}

export function createRepositoryMergeService(
  config: Pick<Config, 'githubApiUrl'>,
  db: Database,
  github: RepositoryMergeGithub = new GithubRepositoryMerge(config),
): RepositoryMergeService {
  return new RepositoryMergeService(db, github);
}
