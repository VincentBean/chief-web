import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parsePrd } from './parse.js';
import { MAX_PRD_SUMMARY_CHARS, prdSummary } from './summary.js';

const PRD = `# PRD: Login

## TL;DR

People sign in with a form on the home page.
Five wrong tries lock the account for an hour.

## Introduction

A login form.

### US-001: Add the form
**Status:** todo
**Priority:** 1
**Description:** As a user, I want to sign in.

**Acceptance Criteria:**
- [ ] Ships
`;

describe('PRD TL;DR', () => {
  it('reads the section under the TL;DR heading, up to the next heading', () => {
    assert.equal(
      prdSummary(PRD),
      'People sign in with a form on the home page.\nFive wrong tries lock the account for an hour.',
    );
  });

  it('takes "## Summary" and "## TLDR" too, and is null without one or when it is empty', () => {
    assert.equal(prdSummary('# PRD: x\n\n## Summary\nShort.\n'), 'Short.');
    assert.equal(prdSummary('# PRD: x\n\n## TLDR:\nShort.\n'), 'Short.');
    assert.equal(prdSummary('# PRD: x\n\n## Introduction\nLong.\n'), null);
    assert.equal(prdSummary('# PRD: x\n\n## TL;DR\n\n## Introduction\nLong.\n'), null);
  });

  it('clips a summary that runs long', () => {
    const summary = prdSummary(`## TL;DR\n${'word '.repeat(1000)}`);
    assert.equal(summary?.length, MAX_PRD_SUMMARY_CHARS);
    assert.ok(summary?.endsWith('…'));
  });

  it('leaves the PRD parser’s stories and introduction alone', () => {
    const parsed = parsePrd(PRD);
    assert.equal(parsed.errors.length, 0);
    assert.equal(parsed.stories.length, 1);
    assert.equal(parsed.description, 'A login form.');
  });
});
