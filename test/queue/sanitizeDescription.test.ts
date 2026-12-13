import { describe, expect, it } from 'vitest';
import { sanitizeDescription } from '../../src/queue/sanitizeDescription';
import { extractABV } from '../../src/db/helpers';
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

  it('stops an unclosed tag at the next less-than sign', () => {
    expect(sanitizeDescription('Hazy <b and more, IBU < 20 here')).toBe('Hazy < 20 here');
  });

  it.each([
    ['a heart', 'Rated <3 by regulars', 'Rated <3 by regulars'],
    ['a comparison', 'Pours at < 20 IBU', 'Pours at < 20 IBU'],
  ])('keeps a less-than sign that opens no tag: %s', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });
});

describe('sanitizeDescription a less-than sign before a word that names no element', () => {
  it.each([
    ['a word run into the text', 'Malt<Hops. Dry hopped with Citra, 6.5% ABV.', 'Malt<Hops. Dry hopped with Citra, 6.5% ABV.'],
    ['an encoded less-than sign', 'Malt &lt;Hops. Dry hopped with Citra, 6.5% ABV.', 'Malt <Hops. Dry hopped with Citra, 6.5% ABV.'],
    ['a comparison of letters', 'x<y', 'x<y'],
    ['a long description', '<Citra hops and a long description', '<Citra hops and a long description'],
    ['a single word', '<Hops', '<Hops'],
    ['a word before a later tag', 'Malt<Hops and <b>Citra</b>', 'Malt<Hops and Citra'],
    ['a word after a less-than sign left by a removed tag', 'Hazy <<b>Hops and more', 'Hazy <Hops and more'],
  ])('keeps %s', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });

  it.each([
    ['an image with a handler', 'Hazy IPA <img src=x onerror=alert(1)', 'Hazy IPA'],
    ['a script opening', 'Hazy IPA <script', 'Hazy IPA'],
    ['an inline frame', 'Hazy IPA <iframe src=https://example.com/x', 'Hazy IPA'],
    ['an upper-case element', 'Hazy IPA <SCRIPT', 'Hazy IPA'],
    ['an element name before a slash', 'Hazy IPA <svg/onload=alert(1)', 'Hazy IPA'],
    ['an element name before another tag', 'Hazy IPA <b<i>lager', 'Hazy IPA lager'],
    ['an element name in prose', 'Wait <a while', 'Wait'],
    ['an unknown name with an attribute', 'Hazy IPA <zz onclick=alert(1)', 'Hazy IPA'],
    ['an unknown name with an attribute and later prose', 'Hazy IPA <zz onclick=alert(1) with citrus. IBU=45.', 'Hazy IPA'],
    ['a custom element with an attribute', 'Hazy IPA <beer-card data-id=x', 'Hazy IPA'],
    ['a custom element with a spaced assignment', 'Hazy IPA <beer-card data-id = x', 'Hazy IPA'],
    ['a custom element with a quoted value', "Hazy IPA <beer-card data-id='7' hidden", 'Hazy IPA'],
    ['an unknown name with an unclosed quoted value', 'Hazy IPA <zz onclick="alert(1)', 'Hazy IPA'],
    ['an unknown name with a second attribute', 'Hazy IPA <zz a=1 onclick=alert(1)', 'Hazy IPA'],
    ['an upper-case unknown name with an attribute', 'Hazy IPA <ZZ ONCLICK=alert(1)', 'Hazy IPA'],
    ['an unknown name before a slash and an attribute', 'Hazy IPA <zz/onclick=alert(1)', 'Hazy IPA'],
    ['an unknown name with a line break before an attribute', 'Hazy IPA <zz\nonclick=alert(1)', 'Hazy IPA'],
    ['a control character hiding an element name', '<&#1;img src=x onerror=alert(1)', ''],
  ])('removes an unclosed tag that is %s', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });

  it.each([
    ['an assignment in a later sentence', 'Malt<Hops. Dry hopped with Citra, 6.5% ABV. IBU=45.', 6.5],
    ['an assignment after a percentage in a later sentence', 'Malt<Hops. 6.5% ABV, IBU=40.', 6.5],
    ['an ABV assignment in a later sentence', 'Malt<Hops. Dry hopped with Citra. ABV=6.5%', 6.5],
    ['a word and an assignment in the same sentence', 'Malt<Hops with IBU=45 and Citra, 6.5% ABV.', 6.5],
    ['a comma before an assignment', 'Malt<Hops, IBU=45, 6.5% ABV.', 6.5],
    ['two words before an assignment', 'Malt<Hops and wheat, IBU = 45. 5.2% ABV', 5.2],
    ['a spaced gravity reading', 'Pale<Amber ale, OG = 1.060, SRM=12. 5.8% ABV.', 5.8],
    ['readings in later sentences', 'Malt<Hops. OG = 1.060. SRM=12. ABV=6.1%', 6.1],
    ['a colon after the word', 'Hops<Malt: ABV=6.5%, IBU=45', 6.5],
    ['a full stop and a spaced assignment', 'Malt<Hops. IBU = 45. 6.5% ABV.', 6.5],
    ['a full stop and an assignment right after it', 'Malt<Hops. IBU=45. 6.5% ABV.', 6.5],
    ['a word before a later assignment', 'Hazy IPA <zz x y=1', null],
    ['a description that opens with the word', '<Hops forward. IBU=45, ABV=7%', 7],
    ['a slash between two words', 'Malt<Hops/Citra blend, SRM=6. 5% ABV.', 5],
    ['a hyphenated word and a colour reading', 'Pale<Golden-hued ale with SRM = 4. 4.6% ABV.', 4.6],
    ['an assignment after a later word', 'Smooth <Session ale: SRM=4, IBU=20, ABV=4.2%', 4.2],
    ['an assignment with no value at the end', 'A truncated listing, 5% ABV. Malt<Hops IBU=', 5],
  ])('keeps the description and its ABV for %s', (_case, raw, abv) => {
    const cleaned = sanitizeDescription(raw);
    expect(cleaned).toBe(raw);
    expect(extractABV(cleaned)).toBe(abv);
  });

  it('removes an unclosed tag whose quoted value runs past the next less-than sign', () => {
    expect(sanitizeDescription("Hazy IPA <zz = 'a<b' and more")).toBe('Hazy IPA');
  });

  it('removes a closed tag whatever its name', () => {
    expect(sanitizeDescription('Brewed in <Texas> with <Citra hops>')).toBe('Brewed in with');
  });
});

