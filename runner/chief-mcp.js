#!/usr/bin/env node
'use strict';

/**
 * The `chief` MCP server of the session voice agent (voice feedback US-006,
 * US-007) and of a build iteration (decisions US-002): a stdio server with
 * `open_browser_with_operator`, `start_build` for a planning agent, and
 * `ask_operator` for a build iteration (all below).
 *
 * Calling it writes `<dir>/<requestId>.request` (`{ id, hint, createdAt }`);
 * chief-web sees the tool call on the agent's stream, reads the request, and
 * shows the operator the "watch with me" card. Its answer comes back as
 * `<dir>/<requestId>.answer`, written atomically by chief-web (mode 600):
 * `{ id, cancelled: false, url, credentials? }` or `{ id, cancelled: true, reason? }`
 * (a reason when chief-web had no browser to give, which the tool returns as an error).
 * The tool waits for it for at most five minutes and deletes both files the
 * moment the answer has been read.
 *
 * Then it opens the URL itself (US-009), over the DevTools protocol on the same
 * page the page view and Playwright MCP use, and with a login it looks for a
 * visible password field and the text or email field before it, fills both,
 * submits, and waits for the navigation (at most ten seconds). The
 * credentials never leave this process: the tool result says only how it went.
 *
 * `start_build` (no arguments) works the same way in its own directory:
 * `<build dir>/<requestId>.request` (`{ id, createdAt }`), answered by chief-web
 * once it has marked the session ready and started the build:
 * `{ id, started: true, queued }`, `{ id, started: false, errors: [...] }` (the
 * PRD does not parse) or `{ id, started: false, reason }` (a refusal).
 *
 * `ask_operator` (decisions US-002) is the third, offered only to a build
 * iteration (`CHIEF_MCP_ASK_OPERATOR=1`): the question goes into
 * `<ask dir>/<requestId>.request` (`{ id, question, options, context,
 * recommendation, createdAt }`) and the answer comes back as
 * `{ id, answered: true, answer }` or `{ id, answered: false, reason }`. Its
 * wait is measured in hours rather than minutes — there is a person at the
 * other end of it — and when nobody answers, the tool says so and the agent
 * carries on with the most conservative reading rather than hanging.
 *
 * Newline-delimited JSON-RPC 2.0 on stdin/stdout, no dependencies; the image
 * installs no npm packages for runner scripts.
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const DIR = process.env.CHIEF_MCP_BROWSER_DIR || '/tmp/.chief-voice/browser';
const BUILD_DIR = process.env.CHIEF_MCP_BUILD_DIR || '/tmp/.chief-voice/build';
const ANSWER_TIMEOUT_MS = Number(process.env.CHIEF_MCP_ANSWER_TIMEOUT_MS) || 5 * 60_000;
/** Marking ready and starting a build takes seconds, not an operator typing. */
const BUILD_TIMEOUT_MS = Number(process.env.CHIEF_MCP_BUILD_TIMEOUT_MS) || 60_000;
const ASK_DIR = process.env.CHIEF_MCP_ASK_DIR || '/tmp/.chief-build/ask';
/**
 * How long `ask_operator` waits (decisions US-002).
 *
 * An operator is not a daemon: the question may be asked while they are
 * asleep, and the whole point of waiting at all is that the agent keeps its
 * context and its half-finished working tree until the answer arrives.
 * chief-web stops the iteration's own clock for exactly as long, and passes
 * this number in so the two cannot drift.
 */
const ASK_TIMEOUT_MS = Number(process.env.CHIEF_MCP_ASK_TIMEOUT_MS) || 4 * 60 * 60_000;
/**
 * How often a waiting `ask_operator` tells the CLI it is still alive.
 *
 * Claude Code aborts a stdio MCP call that sends "no response or progress"
 * for 30 minutes (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`). Without this, a
 * question meant to stand for hours died after half an hour: the agent got an
 * abort instead of an answer or {@link UNANSWERED}, while chief-web still
 * showed the question as open.
 */
