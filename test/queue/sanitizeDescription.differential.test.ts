import { describe, expect, it } from 'vitest';
import { sanitizeDescription } from '../../src/queue/sanitizeDescription';
import { extractABV } from '../../src/db/helpers';
import { HTML_ELEMENT_NAMES } from '../../src/queue/htmlElements';
import { preChangeSanitizeDescription } from '../support/preChangeSanitizeDescription';

const REALISTIC_COPY = [
  "Malt<Hops. Dry hopped with Citra, 6.5% ABV. IBU=45.",
  "Balance: Malt<Hops\nIBU=45\nABV=6.5%",
  "A </3 smooth lager, 5% ABV.",
  "x<y",
  "IBU < 20, ABV > 5%.",
  "Session IPA (<5% ABV) with <b>Citra</b> hops. 4.2% ABV.",
  "Our NA IPA (<0.5% ABV) is a lighter version of our 7% ABV IPA.",
  "Our IPA -> 6.5% ABV. Try the double at 9% ABV.",
  "Our Aussie pale ale features hops from Down Under<br>5% ABV. Try our double at 9% ABV.",
  "<a title='oops>It's a lager</a>",
  "<a title=\"IBU < 20\">Smooth lager, 5% ABV.</a>",
  "<a title=\"&quot;Light&quot; < 5% ABV\">Smooth lager</a>",
];

