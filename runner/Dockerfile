# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# chief-web runner image (US-006).
#
# One container per session: it holds the repository clone and is where every
# agent, git and shell process runs. The server starts it with the idle command
# below and `docker exec`s work into it, so the image only has to provide the
# tools and a correctly configured environment.
# ---------------------------------------------------------------------------
FROM node:22-alpine

# Every build installs the newest agent CLI. Pass
# `--build-arg CLAUDE_CODE_VERSION=<x.y.z>` to pin a release instead.
ARG CLAUDE_CODE_VERSION=latest

# git/openssh-client: clone, commit, push over SSH.
# bash/ripgrep/jq/curl/less: the shell and search tools the agent expects.
# libgcc/libstdc++: musl runtime deps of the CLI's native pieces.
# tini: PID 1 that reaps the processes the server execs into the container.
# chromium: the headless browser a feedback session shares between the agent
#   and the operator (voice feedback US-005); ~750 MB, see docs/development.md.
# font-dejavu/font-liberation: Latin text for it; Liberation is metric-compatible
#   with Arial, Helvetica and Times, the fonts pages name most.
# docker-cli/docker-cli-compose: the client only. A test story talks to a
#   Docker-in-Docker sidecar of its own through DOCKER_HOST (docs/testing.md);
#   no session container ever gets a daemon or the host's socket.
RUN apk add --no-cache \
        bash \
        ca-certificates \
        chromium \
        curl \
        docker-cli \
        docker-cli-compose \
        font-dejavu \
        font-liberation \
        git \
        jq \
        less \
        libgcc \
        libstdc++ \
        openssh-client \
        ripgrep \
        tini

# The project toolchain: PHP with Composer, PostgreSQL with pgvector, Python.
# Without it, a story on a PHP repository spent ~5 minutes installing PHP and
# Postgres into /tmp with `apk --usermode`, and where that failed it stopped to
# ask the operator whether to commit work it could not test. The build prompt
# tells the agent what is here (`toolsSection()` in server/src/build/prompts.ts):
# change the two together.
#   php: the CLI and the extensions Laravel, Livewire, Filament, PHPStan, Pint
#     and Rector need, plus imagick, redis and the MySQL drivers. `php` is a
#     symlink to the versioned binary, and the CLI gets a 2G memory limit:
#     PHPStan and a large PHPUnit suite die at the default 128M.
#   composer: the official phar, below, so it never pulls in another PHP.
#   postgresql + pgvector: a test database the agent starts itself, as uid
#     1000, under /tmp. Nothing starts it for the agent. The major version is
#     whichever one this Alpine's pgvector is built for.
#   python3: for the scripts some repositories' checks shell out to.
# PHP_VERSION is Alpine's package suffix: 85 is PHP 8.5.
ARG PHP_VERSION=85
RUN set -eu; \
    pkgs="php${PHP_VERSION}"; \
    for ext in bcmath ctype curl dom exif fileinfo gd gmp iconv intl mbstring mysqli openssl pcntl \
               pdo pdo_mysql pdo_pgsql pdo_sqlite pgsql phar posix session simplexml sockets sodium \
               tokenizer xml xmlreader xmlwriter zip pecl-imagick pecl-redis; do \
        pkgs="$pkgs php${PHP_VERSION}-$ext"; \
    done; \
    apk add --no-cache $pkgs postgresql-pgvector python3; \
    pg="$(apk info -R postgresql-pgvector | grep -oE '^postgresql[0-9]+$' | head -n 1)"; \
    apk add --no-cache "$pg-client" "$pg-contrib"; \
    [ -e /usr/bin/php ] || ln -s "php${PHP_VERSION}" /usr/bin/php; \
    printf 'memory_limit = 2G\n' > "/etc/php${PHP_VERSION}/conf.d/99-chief-web.ini"; \
    php -v; \
    initdb --version; \
    python3 --version
COPY --from=composer/composer:2-bin /composer /usr/bin/composer
RUN composer --version

# Cache key for the install below: the registry's metadata for the current
# release. Docker re-fetches it on every build and only reruns the install when
# it changed, so a plain `docker compose build` picks up a new release without
# `--no-cache` and reuses the layer when there is none.
ADD https://registry.npmjs.org/@anthropic-ai/claude-code/latest /tmp/claude-code-latest.json

RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && claude --version

# The session voice agent's browser tools (voice feedback US-006): the
# `playwright-mcp` binary, which the agent's MCP config points at the Chromium
# above over CDP (`--cdp-endpoint`), so Playwright never downloads a browser.
ARG PLAYWRIGHT_MCP_VERSION=latest
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install -g "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
 && npm cache clean --force \
 && command -v playwright-mcp

# SSH: GitHub's host keys are pinned, everything else is accept-new so a clone
# from any other remote still runs non-interactively.
COPY ssh/known_hosts /etc/ssh/ssh_known_hosts
COPY ssh/ssh_config /etc/ssh/chief-web_ssh_config
RUN cat /etc/ssh/chief-web_ssh_config /etc/ssh/ssh_config > /etc/ssh/ssh_config.new \
 && mv /etc/ssh/ssh_config.new /etc/ssh/ssh_config \
 && rm /etc/ssh/chief-web_ssh_config \
 && chmod 644 /etc/ssh/ssh_config /etc/ssh/ssh_known_hosts

COPY entrypoint.sh /usr/local/bin/chief-web-entrypoint
RUN chmod 755 /usr/local/bin/chief-web-entrypoint

# The server's only way to Chromium's DevTools port, which stays on the
# container's loopback: CDP over the stdio of a `docker exec` (US-005).
COPY cdp-relay.js /usr/local/lib/chief-web/cdp-relay.js
# The session voice agent's `chief` MCP server (voice feedback US-007): the
# "watch with me" card's end inside the container.
COPY chief-mcp.js /usr/local/lib/chief-web/chief-mcp.js
RUN chmod 644 /usr/local/lib/chief-web/cdp-relay.js /usr/local/lib/chief-web/chief-mcp.js

# `node` (uid 1000) already exists in the base image; the container never runs
# as root. Both directories are created here so that the volumes mounted over
# them inherit this ownership instead of ending up root-owned.
#   /home/node/.claude  → the shared `claude-auth` volume (FR-5)
#   /workspace          → the per-session workspace from the data volume
# /run/postgresql is Postgres's default socket directory, so a server the agent
# starts as `node` can use it without a `-k` of its own.
RUN mkdir -p /home/node/.claude /home/node/.ssh /workspace /run/postgresql \
 && chown -R node:node /home/node /workspace /run/postgresql \
 && chmod 700 /home/node/.ssh

ENV HOME=/home/node \
    # Keeps *all* Claude Code state (credentials, config) inside the mounted
    # volume instead of the container-local ~/.claude.json.
    CLAUDE_CONFIG_DIR=/home/node/.claude \
    # The CLI's bundled ripgrep is glibc-only; use the Alpine package instead.
    USE_BUILTIN_RIPGREP=0 \
    CHIEF_GIT_AUTHOR_NAME=chief-web \
    CHIEF_GIT_AUTHOR_EMAIL=chief-web@localhost \
    CHIEF_SSH_KEY_PATH=/keys/id_ed25519 \
    # Nobody is there to answer a Composer prompt.
    COMPOSER_NO_INTERACTION=1

USER node
WORKDIR /workspace
VOLUME ["/home/node/.claude"]

# Idle by design: the server execs into a running container, so PID 1 only has
# to stay alive and reap children.
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/chief-web-entrypoint"]
CMD ["tail", "-f", "/dev/null"]