describe('sanitizeDescription quoted attribute values', () => {
  it.each([
    ['a less-than sign in a double-quoted value', '<a title="IBU < 20">Smooth lager, 5% ABV.</a>', 'Smooth lager, 5% ABV.'],
    ['a greater-than sign in a double-quoted value', '<a title="IBU > 20">Smooth lager</a>', 'Smooth lager'],
    ['a greater-than sign in a single-quoted value', "<a title='IBU > 20'>Smooth lager</a>", 'Smooth lager'],
    ['both signs across two quoted values', `<span data-x='a < b' class="c > d">Hops</span>`, 'Hops'],
    ['an unmatched quote, read as a plain character', '<b title="oops>Bold</b> rest', 'Bold rest'],
    ['a quote that is not an attribute value', "<b it's>Bold</b> and don't", "Bold and don't"],
    ['a less-than sign inside a comment', '<!-- IBU < 20 -->Smooth lager', 'Smooth lager'],
    ['a greater-than sign inside a comment', '<!-- a > b -->Smooth lager', 'Smooth lager'],
    ['an empty comment', 'Smooth<!-->lager', 'Smoothlager'],
    ['a quote right after a closed quoted value', `<a x="1"'>Bold</a> don't`, "Bold don't"],
  ])('strips a tag with %s', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });
});

describe('sanitizeDescription an attribute quote that closes in later prose', () => {
  it.each([
    ['an apostrophe in the text', "<a title='oops>It's a lager</a>", "It's a lager"],
    ['a plural possessive in the text', "<a title='oops>The brewers' pick</a>", "The brewers' pick"],
    ['a quotation in the text', '<b title="oops>He said "hi" to me</b>', 'He said "hi" to me'],
    ['an apostrophe and no closing tag', "<a title='oops>It's a lager", "It's a lager"],
    ['a possessive before a greater-than comparison', "<a title='x>Brewers' choice, ABV > 5%", "Brewers' choice, ABV > 5%"],
    ['a possessive before a bare word and a comparison', "<a title='x>Brewers' choice ABV > 5%", "Brewers' choice ABV > 5%"],
    ['two apostrophes in a paragraph', "<p class='intro>Hops' bite and malt's sweetness.</p>", "Hops' bite and malt's sweetness."],
    ['an apostrophe before another tag', "<a title='oops>It's a <b>lager</b>", "It's a lager"],
    ['a tag inside the unmatched value', "<a title='oops<b>It's a lager</b>", "It's a lager"],
  ])('ends the tag at its first greater-than sign for %s', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });
});

describe('sanitizeDescription a less-than sign and punctuation before no name', () => {
  it.each([
    ['an exclamation', 'Wow<! What a beer'],
    ['a question', 'What <? is this'],
  ])('keeps %s', (_case, raw) => {
    expect(sanitizeDescription(raw)).toBe(raw);
  });

  it.each([
    ['a doctype', '<!DOCTYPE html>Lager', 'Lager'],
    ['a processing instruction', '<?xml version="1.0"?>Lager', 'Lager'],
    ['an empty processing instruction', '<? ?>Lager', 'Lager'],
    ['a CDATA section', '<![CDATA[x]]>Lager', 'Lager'],
    ['an exclamation closed by a greater-than sign', 'Wow <! a > b', 'Wow b'],
    ['an unclosed doctype', 'Hazy IPA <!doctype', 'Hazy IPA'],
    ['an unclosed processing instruction', 'Hazy IPA <?php echo', 'Hazy IPA'],
  ])('removes %s', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });
});

