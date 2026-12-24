import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { figureFit, fmtNaira } from '@/lib/format';

const ems = (...figures: string[]) => Number((figureFit(...figures) as Record<string, string>)['--figure-em']);

// Plus Jakarta Sans at weight 800 (app/fonts), advance widths in 1/1000 em, less
// the tracking: the figures use -.02em or -.03em, so the wider -.02em counts. The
// font has no ₦, so each device draws that one in a font of its own; 752 is Inter's.
const ADVANCE: Record<string, number> = {
  '0': 700, '1': 413, '2': 596, '3': 612, '4': 662, '5': 614, '6': 604, '7': 564, '8': 633, '9': 604, '₦': 752, ',': 386,
};
const drawn = (figure: string) => [...figure].reduce((w, c) => w + ADVANCE[c] - 20, 0) / 1000;

describe('figureFit', () => {
  it('allows for at least the width any naira amount is drawn at', () => {
    for (let digits = 1; digits <= 12; digits++) {
      for (let lead = 1; lead <= 9; lead++) {
        for (let rest = 0; rest <= 9; rest++) {
          const figure = fmtNaira(Number(`${lead}${String(rest).repeat(digits - 1)}`));
          expect(ems(figure), figure).toBeGreaterThanOrEqual(drawn(figure));
        }
      }
    }
  });

  it('goes by the longest figure in the row, so the row keeps one size', () => {
    expect(ems('136', '29', '9', '₦1,445,000')).toBe(ems('₦1,445,000'));
    expect(ems('136')).toBeLessThan(ems('₦1,445,000'));
  });
});

