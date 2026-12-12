import { describe, expect, it } from 'vitest';
import { contrast, memberBrandVars, textFor } from '@/lib/accent';

// Bright accents gyms actually pick — all fine as fills, all unreadable as text on white.
const BRIGHT = ['#11d18b', '#ffb800', '#c6ff3d', '#ff7a1a', '#00d4ff', '#ffffff'];

describe('textFor', () => {
  it('returns the accent untouched when it already reads on the surface', () => {
    expect(textFor('#0a7d52', '#ffffff')).toBe('#0a7d52');
  });

  it.each(BRIGHT)('darkens %s to at least 4.5:1 on white', (accent) => {
    expect(contrast(textFor(accent, '#ffffff'), '#ffffff')).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['#1d2b6b', '#3a0a0a', '#000000'])('lightens %s to at least 4.5:1 on a dark surface', (accent) => {
    expect(contrast(textFor(accent, '#1b1b2b'), '#1b1b2b')).toBeGreaterThanOrEqual(4.5);
  });
});

describe('memberBrandVars', () => {
  it('is undefined without a brand colour', () => {
    expect(memberBrandVars(null)).toBeUndefined();
  });

  it('gives a readable text shade for each theme', () => {
    const vars = memberBrandVars('#ffb800')!;
    expect(vars['--gf-brand']).toBe('#ffb800');
    expect(contrast(vars['--gf-brand-ink-light'], '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(vars['--gf-brand-ink-dark'], '#12121e')).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the fill tokens but skips derived shades for a non-hex colour', () => {
    const vars = memberBrandVars('rebeccapurple')!;
    expect(vars['--gf-brand']).toBe('rebeccapurple');
    expect(vars['--gf-brand-ink-light']).toBeUndefined();
  });
});
