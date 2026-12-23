import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ Unrecognized: class extends Error {} }));
vi.mock('next/navigation', () => ({
  unstable_isUnrecognizedActionError: (e: unknown) => e instanceof nav.Unrecognized,
  unstable_rethrow: (e: unknown) => { if ((e as { digest?: string } | null)?.digest?.startsWith('NEXT_REDIRECT')) throw e; },
}));

import { callAction } from '@/lib/use-server-action';

const online = (value: boolean) => vi.stubGlobal('navigator', { onLine: value });
const noAnswer = async () => { throw new TypeError('Failed to fetch'); };

describe('a server action that never answered', () => {
  beforeEach(() => online(true));

  it('passes an answer through untouched, errors included', async () => {
    await expect(callAction(async () => ({ ok: true as const, n: 1 }))).resolves.toEqual({ ok: true, n: 1 });
    await expect(callAction(async () => ({ ok: false as const, error: 'No.' }))).resolves.toEqual({ ok: false, error: 'No.' });
  });

  it('says what happened instead of throwing at the error page', async () => {
    const said = async (run: () => Promise<unknown>, o?: { notTwice?: boolean }) => ((await callAction(run, o)) as { error: string }).error;
    expect(await said(noAnswer)).toMatch(/couldn’t reach GymFlow/);
    expect(await said(async () => { throw new nav.Unrecognized('Server Action "x" was not found'); })).toMatch(/updated.*Refresh/);
    const redacted = await said(async () => { throw Object.assign(new Error('omitted in production builds'), { digest: '123' }); });
    expect(redacted).toMatch(/went wrong on our side/);
    expect(redacted).not.toMatch(/production builds/);
  });

  it('does not invite a blind repeat of something that could happen twice', async () => {
    const said = async () => ((await callAction(noAnswer, { notTwice: true })) as { error: string }).error;
    expect(await said()).toMatch(/can’t tell whether this went through/);
    // Unless the device was already offline: then nothing was sent.
    online(false);
    expect(await said()).toMatch(/offline/);
  });

  it('lets a redirect through, because that is how an action moves on', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/launch;307;' });
    await expect(callAction(async () => { throw redirect; })).rejects.toBe(redirect);
  });
});

// The rule only helps if every caller follows it, so it is checked over the
// whole app: a server action reaches the browser through useServerAction,
// callAction or ActionForm, never on its own.
describe('every server action called from the browser', () => {
  const root = join(__dirname, '..');
  const walk = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.tsx') ? [join(dir, e.name)] : []);
  const directive = (path: string, text: string) => {
    const first = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest).statements[0];
    return !!first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === text;
  };
  const serverModule = (spec: string) => {
    if (!spec.startsWith('@/')) return false;
    const path = [`${spec.slice(2)}.ts`, `${spec.slice(2)}.tsx`].map((p) => join(root, p)).find(existsSync);
    return !!path && directive(path, 'use server');
  };

  function bareUses(file: string): string[] {
    const src = ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const client = directive(join(root, file), 'use client');
    const actions = new Set<string>();
    for (const st of src.statements) {
      if (!ts.isImportDeclaration(st) || !serverModule((st.moduleSpecifier as ts.StringLiteral).text)) continue;
      if (st.importClause?.isTypeOnly) continue;
      const named = st.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) for (const el of named.elements) if (!el.isTypeOnly) actions.add(el.name.text);
    }
    const found: string[] = [];
    const covered = (node: ts.Node): boolean => {
      for (let n = node.parent; n; n = n.parent) {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && ['useServerAction', 'callAction'].includes(n.expression.text)) return true;
        if (ts.isJsxAttribute(n)) {
          const tag = n.parent.parent;
          const name = tag.tagName.getText(src);
          // A server component may hand an action to a client component, which
          // this same check then holds to the rule. A plain form may not.
          return name === 'ActionForm' || (!client && name !== 'form' && name !== 'button');
        }
      }
      return !client; // a server component calling its own function: no network
    };
    const visit = (n: ts.Node) => {
      if (ts.isImportDeclaration(n)) return;
      if (ts.isIdentifier(n) && actions.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !covered(n)) {
        found.push(`${file}:${src.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${n.text}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
    return found;
  }

  it('goes through one of the wrappers', () => {
    const files = [...walk('app'), ...walk('components')];
    expect(files.length).toBeGreaterThan(150);
    expect(files.flatMap(bareUses)).toEqual([]);
  });

  it('uses useServerAction rather than React’s own hook', () => {
    const own = [...walk('app'), ...walk('components')].filter((f) => /^import [^;]*\buseActionState\b[^;]*from 'react'/m.test(readFileSync(join(root, f), 'utf8')));
    expect(own).toEqual([]);
  });

  // The first answer with an error isn't the newest: "This member is suspended"
  // stayed on screen after they had been reactivated.
  it('shows its newest answer where buttons share one message line', () => {
    const first = [...walk('app'), ...walk('components')].filter((f) => /\.find\(\((\w+)\) => \1\.(error|message)\)/.test(readFileSync(join(root, f), 'utf8')));
    expect(first).toEqual([]);
  });
});