const ASK_HEARTBEAT_MS = Number(process.env.CHIEF_MCP_ASK_HEARTBEAT_MS) || 60_000;
const POLL_MS = Number(process.env.CHIEF_MCP_POLL_MS) || 250;
const CDP_URL = process.env.CHIEF_MCP_CDP_URL || 'http://127.0.0.1:9222';
/** How long the page may take to appear, and to load. */
const PAGE_WAIT_MS = Number(process.env.CHIEF_MCP_PAGE_WAIT_MS) || 15_000;
/** How long to look for a login form after the load (a single-page app renders it later). */
const FORM_WAIT_MS = Number(process.env.CHIEF_MCP_FORM_WAIT_MS) || 5_000;
/** How long to wait for the navigation a submitted login starts. */
const LOGIN_WAIT_MS = Number(process.env.CHIEF_MCP_LOGIN_WAIT_MS) || 10_000;
const NOT_OPENED = 'The operator did not open a browser. Move on without it.';

const TOOL = {
  name: 'open_browser_with_operator',
  description:
    'Open a browser that you and the operator look at together. Before calling it, say one short sentence ' +
    'asking the operator to fill in the card, such as "Type the address in the panel and I\'ll open it"; ' +
    'never read a URL out. The operator types the URL (and optionally a login) into a card in the call ' +
    'panel. Once they have, it opens the URL in the shared browser and logs in with what they typed, and ' +
    'says how that went: tell the operator in one sentence, naming the page rather than reading the URL out. ' +
    'If it says they did not open a browser, move on.',
  inputSchema: {
    type: 'object',
    properties: {
      hint: {
        type: 'string',
        description: 'What you want to look at, in a few words, shown on the card ("the checkout page").',
      },
    },
    additionalProperties: false,
  },
};

const BUILD_TOOL = {
  name: 'start_build',
  description:
    'Mark this session ready and start its build. Call it only when the operator asks to build ' +
    '("I think we\'re done, go ahead and build it"), never on your own. When the build starts, chief takes ' +
    'the call back and tells the operator: say nothing more. When it did not start, it says why (the PRD ' +
    'does not parse, or the build was refused): tell the operator in one sentence.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

const ASK_TOOL = {
  name: 'ask_operator',
  description:
    'Ask the operator a functional question and wait for their answer: how the product should behave ' +
    'for the people who use it, when the PRD and the code leave that open and the readings lead to ' +
    'behaviour a user would notice, or when the story contradicts what the app already does. Nothing ' +
    'else: how to build it, where code or tests go, schema, dependencies, failing tests, tooling, ' +
    'verification and whether to commit or mark a story done are yours to decide and write down in ' +
    'progress.md. Never ask for permission, for a review or for help with an error, and never for ' +
    'anything the code, the PRD, progress.md or the git history answers. One question per call, and ' +
    'only when you are blocked on it: the build stops until it is answered. Say what you have ' +
    'established, offer the options you see in terms of what a user sees or does, and recommend one. ' +
    'The answer comes back as the operator wrote it. If nobody answers it says so, and you then take ' +
    'the most conservative option, write the question down under `## Open Questions` in the PRD, and ' +
    'carry on.',
  inputSchema: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description:
          'The question, in one or two sentences, in terms of what a user sees or does: answerable without ' +
          'reading the code, with no class, method, file or test names.',
      },
      options: {
        type: 'array',
        items: { type: 'string' },
        description:
          'The concrete choices you see, each in a few words and in user-facing terms; omit when it is not a ' +
          'choice between options.',
      },
      context: {
        type: 'string',
        description: 'What you established and why it matters: a short paragraph, no code dumps.',
      },
      recommendation: {
        type: 'string',
        description: 'Which option you would take if nobody answered, and why — in one sentence.',
      },
    },
    required: ['question'],
    additionalProperties: false,
  },
};

/**
 * `ask_operator` is opt-in (decisions US-002), the other way round from
 * `start_build`: a build iteration's server is started with
 * `CHIEF_MCP_ASK_OPERATOR=1`, and a voice agent's is not — there is already an
 * operator on the call it can simply ask out loud.
 *
 * It also decides the whole tool set, because the two callers have nothing in
 * common: an iteration gets the question and *only* the question. It has no
 * use for a browser it would be looking at alone, and it cannot start a build
 * it is already inside — so neither is offered however the environment is
 * set, rather than left to be switched off correctly from outside.
 */
const ASK_OFFERED = process.env.CHIEF_MCP_ASK_OPERATOR === '1';

/** A Q&A agent's server is started with `CHIEF_MCP_START_BUILD=0`: only a planning agent can build. */
const BUILD_OFFERED = !ASK_OFFERED && process.env.CHIEF_MCP_START_BUILD !== '0';
const TOOLS = ASK_OFFERED ? [ASK_TOOL] : BUILD_OFFERED ? [TOOL, BUILD_TOOL] : [TOOL];

