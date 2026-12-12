import { describe, expect, it } from 'vitest';
import { flowJson, withScreenFlags } from '@/lib/whatsapp/flow-json';

// An empty TextBody still takes up a line in a WhatsApp Flow, so the per-screen
// error and notice lines are hidden through `visible`, bound to booleans that
// withScreenFlags() adds. If a screen binds `visible` to a flag it does not
// declare, Meta refuses the whole Flow on upload; if the payload omits the
// flag, the client shows a broken screen. These tests keep the three in step.

type Node = { type?: string; text?: string; visible?: string; children?: Node[] };

function walk(nodes: readonly Node[], out: Node[] = []): Node[] {
  for (const n of nodes) {
    out.push(n);
    if (n.children) walk(n.children, out);
  }
  return out;
}

describe('withScreenFlags', () => {
  it('marks an empty error and notice as hidden', () => {
    expect(withScreenFlags({ email: 'a@b.co', error: '', notice: '' })).toEqual({
      email: 'a@b.co', error: '', notice: '', has_error: false, has_notice: false,
    });
  });

  it('marks a real error and notice as shown', () => {
    expect(withScreenFlags({ error: 'Wrong code.', notice: 'Sent again.' })).toMatchObject({
      has_error: true, has_notice: true,
    });
  });

  it('treats whitespace as nothing to show', () => {
    expect(withScreenFlags({ error: '   ' }).has_error).toBe(false);
  });

  it('adds no flag for a field the payload does not carry', () => {
    expect(withScreenFlags({ headline: 'All set', detail: '' })).toEqual({ headline: 'All set', detail: '' });
  });
});

describe('Flow layout', () => {
  for (const screen of flowJson.screens) {
    const nodes = walk(screen.layout.children as readonly Node[]);
    const data = screen.data as Record<string, { type: string }>;

    it(`${screen.id}: every visible binding names a declared boolean`, () => {
      for (const n of nodes.filter((x) => x.visible !== undefined)) {
        const key = /^\$\{data\.(\w+)\}$/.exec(n.visible ?? '')?.[1];
        expect(key, `bad visible binding on ${screen.id}`).toBeDefined();
        expect(data[key!]?.type).toBe('boolean');
      }
    });

    it(`${screen.id}: the error and notice lines are hidden when empty`, () => {
      for (const field of ['error', 'notice']) {
        const line = nodes.find((n) => n.text === `\${data.${field}}`);
        if (!line) continue;
        expect(line.visible).toBe(`\${data.has_${field}}`);
      }
    });
  }
});