describe('sanitizeDescription a less-than sign and slash before no tag name', () => {
  it.each([
    ['a broken heart before an ABV', 'A </3 smooth lager, 5% ABV.'],
    ['a broken heart mid-sentence', 'Heartbroken </3 when the keg ran dry'],
    ['a broken heart at the start', '</3 smooth lager'],
  ])('keeps %s', (_case, raw) => {
    expect(sanitizeDescription(raw)).toBe(raw);
  });

  it.each([
    ['a closing tag', 'A </P> lager', 'A lager'],
    ['an empty closing tag', 'A </> lager', 'A lager'],
    ['a space before the tag name', 'A </ p> lager', 'A lager'],
    ['a digit, closed by a greater-than sign', 'A </3 lager > ok', 'A ok'],
  ])('removes %s, as main does', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });
});

describe('sanitizeDescription encoded quotes inside a quoted attribute value', () => {
  it.each([
    ['&quot;', '<a title="&quot;Light&quot; < 5% ABV">Smooth lager</a>'],
    ['&#34;', '<a title="&#34;Light&#34; < 5% ABV">Smooth lager</a>'],
    ['&#x22;', '<a title="&#x22;Light&#x22; < 5% ABV">Smooth lager</a>'],
    ['&#034; and &#X22;', '<a title="&#034;Light&#X22; < 5% ABV">Smooth lager</a>'],
    ['&apos;', "<a title='&apos;Light&apos; < 5% ABV'>Smooth lager</a>"],
    ['&#39;', "<a title='&#39;Light&#39; < 5% ABV'>Smooth lager</a>"],
    ['&#x27;', "<a title='&#x27;Light&#x27; < 5% ABV'>Smooth lager</a>"],
    ['the other quote, encoded', '<a title="Brewer&#39;s pick < 5%">Smooth lager</a>'],
    ['&quot; with a greater-than sign', '<a title="&quot;Light&quot; > 5% ABV">Smooth lager</a>'],
  ])('does not end the value at %s', (_case, raw) => {
    expect(sanitizeDescription(raw)).toBe('Smooth lager');
  });

  it.each([
    ['quotes in the text', 'He said &quot;hi&quot; &amp; left', 'He said "hi" & left'],
    ['escaped encoded quotes', 'He said \\&quot;hi\\&quot;', 'He said "hi"'],
    ['a double-encoded quote', 'Double &amp;quot;encoded&amp;quot;', 'Double &quot;encoded&quot;'],
    ['an encoded tag whose encoded value holds a less-than sign', '&lt;a title=&quot;IBU &lt; 20&quot;&gt;Smooth&lt;/a&gt;', 'Smooth'],
    ['an encoded tag', '&lt;b&gt;bold&lt;/b&gt;', 'bold'],
    ['a tag whose value is delimited by encoded quotes', '<a title=&quot;IBU < 20&quot;>Smooth</a>', 'Smooth'],
  ])('decodes %s as main does', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });

  it.each([
    ['raw', 'Hazy\uFFFEIPA\uFFFF <a title="x\uFFFE < y">lager</a>', 'HazyIPA lager'],
    ['encoded', 'Hazy&#xFFFE;IPA&#xffff; <a title="x&#65534; < y">lager</a>', 'HazyIPA lager'],
  ])('removes %s noncharacters U+FFFE and U+FFFF', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });
});

describe('sanitizeDescription prose with comparison signs', () => {
  it.each([
    ['a less-than comparison', 'Pours at IBU < 20', 'Pours at IBU < 20'],
    ['a heart', 'Rated <3 by regulars', 'Rated <3 by regulars'],
    ['a greater-than comparison', 'Strength ABV > 5%', 'Strength ABV > 5%'],
    ['both comparisons', 'IBU < 20 and ABV > 5%', 'IBU < 20 and ABV > 5%'],
    ['both comparisons around markup', '<p>IBU < 20 and <b>ABV</b> > 5%</p>', 'IBU < 20 and ABV > 5%'],
  ])('keeps %s', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });
});