/** In-flight tool calls by JSON-RPC id, so `notifications/cancelled` can stop one. */
const running = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function removeQuietly(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    // Already gone.
  }
}

/** `<dir>/<id>.request`, written atomically: chief-web must never read half of one. */
function writeRequest(id, fields, dir = DIR) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${id}.request`);
  const tmp = `${file}.tmp`;
  const request = { id, ...(fields ?? {}), createdAt: new Date().toISOString() };
  fs.writeFileSync(tmp, JSON.stringify(request), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

/**
 * The answer, or null once the call was cancelled or timed out. Both files are
 * deleted the moment the answer has been read: it can hold a password.
 */
function waitForAnswer(answerFile, requestFile, signal, timeoutMs = ANSWER_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (signal.aborted) return resolve(null);
      let raw = null;
      try {
        raw = fs.readFileSync(answerFile, 'utf8');
      } catch {
        // Not there yet.
      }
      if (raw !== null) {
        removeQuietly(answerFile);
        removeQuietly(requestFile);
        try {
          return resolve(JSON.parse(raw));
        } catch {
          return resolve({ cancelled: true });
        }
      }
      if (Date.now() >= deadline) return resolve(null);
      setTimeout(tick, POLL_MS);
    };
    tick();
  });
}

/**
 * chief-web could not give the session a browser (voice feedback US-012): all
 * slots taken, too little memory, Chromium failing to start. The reason is the
 * tool's error, for the agent to say.
 */
class NoBrowser extends Error {}

/** The tool result for an answer that opens nothing; a chief-web reason makes it an error. */
function notOpened(answer) {
  if (answer !== null && typeof answer.reason === 'string' && answer.reason !== '') {
    throw new NoBrowser(
      `No browser: ${answer.reason}. Tell the operator why in one sentence, then move on without the browser.`,
    );
  }
  return NOT_OPENED;
}

async function openBrowser(requestId, args) {
  const hint = typeof args.hint === 'string' ? args.hint.trim().slice(0, 200) : '';
  const id = crypto.randomUUID();
  const requestFile = writeRequest(id, { hint });
  const answerFile = path.join(DIR, `${id}.answer`);
  const controller = new AbortController();
  running.set(requestId, controller);
  try {
    const answer = await waitForAnswer(answerFile, requestFile, controller.signal);
    if (answer === null || answer.cancelled !== false || typeof answer.url !== 'string') return notOpened(answer);
    const credentials = loginOf(answer.credentials);
    try {
      return await openPage(answer.url, credentials, controller.signal);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      return `could not open ${answer.url} (${reason}); try browser_navigate, or ask the operator to open it in the page view`;
    }
  } finally {
    running.delete(requestId);
    removeQuietly(answerFile);
    removeQuietly(requestFile);
  }
}

/** `text` without its closing full stop, to sit inside a sentence. */
function sentence(text) {
  return text.replace(/[.\s]+$/, '');
}

/** A build that did not start: the tool's error, for the agent to say. */
class NotBuilt extends Error {}

async function startBuild(requestId) {
  const id = crypto.randomUUID();
  const requestFile = writeRequest(id, null, BUILD_DIR);
  const answerFile = path.join(BUILD_DIR, `${id}.answer`);
  const controller = new AbortController();
  running.set(requestId, controller);
  try {
    const answer = await waitForAnswer(answerFile, requestFile, controller.signal, BUILD_TIMEOUT_MS);
    if (answer !== null && answer.started === true) {
      return answer.queued === true
        ? 'The session is ready and its build is queued behind the others. Chief has the call back and tells the operator: say nothing more.'
        : 'The session is ready and its build started. Chief has the call back and tells the operator: say nothing more.';
    }
    if (answer !== null && Array.isArray(answer.errors) && answer.errors.length > 0) {
      const errors = answer.errors.map((error) => sentence(String(error).slice(0, 300))).join('; ');
      throw new NotBuilt(
        `The PRD does not parse yet, so nothing was built: ${errors}. Tell the operator in one sentence, then fix the PRD.`,
      );
    }
    if (answer !== null && typeof answer.reason === 'string' && answer.reason !== '') {
      throw new NotBuilt(`The build did not start: ${sentence(answer.reason)}. Tell the operator why in one sentence.`);
    }
    throw new NotBuilt('chief-web did not answer, so the build did not start. Tell the operator to say "build it".');
  } finally {
    running.delete(requestId);
    removeQuietly(answerFile);
    removeQuietly(requestFile);
  }
}

/* ------------------------------------------------------ ask_operator */

/** Nobody answered in time, or chief-web declined to ask: what the agent is told to do instead. */
const UNANSWERED =
  'Nobody answered. Do not ask again and do not wait: take the most conservative of the options you ' +
  'offered, note the question and the choice you made under `## Open Questions` in the PRD and in your ' +
  'progress.md entry, and finish the story on that basis.';

