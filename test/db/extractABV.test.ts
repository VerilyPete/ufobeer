/**
 * Tests for extractABV against description shapes seen on the Sugar Land
 * taplist. Every miss here sends a beer to paid Perplexity enrichment even
 * though the brewer already printed the ABV.
 *
 * @module test/db/extractABV.test
 */

import { describe, it, expect } from 'vitest';
import { extractABV } from '../../src/db/helpers';
import { scalingBudgetMs } from '../support/scaling';

describe('extractABV', () => {
  it.each([
    ['IPA 6.5% ABV', 6.5],
    ['ABV: 5.2%', 5.2],
    ['ABV 5.2', 5.2],
    ['7% alcohol by volume', 7],
    ['<p>Crisp lager.<br>4.8%</p>', 4.8],
  ])('reads %j as %d', (description, expected) => {
    expect(extractABV(description)).toBe(expected);
  });

  it('reads an ABV that follows an ingredient percentage', () => {
    expect(extractABV('Our Original Ranch Water hard seltzer made with 100% organic agave and natural lime juice. 4.0% ABV')).toBe(4);
  });

  it('reads an ABV that follows an in-range ingredient percentage', () => {
    expect(extractABV('Oatmeal stout brewed with 10% flaked oats. 6.2% ABV')).toBe(6.2);
  });

  it.each([
    ['This beer is a powerhouse at 11.3 percent alcohol.', 11.3],
    ['The Imperial Brown Winter Ale sits at 7 percent ABV with 22 IBUs', 7],
    ['the heat coming from the 9.5 percent ABV', 9.5],
  ])('reads a spelled-out percentage in %j', (description, expected) => {
    expect(extractABV(description)).toBe(expected);
  });

  it.each([
    ['At 21% abv and 120 IBU\'s, you can see why', 21],
    ['Triple oaked. 20.09% ABV $$$', 20.09],
  ])('reads a stated strong-beer ABV above 20 in %j', (description, expected) => {
    expect(extractABV(description)).toBe(expected);
  });

  it.each([
    ['Made with 100% agave. Alcohol: 4.0%', 4],
    ['Made with 100% agave. 4.0%&nbsp;ABV', 4],
    ['Made with 100% agave. ABV - 4.0%', 4],
  ])('reads common label formatting in %j', (description, expected) => {
    expect(extractABV(description)).toBe(expected);
  });

  it.each([
    ['to help create a balanced beer.11.8% abv.', 11.8],
    ['overall hop intensity.6.8%ABV', 6.8],
    ['unfiltered and hazy6.4% ABV', 6.4],
  ])('reads an ABV run into the preceding text in %j', (description, expected) => {
    expect(extractABV(description)).toBe(expected);
  });

  it('reads the labelled ABV rather than a percentage range', () => {
    expect(extractABV('this beer lacks the 13-15% saison normally blended in. 5.5% ABV')).toBe(5.5);
  });

  it.each([
    'IBU: 20 ABV: 5.2%',
    'IBU: 20 ABV: 5.2',
    'IBU: 20 ABV - 5.2',
  ])('reads the ABV rather than an IBU printed just before the label in %j', (description) => {
    expect(extractABV(description)).toBe(5.2);
  });

  it.each([
    'ABV: 5.2%. Brewed with 10% alcohol-free beer.',
    'ABV: 5.2%. Brewed with 10% alcohol–free beer.',
    'ABV: 5.2%. Brewed with 10% alcohol  free beer.',
  ])('does not treat an alcohol-free ingredient as the ABV label in %j', (description) => {
    expect(extractABV(description)).toBe(5.2);
  });

  it.each([
    'Contains .5 percent alcohol.',
    'Contains 5,2 percent alcohol.',
    'Non-alcoholic beer (.5 percent alcohol).',
    'ABV: 5,2%',
    'ABV: 0,5%',
  ])('does not read a fragment of a decimal in %j as a whole ABV', (description) => {
    expect(extractABV(description)).toBeNull();
  });

  it('ignores an ingredient percentage that is not labelled as alcohol', () => {
    expect(extractABV('This blend uses Merlot (55%), Grenache Noir (35%), and Syrah (10%) grapes')).toBeNull();
  });

  it('ignores an unlabelled percentage above 20', () => {
    expect(extractABV('Made with 100% fresh-pressed apples')).toBeNull();
  });

  it('ignores an implausible labelled ABV', () => {
    expect(extractABV('Proof that 75% ABV is too much')).toBeNull();
  });

  it('returns null when the description only describes strength in words', () => {
    expect(extractABV('Dark lager with a malty aroma; high alcohol content.')).toBeNull();
  });
});

