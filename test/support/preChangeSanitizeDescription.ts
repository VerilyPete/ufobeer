import { MAX_CLEANED_OUTPUT_LENGTH } from '../../src/constants';
import { repairMojibake } from '../../src/queue/mojibake';

const CONTROL_CHAR_CODES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 127];
const CONTROL_CHAR_PATTERN = new RegExp('[' + CONTROL_CHAR_CODES.map((c) => String.fromCharCode(c)).join('') + ']');

export function preChangeSanitizeDescription(text: string): string {
  const entities: Record<string, string> = {
    amp: '&', nbsp: '\u00a0', quot: '"', apos: "'", lt: '<', gt: '>',
    rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', ndash: '\u2013', mdash: '\u2014',
  };
  const decoded = text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (!name.startsWith('#')) return entities[name.toLowerCase()] ?? entity;
    const hex = name[1]?.toLowerCase() === 'x';
    const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
      ? String.fromCodePoint(point) : entity;
  });
  return repairMojibake(decoded)
    .replace(/\\r\\n|\\[rnt]/g, ' ')
    .replace(/\\(['"])/g, '$1')
    .replace(/<\/?(?:p|div|br)\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .replace(new RegExp(CONTROL_CHAR_PATTERN, 'g'), '')
    .trim()
    .slice(0, MAX_CLEANED_OUTPUT_LENGTH);
}
