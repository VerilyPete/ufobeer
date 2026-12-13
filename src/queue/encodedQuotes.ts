/**
 * Stand-ins that keep entity-encoded quotes apart from literal attribute
 * delimiters while markup is scanned. They are the Unicode noncharacters
 * U+FFFE and U+FFFF, which Unicode reserves for internal use; any already in
 * the text are removed first, so a stand-in always marks an encoded quote.
 *
 * @module queue/encodedQuotes
 */

export const ENCODED_DOUBLE_QUOTE = '￾';
export const ENCODED_SINGLE_QUOTE = '￿';

const STAND_INS = new RegExp(`[${ENCODED_DOUBLE_QUOTE}${ENCODED_SINGLE_QUOTE}]`, 'g');

export function isQuoteStandIn(character: string): boolean {
  return character === ENCODED_DOUBLE_QUOTE || character === ENCODED_SINGLE_QUOTE;
}

export function removeQuoteStandIns(text: string): string {
  return text.replace(STAND_INS, '');
}

export function encodeQuote(character: string): string {
  if (character === '"') return ENCODED_DOUBLE_QUOTE;
  if (character === "'") return ENCODED_SINGLE_QUOTE;
  return character;
}

export function restoreEncodedQuotes(text: string): string {
  return text.replace(STAND_INS, (standIn) => (standIn === ENCODED_DOUBLE_QUOTE ? '"' : "'"));
}