const css = readFileSync(resolve('app/globals.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));
const has = (selector: string, body: RegExp) => rules.some((r) => r.selector.split(/,\s*/).includes(selector) && body.test(r.body));
const sources = (dir: string) => readdirSync(resolve(dir), { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.tsx'))
  .map((f) => [f, readFileSync(join(resolve(dir), f), 'utf8')] as const);
const screens = sources('app');

// Headline figures were sized by the window, not by the card they sit in: at
// iPad width "₦1,445,000" ran under the edge of its card, and on a small phone it
// broke onto a second line mid-number. figureFit() tells the stylesheet how wide
// a row's longest figure is, and globals.css sizes the text to the card.
describe('headline figures fit their card', () => {
  it.each([
    ['stat cards', '.kpi', '.kpi-val', /\.kpi-val\s*(?:,|$)/],
    ['Wallet cards', '.balance', '.balance .amt', /\.balance\b[^,]*\.amt\s*(?:,|$)/],
    ['payout cards', '.payout', '.payout .amt', /\.payout\b[^,]*\.amt\s*(?:,|$)/],
    ['plan cards', '.plan', '.plan .amt', /\.ds-admin \.plan\b[^,]*\.amt\s*(?:,|$)/],
  ])('%s size theirs from the card', (_name, card, figure, anyRule) => {
    expect(has(`.ds-admin ${figure}`, /font-size:\s*min\(var\(--figure-max\),\s*100cqi \/ var\(--figure-em/)).toBe(true);
    expect(has(`.ds-admin ${figure}`, /--figure-max:/)).toBe(true);
    // The same card rules are repeated across the stylesheet and the last one wins,
    // so from the point where a card starts sizing its figure, every rule has to.
    const from = rules.findIndex((r) => /container-type:\s*inline-size/.test(r.body) && new RegExp(`\\${card}(?![\\w-])`).test(r.selector));
    expect(from).toBeGreaterThan(-1);
    for (const { selector, body } of rules.slice(from).filter((r) => anyRule.test(r.selector) && /(?:^|[;\s])font(?:-size)?:/.test(r.body))) {
      expect(body, selector).toMatch(/cqi[^;]*\/ var\(--figure-em/);
    }
  });

  // Counts always fit; money and dates are what outgrow a card.
  const LONG = /\bval:[^\n]*fmt(?:Naira|Date)\(|kpi-val">\{fmt(?:Naira|Date)\(/;
  const rows = screens.filter(([, src]) => LONG.test(src));
  it('finds the screens that show money or dates in stat cards', () => expect(rows.length).toBeGreaterThan(10));
  it.each(rows)('%s passes its figures to the row', (_file, src) => {
    for (const [row] of src.matchAll(/className="kpis[^>]*>/g)) expect(row).toContain('style={figureFit(');
  });

  const heroes = screens.filter(([, src]) => /className="(?:balance|payout)"/.test(src));
  it('finds the balance and payout cards', () => expect(heroes.length).toBeGreaterThan(2));
  it.each(heroes)('%s passes its headline amount', (_file, src) => {
    for (const [amount] of src.matchAll(/className="amt"[^>]*>/g)) expect(amount).toContain('style={figureFit(');
  });

  it('the gym’s plan cards pass their prices', () => {
    const pricing = screens.find(([file]) => file.endsWith(join('admin', 'pricing', 'page.tsx')));
    expect(pricing?.[1]).toContain('className="plans" style={figureFit(');
  });
});

// A table wider than its panel scrolls sideways, and the panel's edge used to cut
// through the amounts: "₦25,000" read as "₦25,00". The column with the amounts is
// marked .pin, heading and cells, and globals.css keeps it whole and in view.
describe('amounts in tables stay whole', () => {
  const cells = (row: string, tag: 'td' | 'th') => [...row.matchAll(new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, 'g'))]
    .map(([, attrs, body = '']) => ({ body, money: /\bnaira\b/.test(attrs) || /fmtNaira\(|₦/.test(body), pinned: /\bpin\b/.test(attrs) }));
  const files = [...screens, ...sources('components')].map(([file, src]) => {
    const rows = [...src.matchAll(/<tr\b[\s\S]*?<\/tr>/g)].map(([row]) => row);
    return [
      file,
      rows.map((r) => cells(r, 'td')).filter((r) => r.some((c) => c.money)),
      rows.map((r) => cells(r, 'th')).filter((r) => r.some((c) => c.pinned)),
    ] as const;
  }).filter(([, rows]) => rows.length > 0);

  it('finds the tables with money in them', () => expect(files.flatMap(([, rows]) => rows).length).toBeGreaterThan(10));
  it.each(files)('%s pins its amounts', (_file, rows, headings) => {
    expect(headings.length, 'tables with a pinned heading').toBe(rows.length);
    rows.forEach((row, i) => {
      const amount = row.map((c) => c.money).lastIndexOf(true);
      expect(row.flatMap((c, at) => (c.pinned ? [at] : []))).toEqual([amount]);
      expect(headings[i].flatMap((c, at) => (c.pinned ? [at] : []))).toEqual([amount]);
      expect(headings[i][amount].body).toMatch(/amount|price|value|commission/i);
    });
  });

  it('the stylesheet keeps that column in view, and small print from widening the others', () => {
    // The last rule wins, and this stylesheet repeats itself.
    const last = (selector: string, property: string) => rules.filter((r) => r.selector.split(/,\s*/).includes(selector))
      .flatMap((r) => [...r.body.matchAll(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+)`, 'g'))]).at(-1)?.[1].trim();
    expect(['position', 'left', 'right'].map((p) => last('.ds-admin .tbl-scroll .pin', p))).toEqual(['sticky', '0', '0']);
    expect(last('.ds-admin .tbl-scroll:has(.pin)', 'container-type')).toBe('inline-size');
    expect(last('.ds-admin .tbl-scroll:has(.pin) > table', 'min-width')).toBe('0');
    expect(last('.ds-admin .tbl-scroll:has(.pin) td:first-child small', '-webkit-line-clamp')).toBe('1');
    expect(last('.ds-admin .tbl-scroll:has(.pin) td:first-child small', 'word-break')).toBe('break-all');
    expect(last('.ds-admin .tbl-scroll:has(.pin) td.pin small', 'contain')).toBe('inline-size');
  });
});
