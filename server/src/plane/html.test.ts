import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { markdownToCommentHtml } from './html.js';

describe('test steps as Plane comment HTML', () => {
  it('renders numbered steps, code and bold', () => {
    assert.equal(
      markdownToCommentHtml('1. Open `Settings → Plane`.\n2. Press **Save changes**.\n   A toast says it saved.'),
      '<ol><li>Open <code>Settings → Plane</code>.</li><li>Press <strong>Save changes</strong>. A toast says it saved.</li></ol>',
    );
  });

  it('keeps paragraphs and bullets apart', () => {
    assert.equal(
      markdownToCommentHtml('Run the migration first.\n\n- one\n- two'),
      '<p>Run the migration first.</p><ul><li>one</li><li>two</li></ul>',
    );
  });

  it('never lets the text become markup', () => {
    const html = markdownToCommentHtml('1. <img src=x onerror=alert(1)> [link](https://evil.example) `<b>`');
    assert.equal(
      html,
      '<ol><li>&lt;img src=x onerror=alert(1)&gt; [link](https://evil.example) <code>&lt;b&gt;</code></li></ol>',
    );
  });
});