/** The strings the tool passes on, trimmed and bounded; the prompt is not a transport. */
const MAX_QUESTION_CHARS = 2000;
const MAX_OPTIONS = 8;

function askText(value, limit = MAX_QUESTION_CHARS) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

/** A question that was not answered: the tool's error, so the agent cannot read it as a decision. */
class NotAsked extends Error {}

/**
 * The question this agent is already waiting on, if any.
 *
 * chief-web parks a session on one question per agent, so a second call made
 * alongside the first (two `ask_operator` calls in one turn) would be a
 * request file nobody ever shows the operator, and the agent would wait on it
 * for the full timeout. It is refused at once instead, and the agent goes on
 * waiting for the first.
 */
let asking = false;

const ONE_AT_A_TIME =
  'You already have a question waiting for the operator, and they see one question at a time. Do not ask ' +
  'this one separately: wait for the answer to the first, and next time put everything you need decided ' +
  'into a single question.';

/**
 * Tells the CLI the call is alive while it waits for a person (see
 * {@link ASK_HEARTBEAT_MS}). The CLI sends a `progressToken` with every tool
 * call; without one there is nothing to report against.
 */
function startHeartbeat(progressToken) {
  if (typeof progressToken !== 'string' && typeof progressToken !== 'number') return () => {};
  let beats = 0;
  const timer = setInterval(() => {
    beats += 1;
    send({
      method: 'notifications/progress',
      params: { progressToken, progress: beats, message: 'Waiting for the operator to answer' },
    });
  }, ASK_HEARTBEAT_MS);
  return () => clearInterval(timer);
}

/**
 * The question, and the operator's answer (decisions US-002).
 *
 * Unlike the other two tools this one can wait for hours, because what it is
 * waiting for is a person. chief-web stops the iteration's clock while it does,
 * so the only cost of the wait is wall-clock time; and when the wait runs out
 * the agent is told to carry on rather than left hanging, because an iteration
 * that dies holding an unanswered question has thrown its story away.
 */
async function askOperator(requestId, args, progressToken) {
  const question = askText(args.question);
  if (question === '') {
    throw new NotAsked('ask_operator needs a `question`. Say what you need decided, in one or two sentences.');
  }
  if (asking) throw new NotAsked(ONE_AT_A_TIME);
  asking = true;
  const stopHeartbeat = startHeartbeat(progressToken);
  try {
    return await waitForOperator(requestId, args, question);
  } finally {
    stopHeartbeat();
    asking = false;
  }
}

async function waitForOperator(requestId, args, question) {
  const options = Array.isArray(args.options)
    ? args.options.map((option) => askText(option, 300)).filter((option) => option !== '').slice(0, MAX_OPTIONS)
    : [];
  const id = crypto.randomUUID();
  const requestFile = writeRequest(
    id,
    {
      question,
      options,
      context: askText(args.context, MAX_QUESTION_CHARS),
      recommendation: askText(args.recommendation, 600),
    },
    ASK_DIR,
  );
  const answerFile = path.join(ASK_DIR, `${id}.answer`);
  const controller = new AbortController();
  running.set(requestId, controller);
  try {
    const answer = await waitForAnswer(answerFile, requestFile, controller.signal, ASK_TIMEOUT_MS);
    if (answer !== null && answer.answered === true && askText(answer.answer, 100_000) !== '') {
      return `The operator answered:\n\n${askText(answer.answer, 100_000)}\n\nThat is the decision. Act on it, and record it in your progress.md entry for this story.`;
    }
    if (answer !== null && typeof answer.reason === 'string' && answer.reason !== '') {
      throw new NotAsked(`The question did not reach the operator: ${sentence(answer.reason)}. ${UNANSWERED}`);
    }
    throw new NotAsked(UNANSWERED);
  } finally {
    running.delete(requestId);
    removeQuietly(answerFile);
    removeQuietly(requestFile);
  }
}