describe('sanitizeDescription markup that closes up around removed tags', () => {
  it.each([
    ['a less-than sign before a removed tag', '<<b>img src=x onerror=alert(1)'],
    ['nested less-than signs', 'Hazy <<<b>b>b>img src=x onerror=alert(1)'],
    ['a less-than sign before a removed comment', 'Hazy <<!-- x -->!-- y'],
  ])('leaves no tag opening after %s', (_case, raw) => {
    expect(sanitizeDescription(raw)).not.toMatch(/<[a-z!/?]/i);
  });

  it('keeps the text before such a tag', () => {
    expect(sanitizeDescription('Hazy IPA <<b>img src=x onerror=alert(1)')).toBe('Hazy IPA');
  });
});

describe('sanitizeDescription control characters inside markup', () => {
  it.each([
    ['an entity-encoded control character', 'Hazy IPA <&#1;img src=x onerror=alert(1)', 'Hazy IPA'],
    ['a raw control character', 'Hazy IPA <\u0001img src=x onerror=alert(1)', 'Hazy IPA'],
    ['a delete character', 'Hazy IPA <&#127;script', 'Hazy IPA'],
    ['a control character in a comment opener', 'Hazy IPA <&#2;!-- note', 'Hazy IPA'],
    ['a control character in a closing tag', 'Hazy IPA </&#3;p', 'Hazy IPA'],
    ['a control character before a complete tag', '<&#1;b>Bold</b> lager', 'Bold lager'],
    ['only markup', '<&#1;img src=x onerror=alert(1)', ''],
  ])('removes the markup behind %s', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });

  it.each([
    '<&#1;img src=x onerror=alert(1)',
    '<\u0000<&#1;b>img src=x',
    'a <&#4;&#5;&#6;img src=x',
    '&#60;&#7;img src=x onerror=alert(1)',
  ])('ends with no control character and no tag opening: %j', (raw) => {
    const cleaned = sanitizeDescription(raw);
    expect(cleaned).not.toMatch(/<[a-z!/?]/i);
    expect(cleaned).not.toMatch(/[\u0000-\u0008\u000e-\u001f\u007f]/);
  });
});

describe('sanitizeDescription whitespace controls', () => {
  it('reads a vertical tab and a form feed as spaces', () => {
    expect(sanitizeDescription('Hazy\u000bIPA\u000cwith citrus')).toBe('Hazy IPA with citrus');
  });
});

describe('sanitizeDescription cost', () => {
  it.each([
    ['bare less-than signs', '<'],
    ['unclosed tags', '<a '],
    ['unclosed paragraph tags', '<p'],
    ['entity-encoded unclosed tags', '&#60;a '],
    ['unmatched quoted values', '<a x="'],
    ['quotes after equals signs', '<a ="'],
    ['single quotes inside tags', `<a x='"`],
    ['less-than signs that join after a removed tag', '<<b>'],
    ['nested removed tags', '<<<b>b>b>'],
    ['unclosed comments', '<!-- '],
    ['control characters before tags', '<&#1;a '],
    ['quoted values that close in the next tag', "<a b='"],
    ['quoted values holding a greater-than sign', "<a b='x>y'"],
    ['quoted greater-than signs before an unclosed tail', "<a b='>' c=d e"],
    ['quoted greater-than signs inside well-formed tags', `<a b='>' c="<d e='>">`],
    ['nested quoted greater-than signs', `<a b='><c d="><e f='>`],
    ['broken hearts', '</3 '],
    ['less-than signs before plain words', 'Malt<Hops '],
    ['less-than signs between letters', 'x<y '],
    ['less-than signs before element names', '<a while '],
    ['less-than signs before two plain words', '<zz yy '],
    ['less-than signs before a word and an empty assignment', '<zz a = '],
    ['less-than signs before a word and a later assignment', 'Malt<Hops. IBU=45 '],
    ['less-than signs before a word and an assignment', '<zz a=1 '],
  ])('grows linearly with input made of %s', (_case, unit) => {
    const { grownMs, budgetMs } = scalingBudgetMs((size) => sanitizeDescription(unit.repeat(size)), 3_000);
    expect(grownMs).toBeLessThan(budgetMs);
  });

  it.each([
    ['encoded quotes absorbed by unquoted values after a quoted greater-than sign', "<a b='x>' c=&quot; d=foo&quot; e=&quot;"],
    ['stray double quotes before quoted greater-than signs', '<a " b=">" c=" '],
    ['stray single quotes before quoted greater-than signs', `<a ' b=">" c='`],
    ['stray encoded quotes between tags', `<b> &quot;<a d=foo&quot; d=foo" c=" c='x'`],
    ['comment closers between quoted values', `<a b='x>' c=" c="--><a " c="<a`],
    ['unclosed plain words whose quoted values run past the next tag', "<zz = 'x' = '"],
  ])('grows linearly with longer units made of %s', (_case, unit) => {
    const { grownMs, budgetMs } = scalingBudgetMs((size) => sanitizeDescription(unit.repeat(size)), 300);
    expect(grownMs).toBeLessThan(budgetMs);
  });
});
