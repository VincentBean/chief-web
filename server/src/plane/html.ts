/**
 * Agent-written markdown as the HTML a Plane comment takes (`comment_html`).
 *
 * Deliberately small: the test steps are a numbered list with the odd bullet,
 * `code` span and **bold** word, so that is all this renders. Everything is
 * escaped first and only these few tags are put back, so nothing the agent
 * wrote can become markup of its own: no links, no images, no attributes.
 */

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function paragraph(text: string): string {
  return `<p>${escapeHtml(text)}</p>`;
}

type Block = { kind: 'p'; lines: string[] } | { kind: 'ol' | 'ul'; items: string[] };

/** The markdown as safe comment HTML: paragraphs, lists, `code` and **bold**. */
export function markdownToCommentHtml(markdown: string): string {
  const blocks: Block[] = [];
  const last = (): Block | undefined => blocks[blocks.length - 1];

  for (const raw of markdown.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (line === '') {
      blocks.push({ kind: 'p', lines: [] });
      continue;
    }
    const ordered = /^\d+[.)]\s+(.*)$/.exec(line);
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    const item = ordered?.[1] ?? bullet?.[1];
    if (item !== undefined) {
      const kind = ordered !== null ? 'ol' : 'ul';
      const current = last();
      if (current !== undefined && current.kind === kind) current.items.push(item);
      else blocks.push({ kind, items: [item] });
      continue;
    }
    // A heading the agent was asked not to write still reads as a line of text.
    const text = line.replace(/^#{1,6}\s+/, '');
    const current = last();
    if (current?.kind === 'p') current.lines.push(text);
    else if (current !== undefined && current.items.length > 0 && /^\s/.test(raw)) {
      // An indented line continues the list item above it.
      current.items[current.items.length - 1] += ` ${text}`;
    } else blocks.push({ kind: 'p', lines: [text] });
  }

  return blocks
    .map((block) => {
      if (block.kind === 'p') return block.lines.length === 0 ? '' : `<p>${inline(block.lines.join(' '))}</p>`;
      return `<${block.kind}>${block.items.map((item) => `<li>${inline(item)}</li>`).join('')}</${block.kind}>`;
    })
    .join('');
}

/** Escapes the text, then puts back `code` and **bold**. */
function inline(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}