function loginOf(credentials) {
  if (typeof credentials !== 'object' || credentials === null) return null;
  const { username, password } = credentials;
  return typeof username === 'string' && typeof password === 'string' && password !== '' ? { username, password } : null;
}

/** Opens `url` on the browser's page, and logs in when there is a login. */
async function openPage(url, credentials, signal) {
  const cdp = await Cdp.connect(await pageSocketUrl(signal));
  try {
    await cdp.send('Page.enable');
    const loaded = cdp.waitFor(['Page.loadEventFired'], PAGE_WAIT_MS, signal);
    const navigation = await cdp.send('Page.navigate', { url });
    if (typeof navigation.errorText === 'string' && navigation.errorText !== '') throw new Error(navigation.errorText);
    await loaded;
    if (credentials === null) return `opened ${url}`;

    const deadline = Date.now() + FORM_WAIT_MS;
    for (;;) {
      if (signal.aborted) throw new Error('cancelled');
      // Armed before the submit, so a fast navigation is not missed.
      // An iframe's pushState is not the login's navigation: only the main frame counts.
      const mainFrame = (params) => params.frameId === undefined || params.frameId === navigation.frameId;
      const navigated = cdp.waitFor(['Page.loadEventFired', 'Page.navigatedWithinDocument'], LOGIN_WAIT_MS, signal, mainFrame);
      const login = await fillLogin(cdp, credentials);
      if (login.found) {
        if (!login.submitted) {
          // No form to submit: Enter in the password field, as a person would.
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        }
        await navigated;
        return `opened ${url} and logged in`;
      }
      navigated.cancel();
      if (Date.now() >= deadline) {
        return `opened ${url}, could not find a login form; ask the operator to log in in the page view`;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    cdp.close();
  }
}

/** Runs {@link LOGIN_FORM} in the page with the login as arguments, never as source text. */
async function fillLogin(cdp, credentials) {
  const document = await cdp.send('Runtime.evaluate', { expression: 'document' });
  const objectId = document.result && document.result.objectId;
  if (typeof objectId !== 'string') return { found: false };
  const reply = await cdp.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: LOGIN_FORM,
    arguments: [{ value: credentials.username }, { value: credentials.password }],
    returnByValue: true,
    userGesture: true,
  });
  if (reply.exceptionDetails) {
    // The page threw: say so on stderr (the description holds no arguments) and treat it as no form.
    const details = reply.exceptionDetails;
    const description = (details.exception && details.exception.description) || details.text || 'exception';
    process.stderr.write(`chief-mcp: the login script failed: ${String(description).slice(0, 300)}\n`);
    return { found: false };
  }
  const value = reply.result && reply.result.value;
  return typeof value === 'object' && value !== null ? value : { found: false };
}

/**
 * Called on `document`: the first visible password field and the nearest
 * visible text or email field before it, filled through the native value
 * setter (so React and friends see the input), then the form submitted.
 */
const LOGIN_FORM = `function (username, password) {
  const visible = (el) => {
    if (el.disabled || el.readOnly) return false;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const inputs = Array.from(this.querySelectorAll('input'));
  const at = inputs.findIndex((el) => el.type === 'password' && visible(el));
  if (at < 0) return { found: false };
  const secret = inputs[at];
  const user = inputs.slice(0, at).reverse().find((el) => (el.type === 'text' || el.type === 'email') && visible(el));
  if (user === undefined) return { found: false };
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const fill = (el, value) => {
    el.focus();
    setValue.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  fill(user, username);
  fill(secret, password);
  const form = secret.form;
  if (form === null) {
    secret.focus();
    return { found: true, submitted: false };
  }
  const button = Array.from(form.querySelectorAll('button, input[type=submit], input[type=image]'))
    .find((el) => el.type === 'submit' || el.type === 'image');
  try {
    form.requestSubmit(button);
  } catch {
    form.submit();
  }
  return { found: true, submitted: true };
}`;

