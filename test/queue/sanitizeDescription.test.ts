import { describe, expect, it } from 'vitest';
import { sanitizeDescription } from '../../src/queue/sanitizeDescription';
import { scalingBudgetMs } from '../support/scaling';

describe('sanitizeDescription unclosed markup', () => {
  it.each([
    ['a trailing unclosed tag', 'A hazy IPA <img src=x onerror=alert(1)', 'A hazy IPA'],
    ['an unclosed tag before more text', 'A hazy IPA <img src=x onerror=alert(1) with citrus', 'A hazy IPA'],
    ['an entity-encoded unclosed tag', 'A hazy IPA &#60;img src=x onerror=alert(1)', 'A hazy IPA'],
    ['a named-entity unclosed tag', 'A hazy IPA &lt;script', 'A hazy IPA'],
    ['an unclosed comment', 'A hazy IPA <!-- internal note', 'A hazy IPA'],
    ['an unclosed closing tag', 'A hazy IPA</p', 'A hazy IPA'],
    ['an unclosed tag after a complete one', '<b>Bold</b> lager <i class="x"', 'Bold lager'],
  ])('strips %s', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });

  it.each([
    ['a heart', 'Rated <3 by regulars', 'Rated <3 by regulars'],
    ['a comparison', 'Pours at < 20 IBU', 'Pours at < 20 IBU'],
  ])('keeps a less-than sign that opens no tag: %s', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });
});

describe('sanitizeDescription cost', () => {
  it.each([
    ['bare less-than signs', '<'],
    ['unclosed tags', '<a '],
    ['unclosed paragraph tags', '<p'],
    ['entity-encoded unclosed tags', '&#60;a '],
  ])('grows linearly with input made of %s', (_case, unit) => {
    const { grownMs, budgetMs } = scalingBudgetMs((size) => sanitizeDescription(unit.repeat(size)), 3_000);
    expect(grownMs).toBeLessThan(budgetMs);
  });
});