describe('extractABV percentages qualified by a comparison', () => {
  it.each([
    ['a less-than sign', 'Session IPA (<5% ABV) with Citra hops. 4.2% ABV.', 4.2],
    ['a spaced less-than sign', 'Session IPA (< 5% ABV) with Citra hops. 4.2% ABV.', 4.2],
    ['a less-than-or-equal sign', 'Session IPA (<=5% ABV) with Citra hops. 4.2% ABV.', 4.2],
    ['a greater-than sign', 'Unlike most stouts (>10% ABV), this one is 6% ABV.', 6],
    ['a greater-than-or-equal sign', 'Unlike most stouts (>= 10% ABV), this one is 6% ABV.', 6],
    ['a less-than-or-equal symbol', 'Session IPA (\u2264 5% ABV). ABV: 4.4%', 4.4],
    ['a greater-than-or-equal symbol', 'Imperial (\u22658% ABV) strength at 9.1% ABV', 9.1],
    ['under', 'Brewed to stay under 5% ABV, it pours at 4.2% ABV.', 4.2],
    ['below', 'Kept below 5% ABV; ABV: 4.6%', 4.6],
    ['less than', 'Less than 5% ABV is our aim. 4.8% ABV.', 4.8],
    ['over', 'Most barleywines run over 10% ABV; ours is 9.5% ABV.', 9.5],
    ['above', 'Never above 6% ABV. 5.1% ABV', 5.1],
    ['more than', 'More than 8% ABV is typical. This one: 7.2% ABV', 7.2],
    ['up to', 'Our lagers run up to 6% ABV. 4.5% ABV.', 4.5],
  ])('reads the unqualified ABV rather than one after %s', (_case, description, expected) => {
    expect(extractABV(description)).toBe(expected);
  });

  it.each([
    ['a less-than sign', 'Session IPA (<5% ABV) with Citra hops.', 5],
    ['under', 'A session ale under 5% ABV.', 5],
  ])('still reads a percentage after %s when it is the only one', (_case, description, expected) => {
    expect(extractABV(description)).toBe(expected);
  });

  it.each([
    ['->', 'Our IPA -> 6.5% ABV. Try the double at 9% ABV.'],
    ['=>', 'Our IPA => 6.5% ABV. Try the double at 9% ABV.'],
    ['-->', 'Our IPA --> 6.5% ABV. Try the double at 9% ABV.'],
    ['==>', 'Our IPA ==> 6.5% ABV. Try the double at 9% ABV.'],
    ['-> with no space', 'Our IPA ->6.5% ABV. Try the double at 9% ABV.'],
    ['<-', 'Our IPA <- 6.5% ABV. Try the double at 9% ABV.'],
  ])('reads a percentage after the arrow %s as unqualified', (_case, description) => {
    expect(extractABV(description)).toBe(6.5);
  });

  it.each([
    ['under', 'A light lager, under 5% ABV.', 5],
    ['up to', 'Our barrel series runs up to 12% ABV.', 12],
    ['over', 'A big stout, over 9% ABV.', 9],
    ['a greater-than-or-equal sign', 'Imperial strength (>= 8% ABV).', 8],
    ['a greater-than sign', 'Strong ale: > 5% ABV', 5],
    ['a less-than sign', 'Session IPA (<5% ABV)', 5],
    ['an arrow after the label', '5% ABV -> smooth finish.', 5],
    ['a label before the number', 'ABV: 6.5%', 6.5],
    ['an earlier strength in brackets', '6.5% ABV (was 7%)', 6.5],
    ['a qualified percentage before an unqualified one', 'Kept under 5% ABV, this one pours at 4.2% ABV.', 4.2],
    ['a qualified percentage after an unqualified one', 'A 4.2% ABV session ale, well under 5% ABV.', 4.2],
    ['two arrows before the only percentage', 'Hazy -> juicy -> 6.8% ABV', 6.8],
    ['arrows before both percentages', 'Pale ale -> 5.2% ABV, imperial -> 9.1% ABV.', 5.2],
    ['a less-than-or-equal sign before another number', 'IBU <= 20 and 5% ABV', 5],
  ])('reads realistic copy with %s', (_case, description, expected) => {
    expect(extractABV(description)).toBe(expected);
  });

  it('does not read a word ending in a qualifier as one', () => {
    expect(extractABV('Thunder 5% ABV. Thunderous 6% ABV.')).toBe(5);
  });
});

describe('extractABV basic notations', () => {
  it.each([
    ['A beer with 5.2% alcohol', 5.2],
    ['Strong IPA at 8%', 8],
    ['Light beer 3.5%', 3.5],
    ['ABV: 6.5', 6.5],
    ['5.0 ABV', 5.0],
    ['This beer has ABV 7', 7],
    ['<p>A great beer with 5.5% ABV</p>', 5.5],
    ['<br/>Strong at 8%<br/>', 8],
    ['0% alcohol free beer', 0],
    ['20% imperial stout', 20],
  ])('reads %j as %d', (description, expected) => {
    expect(extractABV(description)).toBe(expected);
  });

  it.each([
    '100% satisfaction guaranteed',
    '25% off today',
    '21% is too high',
    'A delicious craft beer',
    '',
  ])('returns null for %j', (description) => {
    expect(extractABV(description)).toBeNull();
  });

  it('returns null when there is no description', () => {
    expect(extractABV(undefined)).toBeNull();
  });
});

describe('extractABV cost', () => {
  it.each([
    ['bare less-than signs', '<'],
    ['unclosed tags', '<a '],
    ['qualified labelled percentages', 'under 5% ABV '],
    ['arrows before out-of-range labelled percentages', '-> 50% ABV '],
  ])('grows linearly with input made of %s', (_case, unit) => {
    const { grownMs, budgetMs } = scalingBudgetMs((size) => extractABV(unit.repeat(size)), 3_000);
    expect(grownMs).toBeLessThan(budgetMs);
  });
});
