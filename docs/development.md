[← chief-web](../README.md) · [All docs](../README.md#documentation)

# Development

Requires Node.js 22+.

```sh
npm install
npm run dev          # API on :8080 (tsx watch)
npm run dev -w web   # UI on :5173, proxying /api to :8080
```

Quality checks — these must pass before every commit:

```sh
npm run typecheck
npm run lint
npm test
```

A production build (`npm run build`) compiles the server to `server/dist` and the
frontend to `web/dist`; `npm start` then serves both from a single port.

## The runner image and its browser

`runner/Dockerfile` builds the image every session container runs
(`docker compose up -d --build runner`, which also moves the idle
`chief-web-runner-keepalive` container onto the new image). Since the feedback sessions it also carries a
headless Chromium (Alpine's `chromium`, plus `font-dejavu` and
`font-liberation` for Latin text), which the agent and the operator share
during a call. That makes the image **roughly 750 MB larger** (uncompressed):
Chromium alone installs 305 MiB, and its libraries, codecs, GTK and fonts —
173 packages the image did not have — come to about 755 MiB in all. Measured
by installing the same packages into an `apk --root` on Alpine 3.24, not by
comparing two `docker compose build`s.

It also carries a project toolchain: PHP 8.5 (`php`, with the extensions
Laravel, Livewire, Filament, PHPStan, Pint and Rector need, plus imagick,
redis and the MySQL drivers), Composer, PostgreSQL with pgvector, and
Python 3. Before it did, an agent on a PHP repository spent about five minutes
installing PHP and Postgres into `/tmp` with `apk --usermode`, or, where that
failed, stopped to ask whether it could commit work it had not been able to
test. That added about 210 MB, from 2.26 GB to 2.47 GB. PostgreSQL is
installed, not running: an agent that needs a test database starts one itself,
as `node`, under `/tmp` (`/run/postgresql` is writable for its socket).
`toolsSection()` in `server/src/build/prompts.ts` tells every build iteration
what is here, so change the two together. A session container keeps the image
it was started from for the session's whole life: a session started before a
rebuild still has the old tools.

Chromium's DevTools port (9222) only listens on the container's loopback, and
no container port is published. The server reaches it through
`runner/cdp-relay.js`, installed as `/usr/local/lib/chief-web/cdp-relay.js`
and run with `docker exec`: one Chrome DevTools Protocol message per line on
its stdin and stdout (see `server/src/browser/`). The service's tests play
both processes on the fake Docker daemon (`FakeBrowser` in
`server/src/docker/fake-daemon.ts`), so no Docker is needed to run them.

The image also installs `@playwright/mcp` globally (about 18 MB, no browser
download: `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`). A session voice agent starts
with `--mcp-config /tmp/.chief-voice/mcp.json`, which the server writes into
the container before every start: `playwright` (`playwright-mcp --cdp-endpoint
http://127.0.0.1:9222 --caps core,vision --output-dir
/workspace/repo/.chief/prds/<session>/screenshots`, so screenshots land next to
the PRD) and `chief`
(`node /usr/local/lib/chief-web/chief-mcp.js`). Playwright only connects to
the DevTools port on its first browser tool call, so an agent that never
browses never needs Chromium running.
