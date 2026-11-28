import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fillAssets, planeHtmlToMarkdown } from './markdown.js';

const md = (html: string, members?: ReadonlyMap<string, string>): string =>
  planeHtmlToMarkdown(html, members).markdown;

describe('planeHtmlToMarkdown (Plane B2)', () => {
  it('turns paragraphs, headings and marks into Markdown', () => {
    assert.equal(
      md('<h1>Login</h1><p>Users <strong>must</strong> sign in with <em>email</em> &amp; <code>password</code>.</p>'),
      '### Login\n\nUsers **must** sign in with *email* & `password`.',
    );
  });

  it('keeps lists, task lists and nesting', () => {
    assert.equal(
      md('<ul><li><p>One</p><ul><li><p>Nested</p></li></ul></li><li><p>Two</p></li></ul><ol><li>First</li><li>Second</li></ol>'),
      '- One\n  - Nested\n- Two\n\n1. First\n2. Second',
    );
    assert.equal(
      md('<ul data-type="taskList"><li data-checked="true"><p>Done</p></li><li data-checked="false"><p>Open</p></li></ul>'),
      '- [x] Done\n- [ ] Open',
    );
  });

  it('keeps code blocks verbatim and quotes as quotes', () => {
    assert.equal(md('<pre><code>if (a &lt; b)\n  go();</code></pre>'), '```\nif (a < b)\n  go();\n```');
    assert.equal(md('<blockquote><p>Said so.</p></blockquote>'), '> Said so.');
  });

  it('writes links, tables and rules', () => {
    assert.equal(md('<p><a href="https://x.example">the spec</a> and <a href="https://y.example">https://y.example</a></p>'),
      '[the spec](https://x.example) and https://y.example');
    assert.equal(
      md('<table><tr><th>Field</th><th>Rule</th></tr><tr><td><p>email</p></td><td>required</td></tr></table>'),
      '| Field | Rule |\n| --- | --- |\n| email | required |',
    );
    assert.equal(md('<p>a</p><hr><p>b</p>'), 'a\n\n---\n\nb');
  });

  it('names mentions and numbers images and files as placeholders', () => {
    const members = new Map([['u-1', 'Ada']]);
    const converted = planeHtmlToMarkdown(
      '<p>Ask <mention-component entity_identifier="u-1" entity_name="user_mention"></mention-component> and <mention-component entity_identifier="u-9"/></p>' +
        '<image-component src="a-1" width="300"></image-component><img src="https://cdn.example/x.png">' +
        '<attachment-component data-src="a-2"/><image-component src=""/>',
      members,
    );

    assert.match(converted.markdown, /^Ask @Ada and @someone/);
    assert.deepEqual(converted.assets, [
      { kind: 'image', source: 'a-1' },
      { kind: 'image', source: 'https://cdn.example/x.png' },
      { kind: 'file', source: 'a-2' },
      { kind: 'image', source: null },
    ]);
    assert.equal(
      fillAssets(converted.markdown, ['![image 1](images/a.png)', '![image 2](images/b.png)', '[file](f.pdf)']),
      'Ask @Ada and @someone\n\n![image 1](images/a.png)\n\n![image 2](images/b.png)\n\n[file](f.pdf)',
    );
  });

  it('never throws on broken markup', () => {
    assert.equal(md('<p>a < b and <unknown attr>c</p><!-- note --></div></p>'), 'a < b and c');
    assert.equal(md(''), '');
  });
});
