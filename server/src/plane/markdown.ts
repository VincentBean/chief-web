/**
 * Plane's editor HTML to Markdown (Plane B2), a port of `ToMarkdown` in the
 * leo `plan-stories` script.
 *
 * Plane stores descriptions and comments as TipTap HTML, with its own
 * components for images (`<image-component>`), files
 * (`<attachment-component>`) and mentions (`<mention-component>`). Images and
 * files become numbered placeholders: the caller downloads them and calls
 * {@link fillAssets} with the line each one becomes.
 *
 * No HTML library: the editor's output is regular, and a small tokenizer that
 * never throws is all this needs. Unknown tags keep their text and lose their
 * markup.
 */

export interface PlaneAsset {
  readonly kind: 'image' | 'file';
  /** An http(s) URL or an asset id; null when the upload never finished. */
  readonly source: string | null;
}

export interface PlaneMarkdown {
  readonly markdown: string;
  readonly assets: readonly PlaneAsset[];
}

const HEADINGS: Record<string, string> = {
  h1: '### ',
  h2: '#### ',
  h3: '##### ',
  h4: '##### ',
  h5: '##### ',
  h6: '##### ',
};
const MARKS: Record<string, string> = { strong: '**', b: '**', em: '*', i: '*', s: '~~', del: '~~' };
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'wbr', 'col', 'area']);

type Token =
  | { readonly kind: 'start'; readonly tag: string; readonly attrs: Readonly<Record<string, string>> }
  | { readonly kind: 'end'; readonly tag: string }
  | { readonly kind: 'text'; readonly text: string };