const EARLIER_REVIEW_INPUTS = [
  "It's a crisp lager with a brewer's touch, 5% ABV.",
  "The brewers' pick: malt's sweetness meets hops' bite.",
  "Named \"Old Faithful\" by regulars, it's 6.2% ABV.",
  "She said 'cheers' and ordered another.",
  "Malt -> boil -> hops -> ferment",
  "Rated <3 by regulars",
  "Heartbroken </3 when the keg ran dry",
  "Our take :-> on a classic :-< style",
  "Smiles all round :) >_< ^_^",
  "3<4 is true",
  "Hops > malt, always.",
  "100% Citra, 7.5% ABV",
  "Brewed with 2-row & caramel 60L malts",
  "<p>A crisp lager.</p><p>5% ABV.</p>",
  "<b>Bold</b> and <i>italic</i> lager",
  "<a href=\"https://example.com/beer\">Our lager</a>, 5% ABV",
  "<a href='https://example.com/beer'>Our lager</a>, 5% ABV",
  "<a href=https://example.com/beer>Our lager</a>, 5% ABV",
  "<span class=\"note\" data-id='7'>Hazy IPA</span> with citrus",
  "<img src=\"hop.png\" alt=\"Hop cone\"/>Hoppy ale",
  "<img src=hop.png alt=hop>Hoppy ale",
  "<a title='&apos;Light&apos; < 5% ABV'>Smooth lager</a>",
  "<a title=\"&#34;Light&#34; < 5%\">Smooth lager</a>",
  "<a title='&#39;Light&#39; < 5%'>Smooth lager</a>",
  "<a title=\"&#x22;Light&#x22; < 5%\">Smooth lager</a>",
  "<a title='&#x27;Light&#x27; < 5%'>Smooth lager</a>",
  "<a title='oops>The brewers' pick</a>",
  "<b title=\"oops>He said \"hi\" to me</b>",
  "<a title='x>Brewers' choice, ABV > 5%",
  "Line one<br>Line two",
  "Line one<br/>Line two",
  "Line one<br />Line two",
  "Line one<BR>Line two",
  "Line one<br class=\"x\">Line two",
  "<div>Crisp</div><div>Clean</div>",
  "Crisp<!-- note -->lager",
  "Crisp <!-- IBU < 20 --> lager",
  "Crisp lager <!---->",
  "&lt;b&gt;bold&lt;/b&gt; lager",
  "He said &quot;hi&quot; &amp; left",
  "Caf&eacute; style &mdash; smooth &ndash; 5%",
  "M&#195;&#164;rzen lager",
  "It&rsquo;s a &ldquo;session&rdquo; ale",
  "Tab\\there and newline\\nthere",
  "Quote \\\"escaped\\\" here",
  "<p>Crisp & clean, IBU < 20.</p>",
  "<p>It's 5% ABV & 20 IBU</p>",
  "<- left arrow",
  "<-- back here",
  "Wow<! What a beer",
  "What <? is this",
  "I <3 <3 this",
  "</3 > broken",
  "Brewed in <Texas>",
  "Notes of <citrus> and pine",
  "5<10%",
  "<p class='intro'>It's great</p>",
  "<p class=intro>It's great</p>",
  "<a title='x' href='y'>Don't stop</a>",
  "<a b='x' c=\"It's\">Don't</a> it's",
  "<a title=\"x\" y>Can't</a> won't",
  "It's <b>bold</b>, isn't it?",
  "Rock 'n' roll <i>stout</i>",
  "<i>Rock 'n' roll</i> stout",
  "\"Quoted\" <b>and</b> 'single'",
  "<a title='don't'>Pick</a>",
  "<a title=\"5\" >Hi</a>",
  "<a title=\"x > y\"/ >Hi</a>",
  "<a title=\"x > y\" data-x>Hi</a>",
  "<!DOCTYPE html>Lager",
  "<?xml version=\"1.0\"?>Lager",
  "<? ?>Lager",
  "<![CDATA[x]]>Lager",
  "Wow <! a > b",
  "<a title='oops>It's a lager",
  "<a title='x>Brewers' choice ABV > 5%",
  "<p class='intro>Hops' bite and malt's sweetness.</p>",
  "<a title='oops>It's a <b>lager</b>",
  "<a title='oops<b>It's a lager</b>",
  "<a title=\"&#34;Light&#34; < 5% ABV\">Smooth lager</a>",
  "<a title=\"&#x22;Light&#x22; < 5% ABV\">Smooth lager</a>",
  "<a title=\"&#034;Light&#X22; < 5% ABV\">Smooth lager</a>",
  "<a title='&#39;Light&#39; < 5% ABV'>Smooth lager</a>",
  "<a title='&#x27;Light&#x27; < 5% ABV'>Smooth lager</a>",
  "<a title=\"Brewer&#39;s pick < 5%\">Smooth lager</a>",
  "He said \\&quot;hi\\&quot;",
  "Double &amp;quot;encoded&amp;quot;",
  "&lt;a title=&quot;IBU &lt; 20&quot;&gt;Smooth&lt;/a&gt;",
  "&lt;b&gt;bold&lt;/b&gt;",
  "<a title=&quot;IBU < 20&quot;>Smooth</a>",
  "</3 smooth lager",
  "A </ p> lager",
  "A </3 lager > ok",
  "A </> lager",
  "A </P> lager",
  "Strength ABV > 5%",
  "Pours at IBU < 20",
  "IBU <= 20 and ABV >= 5%",
  "Rated <3 by regulars, ABV > 5%",
  "Pours 5 < 6 and 7 > 3 in a row",
  "x < y and y > z",
  "<<< triple >>>",
  "<=> spaceship",
  "<> empty",
  "A </3 x <b>y</b>",
  "<a title=\"IBU > 20\">Smooth lager</a>",
  "<a title='IBU > 20'>Smooth lager</a>",
  "<a title=\"It's > 20\">Smooth lager</a>",
  "<a title='Say \"hi\" > 20'>Smooth lager</a>",
  "<a title=\"a > b\" class=\"c\">Smooth lager</a>",
  "<a title=\"a > b\" href=x>Smooth lager</a>",
  "<img alt=\"5 > 4\"/>Smooth lager",
  "<a title=\"a > b\" alt='c > d'>Smooth lager</a>",
  "<span title=\"Brewer's > choice\">It's 'great'</span>",
  "<a\ttitle=\"x > y\"\n>Hi</a>",
  "<a title=\"&quot;Light&quot; > 5% ABV\">Smooth lager</a>",
  "<a title='Brewer&apos;s pick > 5%'>Lager</a>",
  "Crisp <!-- a > b --> lager",
  "Hops<!-- unclosed",
  "Hazy IPA <!doctype",
  "Hazy IPA <?php echo",
  "Hazy\ufffeIPA\uffff",
  "Hazy &#xFFFE;IPA&#xffff;",
  "A hazy IPA <!-- internal note",
  "A hazy IPA</p",
  "Pours at < 20 IBU",
  "Malt<Hops. Dry hopped with Citra, 6.5% ABV.",
  "Malt &lt;Hops. Dry hopped with Citra, 6.5% ABV.",
  "<Citra hops and a long description",
  "<Hops",
  "Malt<Hops and <b>Citra</b>",
  "Hazy <<b>Hops and more",
  "Hazy IPA <b<i>lager",
  "Hazy IPA <zz onclick=alert(1)",
  "Hazy IPA <zz onclick=alert(1) with citrus. IBU=45.",
  "Hazy IPA <beer-card data-id=x",
  "Hazy IPA <beer-card data-id = x",
  "Hazy IPA <beer-card data-id='7' hidden",
  "Hazy IPA <zz onclick=\"alert(1)",
  "Hazy IPA <zz a=1 onclick=alert(1)",
  "Hazy IPA <ZZ ONCLICK=alert(1)",
  "Hazy IPA <zz/onclick=alert(1)",
  "Hazy IPA <zz\nonclick=alert(1)",
  "Malt<Hops. 6.5% ABV, IBU=40.",
  "Malt<Hops. Dry hopped with Citra. ABV=6.5%",
  "Malt<Hops with IBU=45 and Citra, 6.5% ABV.",
  "Malt<Hops, IBU=45, 6.5% ABV.",
  "Malt<Hops and wheat, IBU = 45. 5.2% ABV",
  "Pale<Amber ale, OG = 1.060, SRM=12. 5.8% ABV.",
  "Malt<Hops. OG = 1.060. SRM=12. ABV=6.1%",
  "Hops<Malt: ABV=6.5%, IBU=45",
  "Malt<Hops. IBU = 45. 6.5% ABV.",
  "Malt<Hops. IBU=45. 6.5% ABV.",
  "Hazy IPA <zz x y=1",
  "<Hops forward. IBU=45, ABV=7%",
  "Malt<Hops/Citra blend, SRM=6. 5% ABV.",
  "Pale<Golden-hued ale with SRM = 4. 4.6% ABV.",
  "Smooth <Session ale: SRM=4, IBU=20, ABV=4.2%",
  "A truncated listing, 5% ABV. Malt<Hops IBU=",
  "<span data-x='a < b' class=\"c > d\">Hops</span>",
  "<b title=\"oops>Bold</b> rest",
  "<b it's>Bold</b> and don't",
  "<!-- IBU < 20 -->Smooth lager",
  "<!-- a > b -->Smooth lager",
  "Smooth<!-->lager",
  "<a x=\"1\"'>Bold</a> don't",
  "Hazy\ufffeIPA\uffff <a title=\"x\ufffe < y\">lager</a>",
  "Hazy&#xFFFE;IPA&#xffff; <a title=\"x&#65534; < y\">lager</a>",
  "IBU < 20 and ABV > 5%",
  "<p>IBU < 20 and <b>ABV</b> > 5%</p>",
  "<<b>img src=x onerror=alert(1)",
  "Hazy <<<b>b>b>img src=x onerror=alert(1)",
  "Hazy <<!-- x -->!-- y",
  "Hazy IPA <&#2;!-- note",
  "Hazy IPA </&#3;p",
  "<&#1;b>Bold</b> lager",
  "<\u0000<&#1;b>img src=x",
];

