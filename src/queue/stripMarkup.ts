/**
 * Single-pass, linear-time removal of HTML markup from description text.
 *
 * @module queue/stripMarkup
 */

const MARKUP_START = /[a-z!/?]/i;
const WORD_CHARACTER = /\w/;
const WHITESPACE = /\s/;
const BLOCK_TAGS: ReadonlySet<string> = new Set(['p', 'div', 'br']);

function startsMarkup(text: string, index: number): boolean {
  return index < text.length && MARKUP_START.test(text.charAt(index));
}

function tagName(text: string, from: number): string {
  const nameStart = text.charAt(from) === '/' ? from + 1 : from;
  let nameEnd = nameStart;
  while (nameEnd < text.length && WORD_CHARACTER.test(text.charAt(nameEnd))) nameEnd += 1;
  return text.slice(nameStart, nameEnd).toLowerCase();
}

function endOfComment(text: string, from: number): number {
  const close = text.indexOf('-->', from + 1);
  return close === -1 ? text.length : close + 3;
}

function endOfTag(text: string, from: number): number {
  let afterEquals = false;
  for (let index = from; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (character === '>') return index + 1;
    if (character === '<') return index;
    if ((character === '"' || character === "'") && afterEquals) {
      const close = text.indexOf(character, index + 1);
      if (close !== -1) {
        index = close;
        afterEquals = false;
        continue;
      }
    }
    afterEquals = character === '=' || (afterEquals && WHITESPACE.test(character));
  }
  return text.length;
}

function endOfMarkup(text: string, from: number): number {
  return text.startsWith('!--', from) ? endOfComment(text, from) : endOfTag(text, from);
}

function consumeMarkup(text: string, afterOpen: number, kept: string[]): number {
  let from = afterOpen;
  while (startsMarkup(text, from)) {
    const end = endOfMarkup(text, from);
    if (BLOCK_TAGS.has(tagName(text, from))) kept.push(' ');
    if (kept.at(-1) !== '<') return end;
    kept.pop();
    from = end;
  }
  kept.push('<');
  return from;
}

/**
 * Remove tags and comments, keeping the text between them. A `<` that does not
 * open markup (`<3`, `IBU < 20`) stays. A `>` or `<` inside a quoted attribute
 * value does not end or restart the tag, and a tag with no closing `>` is
 * removed up to the next `<` that is outside quotes, or to the end. A `<` left
 * behind by a removed tag joins the text after it, so it is looked at again.
 * Block tags (p, div, br) leave a space.
 */
export function stripMarkup(text: string): string {
  const kept: string[] = [];
  let position = 0;
  while (position < text.length) {
    const open = text.indexOf('<', position);
    if (open === -1) {
      kept.push(text.slice(position));
      break;
    }
    if (open > position) kept.push(text.slice(position, open));
    position = consumeMarkup(text, open + 1, kept);
  }
  return kept.join('');
}
