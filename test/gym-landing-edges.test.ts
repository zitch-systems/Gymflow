import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve('app/g/[slug]/gym-landing.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selectors, body]) =>
  selectors.split(',').map((selector) => ({ selector: selector.trim(), body })));
const page = readFileSync(resolve('app/g/[slug]/page.tsx'), 'utf8');

// Every band of a gym's website starts and ends at the same two edges: the side
// padding of .wrap. The "Next class" strip shares its element with .wrap and
// said `padding: 20px 0`, which set those sides back to nothing. It started
// 40px left of the rest on a laptop, and against the glass on a phone.
describe('the bands of a gym’s website line up', () => {
  // Also inside an expression: className={open ? 'wrap visit' : 'wrap visit one'}.
  const sharing = [...new Set([...page.matchAll(/["'`]wrap ([\w -]+)["'`]/g)].flatMap(([, names]) => names.split(' ')))];

  it('finds the bands that are laid out on .wrap itself', () => {
    expect(sharing).toEqual(expect.arrayContaining(['nav-in', 'hero-in', 'live-in', 'app-in', 'visit']));
  });

  it.each(sharing)('.%s leaves the sides to .wrap', (name) => {
    const own = rules.filter((r) => r.selector.startsWith('.gym-public ') && r.selector.endsWith(`.${name}`));
    expect(own.length).toBeGreaterThan(0);
    expect(own.flatMap((r) => r.body.match(/(?:^|[;\s])padding(?:-inline(?:-start|-end)?|-left|-right)?:[^;]+/g) ?? [])).toEqual([]);
  });

  // Swiping snaps a card to the edge of the screen, past the padding, unless it is told where to stop.
  it('a band that is swiped on phones stops its cards at the same edge', () => {
    const snaps = rules.filter((r) => sharing.some((name) => r.selector === `.gym-public .${name}`) && r.body.includes('scroll-snap-type'));
    expect(snaps.map((r) => r.selector)).toEqual(['.gym-public .live-in']);
    expect(snaps[0].body).toMatch(/scroll-padding-inline: var\(--side\)/);
    const wraps = rules.filter((r) => r.selector === '.gym-public .wrap');
    expect(wraps[0].body).toMatch(/--side: \S/);
    expect(wraps[0].body).toMatch(/padding(?:: 0|-inline:) var\(--side\)/);
    expect(wraps.slice(1).flatMap((r) => r.body.match(/padding[\w-]*:[^;]+/g) ?? [])).toEqual([]);
  });
});
