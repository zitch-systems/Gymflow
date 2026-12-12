// Tenant accent handling for the public gym page (GYM-LANDING-BUILD.md §1).
//
// The whole page is themed off ONE value the gym picks. Everything else here
// derives from it, so a gym changes one setting and the page re-skins.

export const DEFAULT_ACCENT = '#11d18b';      // GymFlow emerald, for an un-themed gym
export const DEFAULT_ACCENT_INK = '#06140d';

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Normalise user input to `#rrggbb`, or null if it isn't a hex colour. */
export function normalizeHex(input: string | null | undefined): string | null {
  if (!input) return null;
  const m = HEX.exec(input.trim());
  if (!m) return null;
  const h = m[1].toLowerCase();
  return `#${h.length === 3 ? h.split('').map((c) => c + c).join('') : h}`;
}

function rgb(hex: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

/** WCAG relative luminance. */
export function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const INK_DARK = '#0a0a12';
const INK_LIGHT = '#ffffff';

/** WCAG contrast ratio between two hex colours. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** Readable ink for text/icons sitting ON the accent — whichever of near-black
 *  or white actually has more contrast, not a luminance threshold.
 *
 *  A threshold gets the common gym accents wrong: ember orange #ff7a1a has a
 *  luminance of 0.35, so any midpoint rule picks white — which is 2.6:1 against
 *  the orange and fails WCAG, where near-black is 7.2:1. Measuring both and
 *  taking the winner is the same amount of code and can't be wrong. */
export function inkFor(accent: string): string {
  return contrast(accent, INK_DARK) >= contrast(accent, INK_LIGHT) ? INK_DARK : INK_LIGHT;
}

/** Mix `hex` toward white by `amount` (0–1) — the lighter hover/accent-l tone. */
function lighten(hex: string, amount: number): string {
  const out = rgb(hex).map((v) => Math.round(v + (255 - v) * amount));
  return `#${out.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export type AccentVars = {
  '--accent': string;
  '--accent-l': string;
  '--accent-soft': string;
  '--accent-glow': string;
  '--accent-ink': string;
  /** Text-safe accent shades: the accent itself when it already reads at
   *  4.5:1, otherwise the nearest darker (light theme) or lighter (dark theme)
   *  shade. gym-landing.css picks one per theme as `--accent-text`. */
  '--accent-text-light': string;
  '--accent-text-dark': string;
};

/** The inline custom properties for the server-rendered page wrapper. Set on the
 *  server so there is never a flash of the wrong brand colour. */
export function accentVars(accentColor: string | null | undefined, accentInk: string | null | undefined): AccentVars {
  const accent = normalizeHex(accentColor) ?? DEFAULT_ACCENT;
  const ink = normalizeHex(accentInk) ?? (accent === DEFAULT_ACCENT ? DEFAULT_ACCENT_INK : inkFor(accent));
  return {
    '--accent': accent,
    '--accent-l': lighten(accent, 0.22),
    // rgba rather than 8-digit hex: these two are composited over surfaces in
    // both themes, and the alpha needs to be explicit.
    '--accent-soft': `${accent}21`,
    '--accent-glow': `${accent}52`,
    '--accent-ink': ink,
    // Checked against the accent's own 13% tint over the elevated surface —
    // the darkest background accent text sits on in each theme.
    '--accent-text-light': textFor(accent, mix('#f0f0f7', accent, 0.13)),
    '--accent-text-dark': textFor(accent, mix('#1b1b2b', accent, 0.13)),
  };
}

function mix(hex: string, toward: string, amount: number): string {
  const [a, b] = [rgb(hex), rgb(toward)];
  const out = a.map((v, i) => Math.round(v + (b[i] - v) * amount));
  return `#${out.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** A version of the accent that is readable as TEXT on `surface` — the accent
 *  itself when it already has `min` contrast, otherwise the nearest shade
 *  (darker on a light surface, lighter on a dark one) that reaches it.
 *
 *  Gyms pick bright accents (lime, amber, emerald) that work as fills but sit
 *  around 2:1 as link or icon colour on white. Stepping toward black/white
 *  keeps the hue recognisable instead of falling back to plain body text. */
export function textFor(accent: string, surface: string, min = 4.5): string {
  if (contrast(accent, surface) >= min) return accent;
  const toward = luminance(surface) > 0.5 ? '#000000' : '#ffffff';
  for (let step = 1; step <= 20; step++) {
    const shade = mix(accent, toward, step / 20);
    if (contrast(shade, surface) >= min) return shade;
  }
  return toward;
}

/** Inline custom properties that re-tint the member app (and the gym-branded
 *  login) off the gym's accent. `--gf-brand-ink-*` are the text-safe shades for
 *  each theme; the stylesheet picks one by `data-theme`. They are measured
 *  against the 12% brand tint over the card surface, the least favourable
 *  background brand-coloured text sits on. */
export function memberBrandVars(brandColor: string | null | undefined): Record<string, string> | undefined {
  if (!brandColor) return undefined;
  const hex = normalizeHex(brandColor);
  const vars: Record<string, string> = {
    '--gf-brand': brandColor,
    '--gf-brand-dark': brandColor,
    '--gf-brand-soft': `color-mix(in srgb, ${brandColor} 12%, transparent)`,
    '--gf-brand-glow': `color-mix(in srgb, ${brandColor} 30%, transparent)`,
  };
  if (!hex) return vars;
  return {
    ...vars,
    '--gf-brand-light': lighten(hex, 0.22),
    // Labels on solid brand fills must stay readable on whatever colour the gym picked.
    '--gf-on-brand': inkFor(hex),
    '--gf-brand-ink-light': textFor(hex, mix('#ffffff', hex, 0.12)),
    '--gf-brand-ink-dark': textFor(hex, mix('#1b1b2b', hex, 0.12)),
  };
}