const TOKENS = [
  '<', '<', '<', '>', '>', '/', '!', '?', '-', '=', '"', "'",
  '&lt;', '&gt;', '&quot;', '&apos;', '&#60;', '&#62;', '&#34;', '&#39;', '&#x3c;', '&#X3E;', '&amp;', '&#1;', '&nbsp;',
  'a', 'img', 'script', 'svg', 'iframe', 'p', 'br', 'div', 'b', 'i', 'IMG', 'Script', 'h1',
  '<img ', '<a ', '<script', '<svg/', '<p ', '<br', '</', '<!--',
  'Hops', 'malt', 'zz', 'x', 'beer-card', 'imgx', 'onerror', 'src',
  '0', '5', '6.5', '%', 'ABV', ' ', ' ', ' ', '\n', '\t', '\u0001', '\\n', '\\"',
];

const SEED = 0x5eed_f015;
const INPUT_COUNT = 5_000;
const MAX_TOKENS = 16;

const mix = (value: number): number => {
  const spread = Math.imul(value ^ (value >>> 15), value | 1);
  const mixed = spread ^ (spread + Math.imul(spread ^ (spread >>> 7), spread | 61));
  return (mixed ^ (mixed >>> 14)) >>> 0;
};

const draw = (...keys: readonly number[]): number =>
  keys.reduce((hash, key) => mix((hash + key + 0x6d2b79f5) >>> 0), SEED);