/** The browser's page target, as the relay picks it (`cdp-relay.js`); Chromium may still be starting. */
async function pageSocketUrl(signal) {
  const deadline = Date.now() + PAGE_WAIT_MS;
  for (;;) {
    if (signal.aborted) throw new Error('cancelled');
    try {
      const response = await fetch(`${CDP_URL}/json/list`);
      const targets = await response.json();
      const page = Array.isArray(targets) ? targets.find((target) => target.type === 'page') : undefined;
      if (page !== undefined && typeof page.webSocketDebuggerUrl === 'string') return page.webSocketDebuggerUrl;
    } catch {
      // Not listening yet.
    }
    if (Date.now() >= deadline) throw new Error('the browser is not running');
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** One DevTools connection: commands by id, and waiting for an event. */
class Cdp {
  static connect(url) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.addEventListener('open', () => resolve(new Cdp(socket)), { once: true });
      socket.addEventListener('error', () => reject(new Error('could not reach the browser')), { once: true });
    });
  }

  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.waiters = new Set();
    socket.addEventListener('message', (event) => this.message(event.data));
    socket.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('the browser closed'));
      this.pending.clear();
      for (const waiter of this.waiters) waiter.done();
    });
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Resolves on the first of `methods` whose params pass `accept`, after
   * `ms`, or on `signal`; `cancel()` stops waiting.
   */
  waitFor(methods, ms, signal, accept = () => true) {
    let waiter;
    const promise = new Promise((resolve) => {
      const timer = setTimeout(() => waiter.done(), ms);
      const onAbort = () => waiter.done();
      signal.addEventListener('abort', onAbort, { once: true });
      waiter = {
        methods,
        accept,
        done: () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          this.waiters.delete(waiter);
          resolve();
        },
      };
      this.waiters.add(waiter);
    });
    promise.cancel = () => waiter.done();
    return promise;
  }

  message(data) {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const call = this.pending.get(message.id);
      if (call === undefined) return;
      this.pending.delete(message.id);
      if (message.error) call.reject(new Error(String(message.error.message || 'browser error')));
      else call.resolve(message.result || {});
      return;
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.methods.includes(message.method) && waiter.accept(message.params || {})) waiter.done();
    }
  }

  close() {
    for (const waiter of [...this.waiters]) waiter.done();
    this.socket.close();
  }
}

async function handle(message) {
  const { id, method, params } = message;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case 'initialize':
      send({
        id,
        result: {
          protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'chief', version: '1.0.0' },
        },
      });
      return;
    case 'ping':
      if (isRequest) send({ id, result: {} });
      return;
    case 'tools/list':
      send({ id, result: { tools: TOOLS } });
      return;
    case 'tools/call': {
      if (params?.name === ASK_TOOL.name && ASK_OFFERED) {
        try {
          const text = await askOperator(id, params.arguments ?? {}, params._meta?.progressToken);
          send({ id, result: { content: [{ type: 'text', text }] } });
        } catch (cause) {
          const text =
            cause instanceof NotAsked
              ? cause.message
              : `The question did not reach the operator (${cause instanceof Error ? cause.message : String(cause)}). ${UNANSWERED}`;
          send({ id, result: { content: [{ type: 'text', text }], isError: true } });
        }
        return;
      }
      if (params?.name === BUILD_TOOL.name && BUILD_OFFERED) {
        try {
          send({ id, result: { content: [{ type: 'text', text: await startBuild(id) }] } });
        } catch (cause) {
          const text = cause instanceof NotBuilt ? cause.message : `The build did not start (${cause instanceof Error ? cause.message : String(cause)}).`;
          send({ id, result: { content: [{ type: 'text', text }], isError: true } });
        }
        return;
      }
      if (params?.name !== TOOL.name || ASK_OFFERED) {
        send({ id, error: { code: -32602, message: `Unknown tool: ${String(params?.name)}` } });
        return;
      }
      try {
        const text = await openBrowser(id, params.arguments ?? {});
        send({ id, result: { content: [{ type: 'text', text }] } });
      } catch (cause) {
        const text =
          cause instanceof NoBrowser ? cause.message : `${NOT_OPENED} (${cause instanceof Error ? cause.message : String(cause)})`;
        send({ id, result: { content: [{ type: 'text', text }], isError: true } });
      }
      return;
    }
    case 'notifications/cancelled':
      running.get(params?.requestId)?.abort();
      return;
    default:
      // Notifications get no answer; unknown requests get "method not found".
      if (isRequest) send({ id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
  }
}

const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  if (line.trim() === '') return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  handle(message).catch((cause) => {
    process.stderr.write(`chief-mcp: ${cause instanceof Error ? cause.message : String(cause)}\n`);
  });
});
input.on('close', () => {
  for (const controller of running.values()) controller.abort();
});
