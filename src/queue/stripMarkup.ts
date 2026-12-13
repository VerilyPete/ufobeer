/**
 * Single-pass, linear-time removal of HTML markup from description text.
 *
 * @module queue/stripMarkup
 */

import { isQuoteStandIn } from './encodedQuotes';
import { HTML_ELEMENT_NAMES } from './htmlElements';

const MARKUP_START = /[a-z!/?]/i;
const WORD_CHARACTER = /\w/;
const LETTER = /[a-z]/i;
const OPENER_PUNCTUATION: ReadonlySet<string> = new Set(['/', '!', '?']);
const WHITESPACE = /\s/;
const ATTRIBUTE_NAME_START = /[a-z_:]/i;
const ATTRIBUTE_NAME_CHARACTER = /[\w:.-]/;
const UNQUOTED_VALUE_CHARACTER = /[^\s"'<>=`]/;
const BLOCK_TAGS: ReadonlySet<string> = new Set(['p', 'div', 'br']);
const ELEMENT_NAME_END = /[\s/<>]/;
const UNKNOWN_TAG_NAME = /^[a-z][a-z0-9_-]*$/i;
const ATTRIBUTE_SEPARATOR = /[\s/]/;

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

function isQuote(character: string): boolean {
  return character === '"' || character === "'" || isQuoteStandIn(character);
}

function isWhitespace(character: string): boolean {
  return WHITESPACE.test(character);
}

function skipWhile(text: string, from: number, matches: (character: string) => boolean): number {
  let index = from;
  while (index < text.length && matches(text.charAt(index))) index += 1;
  return index;
}

type Step = { readonly ok: boolean; readonly at: number };

type CheckedText = { reach: number };

function endOfAttributeValue(text: string, from: number): Step {
  const character = text.charAt(from);
  if (isQuote(character)) {
    const close = text.indexOf(character, from + 1);
    return close === -1 ? { ok: false, at: text.length } : { ok: true, at: close + 1 };
  }
  const end = skipWhile(text, from, (next) => UNQUOTED_VALUE_CHARACTER.test(next) && !isQuoteStandIn(next));
  return { ok: end > from, at: end };
}

function endOfAttribute(text: string, from: number): Step {
  if (!ATTRIBUTE_NAME_START.test(text.charAt(from))) return { ok: false, at: from };
  const afterName = skipWhile(text, from + 1, (next) => ATTRIBUTE_NAME_CHARACTER.test(next));
  const equals = skipWhile(text, afterName, isWhitespace);
  if (text.charAt(equals) !== '=') return { ok: false, at: equals };
  return endOfAttributeValue(text, skipWhile(text, equals + 1, isWhitespace));
}

function endOfWellFormedTag(text: string, from: number): Step {
  let index = from;
  while (index < text.length) {
    const next = skipWhile(text, index, isWhitespace);
    if (text.charAt(next) === '>') return { ok: true, at: next + 1 };
    if (text.startsWith('/>', next)) return { ok: true, at: next + 2 };
    if (next === index) return { ok: false, at: next };
    const attribute = endOfAttribute(text, next);
    if (!attribute.ok) return attribute;
    index = attribute.at;
  }
  return { ok: false, at: index };
}

function endAfterAmbiguousValue(text: string, valueEnd: number, fallback: number, checked: CheckedText): number {
  if (valueEnd < checked.reach) return fallback;
  const step = endOfWellFormedTag(text, valueEnd);
  checked.reach = step.at;
  return step.ok ? step.at : fallback;
}

function endOfTag(text: string, from: number, checked: CheckedText): Step {
  let afterEquals = false;
  for (let index = from; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (character === '>') return { ok: true, at: index + 1 };
    if (character === '<') return { ok: false, at: index };
    if (isQuote(character) && afterEquals) {
      const close = text.indexOf(character, index + 1);
      if (close !== -1) {
        const greater = text.slice(index + 1, close).indexOf('>');
        if (greater !== -1) return { ok: true, at: endAfterAmbiguousValue(text, close + 1, index + greater + 2, checked) };
        index = close;
        afterEquals = false;
        continue;
      }
    }
    afterEquals = character === '=' || (afterEquals && isWhitespace(character));
  }
  return { ok: false, at: text.length };
}

function elementName(text: string, from: number): string {
  return text.slice(from, skipWhile(text, from, (next) => !ELEMENT_NAME_END.test(next))).toLowerCase();
}

function isAttributeValueStart(character: string): boolean {
  return isQuote(character) || UNQUOTED_VALUE_CHARACTER.test(character);
}

function startsWithAssignment(text: string, from: number): boolean {
  const nameEnd = skipWhile(text, from, (next) => !ELEMENT_NAME_END.test(next));
  if (!UNKNOWN_TAG_NAME.test(text.slice(from, nameEnd))) return false;
  const attributeStart = skipWhile(text, nameEnd, (next) => ATTRIBUTE_SEPARATOR.test(next));
  if (attributeStart === nameEnd || !ATTRIBUTE_NAME_START.test(text.charAt(attributeStart))) return false;
  const attributeEnd = skipWhile(text, attributeStart + 1, (next) => ATTRIBUTE_NAME_CHARACTER.test(next));
  const equals = skipWhile(text, attributeEnd, isWhitespace);
  if (text.charAt(equals) !== '=') return false;
  return isAttributeValueStart(text.charAt(skipWhile(text, equals + 1, isWhitespace)));
}

function isUnclosedTag(text: string, from: number, end: number): boolean {
  if (!LETTER.test(text.charAt(from))) return true;
  if (HTML_ELEMENT_NAMES.has(elementName(text, from))) return true;
  const nextOpen = text.indexOf('<', from);
  if (nextOpen !== -1 && nextOpen < end) return true;
  return startsWithAssignment(text, from);
}

function endOfBogusMarkup(text: string, from: number): number | undefined {
  for (let index = from; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (character === '>') return index + 1;
    if (character === '<') return undefined;
  }
  return undefined;
}

function endOfMarkup(text: string, from: number, checked: CheckedText): number | undefined {
  if (text.startsWith('!--', from)) return endOfComment(text, from);
  if (OPENER_PUNCTUATION.has(text.charAt(from)) && !LETTER.test(text.charAt(from + 1))) return endOfBogusMarkup(text, from);
  if (!MARKUP_START.test(text.charAt(from))) return undefined;
  const tag = endOfTag(text, from, checked);
  return tag.ok || isUnclosedTag(text, from, tag.at) ? tag.at : undefined;
}

function consumeMarkup(text: string, afterOpen: number, kept: string[], checked: CheckedText): number {
  let from = afterOpen;
  for (let end = endOfMarkup(text, from, checked); end !== undefined; end = endOfMarkup(text, from, checked)) {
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
 * open markup (`<3`, `IBU < 20`) stays, and so does a `</`, `<!` or `<?` before
 * no name (`</3`, `Wow<!`) unless a `>` closes it before the next `<`. A `>` or
 * `<` inside a quoted attribute value does not end or restart the tag. A value
 * closes only at the quote form that opened it, so an encoded quote stand-in
 * and a literal quote never pair. A value that holds a `>` is kept only when
 * the rest of the tag is well formed; otherwise the tag ends at that `>`. That
 * check never reads text an earlier check read; a tag whose check would start
 * there ends at that `>`. A tag with no closing `>` is removed up to the next
 * `<` that is outside quotes, or to the end, when it is a closing tag or
 * declaration, when its name is an HTML element, when an attribute
 * assignment (`name=value`, spaces allowed around `=`) directly follows its
 * name, or when a quoted value carries it past a `<`; otherwise its `<` is
 * text (`Malt<Hops`, `x<y`, `Malt<Hops. IBU=45`). A `<` left behind by a
 * removed tag joins the text after it, so it is looked at again. Block tags (p, div, br) leave a space.
 */
export function stripMarkup(text: string): string {
  const kept: string[] = [];
  const checked: CheckedText = { reach: 0 };
  let position = 0;
  while (position < text.length) {
    const open = text.indexOf('<', position);
    if (open === -1) {
      kept.push(text.slice(position));
      break;
    }
    if (open > position) kept.push(text.slice(position, open));
    position = consumeMarkup(text, open + 1, kept, checked);
  }
  return kept.join('');
}