const generatedInput = (inputIndex: number): string =>
  Array.from(
    { length: 1 + (draw(inputIndex, -1) % MAX_TOKENS) },
    (_, tokenIndex) => TOKENS[draw(inputIndex, tokenIndex) % TOKENS.length] ?? '',
  ).join('');

const isElementOpening = (text: string, index: number): boolean => {
  const name = /^[a-z0-9]+/i.exec(text.slice(index + 1))?.[0] ?? '';
  const next = text.charAt(index + 1 + name.length);
  return HTML_ELEMENT_NAMES.has(name.toLowerCase()) && (next === '' || next === '/' || /\s/.test(next));
};

const firstUnclosedElementTag = (text: string): number | null => {
  const lastClose = text.lastIndexOf('>');
  const index = Array.from({ length: text.length }, (_, position) => position)
    .find((position) => position > lastClose && text.charAt(position) === '<' && isElementOpening(text, position));
  return index ?? null;
};

const containsElementOpening = (text: string): boolean =>
  Array.from({ length: text.length }, (_, position) => position)
    .some((position) => text.charAt(position) === '<' && isElementOpening(text, position));

const withoutElementOpeningsAtEnd = (text: string): string => {
  const opening = /<([a-z0-9]+)$/i.exec(text);
  return opening !== null && HTML_ELEMENT_NAMES.has((opening[1] ?? '').toLowerCase())
    ? withoutElementOpeningsAtEnd(text.slice(0, opening.index))
    : text;
};

const expectedFromReference = (reference: string): string => {
  const tag = firstUnclosedElementTag(reference);
  return tag === null ? reference : withoutElementOpeningsAtEnd(reference.slice(0, tag)).trimEnd();
};

describe('sanitizeDescription against the pre-change reference', () => {
  it.each(REALISTIC_COPY)('cleans realistic copy %j to the same text and ABV as before', (raw) => {
    const reference = preChangeSanitizeDescription(raw);
    expect(firstUnclosedElementTag(reference)).toBeNull();
    expect(sanitizeDescription(raw)).toBe(reference);
    expect(extractABV(sanitizeDescription(raw))).toBe(extractABV(reference));
  });

  it.each(EARLIER_REVIEW_INPUTS)('cleans %j from earlier review rounds to the same text and ABV as before', (raw) => {
    const reference = preChangeSanitizeDescription(raw);
    expect(firstUnclosedElementTag(reference)).toBeNull();
    expect(sanitizeDescription(raw)).toBe(reference);
    expect(extractABV(sanitizeDescription(raw))).toBe(extractABV(reference));
  });

  it(`matches the reference on ${INPUT_COUNT} generated inputs, except that an unclosed element tag and the text after it are removed`, () => {
    const mismatches = Array.from({ length: INPUT_COUNT }, (_, index) => generatedInput(index))
      .map((raw) => ({ raw, cleaned: sanitizeDescription(raw), expected: expectedFromReference(preChangeSanitizeDescription(raw)) }))
      .filter(({ cleaned, expected }) => cleaned !== expected || containsElementOpening(cleaned));
    expect(mismatches.slice(0, 5)).toEqual([]);
  });

  it('generates inputs that exercise both sides of the relation', () => {
    const references = Array.from({ length: INPUT_COUNT }, (_, index) => preChangeSanitizeDescription(generatedInput(index)));
    const withTag = references.filter((reference) => firstUnclosedElementTag(reference) !== null).length;
    expect(withTag).toBeGreaterThan(INPUT_COUNT / 20);
    expect(INPUT_COUNT - withTag).toBeGreaterThan(INPUT_COUNT / 2);
  });
});