const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/y;
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function* tokenize(html: string): Generator<Token> {
  let index = 0;
  while (index < html.length) {
    const open = html.indexOf('<', index);
    if (open === -1) {
      yield { kind: 'text', text: decodeEntities(html.slice(index)) };
      return;
    }
    if (open > index) yield { kind: 'text', text: decodeEntities(html.slice(index, open)) };
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      index = end === -1 ? html.length : end + 3;
      continue;
    }
    TAG.lastIndex = open;
    const match = TAG.exec(html);
    if (match === null) {
      // A stray `<`: it is text, as a browser would read it.
      yield { kind: 'text', text: '<' };
      index = open + 1;
      continue;
    }
    const [whole, slash = '', name = '', rawAttrs = '', selfClosing = ''] = match;
    const tag = name.toLowerCase();
    if (slash === '/') {
      yield { kind: 'end', tag };
    } else {
      const attrs: Record<string, string> = {};
      for (const attr of rawAttrs.matchAll(ATTR)) {
        const [, key = '', double, single, bare] = attr;
        attrs[key.toLowerCase()] = decodeEntities(double ?? single ?? bare ?? '');
      }
      yield { kind: 'start', tag, attrs };
      // A self-closed custom component (`<image-component … />`) has no end tag.
      if (selfClosing === '/' && !VOID_TAGS.has(tag)) yield { kind: 'end', tag };
    }
    index = open + whole.length;
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

interface ListFrame {
  readonly tag: string;
  count: number;
  readonly task: boolean;
}

class Converter {
  readonly parts: string[] = [];
  readonly assets: PlaneAsset[] = [];
  private readonly lists: ListFrame[] = [];
  private readonly links: { start: number; href: string }[] = [];
  private inPre = 0;
  private inCell = 0;
  private inQuote = 0;
  private headerRow = false;
  private rowCells = 0;

  constructor(private readonly members: ReadonlyMap<string, string>) {}

  start(tag: string, attrs: Readonly<Record<string, string>>): void {
    const heading = HEADINGS[tag];
    const mark = MARKS[tag];
    if (heading !== undefined) this.block(heading);
    else if (tag === 'p') this.block();
    else if (tag === 'blockquote') {
      this.inQuote += 1;
      this.parts.push('\n\n> ');
    } else if (tag === 'ul' || tag === 'ol') {
      this.lists.push({ tag, count: 0, task: attrs['data-type'] === 'taskList' });
    } else if (tag === 'li' && this.lists.length > 0) {
      const current = this.lists[this.lists.length - 1] as ListFrame;
      current.count += 1;
      const indent = '  '.repeat(this.lists.length - 1);
      let bullet: string;
      if ('data-checked' in attrs || current.task) bullet = attrs['data-checked'] === 'true' ? '- [x] ' : '- [ ] ';
      else bullet = current.tag === 'ol' ? `${String(current.count)}. ` : '- ';
      this.parts.push(`\n${indent}${bullet}`);
    } else if (tag === 'pre') {
      this.inPre += 1;
      this.parts.push('\n\n```\n');
    } else if (tag === 'code' && this.inPre === 0) this.parts.push('`');
    else if (mark !== undefined) this.parts.push(mark);
    else if (tag === 'a') this.links.push({ start: this.parts.length, href: attrs['href'] ?? '' });
    else if (tag === 'br') this.parts.push(this.inCell > 0 ? ' ' : '\n');
    else if (tag === 'hr' || (tag === 'div' && attrs['data-type'] === 'horizontalRule')) this.parts.push('\n\n---\n\n');
    else if (tag === 'table') this.parts.push('\n\n');
    else if (tag === 'tr') {
      this.rowCells = 0;
      this.headerRow = false;
      this.parts.push('\n|');
    } else if (tag === 'td' || tag === 'th') {
      this.inCell += 1;
      this.rowCells += 1;
      this.headerRow = this.headerRow || tag === 'th';
      this.parts.push(' ');
    } else if (tag === 'image-component' || tag === 'img') this.placeholder('image', attrs['src'] ?? null);
    else if (tag === 'attachment-component') this.placeholder('file', attrs['src'] ?? attrs['data-src'] ?? null);
    else if (tag === 'mention-component') {
      this.parts.push(`@${this.members.get(attrs['entity_identifier'] ?? '') ?? 'someone'}`);
    }
  }

  end(tag: string): void {
    const mark = MARKS[tag];
    if (tag === 'blockquote') {
      this.inQuote = Math.max(0, this.inQuote - 1);
      this.parts.push('\n\n');
    } else if ((tag === 'ul' || tag === 'ol') && this.lists.length > 0) {
      this.lists.pop();
      if (this.lists.length === 0) this.parts.push('\n\n');
    } else if (tag === 'pre') {
      this.inPre = Math.max(0, this.inPre - 1);
      this.parts.push('\n```\n\n');
    } else if (tag === 'code' && this.inPre === 0) this.parts.push('`');
    else if (mark !== undefined) this.parts.push(mark);
    else if (tag === 'a' && this.links.length > 0) {
      const { start, href } = this.links.pop() as { start: number; href: string };
      const text = this.parts.slice(start).join('').trim();
      this.parts.splice(start);
      this.parts.push(text === '' || text === href || href === '' ? href || text : `[${text}](${href})`);
    } else if (tag === 'td' || tag === 'th') {
      this.inCell = Math.max(0, this.inCell - 1);
      this.parts.push(' |');
    } else if (tag === 'tr' && this.headerRow) this.parts.push(`\n|${' --- |'.repeat(this.rowCells)}`);
    else if (tag === 'table') this.parts.push('\n\n');
  }

  text(data: string): void {
    this.parts.push(this.inPre > 0 ? data : data.replace(/\s+/g, ' '));
  }

  markdown(): string {
    const text = this.parts
      .join('')
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .join('\n');
    return text.replace(/\n{3,}/g, '\n\n').trim();
  }

  private block(text = ''): void {
    if (this.inCell > 0) {
      const last = this.parts[this.parts.length - 1];
      if (last !== undefined && !last.endsWith(' ')) this.parts.push(' ');
    } else if (this.lists.length > 0 || this.inQuote > 0) this.parts.push(text);
    else this.parts.push(`\n\n${text}`);
  }

  private placeholder(kind: PlaneAsset['kind'], source: string | null): void {
    this.assets.push({ kind, source: source === '' ? null : source });
    this.parts.push(`\n\n${assetMarker(this.assets.length - 1)}\n\n`);
  }
}

function assetMarker(index: number): string {
  return `\u0000ASSET${String(index)}\u0000`;
}

/**
 * Converts Plane HTML to Markdown. `members` maps a member id to the name a
 * mention shows.
 */
export function planeHtmlToMarkdown(html: string, members: ReadonlyMap<string, string> = new Map()): PlaneMarkdown {
  const converter = new Converter(members);
  for (const token of tokenize(html)) {
    if (token.kind === 'start') converter.start(token.tag, token.attrs);
    else if (token.kind === 'end') converter.end(token.tag);
    else converter.text(token.text);
  }
  return { markdown: converter.markdown(), assets: converter.assets };
}

/**
 * Replaces each asset placeholder with what it became: an image link, a file
 * link, or why it could not be downloaded. A placeholder without a
 * replacement is dropped.
 */
export function fillAssets(markdown: string, replacements: readonly string[]): string {
  // The markers hold a NUL, which nothing else in the text can.
  // eslint-disable-next-line no-control-regex
  const filled = markdown.replace(/\u0000ASSET(\d+)\u0000/g, (_, index: string) => replacements[Number(index)] ?? '');
  return filled.replace(/\n{3,}/g, '\n\n').trim();
}
