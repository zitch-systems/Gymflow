import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve('app/globals.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selectors, body]) =>
  selectors.split(/,(?![^()]*\))/).map((selector) => ({ selector: selector.trim(), body })));
const values = (selector: RegExp, property: string) => rules
  .filter((r) => selector.test(r.selector))
  .flatMap((r) => [...r.body.matchAll(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+)`, 'g'))].map((m) => m[1].trim()));

// The staff sidebar and phone tab bar were fixed to the screen on paper only: a
// later `.app > *` weighed as much, won, and put both back into the page. On a
// phone the menu was then nowhere to be seen until the very end of every page.
describe('staff menus stay on screen', () => {
  it.each([
    ['phone tab bar', /\.console-tabbar$/],
    ['sidebar', /\.gf-sidebar$/],
    ['sidebar on a large screen', /^\.gf-sidebar$/],
  ])('the %s is fixed', (_menu, selector) => {
    expect([...new Set(values(selector, 'position'))]).toEqual(['fixed']);
  });

  it('and a rule for every child of the shell cannot overrule that', () => {
    // Inside :where() such a rule has no weight; otherwise whichever comes last wins.
    const blanket = rules.filter((r) => !r.selector.startsWith(':where(')
      && /(?:\.app|\.ds-admin)\s*>\s*[*:]/.test(r.selector) && /(?:^|[;\s])position:/.test(r.body));
    expect(blanket.map((r) => r.selector)).toEqual([]);
  });

  it('the page keeps the column beside the sidebar', () => {
    // A fixed sidebar no longer fills its own column, so .main has to name the last one.
    expect(values(/^\.main$/, 'grid-column-end').at(-1)).toBe('-1');
  });

  it.each([
    ['the end of the page', /^\.app \.content$/, 'padding'],
    ['a field moved to by keyboard', /^html:has\(\.console-tabbar\)$/, 'scroll-padding-bottom'],
    ['a message', /^html:has\(\.console-tabbar\) \.toast$/, 'bottom'],
  ])('%s stops clear of the phone tab bar', (_name, selector, property) => {
    // The bar is 65 to 73px tall; the front desk's raised Scan button reaches 84px.
    const found = values(selector, property).at(-1) ?? 'no such rule';
    const gap = Number(/calc\((\d+)px \+ env\(safe-area-inset-bottom, 0px\)\)$/.exec(found)?.[1] ?? 0);
    expect(gap, `${property}: ${found}`).toBeGreaterThan(84);
  });

  it('what the keyboard moves to is not left under the top bar', () => {
    // The bar is 69px tall. The gap sits on the content, not on html: there it would also count
    // for the bar's own buttons, and the page would jump whenever one of them is focused.
    const parts = ['day', 'month', 'year', 'hour', 'minute', 'ampm'].map((part) => `::-webkit-datetime-edit-${part}-field`);
    for (const target of ['', ':is(a, button, input, select, textarea, summary, [tabindex])', ...parts]) {
      const found = rules.filter((r) => r.selector === `.app .content ${target}`.trim())
        .flatMap((r) => [...r.body.matchAll(/scroll-margin-top: (\d+)px/g)].map((m) => Number(m[1])));
      expect(found.at(-1) ?? 0, target || 'the content itself').toBeGreaterThan(69);
    }
    expect(values(/^html/, 'scroll-padding-top')).toEqual([]);
  });

  it('closing the phone drawer leaves the page where it was', () => {
    expect(readFileSync(resolve('components/mobile-nav.tsx'), 'utf8')).toContain('opener?.focus({ preventScroll: true })');
  });

  it('neither menu is printed', () => {
    const print = [...css.matchAll(/@media print\s*\{((?:[^{}]+\{[^{}]*\}\s*)*)\}/g)].map((m) => m[1]).join('\n');
    const hidden = [...print.matchAll(/([^{}]+)\{[^{}]*display: none !important/g)].flatMap((m) => m[1].split(',').map((s) => s.trim()));
    expect(hidden).toEqual(expect.arrayContaining(['.console-tabbar', '.gf-sidebar', '.app .top']));
  });

  it('a page wider than the phone cannot push the bar below the edge of the screen', () => {
    // Without a minimum, the browser zooms out to fit the page and measures "bottom" on that larger sheet.
    const viewport = /export const viewport[^{]*\{([\s\S]*?)\n\};/.exec(readFileSync(resolve('app/layout.tsx'), 'utf8'))?.[1] ?? '';
    expect(viewport).toMatch(/^\s*minimumScale: 1,$/m);
    expect(viewport, 'people must still be able to zoom in').not.toMatch(/maximumScale|userScalable/);
  });
});
