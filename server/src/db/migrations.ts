import { type Database, nowIso, text, withTransaction } from './sqlite.js';

export interface Migration {
  /** Stable identifier; never rename or reorder an applied migration. */
  readonly id: string;
  readonly sql: string;
}

/**
 * Ordered list of schema migrations. Migrations are append-only: once an id has
 * shipped it is recorded in `schema_migrations` and never runs again, so
 * restarting the stack is always a no-op on an up-to-date database.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    id: '0001_initial_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS repositories (
        id                  TEXT PRIMARY KEY,
        name                TEXT NOT NULL UNIQUE,
        ssh_url             TEXT NOT NULL,
        github_slug         TEXT NOT NULL,
        default_base_branch TEXT NOT NULL,
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id                 TEXT PRIMARY KEY,
        repository_id      TEXT NOT NULL
                             REFERENCES repositories (id) ON DELETE RESTRICT,
        -- Slug: letters, numbers, hyphens and underscores only.
        name               TEXT NOT NULL
                             CHECK (name <> '' AND name NOT GLOB '*[^A-Za-z0-9_-]*'),
        status             TEXT NOT NULL
                             CHECK (status IN ('pending', 'ready', 'building', 'failed', 'finished')),
        base_branch        TEXT NOT NULL,
        feature_branch     TEXT NOT NULL,
        pr_target_branch   TEXT NOT NULL CHECK (pr_target_branch IN ('develop', 'main')),
        scheduled_start_at TEXT,
        queued_at          TEXT,
        container_id       TEXT,
        pr_url             TEXT,
        last_error         TEXT,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        UNIQUE (repository_id, name)
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_repository ON sessions (repository_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);
      -- Backs the FIFO build queue (US-018); NULLs are not indexed by SQLite.
      CREATE INDEX IF NOT EXISTS idx_sessions_queued_at ON sessions (queued_at)
        WHERE queued_at IS NOT NULL;

      CREATE TABLE IF NOT EXISTS stories (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        story_id   TEXT NOT NULL,
        title      TEXT NOT NULL,
        priority   INTEGER NOT NULL,
        status     TEXT NOT NULL CHECK (status IN ('todo', 'in-progress', 'done')),
        commit_sha TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (session_id, story_id)
      );

      CREATE INDEX IF NOT EXISTS idx_stories_session ON stories (session_id, priority);

      CREATE TABLE IF NOT EXISTS settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    id: '0002_repository_ssh_keys',
    sql: `
      -- The public half of the repository's deploy key, its fingerprint, and
      -- whether chief-web generated it or the operator pasted one. The private
      -- key itself lives on the data volume at \`$SSH_KEYS_DIR/<id>.key\`,
      -- never in the database (US-005).
      ALTER TABLE repositories ADD COLUMN public_key TEXT;
      ALTER TABLE repositories ADD COLUMN key_fingerprint TEXT;
      ALTER TABLE repositories ADD COLUMN key_source TEXT
        CHECK (key_source IS NULL OR key_source IN ('generated', 'imported'));
    `,
  },
  {
    id: '0003_session_failure_stage',
    sql: `
      -- Which step a \`failed\` session failed at, next to the human-readable
      -- \`last_error\` (US-019). It is what "Retry" dispatches on: an agent,
      -- PRD or lost-container failure resumes the loop at the first story that
      -- is not done, while a push or pull-request failure re-runs only the
      -- delivery. NULL for every session that is not failed — and for rows
      -- that failed before this column existed, where the story list is the
      -- only evidence left.
      ALTER TABLE sessions ADD COLUMN failure_stage TEXT
        CHECK (failure_stage IS NULL OR failure_stage IN
          ('agent', 'prd', 'push', 'pull_request', 'container_lost'));
    `,
  },
  {
    id: '0004_pr_feedback_runs',
    sql: `
      -- Processing a pull request's review feedback (US-021).
      --
      -- Deliberately not a \`sessions\` row. A session is a PRD built story by
      -- story on a branch chief-web created; this is one pass over someone
      -- else's branch, and the two disagree on the columns that matter:
      -- \`pr_target_branch\` is CHECKed to develop/main while a real pull
      -- request targets anything, and \`status\` has no way to say "replying".
      -- Sharing the table would also put these rows in front of the build
      -- loop's queue, which picks the head of every queued session and starts
      -- the Ralph loop on it.
      CREATE TABLE IF NOT EXISTS pr_runs (
        id              TEXT PRIMARY KEY,
        repository_id   TEXT NOT NULL
                          REFERENCES repositories (id) ON DELETE CASCADE,
        pr_number       INTEGER NOT NULL,
        pr_url          TEXT NOT NULL,
        pr_title        TEXT NOT NULL,
        head_branch     TEXT NOT NULL,
        base_branch     TEXT NOT NULL,
        status          TEXT NOT NULL
                          CHECK (status IN ('pending', 'running', 'finished', 'failed')),
        -- Which step failed. \`reply\` sits after \`push\` on purpose: a run
        -- that failed there has already delivered its fix, so retrying it must
        -- not run the agent again.
        failure_stage   TEXT
                          CHECK (failure_stage IS NULL OR failure_stage IN
                            ('feedback', 'checkout', 'agent', 'outcome', 'push',
                             'reply', 'container_lost')),
        -- Passes made so far, quoted in the reply footer so a second pass on
        -- the same thread is distinguishable from the first.
        attempt         INTEGER NOT NULL DEFAULT 0,
        container_id    TEXT,
        -- The commit the last successful push delivered; what replies quote.
        head_sha        TEXT,
        last_error      TEXT,
        started_at      TEXT,
        finished_at     TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        -- One row per pull request, reused across re-runs: the workspace, the
        -- clone and the per-thread record all hang off it, which is what makes
        -- a re-run after a partial success resume rather than start over.
        UNIQUE (repository_id, pr_number)
      );

      CREATE INDEX IF NOT EXISTS idx_pr_runs_repository ON pr_runs (repository_id);
      CREATE INDEX IF NOT EXISTS idx_pr_runs_status ON pr_runs (status);

      -- What happened to each piece of feedback, across every run on this pull
      -- request. This is the record that makes replying idempotent.
      CREATE TABLE IF NOT EXISTS pr_feedback_threads (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id            TEXT NOT NULL REFERENCES pr_runs (id) ON DELETE CASCADE,
        -- GraphQL node id: the only thing \`resolveReviewThread\` accepts.
        thread_id         TEXT NOT NULL,
        kind              TEXT NOT NULL CHECK (kind IN ('thread', 'review')),
        -- REST id of the thread's *first* comment. GitHub refuses replies to
        -- replies, so this is the only comment that can ever be answered;
        -- NULL for a review summary, which has no thread to reply to at all.
        first_comment_id  INTEGER,
        -- The short key the agent echoes back (\`T1\`, \`R1\`) instead of a
        -- forty-character node id it would mangle.
        feedback_key      TEXT NOT NULL,
        outcome           TEXT
                            CHECK (outcome IS NULL OR outcome IN
                              ('addressed', 'skipped', 'unreported')),
        summary           TEXT,
        replied_at        TEXT,
        reply_url         TEXT,
        -- Which commit the posted reply quoted. A re-run ending on the same
        -- commit does not say the same sentence twice; a new one does.
        replied_head_sha  TEXT,
        resolved_at       TEXT,
        -- Why a reply or a resolve did not happen; never silently swallowed.
        error             TEXT,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        UNIQUE (run_id, thread_id)
      );
    `,
  },
  {
    id: '0005_session_waiting_status',
    sql: `
      -- The usage-limit hold gets a status of its own (US-003): a session that
      -- Claude refused is neither building nor failed, and \`waiting_until\`
      -- records the moment it may resume.
      --
      -- SQLite cannot widen a CHECK in place, so \`sessions\` is rebuilt. It
      -- cannot be renamed out of the way first either: with foreign keys on,
      -- SQLite rewrites \`stories.session_id\` to follow the rename, and
      -- dropping the old table would then cascade every story away. So the
      -- stories are set aside, the table is rebuilt under its own name, and
      -- both sets of rows go back — all of it inside the one transaction the
      -- migration runner already holds.
      CREATE TABLE sessions_backup AS SELECT * FROM sessions;
      CREATE TABLE stories_backup AS SELECT * FROM stories;

      -- Takes the stories and the indexes with it; both are restored below.
      DROP TABLE sessions;

      CREATE TABLE sessions (
        id                 TEXT PRIMARY KEY,
        repository_id      TEXT NOT NULL
                             REFERENCES repositories (id) ON DELETE RESTRICT,
        -- Slug: letters, numbers, hyphens and underscores only.
        name               TEXT NOT NULL
                             CHECK (name <> '' AND name NOT GLOB '*[^A-Za-z0-9_-]*'),
        status             TEXT NOT NULL
                             CHECK (status IN
                               ('pending', 'ready', 'building', 'waiting', 'failed', 'finished')),
        base_branch        TEXT NOT NULL,
        feature_branch     TEXT NOT NULL,
        pr_target_branch   TEXT NOT NULL CHECK (pr_target_branch IN ('develop', 'main')),
        scheduled_start_at TEXT,
        queued_at          TEXT,
        container_id       TEXT,
        pr_url             TEXT,
        last_error         TEXT,
        failure_stage      TEXT
                             CHECK (failure_stage IS NULL OR failure_stage IN
                               ('agent', 'prd', 'push', 'pull_request', 'container_lost')),
        -- UTC ISO time a \`waiting\` session may resume; NULL for every other
        -- status, and for every row that predates the hold.
        waiting_until      TEXT,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        UNIQUE (repository_id, name)
      );

      INSERT INTO sessions
        (id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         waiting_until, created_at, updated_at)
      SELECT
         id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         NULL, created_at, updated_at
      FROM sessions_backup;

      INSERT INTO stories SELECT * FROM stories_backup;

      DROP TABLE sessions_backup;
      DROP TABLE stories_backup;

      CREATE INDEX IF NOT EXISTS idx_sessions_repository ON sessions (repository_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);
      -- Backs the FIFO build queue (US-018); NULLs are not indexed by SQLite.
      CREATE INDEX IF NOT EXISTS idx_sessions_queued_at ON sessions (queued_at)
        WHERE queued_at IS NOT NULL;
    `,
  },
  {
    id: '0006_session_code_review',
    sql: `
      -- Whether this session's pull request should be reviewed automatically
      -- once it is opened (US-003). Stored as 0/1 because SQLite has no
      -- boolean; existing sessions default to off, so turning the feature on
      -- never surprises a session that was planned without it.
      ALTER TABLE sessions ADD COLUMN code_review INTEGER NOT NULL DEFAULT 0
        CHECK (code_review IN (0, 1));
    `,
  },
  {
    id: '0007_session_review_failure_stage',
    sql: `
      -- The code review gets a failure stage of its own (US-006): a session
      -- whose review failed has its commits pushed and its pull request open,
      -- so a retry must re-run the review alone.
      --
      -- SQLite cannot widen a CHECK in place, so \`sessions\` is rebuilt the
      -- same way \`0005\` rebuilt it: the stories are set aside first, because
      -- with foreign keys on, dropping the table would cascade them away.
      CREATE TABLE sessions_backup AS SELECT * FROM sessions;
      CREATE TABLE stories_backup AS SELECT * FROM stories;

      -- Takes the stories and the indexes with it; both are restored below.
      DROP TABLE sessions;

      CREATE TABLE sessions (
        id                 TEXT PRIMARY KEY,
        repository_id      TEXT NOT NULL
                             REFERENCES repositories (id) ON DELETE RESTRICT,
        -- Slug: letters, numbers, hyphens and underscores only.
        name               TEXT NOT NULL
                             CHECK (name <> '' AND name NOT GLOB '*[^A-Za-z0-9_-]*'),
        status             TEXT NOT NULL
                             CHECK (status IN
                               ('pending', 'ready', 'building', 'waiting', 'failed', 'finished')),
        base_branch        TEXT NOT NULL,
        feature_branch     TEXT NOT NULL,
        pr_target_branch   TEXT NOT NULL CHECK (pr_target_branch IN ('develop', 'main')),
        scheduled_start_at TEXT,
        queued_at          TEXT,
        container_id       TEXT,
        pr_url             TEXT,
        last_error         TEXT,
        failure_stage      TEXT
                             CHECK (failure_stage IS NULL OR failure_stage IN
                               ('agent', 'prd', 'push', 'pull_request', 'review',
                                'container_lost')),
        -- UTC ISO time a \`waiting\` session may resume; NULL for every other
        -- status, and for every row that predates the hold.
        waiting_until      TEXT,
        code_review        INTEGER NOT NULL DEFAULT 0 CHECK (code_review IN (0, 1)),
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        UNIQUE (repository_id, name)
      );

      INSERT INTO sessions
        (id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         waiting_until, code_review, created_at, updated_at)
      SELECT
         id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         waiting_until, code_review, created_at, updated_at
      FROM sessions_backup;

      INSERT INTO stories SELECT * FROM stories_backup;

      DROP TABLE sessions_backup;
      DROP TABLE stories_backup;

      CREATE INDEX IF NOT EXISTS idx_sessions_repository ON sessions (repository_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);
      -- Backs the FIFO build queue (US-018); NULLs are not indexed by SQLite.
      CREATE INDEX IF NOT EXISTS idx_sessions_queued_at ON sessions (queued_at)
        WHERE queued_at IS NOT NULL;
    `,
  },
  {
    id: '0008_session_pr_states',
    sql: `
      -- The two post-build states of US-001: \`pr-open\` (the pull request is
      -- open on GitHub) and \`merged\` (it was merged). \`finished\` stays the
      -- terminal state of a session that opened no pull request at all.
      --
      -- Same rebuild dance as 0005 and 0007: SQLite cannot widen a CHECK in
      -- place, and the table cannot be renamed out of the way because foreign
      -- keys on would rewrite \`stories.session_id\` to follow the rename and
      -- then cascade every story away with the old table. So the stories are
      -- set aside, \`sessions\` is rebuilt under its own name, and both sets of
      -- rows go back inside the migration runner's transaction.
      CREATE TABLE sessions_backup AS SELECT * FROM sessions;
      CREATE TABLE stories_backup AS SELECT * FROM stories;

      -- Takes the stories and the indexes with it; both are restored below.
      DROP TABLE sessions;

      CREATE TABLE sessions (
        id                 TEXT PRIMARY KEY,
        repository_id      TEXT NOT NULL
                             REFERENCES repositories (id) ON DELETE RESTRICT,
        -- Slug: letters, numbers, hyphens and underscores only.
        name               TEXT NOT NULL
                             CHECK (name <> '' AND name NOT GLOB '*[^A-Za-z0-9_-]*'),
        status             TEXT NOT NULL
                             CHECK (status IN
                               ('pending', 'ready', 'building', 'waiting', 'failed',
                                'finished', 'pr-open', 'merged')),
        base_branch        TEXT NOT NULL,
        feature_branch     TEXT NOT NULL,
        pr_target_branch   TEXT NOT NULL CHECK (pr_target_branch IN ('develop', 'main')),
        scheduled_start_at TEXT,
        queued_at          TEXT,
        container_id       TEXT,
        pr_url             TEXT,
        last_error         TEXT,
        failure_stage      TEXT
                             CHECK (failure_stage IS NULL OR failure_stage IN
                               ('agent', 'prd', 'push', 'pull_request', 'review',
                                'container_lost')),
        -- UTC ISO time a \`waiting\` session may resume; NULL for every other
        -- status, and for every row that predates the hold.
        waiting_until      TEXT,
        code_review        INTEGER NOT NULL DEFAULT 0 CHECK (code_review IN (0, 1)),
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        UNIQUE (repository_id, name)
      );

      INSERT INTO sessions
        (id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         waiting_until, code_review, created_at, updated_at)
      SELECT
         id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         waiting_until, code_review, created_at, updated_at
      FROM sessions_backup;

      INSERT INTO stories SELECT * FROM stories_backup;

      DROP TABLE sessions_backup;
      DROP TABLE stories_backup;

      -- Backfill, once: every session that ended with a pull request opened is
      -- where \`pr-open\` now describes it. Some of those are merged or closed
      -- already; the sync's first tick asks GitHub and corrects them within
      -- minutes, which is why this does not try to guess. \`updated_at\` is
      -- deliberately left alone — the session list is ordered by it, and a
      -- deploy should not reshuffle it.
      UPDATE sessions SET status = 'pr-open'
        WHERE status = 'finished' AND pr_url IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_sessions_repository ON sessions (repository_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);
      -- Backs the FIFO build queue (US-018); NULLs are not indexed by SQLite.
      CREATE INDEX IF NOT EXISTS idx_sessions_queued_at ON sessions (queued_at)
        WHERE queued_at IS NOT NULL;
    `,
  },
  {
    id: '0009_pr_reviews',
    sql: `
      -- Code reviews started by hand on an open pull request, from the Pull
      -- requests page. A session's own review (US-007) is a step of its
      -- delivery and leaves nothing behind but the review on GitHub; this is
      -- the same pass pointed at a pull request chief-web may never have built,
      -- so it needs a row of its own to be started, watched and stopped from.
      --
      -- Kept apart from \`pr_runs\` for the reason that table is kept apart
      -- from \`sessions\`: the two runs share a pull request, not a lifecycle.
      -- A feedback pass pushes and replies; a review changes nothing and posts
      -- one review. One row per pull request, reused across re-runs, so the
      -- workspace and the clone survive between them.
      CREATE TABLE IF NOT EXISTS pr_reviews (
        id              TEXT PRIMARY KEY,
        repository_id   TEXT NOT NULL
                          REFERENCES repositories (id) ON DELETE CASCADE,
        pr_number       INTEGER NOT NULL,
        pr_url          TEXT NOT NULL,
        pr_title        TEXT NOT NULL,
        head_branch     TEXT NOT NULL,
        base_branch     TEXT NOT NULL,
        status          TEXT NOT NULL
                          CHECK (status IN ('pending', 'running', 'finished', 'failed')),
        failure_stage   TEXT
                          CHECK (failure_stage IS NULL OR failure_stage IN
                            ('checkout', 'agent', 'findings', 'publish',
                             'container_lost')),
        attempt         INTEGER NOT NULL DEFAULT 0,
        container_id    TEXT,
        -- The commit the review was read at; what the findings are about.
        head_sha        TEXT,
        -- What the last successful pass posted: the review's URL and how many
        -- findings went inline versus into the body.
        review_url      TEXT,
        inline_comments INTEGER,
        folded_findings INTEGER,
        -- The sentence about the feedback run the findings were handed to.
        solver_message  TEXT,
        last_error      TEXT,
        started_at      TEXT,
        finished_at     TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        UNIQUE (repository_id, pr_number)
      );

      CREATE INDEX IF NOT EXISTS idx_pr_reviews_repository ON pr_reviews (repository_id);
      CREATE INDEX IF NOT EXISTS idx_pr_reviews_status ON pr_reviews (status);
    `,
  },
  {
    id: '0010_pr_conflict_fixes',
    sql: `
      -- Merge-conflict resolutions the fixer ran on an open pull request.
      -- One row per pull request, like \`pr_reviews\`: the row is the *live*
      -- record of the last fix, and starting a fix for a pull request that
      -- already has one replaces it rather than piling up history.
      --
      -- The two SHAs are what make the "don't retry until the pull request
      -- changes" rule survive a restart: a \`failed\` row blocks further
      -- attempts only while the pull request still sits on the same head and
      -- base commits. Both are known before a run starts — the mergeability
      -- fetch returns them — so neither is nullable.
      CREATE TABLE IF NOT EXISTS pr_conflict_fixes (
        id            TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL
                        REFERENCES repositories (id) ON DELETE CASCADE,
        pr_number     INTEGER NOT NULL,
        pr_url        TEXT NOT NULL,
        pr_title      TEXT NOT NULL,
        head_branch   TEXT NOT NULL,
        base_branch   TEXT NOT NULL,
        -- The commits the conflict was seen at; what the fix is for.
        head_sha      TEXT NOT NULL,
        base_sha      TEXT NOT NULL,
        status        TEXT NOT NULL
                        CHECK (status IN ('running', 'succeeded', 'failed')),
        -- Attempts spent on this run; after three the fix is \`failed\`.
        attempts      INTEGER NOT NULL DEFAULT 0,
        failure_stage TEXT
                        CHECK (failure_stage IS NULL OR failure_stage IN
                          ('checkout', 'merge', 'agent', 'verify', 'push',
                           'container_lost')),
        last_error    TEXT,
        container_id  TEXT,
        -- The merge commit a succeeded fix pushed to the head branch.
        merge_sha     TEXT,
        started_at    TEXT,
        finished_at   TEXT,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        UNIQUE (repository_id, pr_number)
      );

      CREATE INDEX IF NOT EXISTS idx_pr_conflict_fixes_repository
        ON pr_conflict_fixes (repository_id);
      CREATE INDEX IF NOT EXISTS idx_pr_conflict_fixes_status
        ON pr_conflict_fixes (status);
    `,
  },
  {
    id: '0010_session_review_states',
    sql: `
      -- The two in-flight states of the draft chain (US-002): \`reviewing\`
      -- (the automatic code review is running over the draft pull request) and
      -- \`fixing\` (the feedback run is pushing fixes for what it found). Both
      -- sit between \`building\` and \`pr-open\`, which is now only reached once
      -- the pull request has been marked ready for review.
      --
      -- Same rebuild dance as 0005, 0007 and 0008: SQLite cannot widen a CHECK
      -- in place, and \`sessions\` cannot be renamed out of the way because the
      -- foreign key on \`stories.session_id\` would follow the rename and then
      -- cascade every story away with the old table. No backfill this time --
      -- no existing row can legitimately be in either new state.
      --
      -- The \`0010\` prefix is shared with \`0010_pr_conflict_fixes\`, which
      -- landed on \`main\` while this branch was open. Migrations are matched
      -- and ordered by their full id, so neither had to be renumbered out from
      -- under the databases that have already recorded it; the fixer creates a
      -- table of its own and runs first, which is where an ORDER BY id puts it
      -- too.
      CREATE TABLE sessions_backup AS SELECT * FROM sessions;
      CREATE TABLE stories_backup AS SELECT * FROM stories;

      DROP TABLE sessions;

      CREATE TABLE sessions (
        id                 TEXT PRIMARY KEY,
        repository_id      TEXT NOT NULL
                             REFERENCES repositories (id) ON DELETE RESTRICT,
        -- Slug: letters, numbers, hyphens and underscores only.
        name               TEXT NOT NULL
                             CHECK (name <> '' AND name NOT GLOB '*[^A-Za-z0-9_-]*'),
        status             TEXT NOT NULL
                             CHECK (status IN
                               ('pending', 'ready', 'building', 'waiting', 'failed',
                                'finished', 'reviewing', 'fixing', 'pr-open', 'merged')),
        base_branch        TEXT NOT NULL,
        feature_branch     TEXT NOT NULL,
        pr_target_branch   TEXT NOT NULL CHECK (pr_target_branch IN ('develop', 'main')),
        scheduled_start_at TEXT,
        queued_at          TEXT,
        container_id       TEXT,
        pr_url             TEXT,
        last_error         TEXT,
        failure_stage      TEXT
                             CHECK (failure_stage IS NULL OR failure_stage IN
                               ('agent', 'prd', 'push', 'pull_request', 'review',
                                'container_lost')),
        -- UTC ISO time a \`waiting\` session may resume; NULL for every other
        -- status, and for every row that predates the hold.
        waiting_until      TEXT,
        code_review        INTEGER NOT NULL DEFAULT 0 CHECK (code_review IN (0, 1)),
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        UNIQUE (repository_id, name)
      );

      INSERT INTO sessions
        (id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         waiting_until, code_review, created_at, updated_at)
      SELECT
         id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         waiting_until, code_review, created_at, updated_at
      FROM sessions_backup;

      INSERT INTO stories SELECT * FROM stories_backup;

      DROP TABLE sessions_backup;
      DROP TABLE stories_backup;

      CREATE INDEX IF NOT EXISTS idx_sessions_repository ON sessions (repository_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);
      -- Backs the FIFO build queue (US-018); NULLs are not indexed by SQLite.
      CREATE INDEX IF NOT EXISTS idx_sessions_queued_at ON sessions (queued_at)
        WHERE queued_at IS NOT NULL;
    `,
  },
  {
    id: '0011_session_feedback_failure_stage',
    sql: `
      -- The feedback run gets a failure stage of its own (US-006). A session
      -- whose run failed has its commits pushed, its pull request open and its
      -- review posted, so — like \`review\` before it — a retry re-runs the
      -- delivery from there and never a story.
      --
      -- The same rebuild dance as 0005, 0007, 0008 and the migration right
      -- before this one: SQLite cannot widen a CHECK in place, and
      -- \`sessions\` cannot be renamed out of the way because the foreign key
      -- on \`stories.session_id\` would follow the rename and cascade every
      -- story away with the old table.
      CREATE TABLE sessions_backup AS SELECT * FROM sessions;
      CREATE TABLE stories_backup AS SELECT * FROM stories;

      DROP TABLE sessions;

      CREATE TABLE sessions (
        id                 TEXT PRIMARY KEY,
        repository_id      TEXT NOT NULL
                             REFERENCES repositories (id) ON DELETE RESTRICT,
        -- Slug: letters, numbers, hyphens and underscores only.
        name               TEXT NOT NULL
                             CHECK (name <> '' AND name NOT GLOB '*[^A-Za-z0-9_-]*'),
        status             TEXT NOT NULL
                             CHECK (status IN
                               ('pending', 'ready', 'building', 'waiting', 'failed',
                                'finished', 'reviewing', 'fixing', 'pr-open', 'merged')),
        base_branch        TEXT NOT NULL,
        feature_branch     TEXT NOT NULL,
        pr_target_branch   TEXT NOT NULL CHECK (pr_target_branch IN ('develop', 'main')),
        scheduled_start_at TEXT,
        queued_at          TEXT,
        container_id       TEXT,
        pr_url             TEXT,
        last_error         TEXT,
        failure_stage      TEXT
                             CHECK (failure_stage IS NULL OR failure_stage IN
                               ('agent', 'prd', 'push', 'pull_request', 'review',
                                'feedback', 'container_lost')),
        -- UTC ISO time a \`waiting\` session may resume; NULL for every other
        -- status, and for every row that predates the hold.
        waiting_until      TEXT,
        code_review        INTEGER NOT NULL DEFAULT 0 CHECK (code_review IN (0, 1)),
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        UNIQUE (repository_id, name)
      );

      INSERT INTO sessions
        (id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         waiting_until, code_review, created_at, updated_at)
      SELECT
         id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         waiting_until, code_review, created_at, updated_at
      FROM sessions_backup;

      INSERT INTO stories SELECT * FROM stories_backup;

      DROP TABLE sessions_backup;
      DROP TABLE stories_backup;

      CREATE INDEX IF NOT EXISTS idx_sessions_repository ON sessions (repository_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);
      -- Backs the FIFO build queue (US-018); NULLs are not indexed by SQLite.
      CREATE INDEX IF NOT EXISTS idx_sessions_queued_at ON sessions (queued_at)
        WHERE queued_at IS NOT NULL;
    `,
  },
  {
    id: '0012_build_queue',
    sql: `
      -- One queue for everything that waits for a build slot (US-001).
      --
      -- Sessions used to queue on \`sessions.queued_at\`, which no other kind
      -- of work could ever join: a pull-request review or a feedback run that
      -- found the pool full was refused outright. This table is the queue
      -- itself rather than a flag on one of its members, so the pump can take
      -- the head without asking what kind it is, and strict arrival order
      -- holds across kinds.
      --
      -- \`ref_id\` is whatever the kind needs to find its work again: a
      -- session id for 'session', and '<repositoryId>:<prNumber>' for the two
      -- pull-request kinds. It is deliberately not a foreign key — one column
      -- cannot reference three tables — so the pump drops entries whose
      -- referent is gone instead of the database doing it.
      CREATE TABLE IF NOT EXISTS build_queue (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        kind      TEXT NOT NULL
                    CHECK (kind IN ('session', 'pr-review', 'pr-feedback')),
        ref_id    TEXT NOT NULL,
        queued_at TEXT NOT NULL,
        -- One place in the queue per referent per kind: pressing "start" twice
        -- must not queue the same work twice.
        UNIQUE (kind, ref_id)
      );

      CREATE INDEX IF NOT EXISTS idx_build_queue_fifo ON build_queue (queued_at, id);

      -- Whatever was waiting for a slot when this shipped keeps its place. The
      -- ORDER BY makes the assigned ids ascend with the queue, so the id
      -- tie-break agrees with the arrival order for rows queued in the same
      -- millisecond.
      INSERT INTO build_queue (kind, ref_id, queued_at)
        SELECT 'session', id, queued_at FROM sessions
         WHERE queued_at IS NOT NULL
         ORDER BY queued_at ASC, id ASC;

      -- \`sessions.queued_at\` is dead from here on: this table is the only
      -- queue. The column stays (dropping it means rebuilding the table for
      -- nothing) but nothing reads or writes it any more.
      UPDATE sessions SET queued_at = NULL WHERE queued_at IS NOT NULL;
    `,
  },
  {
    id: '0012_recurring_tasks',
    sql: `
      -- Recurring tasks (US-001): a stored prompt plus a cron expression, from
      -- which the scheduler spawns one ordinary session per due occurrence.
      --
      -- \`next_run_at\` is a column, not a timer: the scheduler's due-query is
      -- the only thing that fires a task, so a restart or an hour of downtime
      -- resumes exactly where it left off — the same property scheduled starts
      -- already have.
      CREATE TABLE IF NOT EXISTS recurring_tasks (
        id               TEXT PRIMARY KEY,
        repository_id    TEXT NOT NULL
                           REFERENCES repositories (id) ON DELETE CASCADE,
        -- Slug, and the same alphabet as a session name: every run is named
        -- \`<name>-<YYYYMMDD-HHmm>\`, which has to stay a legal session name.
        name             TEXT NOT NULL
                           CHECK (name <> '' AND name NOT GLOB '*[^A-Za-z0-9_-]*'),
        -- What the run is asked to do; embedded verbatim in the generated PRD.
        prompt           TEXT NOT NULL CHECK (prompt <> ''),
        -- Five-field cron, evaluated in the server's timezone.
        cron_expression  TEXT NOT NULL,
        base_branch      TEXT NOT NULL,
        pr_target        TEXT NOT NULL CHECK (pr_target IN ('develop', 'main')),
        run_code_review  INTEGER NOT NULL DEFAULT 0 CHECK (run_code_review IN (0, 1)),
        paused           INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
        -- UTC ISO moment the next occurrence is due. NULL means "never fires"
        -- — where a paused task is left until it is resumed.
        next_run_at      TEXT,
        -- Denormalized mirror of the newest \`recurring_task_occurrences\` row,
        -- so the task list can show an outcome without a per-row subquery.
        last_outcome     TEXT
                           CHECK (last_outcome IS NULL OR last_outcome IN
                             ('started', 'skipped', 'fire-failed', 'pr-opened',
                              'clean', 'failed')),
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        UNIQUE (repository_id, name)
      );

      CREATE INDEX IF NOT EXISTS idx_recurring_tasks_repository
        ON recurring_tasks (repository_id);
      -- Backs the due-tasks query; NULLs are not indexed by SQLite, so a task
      -- with no next occurrence costs nothing to skip.
      CREATE INDEX IF NOT EXISTS idx_recurring_tasks_next_run_at
        ON recurring_tasks (next_run_at)
        WHERE next_run_at IS NOT NULL;

      -- One row per occurrence, including the ones that create no session: a
      -- skip because yesterday's pull request is still open is as much a part
      -- of the history as a run that opened one.
      CREATE TABLE IF NOT EXISTS recurring_task_occurrences (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        recurring_task_id TEXT NOT NULL
                            REFERENCES recurring_tasks (id) ON DELETE CASCADE,
        occurred_at       TEXT NOT NULL,
        outcome           TEXT NOT NULL
                            CHECK (outcome IN
                              ('started', 'skipped', 'fire-failed', 'pr-opened',
                               'clean', 'failed')),
        -- Why, in the operator's words: the skip reason, the failure, or the
        -- pull request link.
        detail            TEXT,
        -- The session this occurrence spawned, when it spawned one. Nulled
        -- rather than cascaded if that session is deleted by hand, so the
        -- history keeps the row.
        session_id        TEXT REFERENCES sessions (id) ON DELETE SET NULL,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_recurring_task_occurrences_task
        ON recurring_task_occurrences (recurring_task_id, occurred_at DESC, id DESC);

      -- Which task a run came from; NULL for every session a human started.
      -- Deleting a task nulls this rather than touching the session: the runs
      -- it already produced are ordinary sessions and outlive it.
      --
      -- NOTE for whoever next rebuilds \`sessions\` to widen a CHECK the way
      -- 0005/0007/0008/0010/0011 did: this column has to be carried across, and
      -- the occurrence rows set aside the way the stories are, or dropping the
      -- old table nulls every \`session_id\` in the history.
      ALTER TABLE sessions ADD COLUMN recurring_task_id TEXT
        REFERENCES recurring_tasks (id) ON DELETE SET NULL;

      CREATE INDEX IF NOT EXISTS idx_sessions_recurring_task
        ON sessions (recurring_task_id)
        WHERE recurring_task_id IS NOT NULL;
    `,
  },
  {
    id: '0013_sentry_issues',
    sql: `
      -- Which Sentry project a repository's errors come from (US-001). Both
      -- slugs are set together or not at all: a link needs an org *and* a
      -- project to address anything, and NULL is what "not linked" means.
      ALTER TABLE repositories ADD COLUMN sentry_org TEXT;
      ALTER TABLE repositories ADD COLUMN sentry_project TEXT;

      -- Every Sentry issue chief-web has ever taken an interest in.
      --
      -- Modelled on \`pr_runs\`: one durable row per upstream object, carrying
      -- the whole lifecycle rather than one row per attempt, so a restart --
      -- or a poll that sees the same issue for the hundredth time -- resumes
      -- instead of duplicating. The Sentry-side fields are a cache of what the
      -- last poll saw; the chief-web-side fields (\`status\`, \`explanation\`,
      -- \`session_id\`, \`attempts\`) are the state machine, and a refresh
      -- never touches them.
      CREATE TABLE IF NOT EXISTS sentry_issues (
        id                 TEXT PRIMARY KEY,
        repository_id      TEXT NOT NULL
                             REFERENCES repositories (id) ON DELETE CASCADE,
        -- Sentry's own issue id, as a string. Unique across the install, so it
        -- is the dedupe key for the poller across every linked project.
        sentry_issue_id    TEXT NOT NULL UNIQUE,
        -- The human-facing \`PROJECT-1AB\` id; what session names derive from.
        short_id           TEXT NOT NULL,
        title              TEXT NOT NULL,
        -- Where Sentry thinks the error came from; frequently absent.
        culprit            TEXT,
        permalink          TEXT NOT NULL,
        level              TEXT,
        event_count        INTEGER NOT NULL DEFAULT 0,
        first_seen         TEXT NOT NULL,
        last_seen          TEXT NOT NULL,
        -- pending    -> fetched, awaiting classification
        -- queued     -> classified fixable, awaiting session creation
        -- working    -> session created and linked
        -- fixed      -> the linked session's pull request was merged
        -- cannot_fix -> the classifier said no, or the session never landed
        status             TEXT NOT NULL DEFAULT 'pending'
                             CHECK (status IN
                               ('pending', 'queued', 'working', 'fixed', 'cannot_fix')),
        -- Why an issue is \`cannot_fix\`, in the operator's words. Every
        -- \`cannot_fix\` row is expected to carry one.
        explanation        TEXT,
        -- The build session working on the fix. ON DELETE SET NULL rather than
        -- CASCADE: deleting a session must not erase the record that chief-web
        -- ever looked at this issue, or the next poll would ingest it again.
        session_id         TEXT
                             REFERENCES sessions (id) ON DELETE SET NULL,
        -- Whether the "resolve it upstream" call has succeeded yet. Separate
        -- from \`status\`, because a failed resolve retries on later ticks and
        -- must never revert \`fixed\`.
        resolved_in_sentry INTEGER NOT NULL DEFAULT 0,
        -- Failed tries at the issue's current phase; at three the issue goes
        -- \`cannot_fix\`. One counter serves both classification and session
        -- creation because those phases never overlap -- the verdict that ends
        -- the first is what starts the second, and it resets the counter.
        attempts           INTEGER NOT NULL DEFAULT 0,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sentry_issues_repository
        ON sentry_issues (repository_id);
      CREATE INDEX IF NOT EXISTS idx_sentry_issues_status
        ON sentry_issues (status);
      -- The merge watcher looks issues up by the session that is fixing them.
      CREATE INDEX IF NOT EXISTS idx_sentry_issues_session
        ON sentry_issues (session_id)
        WHERE session_id IS NOT NULL;
    `,
  },
  {
    id: '0014_review_context',
    sql: `
      -- Free-form, repo-specific guidance injected into the AI review prompt
      -- (US-001). Nullable like \`sentry_org\`: NULL is "nothing to add", and
      -- every repository that predates the column reads back that way.
      ALTER TABLE repositories ADD COLUMN review_context TEXT;
    `,
  },
  {
    id: '0014_session_pr_description',
    sql: `
      -- The functional description the description agent wrote for this
      -- session's pull request (US-003). Stored so a retried delivery opens the
      -- pull request with the description the first attempt already paid an
      -- agent for, instead of running it again. NULL means "none was written":
      -- every session from before the feature, and every session whose
      -- description pass failed.
      --
      -- NOTE for whoever next rebuilds \`sessions\` to widen a CHECK the way
      -- 0005/0007/0008/0010/0011 did: this column has to be carried across.
      ALTER TABLE sessions ADD COLUMN pr_description TEXT;
    `,
  },
  {
    id: '0015_sentry_issue_plans',
    sql: `
      -- An operator now decides every fix before it is built (US-001): the
      -- triage call writes a proposed plan, the operator approves or rejects
      -- it, and only an approval can become a session. That needs a plan on
      -- the row, the two timestamps around the decision, and two new statuses
      -- the old CHECK does not allow.

      -- The proposed fix plan, and when it was written. NULL is "none yet":
      -- every row that predates the feature reads back that way, and so does
      -- every issue still awaiting classification.
      ALTER TABLE sentry_issues ADD COLUMN plan TEXT;
      ALTER TABLE sentry_issues ADD COLUMN plan_proposed_at TEXT;
      -- When the operator approved or rejected that plan; NULL while undecided.
      ALTER TABLE sentry_issues ADD COLUMN plan_decided_at TEXT;
      -- Whether Sentry is owed a resolve call. Split out of \`status\` because a
      -- rejected plan owes one too, and a rejection lands on \`cannot_fix\`,
      -- which most of the time owes nothing.
      ALTER TABLE sentry_issues ADD COLUMN resolve_upstream INTEGER NOT NULL DEFAULT 0;

      -- Everything already \`fixed\` owed Sentry a resolve call under the old
      -- \`status = 'fixed' AND resolved_in_sentry = 0\` query. Backfill the flag
      -- before the resolve pass starts reading it, or the ones whose call had
      -- not got through yet would silently never be reported.
      UPDATE sentry_issues SET resolve_upstream = 1 WHERE status = 'fixed';

      -- SQLite cannot widen a CHECK in place, so \`sentry_issues\` is rebuilt
      -- the way 0005 rebuilt \`sessions\`. Nothing references this table, so
      -- the rows go straight across; the indexes go with the old table and are
      -- recreated below.
      CREATE TABLE sentry_issues_backup AS SELECT * FROM sentry_issues;

      DROP TABLE sentry_issues;

      CREATE TABLE sentry_issues (
        id                 TEXT PRIMARY KEY,
        repository_id      TEXT NOT NULL
                             REFERENCES repositories (id) ON DELETE CASCADE,
        sentry_issue_id    TEXT NOT NULL UNIQUE,
        short_id           TEXT NOT NULL,
        title              TEXT NOT NULL,
        culprit            TEXT,
        permalink          TEXT NOT NULL,
        level              TEXT,
        event_count        INTEGER NOT NULL DEFAULT 0,
        first_seen         TEXT NOT NULL,
        last_seen          TEXT NOT NULL,
        -- pending    -> fetched, awaiting classification
        -- planned    -> classified fixable, carrying a plan, awaiting a decision
        -- approved   -> the operator said yes; a session is built when asked for
        -- working    -> session created and linked
        -- fixed      -> the linked session's pull request was merged
        -- cannot_fix -> the classifier said no, the operator rejected the plan,
        --               or the session never landed
        status             TEXT NOT NULL DEFAULT 'pending'
                             CHECK (status IN
                               ('pending', 'planned', 'approved', 'working', 'fixed',
                                'cannot_fix')),
        explanation        TEXT,
        plan               TEXT,
        plan_proposed_at   TEXT,
        plan_decided_at    TEXT,
        session_id         TEXT
                             REFERENCES sessions (id) ON DELETE SET NULL,
        resolve_upstream   INTEGER NOT NULL DEFAULT 0,
        resolved_in_sentry INTEGER NOT NULL DEFAULT 0,
        attempts           INTEGER NOT NULL DEFAULT 0,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );

      -- \`queued\` is gone: it meant "judged fixable, awaiting a session", and
      -- there is no such state any more. Those rows go back to \`pending\` with
      -- no plan so the next triage pass writes one and an operator gets to
      -- decide, rather than a session appearing for a plan nobody ever saw.
      -- Every other status, and every other column, comes across untouched.
      INSERT INTO sentry_issues
        (id, repository_id, sentry_issue_id, short_id, title, culprit, permalink, level,
         event_count, first_seen, last_seen, status, explanation, plan, plan_proposed_at,
         plan_decided_at, session_id, resolve_upstream, resolved_in_sentry, attempts,
         created_at, updated_at)
      SELECT
         id, repository_id, sentry_issue_id, short_id, title, culprit, permalink, level,
         event_count, first_seen, last_seen,
         CASE WHEN status = 'queued' THEN 'pending' ELSE status END,
         explanation, plan, plan_proposed_at,
         plan_decided_at, session_id, resolve_upstream, resolved_in_sentry, attempts,
         created_at, updated_at
      FROM sentry_issues_backup;

      DROP TABLE sentry_issues_backup;

      CREATE INDEX IF NOT EXISTS idx_sentry_issues_repository
        ON sentry_issues (repository_id);
      CREATE INDEX IF NOT EXISTS idx_sentry_issues_status
        ON sentry_issues (status);
      CREATE INDEX IF NOT EXISTS idx_sentry_issues_session
        ON sentry_issues (session_id)
        WHERE session_id IS NOT NULL;
      -- The resolve pass reads exactly this pair, every tick.
      CREATE INDEX IF NOT EXISTS idx_sentry_issues_resolve_upstream
        ON sentry_issues (resolve_upstream, resolved_in_sentry)
        WHERE resolve_upstream = 1 AND resolved_in_sentry = 0;
    `,
  },
  {
    id: '0016_voice',
    sql: `
      -- Voice calls with chief. Audio is never stored: no column here holds
      -- audio, only the transcript text, timings and usage counters. Calls
      -- (and their turns, by cascade) are deleted by the scheduler tick once
      -- they are older than \`voice_transcript_retention_days\`.
      CREATE TABLE IF NOT EXISTS voice_calls (
        id            TEXT PRIMARY KEY,
        started_at    TEXT NOT NULL,
        ended_at      TEXT,
        end_reason    TEXT,                      -- hangup | idle | error | taken_over
        stt_provider  TEXT NOT NULL,
        tts_provider  TEXT NOT NULL,             -- last used
        el_chars      INTEGER NOT NULL DEFAULT 0,
        stt_seconds   REAL    NOT NULL DEFAULT 0,
        or_cost_usd   REAL    NOT NULL DEFAULT 0,
        claude_turns  INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS voice_turns (
        id                   INTEGER PRIMARY KEY AUTOINCREMENT,
        call_id              TEXT NOT NULL REFERENCES voice_calls (id) ON DELETE CASCADE,
        turn                 INTEGER NOT NULL,
        speaker              TEXT NOT NULL,      -- user | chief | session | event
        session_id           TEXT,               -- focus at the time, NULL for chief
        text                 TEXT NOT NULL,
        interrupted          INTEGER NOT NULL DEFAULT 0,
        tools_json           TEXT,               -- [{name, status, summary}]
        t_speech_end         TEXT,
        t_transcript         TEXT,
        t_first_token        TEXT,
        t_first_chunk        TEXT,
        t_first_audio_sent   TEXT,
        t_first_audio_played TEXT,
        created_at           TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_voice_turns_call ON voice_turns (call_id, turn);

      -- The Claude Code conversation a session's voice agent resumes.
      --
      -- NOTE for whoever next rebuilds \`sessions\` to widen a CHECK: with
      -- foreign keys on, dropping it cascades into this table, so carry these
      -- rows across the rebuild (or rebuild with foreign keys off).
      CREATE TABLE IF NOT EXISTS voice_session_agents (
        session_id        TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
        claude_session_id TEXT NOT NULL,
        mode              TEXT NOT NULL,         -- plan | qa
        updated_at        TEXT NOT NULL
      );
    `,
  },
  {
    // Seconds of microphone audio the browser streamed to ElevenLabs Scribe
    // realtime (voice US-022), kept apart from the server's own STT seconds.
    id: '0017_voice_scribe_seconds',
    sql: `
      ALTER TABLE voice_calls ADD COLUMN scribe_seconds REAL NOT NULL DEFAULT 0;
    `,
  },
  {
    id: '0018_session_feedback',
    sql: `
      -- The feedback a session was started from (voice feedback US-001), read
      -- by planning, a resume in the terminal and the session page. NULL for
      -- every session from before the feature and every session not started
      -- from feedback.
      --
      -- NOTE for whoever next rebuilds \`sessions\` to widen a CHECK the way
      -- 0005/0007/0008/0010/0011 did: this column has to be carried across.
      ALTER TABLE sessions ADD COLUMN feedback TEXT;
    `,
  },
  {
    id: '0019_repository_logins',
    sql: `
      -- Saved logins per repository (voice feedback US-010), offered by the
      -- "watch with me" card. The password is stored in plain text like the
      -- GitHub token; the API never returns it.
      CREATE TABLE repository_logins (
        id            TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
        label         TEXT NOT NULL,
        url           TEXT NOT NULL,
        username      TEXT NOT NULL,
        password      TEXT NOT NULL,
        created_at    TEXT NOT NULL
      );
      CREATE INDEX idx_repository_logins_repository ON repository_logins (repository_id);
    `,
  },
  {
    id: '0020_repository_open_pull_request_default',
    sql: `
      -- Whether a new session of this repository opens a pull request by
      -- default (pull-request US-001). 1 for every existing repository, so
      -- nothing changes until an operator turns it off.
      ALTER TABLE repositories ADD COLUMN open_pull_request_default INTEGER NOT NULL DEFAULT 1;
    `,
  },
  {
    id: '0021_session_open_pull_request',
    sql: `
      -- Whether delivery opens a pull request for this session (pull-request
      -- US-002). 1 for every existing session: they were all created when
      -- delivery always opened one.
      ALTER TABLE sessions ADD COLUMN open_pull_request INTEGER NOT NULL DEFAULT 1;
    `,
  },
  {
    id: '0022_session_pushed_only',
    sql: `
      -- Whether the last delivery pushed the branch and stopped there because
      -- the pull request was turned off. A recurring-task run that committed
      -- nothing also finishes with no pull request, and this is what tells
      -- the two apart. 0 for every existing session: none ended that way.
      ALTER TABLE sessions ADD COLUMN pushed_only INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: '0023_recurring_task_outcome_pushed',
    sql: `
      -- A run can now end by pushing its branch with no pull request, which
      -- is neither \`pr-opened\` nor \`clean\`, so both outcome CHECKs gain
      -- \`pushed\`.
      --
      -- SQLite cannot widen a CHECK in place, and with foreign keys on,
      -- dropping \`recurring_tasks\` cascades its occurrences away and nulls
      -- \`sessions.recurring_task_id\`. So all three are set aside first and
      -- put back inside the migration runner's transaction.
      CREATE TABLE recurring_tasks_backup AS SELECT * FROM recurring_tasks;
      CREATE TABLE recurring_task_occurrences_backup AS SELECT * FROM recurring_task_occurrences;
      CREATE TABLE session_recurring_tasks_backup AS
        SELECT id, recurring_task_id FROM sessions WHERE recurring_task_id IS NOT NULL;

      DROP TABLE recurring_task_occurrences;
      DROP TABLE recurring_tasks;

      CREATE TABLE recurring_tasks (
        id               TEXT PRIMARY KEY,
        repository_id    TEXT NOT NULL
                           REFERENCES repositories (id) ON DELETE CASCADE,
        name             TEXT NOT NULL
                           CHECK (name <> '' AND name NOT GLOB '*[^A-Za-z0-9_-]*'),
        prompt           TEXT NOT NULL CHECK (prompt <> ''),
        cron_expression  TEXT NOT NULL,
        base_branch      TEXT NOT NULL,
        pr_target        TEXT NOT NULL CHECK (pr_target IN ('develop', 'main')),
        run_code_review  INTEGER NOT NULL DEFAULT 0 CHECK (run_code_review IN (0, 1)),
        paused           INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
        next_run_at      TEXT,
        last_outcome     TEXT
                           CHECK (last_outcome IS NULL OR last_outcome IN
                             ('started', 'skipped', 'fire-failed', 'pr-opened',
                              'pushed', 'clean', 'failed')),
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        UNIQUE (repository_id, name)
      );

      CREATE INDEX IF NOT EXISTS idx_recurring_tasks_repository
        ON recurring_tasks (repository_id);
      CREATE INDEX IF NOT EXISTS idx_recurring_tasks_next_run_at
        ON recurring_tasks (next_run_at)
        WHERE next_run_at IS NOT NULL;

      CREATE TABLE recurring_task_occurrences (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        recurring_task_id TEXT NOT NULL
                            REFERENCES recurring_tasks (id) ON DELETE CASCADE,
        occurred_at       TEXT NOT NULL,
        outcome           TEXT NOT NULL
                            CHECK (outcome IN
                              ('started', 'skipped', 'fire-failed', 'pr-opened',
                               'pushed', 'clean', 'failed')),
        detail            TEXT,
        session_id        TEXT REFERENCES sessions (id) ON DELETE SET NULL,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_recurring_task_occurrences_task
        ON recurring_task_occurrences (recurring_task_id, occurred_at DESC, id DESC);

      INSERT INTO recurring_tasks SELECT * FROM recurring_tasks_backup;
      INSERT INTO recurring_task_occurrences SELECT * FROM recurring_task_occurrences_backup;
      UPDATE sessions
         SET recurring_task_id = (SELECT recurring_task_id FROM session_recurring_tasks_backup
                                   WHERE session_recurring_tasks_backup.id = sessions.id)
       WHERE id IN (SELECT id FROM session_recurring_tasks_backup);

      DROP TABLE recurring_tasks_backup;
      DROP TABLE recurring_task_occurrences_backup;
      DROP TABLE session_recurring_tasks_backup;
    `,
  },
  {
    id: '0024_session_effort',
    sql: `
      -- The thinking effort a session launches Claude Code at (thinking effort
      -- US-002). NULL for every existing session: it follows the global
      -- default, which is what it did before it could choose.
      ALTER TABLE sessions ADD COLUMN effort TEXT;
    `,
  },
  {
    id: '0025_claude_accounts',
    sql: `
      -- The Claude Code logins chief-web can run on (multiple accounts US-001).
      -- Each row owns a credentials directory under the data volume, named by
      -- its id; the profile columns are what the last status probe reported.
      CREATE TABLE claude_accounts (
        id           TEXT PRIMARY KEY,
        nickname     TEXT,
        email        TEXT,
        organization TEXT,
        subscription TEXT,
        auth_method  TEXT,
        position     INTEGER NOT NULL,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
    `,
  },
  {
    id: '0026_claude_account_bindings',
    sql: `
      -- The Claude account a session, or every run of a recurring task, runs
      -- on (multiple accounts US-009). NULL follows the default account, which
      -- is what every existing row did before it could choose.
      ALTER TABLE sessions ADD COLUMN claude_account_id TEXT;
      ALTER TABLE recurring_tasks ADD COLUMN claude_account_id TEXT;
    `,
  },
  {
    id: '0027_claude_limit_per_account',
    sql: `
      -- The usage-limit hold is per account now (multiple accounts US-014),
      -- stored as claude_limit_until:<account id>. The old global row names
      -- no account, so it is dropped rather than guessed onto one.
      DELETE FROM settings WHERE key = 'claude_limit_until';
    `,
  },
  {
    id: '0028_session_failover_account',
    sql: `
      -- The account a session's container mounts while its own account is on
      -- a usage-limit hold (multiple accounts US-015); NULL when it runs on
      -- its own account.
      ALTER TABLE sessions ADD COLUMN failover_claude_account_id TEXT;
    `,
  },
  {
    id: '0029_session_deciding_status',
    sql: `
      -- A session can now be waiting for the operator to decide something
      -- (decisions US-001), which is a status of its own: the agent is alive
      -- and holding its slot, so it is neither \`building\` nor \`waiting\`.
      --
      -- The same rebuild dance as 0005, 0007, 0008, 0010 and 0011: SQLite
      -- cannot widen a CHECK in place, and \`sessions\` cannot be renamed out
      -- of the way because every foreign key that references it follows the
      -- rename. Since 0011 the table has grown two more children, and both
      -- notes left behind then have been honoured here:
      --
      -- * CASCADE children have to be set aside and put back, or dropping the
      --   old table takes them with it: \`stories\` and \`voice_session_agents\`.
      -- * SET NULL children keep their rows but lose the link, so their
      --   \`session_id\` is remembered by primary key and restored:
      --   \`recurring_task_occurrences\` and \`sentry_issues\`.
      --
      -- Whoever rebuilds this table next: the two lists above are the thing to
      -- re-derive from the schema, not to copy.
      CREATE TABLE sessions_backup AS SELECT * FROM sessions;
      CREATE TABLE stories_backup AS SELECT * FROM stories;
      CREATE TABLE voice_session_agents_backup AS SELECT * FROM voice_session_agents;
      CREATE TABLE occurrence_sessions_backup AS
        SELECT id, session_id FROM recurring_task_occurrences WHERE session_id IS NOT NULL;
      CREATE TABLE sentry_issue_sessions_backup AS
        SELECT id, session_id FROM sentry_issues WHERE session_id IS NOT NULL;

      DROP TABLE sessions;

      CREATE TABLE sessions (
        id                 TEXT PRIMARY KEY,
        repository_id      TEXT NOT NULL
                             REFERENCES repositories (id) ON DELETE RESTRICT,
        -- Slug: letters, numbers, hyphens and underscores only.
        name               TEXT NOT NULL
                             CHECK (name <> '' AND name NOT GLOB '*[^A-Za-z0-9_-]*'),
        status             TEXT NOT NULL
                             CHECK (status IN
                               ('pending', 'ready', 'building', 'waiting', 'deciding',
                                'failed', 'finished', 'reviewing', 'fixing', 'pr-open',
                                'merged')),
        base_branch        TEXT NOT NULL,
        feature_branch     TEXT NOT NULL,
        pr_target_branch   TEXT NOT NULL CHECK (pr_target_branch IN ('develop', 'main')),
        scheduled_start_at TEXT,
        queued_at          TEXT,
        container_id       TEXT,
        pr_url             TEXT,
        last_error         TEXT,
        failure_stage      TEXT
                             CHECK (failure_stage IS NULL OR failure_stage IN
                               ('agent', 'prd', 'push', 'pull_request', 'review',
                                'feedback', 'container_lost')),
        -- UTC ISO time a \`waiting\` session may resume; NULL for every other
        -- status, and for every row that predates the hold.
        waiting_until      TEXT,
        code_review        INTEGER NOT NULL DEFAULT 0 CHECK (code_review IN (0, 1)),
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        recurring_task_id  TEXT REFERENCES recurring_tasks (id) ON DELETE SET NULL,
        pr_description     TEXT,
        feedback           TEXT,
        open_pull_request  INTEGER NOT NULL DEFAULT 1,
        pushed_only        INTEGER NOT NULL DEFAULT 0,
        effort             TEXT,
        claude_account_id  TEXT,
        failover_claude_account_id TEXT,
        UNIQUE (repository_id, name)
      );

      INSERT INTO sessions
        (id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         waiting_until, code_review, created_at, updated_at, recurring_task_id,
         pr_description, feedback, open_pull_request, pushed_only, effort,
         claude_account_id, failover_claude_account_id)
      SELECT
         id, repository_id, name, status, base_branch, feature_branch, pr_target_branch,
         scheduled_start_at, queued_at, container_id, pr_url, last_error, failure_stage,
         waiting_until, code_review, created_at, updated_at, recurring_task_id,
         pr_description, feedback, open_pull_request, pushed_only, effort,
         claude_account_id, failover_claude_account_id
      FROM sessions_backup;

      INSERT INTO stories SELECT * FROM stories_backup;
      INSERT INTO voice_session_agents SELECT * FROM voice_session_agents_backup;

      UPDATE recurring_task_occurrences
         SET session_id = (SELECT session_id FROM occurrence_sessions_backup
                            WHERE occurrence_sessions_backup.id = recurring_task_occurrences.id)
       WHERE id IN (SELECT id FROM occurrence_sessions_backup);
      UPDATE sentry_issues
         SET session_id = (SELECT session_id FROM sentry_issue_sessions_backup
                            WHERE sentry_issue_sessions_backup.id = sentry_issues.id)
       WHERE id IN (SELECT id FROM sentry_issue_sessions_backup);

      DROP TABLE sessions_backup;
      DROP TABLE stories_backup;
      DROP TABLE voice_session_agents_backup;
      DROP TABLE occurrence_sessions_backup;
      DROP TABLE sentry_issue_sessions_backup;

      CREATE INDEX IF NOT EXISTS idx_sessions_repository ON sessions (repository_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);
      -- Backs the FIFO build queue (US-018); NULLs are not indexed by SQLite.
      CREATE INDEX IF NOT EXISTS idx_sessions_queued_at ON sessions (queued_at)
        WHERE queued_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_sessions_recurring_task
        ON sessions (recurring_task_id)
        WHERE recurring_task_id IS NOT NULL;
    `,
  },
  {
    id: '0030_decisions',
    sql: `
      -- One question a build agent asked the operator (decisions US-001).
      -- The id is the MCP request id, which names the request and answer
      -- files inside the session container, so an answer written from a
      -- later request cannot land on the wrong question.
      CREATE TABLE decisions (
        id             TEXT PRIMARY KEY,
        session_id     TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        story_id       TEXT,
        iteration      INTEGER,
        question       TEXT NOT NULL,
        -- JSON array of the choices the agent offered; NULL when it offered none.
        options        TEXT,
        context        TEXT,
        recommendation TEXT,
        status         TEXT NOT NULL,
        answer         TEXT,
        asked_at       TEXT NOT NULL,
        closed_at      TEXT
      );
      -- The one query on the hot path: what is this session waiting on?
      CREATE INDEX idx_decisions_session ON decisions(session_id, status);
    `,
  },
  {
    id: '0031_session_pending_prd',
    sql: `
      -- A PRD sent with a session through the agent API (send-to-chief
      -- US-006) whose setup has not succeeded yet. A successful setup, first
      -- or retried, writes it into the clone and clears it; NULL otherwise.
      ALTER TABLE sessions ADD COLUMN pending_prd TEXT;
    `,
  },
  {
    id: '0032_session_max_parallel_stories',
    sql: `
      -- How many of this session's stories may run at the same time (async
      -- stories US-001). 1 builds the PRD sequentially; existing rows get 3.
      ALTER TABLE sessions ADD COLUMN max_parallel_stories INTEGER NOT NULL DEFAULT 3;
    `,
  },
  {
    id: '0033_story_dependencies',
    sql: `
      -- Which story waits for which (async stories US-003): one row per edge,
      -- "story_id cannot start before depends_on is done". A story with no
      -- dependencies has no rows. Written whole by the dependency analysis.
      CREATE TABLE story_dependencies (
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        story_id   TEXT NOT NULL,
        depends_on TEXT NOT NULL,
        PRIMARY KEY (session_id, story_id, depends_on)
      );
      -- Where the stored plan came from: 'agent' (the analysis) or
      -- 'fallback' (the sequential chain), NULL while there is none; and
      -- why a fallback was used.
      ALTER TABLE sessions ADD COLUMN dependency_plan_source TEXT;
      ALTER TABLE sessions ADD COLUMN dependency_plan_reason TEXT;
    `,
  },
  {
    id: '0034_dependency_plan_story_ids',
    sql: `
      -- The story ids the stored plan was made for (async stories US-005), as
      -- a JSON array, sorted. A resumed build reuses the plan only while
      -- prd.md still has exactly these stories. NULL while there is no plan.
      ALTER TABLE sessions ADD COLUMN dependency_plan_story_ids TEXT;
    `,
  },
  {
    id: '0035_story_merge_sha',
    sql: `
      -- The merge commit a parallel story landed on the session branch with
      -- (async stories US-007). NULL for a story built in the clone.
      ALTER TABLE stories ADD COLUMN merge_sha TEXT;
    `,
  },
  {
    id: '0036_automatic_claude_account',
    sql: `
      -- The account the automatic choice last launched a session on, while
      -- it is pinned to no account. NULL for a pinned session, and before an
      -- automatic one first launches.
      ALTER TABLE sessions ADD COLUMN automatic_claude_account_id TEXT;

      -- Work that follows an unpinned default is now placed automatically.
      -- An install with a single account had its default pinned by the
      -- import of the old login, not by a choice between accounts; with one
      -- account the pin and the automatic choice behave the same, so it is
      -- lifted, and a second account added later is used automatically.
      DELETE FROM settings
       WHERE key = 'default_claude_account_id'
         AND (SELECT COUNT(*) FROM claude_accounts) = 1;
    `,
  },
  {
    id: '0037_planning_drafts',
    sql: `
      -- A headless planning draft (headless planning A1): one per session, the
      -- planner's own Claude session id so every round resumes the same
      -- conversation, and where the draft stands. Unlike \`decisions\`, which
      -- dies with the build process that asked, these outlive a restart: a
      -- draft left \`drafting\` by one is marked \`interrupted\` on boot.
      CREATE TABLE planning_drafts (
        session_id        TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        claude_session_id TEXT,
        state             TEXT NOT NULL CHECK (state IN
                            ('queued', 'drafting', 'questions', 'done', 'failed', 'interrupted', 'held')),
        round             INTEGER NOT NULL DEFAULT 0,
        -- What the next run is to be told: the first prompt, the answers to a
        -- round, or the operator's change request. Kept so a retry after an
        -- interruption or a hold sends exactly what was meant.
        pending_prompt    TEXT,
        -- What the draft was started from, so a conversation the runner can no
        -- longer resume (a different Claude account's container) can be begun
        -- again on top of the PRD already written.
        context           TEXT,
        brief_path        TEXT,
        last_error        TEXT,
        started_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );
      CREATE INDEX idx_planning_drafts_state ON planning_drafts(state);

      -- The questions a draft left open, one round at a time.
      CREATE TABLE planning_questions (
        id             TEXT PRIMARY KEY,
        session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        round          INTEGER NOT NULL,
        position       INTEGER NOT NULL,
        question       TEXT NOT NULL,
        context        TEXT,
        options        TEXT,
        recommendation TEXT,
        status         TEXT NOT NULL CHECK (status IN ('open', 'answered', 'dismissed')),
        answer         TEXT,
        asked_at       TEXT NOT NULL,
        answered_at    TEXT
      );
      CREATE INDEX idx_planning_questions_session ON planning_questions(session_id, round, position);

      -- Plane work items chief-web picked up (Plane B3). One row per work item,
      -- inserted before anything else is done with it, so a story is picked up
      -- once however many ticks see it in the pick-up state. The write-backs to
      -- Plane are flags, so a failed call is a retry on the next tick.
      --
      -- A future migration that rebuilds \`sessions\` must set this table's
      -- session links aside and restore them, as 0029 does for sentry_issues:
      -- ON DELETE SET NULL would otherwise clear every one of them.
      CREATE TABLE plane_issues (
        id                   TEXT PRIMARY KEY,
        work_item_id         TEXT NOT NULL UNIQUE,
        project_id           TEXT NOT NULL,
        ref                  TEXT NOT NULL,
        title                TEXT NOT NULL,
        url                  TEXT,
        session_id           TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        session_name         TEXT,
        picked_at            TEXT NOT NULL,
        in_progress_synced   INTEGER NOT NULL DEFAULT 0,
        review_synced        INTEGER NOT NULL DEFAULT 0,
        ended_comment_owed   TEXT,
        ended_comment_posted INTEGER NOT NULL DEFAULT 0,
        last_error           TEXT,
        attempts             INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_plane_issues_session ON plane_issues(session_id);
    `,
  },
  {
    id: '0038_test_instructions',
    sql: `
      -- How to check the change by hand, written by the description pass next
      -- to the pull request description and kept on the session the same way,
      -- so a retried delivery reuses it. Plane posts it on the story when the
      -- story moves to review; the flag makes that comment a retry like the
      -- other write-backs.
      ALTER TABLE sessions ADD COLUMN test_instructions TEXT;
      ALTER TABLE plane_issues ADD COLUMN review_comment_posted INTEGER NOT NULL DEFAULT 0;
      -- A story already in review is not told again.
      UPDATE plane_issues SET review_comment_posted = review_synced;
    `,
  },
  {
    id: '0039_test_reports',
    sql: `
      -- What the last test of a session's app found (docs/testing.md): one
      -- row per session, replaced by each test attempt that wrote a report.
      -- The report is the normalised JSON the test agent left behind; the
      -- screenshots it names stay in the session's workspace.
      CREATE TABLE test_reports (
        session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        story_id    TEXT NOT NULL,
        outcome     TEXT NOT NULL,
        report      TEXT NOT NULL,
        attempt     INTEGER NOT NULL,
        reported_at TEXT NOT NULL
      );
      -- Which report was posted on the Plane story (its reported_at), and the
      -- screenshots already uploaded for it, so a comment that failed is
      -- retried without uploading them twice.
      ALTER TABLE plane_issues ADD COLUMN test_report_posted_for TEXT;
      ALTER TABLE plane_issues ADD COLUMN test_report_assets TEXT;
    `,
  },
  {
    id: '0040_session_parent',
    sql: `
      -- The session this one builds after (docs/sessions.md#building-after-another-session):
      -- it starts only once that one is built, branches off its branch, and
      -- keeps its pull request a draft until that one is merged. Deleting the
      -- parent leaves the child an ordinary session.
      ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL;
      -- The branch the feature branch was last put on top of: the parent's
      -- branch when its build started, then the PR target once the parent was
      -- merged and the target merged in. NULL until the first build starts.
      ALTER TABLE sessions ADD COLUMN stacked_on TEXT;
      CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
    `,
  },
];

/**
 * Applies every migration that has not run yet, each in its own transaction,
 * and returns the ids that were applied (empty when already up to date).
 */
export function runMigrations(db: Database): string[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id         TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const alreadyApplied = new Set(
    db
      .prepare('SELECT id FROM schema_migrations')
      .all()
      .map((row) => text(row, 'id')),
  );

  const applied: string[] = [];
  for (const migration of MIGRATIONS) {
    if (alreadyApplied.has(migration.id)) continue;
    withTransaction(db, () => {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
        migration.id,
        nowIso(),
      );
    });
    applied.push(migration.id);
  }
  return applied;
}
