/**
 * Finding JSON objects in an agent's free-form answer.
 *
 * Agents are asked to end with one JSON object, and mostly do — wrapped in a
 * markdown fence, after a sentence of preamble, or after quoting the shape
 * first. Callers scan every balanced span and keep the last one that parses
 * into what they asked for.
 */

/** Every balanced `{…}` span in `text`, outermost first, in order. */
export function* jsonObjects(text: string): Generator<string> {
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== '{') continue;
    const end = matchingBrace(text, start);
    if (end === null) continue;
    yield text.slice(start, end + 1);
    // Nested objects are never the answer on their own, so the scan resumes
    // after the span rather than inside it.
    start = end;
  }
}

/** The index of the `}` closing the `{` at `start`, ignoring braces in strings. */
function matchingBrace(text: string, start: number): number | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return null;
}
