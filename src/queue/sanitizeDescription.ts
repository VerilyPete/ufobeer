/**
 * Deterministic sanitization of raw beer description text.
 *
 * @module queue/sanitizeDescription
 */

import { MAX_CLEANED_OUTPUT_LENGTH } from '../constants';
import { repairMojibake } from './mojibake';
import { stripMarkup } from './stripMarkup';
import { encodeQuote, isQuoteStandIn, removeQuoteStandIns, restoreEncodedQuotes } from './encodedQuotes';

/** C0 control characters and DEL, excluding \t \n \r which are legitimate
 * in free-form beer descriptions, and \v \f which the whitespace collapse
 * turns into a space. */
// Built from numeric char codes (rather than a regex literal with hex
// escapes) to keep this file's raw bytes unambiguous: C0 controls
// (0x00-0x1F) minus tab/newline/carriage-return (legitimate in
// free-form descriptions) and vertical tab/form feed (read as spaces),
// plus DEL (0x7F).
const CONTROL_CHAR_CODES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 127];
const ESCAPED_QUOTE = new RegExp(`\\\\(['"${encodeQuote('"')}${encodeQuote("'")}])`, 'g');
const CONTROL_CHAR_PATTERN = new RegExp('[' + CONTROL_CHAR_CODES.map((c) => String.fromCharCode(c)).join('') + ']');

/**
 * Sanitize raw description text: strip HTML tags and control characters,
 * and bound length. The cleaned description is served directly to clients
 * (`handlers/beers.ts`'s
 * `enrichment?.brew_description_cleaned ?? beer.brew_description`).
 */
export function sanitizeDescription(text: string): string {
  // Decode source formatting before stripping tags so encoded markup cannot
  // bypass sanitization. Unknown entities/escapes remain literal.
  const entities: Record<string, string> = {
    amp: '&', nbsp: '\u00a0', quot: '"', apos: "'", lt: '<', gt: '>',
    rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—',
  };
  const decoded = removeQuoteStandIns(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (!name.startsWith('#')) {
      const named = entities[name.toLowerCase()];
      return named === undefined ? entity : encodeQuote(named);
    }
    const hex = name[1]?.toLowerCase() === 'x';
    const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (!(point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff))) return entity;
    const character = String.fromCodePoint(point);
    return isQuoteStandIn(character) ? '' : encodeQuote(character);
  });
  // Repair mojibake after entities are decoded, since entities can hide it
  // ("M&#195;&#164;rzen"), and before the whitespace collapse, which would
  // turn a mangled non-breaking space ("Â" + U+00A0) into "Â ". Repair only
  // ever yields non-ASCII, so it cannot reintroduce markup.
  return restoreEncodedQuotes(
    stripMarkup(
      repairMojibake(decoded)
        .replace(/\\r\\n|\\[rnt]/g, ' ')
        .replace(ESCAPED_QUOTE, '$1')
        .replace(new RegExp(CONTROL_CHAR_PATTERN, 'g'), ''),
    ),
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CLEANED_OUTPUT_LENGTH);
}
