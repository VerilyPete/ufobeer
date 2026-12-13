import { describe, expect, it } from 'vitest';
import { sanitizeDescription } from '../../src/queue/sanitizeDescription';
import { preChangeSanitizeDescription } from '../support/preChangeSanitizeDescription';
import { scalingBudgetMs } from '../support/scaling';

describe('sanitizeDescription unclosed element tags', () => {
  it.each([
    ["an image with a handler", "<img src=x onerror=alert(1)", ""],
    ["a script opening", "<script", ""],
    ["an inline frame", "<iframe src=x", ""],
    ["a selectedcontent element", "IPA <selectedcontent data-x=y", "IPA"],
    ["an svg with a handler", "<svg onload=x", ""],
    ["an upper-case name", "<IMG SRC=x ONERROR=alert(1)", ""],
    ["a mixed-case name", "<ScRiPt", ""],
    ["a name before a slash", "<svg/onload=alert(1)", ""],
    ["a name at the very end", "Hazy IPA <img", "Hazy IPA"],
    ["an image after prose", "A hazy IPA <img src=x onerror=alert(1)", "A hazy IPA"],
    ["a script after prose", "A hazy IPA <script", "A hazy IPA"],
    ["an inline frame after prose", "A hazy IPA <iframe src=https://example.com/x", "A hazy IPA"],
    ["an svg after prose", "A hazy IPA <svg onload=x", "A hazy IPA"],
    ["a mixed-case name after prose", "A hazy IPA <sCrIpT src=x", "A hazy IPA"],
    ["a name before a slash after prose", "A hazy IPA <svg/onload=alert(1)", "A hazy IPA"],
    ["an image after a closed tag", "<b>Bold</b> lager <img src=x onerror=alert(1)", "Bold lager"],
    ["a script after a closed tag", "<p>Lager</p><script", "Lager"],
    ["an inline frame after a closed tag", "<i>Lager</i><iframe src=x", "Lager"],
    ["an svg after a closed tag", "<b>Lager</b> <svg onload=x", "Lager"],
    ["an element with an attribute after a closed tag", "<b>Bold</b> lager <i class=\"x\"", "Bold lager"],
    ["an unclosed tag before later prose and an ABV", "A hazy IPA <img src=x with citrus, 6.5% ABV.", "A hazy IPA"],
    ["an element name in prose", "Wait <a while", "Wait"],
    ["an element opening run into the tag", "Hazy IPA <b<img src=x onerror=alert(1)", "Hazy IPA"],
    ["several element openings run into the tag", "<script<i<img src=x", ""],
    ["an unclosed tag after a word that names no element", "Hazy IPA <imgx<img src=x", "Hazy IPA <imgx"],
    ["a named-entity opener", "A hazy IPA &lt;img src=x onerror=alert(1)", "A hazy IPA"],
    ["a named-entity script opener", "A hazy IPA &lt;script", "A hazy IPA"],
    ["a numeric-entity opener", "A hazy IPA &#60;img src=x onerror=alert(1)", "A hazy IPA"],
    ["an encoded control character inside the opener", "<&#1;img src=x onerror=alert(1)", ""],
    ["an encoded control character after prose", "A hazy IPA <&#1;img src=x onerror=alert(1)", "A hazy IPA"],
    ["a raw control character inside the opener", "A hazy IPA <\u0001img src=x onerror=alert(1)", "A hazy IPA"],
    ["an encoded delete character", "Hazy IPA <&#127;script", "Hazy IPA"],
    ["several encoded control characters", "a <&#4;&#5;&#6;img src=x", "a"],
    ["an encoded opener and an encoded control character", "&#60;&#7;img src=x onerror=alert(1)", ""],
    ["a control character inside the name", "Hazy IPA <scr\u0002ipt", "Hazy IPA"],
    ["a control character between the name and a space", "Hazy IPA <img\u0003 src=x", "Hazy IPA"],
  ])('removes %s and the text after it', (_case, raw, expected) => {
    expect(sanitizeDescription(raw)).toBe(expected);
  });
});

describe('sanitizeDescription a less-than sign before anything but an element name', () => {
  it.each([
    ["a word that names no element", "Malt<Hops"],
    ["a word after the sign at the start", "<Hops forward"],
    ["a comparison of letters", "x<y"],
    ["a heart", "Rated <3 by regulars"],
    ["an element name run into a longer word", "Hazy IPA <imgx src=x"],
    ["an element name before a hyphen", "Hazy IPA <img-x"],
    ["an element name before a digit", "Hazy IPA <b2 bold"],
    ["a closing slash before an element name", "Hazy IPA </script"],
    ["an unclosed comment", "Hazy IPA <!-- note"],
    ["a custom element", "Hazy IPA <beer-card data-id=x"],
    ["an unknown name with an attribute", "Hazy IPA <zz onclick=alert(1)"],
    ["a broken heart", "A </3 smooth lager"],
  ])('keeps %s as the pre-change sanitizer did', (_case, raw) => {
    expect(sanitizeDescription(raw)).toBe(preChangeSanitizeDescription(raw));
    expect(sanitizeDescription(raw)).toBe(raw);
  });
});

describe('sanitizeDescription cost', () => {
  it.each([
    "<",
    "<a",
    "<a ",
    "<p",
    "<p ",
    "</p",
    "<br",
    "<div ",
    "<!--",
    "<!-- ",
    "<a b=\"",
    "<>",
    "><",
    "<<b>",
    "&#60;",
    "&lt;a ",
    "<&#1;a ",
    "<img ",
    "<script",
    "Malt<Hops ",
    "x<y ",
    "&#x1",
    "&a",
    "&",
  ])('grows linearly with input made of %j', (unit) => {
    const { grownMs, budgetMs } = scalingBudgetMs((size) => sanitizeDescription(unit.repeat(size)), 3_000);
    expect(grownMs).toBeLessThan(budgetMs);
  });

  it.each([
    ['one hexadecimal entity with no semicolon', (size: number) => `&#x${'1'.repeat(size)}`],
    ['one named entity with no semicolon', (size: number) => `&${'a'.repeat(size)}`],
    ['one paragraph tag with no closing sign', (size: number) => `<p ${'a'.repeat(size)}`],
    ['less-than signs before one closing sign', (size: number) => `${'<'.repeat(size)}>`],
    ['less-than signs after one closing sign', (size: number) => `>${'<'.repeat(size)}`],
  ])('grows linearly with %s', (_case, build) => {
    const { grownMs, budgetMs } = scalingBudgetMs((size) => sanitizeDescription(build(size)), 3_000);
    expect(grownMs).toBeLessThan(budgetMs);
  });
});
