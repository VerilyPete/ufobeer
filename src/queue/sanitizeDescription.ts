import { MAX_CLEANED_OUTPUT_LENGTH } from '../constants';
import { HTML_ELEMENT_NAMES } from './htmlElements';
import { repairMojibake } from './mojibake';

const CONTROL_CHAR_CODES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 127];
const CONTROL_CHARS = new RegExp('[' + CONTROL_CHAR_CODES.map((c) => String.fromCharCode(c)).join('') + ']', 'g');
const ENTITY = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi;
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', nbsp: '\u00a0', quot: '"', apos: "'", lt: '<', gt: '>',
  rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', ndash: '\u2013', mdash: '\u2014',
};
const BLOCK_TAG = /<\/?(?:p|div|br)\b[^>]*>/gi;
const TAG = /<[^>]*>/g;
const TAG_OPENING = /<([a-z0-9]+)(?=[\s/]|$)/gi;

const isCodePoint = (point: number): boolean =>
  point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff);

const decodeEntity = (entity: string, name: string): string => {
  if (!name.startsWith('#')) return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
  const hex = name[1]?.toLowerCase() === 'x';
  const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
  return isCodePoint(point) ? String.fromCodePoint(point) : entity;
};

const replaceClosedTags = (text: string, pattern: RegExp, replacement: string): string => {
  const end = text.lastIndexOf('>') + 1;
  return text.slice(0, end).replace(pattern, replacement) + text.slice(end);
};

const OPENING_AT_END = /<([a-z0-9]+)$/i;
const LONGEST_OPENING = 1 + Math.max(...[...HTML_ELEMENT_NAMES].map((name) => name.length));

const isElementName = (name: string | undefined): boolean => HTML_ELEMENT_NAMES.has((name ?? '').toLowerCase());

const elementOpeningBefore = (text: string, index: number): number | null => {
  const opening = OPENING_AT_END.exec(text.slice(Math.max(0, index - LONGEST_OPENING), index));
  return opening !== null && isElementName(opening[1]) ? index - opening[0].length : null;
};

const startOfOpeningRun = (text: string, index: number): number => {
  let start = index;
  for (let earlier = elementOpeningBefore(text, start); earlier !== null; earlier = elementOpeningBefore(text, start)) {
    start = earlier;
  }
  return start;
};

const withoutUnclosedElementTag = (text: string): string => {
  const lastClose = text.lastIndexOf('>');
  const opening = [...text.matchAll(TAG_OPENING)].find(
    (match) => match.index > lastClose && isElementName(match[1]),
  );
  return opening === undefined ? text : text.slice(0, startOfOpeningRun(text, opening.index)).trimEnd();
};

export function sanitizeDescription(text: string): string {
  const unescaped = repairMojibake(text.replace(ENTITY, decodeEntity))
    .replace(/\\r\\n|\\[rnt]/g, ' ')
    .replace(/\\(['"])/g, '$1');
  const cleaned = replaceClosedTags(replaceClosedTags(unescaped, BLOCK_TAG, ' '), TAG, '')
    .replace(/\s+/g, ' ')
    .replace(CONTROL_CHARS, '')
    .trim()
    .slice(0, MAX_CLEANED_OUTPUT_LENGTH);
  return withoutUnclosedElementTag(cleaned);
}
