import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// Supabase reports a failed query in the result instead of throwing. Code that
// looks only at `data` therefore turns an outage into an answer: "no payments
// yet", "member not found", made-up opening hours. Pages read through
// lib/load.ts, which throws or says "unknown"; anything else has to look at
// `error` itself. This finds the reads that do neither.
//
// A failed write is just as quiet: "Stop reminders" answered "Done" when nothing
// had been saved. This also finds the writes whose result is dropped.

const ROOT = path.resolve(__dirname, '..');
const CHECKED_BY_HELPER = new Set(['load', 'loadAll', 'loadExtra', 'loadPage', 'readBoundedPages', 'everyRow', 'save', 'saveExtra']);
const WRITES = new Set(['insert', 'update', 'upsert', 'delete', 'rpc', 'remove', 'upload', 'createUser', 'updateUserById', 'deleteUser']);

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(rel);
    return /\.tsx?$/.test(entry.name) ? [rel] : [];
  });
}

/** The table or function `node` reads with nothing checking the result, if any. */
function unchecked(node: ts.Node): string | null {
  if (ts.isCallExpression(node)) {
    const { expression: called, arguments: [first] } = node;
    if (ts.isIdentifier(called) && CHECKED_BY_HELPER.has(called.text)) return null;
    if (ts.isPropertyAccessExpression(called) && ['from', 'rpc'].includes(called.name.text)
      && first && ts.isStringLiteral(first) && !called.expression.getText().endsWith('storage')) return first.text;
  }
  return ts.forEachChild(node, unchecked) ?? null;
}

/** Whether what a read is bound to ever has its `error` looked at. */
function looksAtError(name: ts.BindingName, source: string): boolean {
  if (ts.isObjectBindingPattern(name)) {
    const taken = name.elements.map((e) => (e.propertyName ?? e.name).getText());
    return taken.includes('error') || !taken.some((n) => n === 'data' || n === 'count');
  }
  if (!ts.isIdentifier(name)) return true;
  // Handed on whole, or read further down.
  return new RegExp(`\\b${name.text}\\??\\.error\\b|\\berror\\b[^;\\n]*=\\s*${name.text}\\b`).test(source)
    || !new RegExp(`\\b${name.text}\\??\\.(?:data|count)\\b`).test(source);
}

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const parse = (file: string, source: string) =>
  ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** Every name in a chain of calls: db.from('x').delete().eq() is eq, delete, from, db. */
function chain(node: ts.Node): string[] {
  if (ts.isCallExpression(node) || ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isVoidExpression(node)) {
    return chain(node.expression);
  }
  if (ts.isPropertyAccessExpression(node)) return [node.name.text, ...chain(node.expression)];
  return ts.isIdentifier(node) ? [node.text] : [];
}

/** Writes to the database, the file store or the accounts that stand on their own. */
export function droppedWrites(file: string, source = read(file)): string[] {
  const tree = parse(file, source);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isExpressionStatement(node)) {
      const names = chain(node.expression);
      const write = names.find((n) => WRITES.has(n));
      if (write && names.some((n) => ['from', 'rpc', 'auth'].includes(n))) {
        found.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${write}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

export function ignoredReads(file: string, source = read(file)): string[] {
  const tree = parse(file, source);
  const found: string[] = [];
  const report = (node: ts.Node, table: string) =>
    found.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${table}`);

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isAwaitExpression(node.initializer)) {
      const read = node.initializer.expression;
      const list = ts.isCallExpression(read) && /^Promise\.all$/.test(read.expression.getText()) ? read.arguments[0] : null;
      if (list && ts.isArrayLiteralExpression(list) && ts.isArrayBindingPattern(node.name)) {
        node.name.elements.forEach((el, i) => {
          const item = list.elements[i];
          if (!item || !ts.isBindingElement(el)) return;
          const table = unchecked(item);
          if (table && !looksAtError(el.name, source)) report(el, table);
        });
      } else if (!list) {
        const table = unchecked(read);
        if (table && !looksAtError(node.name, source)) report(node, table);
      }
    }
    // (await db.from('x').select()).data
    if (ts.isPropertyAccessExpression(node) && ['data', 'count'].includes(node.name.text)
      && ts.isParenthesizedExpression(node.expression) && ts.isAwaitExpression(node.expression.expression)) {
      const table = unchecked(node.expression.expression.expression);
      if (table) report(node, table);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

const FILES = ['app', 'components', 'lib'].flatMap(sourceFiles);

describe('reads that ignore their own failure', () => {
  it('finds every shape of one', () => {
    const at = (source: string) => ignoredReads('sample.ts', source);
    expect(at(`const { data } = await db.from('gyms').select('id');`)).toEqual(['sample.ts:1 gyms']);
    expect(at(`const { count } = await db.from('gyms').select('id', { count: 'exact', head: true });`)).toHaveLength(1);
    expect(at(`const [{ data: a }, b] = await Promise.all([db.from('gyms').select(), db.rpc('totals')]); use(b.data);`))
      .toEqual(['sample.ts:1 gyms', 'sample.ts:1 totals']);
    expect(at(`const res = await db.from('gyms').select('id'); use(res.data);`)).toHaveLength(1);
    expect(at(`const names = (await db.from('gyms').select('name')).data ?? [];`)).toHaveLength(1);
  });

  it('accepts one that is checked, or that goes through a helper', () => {
    const at = (source: string) => ignoredReads('sample.ts', source);
    expect(at(`const { data, error } = await db.from('gyms').select('id');`)).toEqual([]);
    expect(at(`const res = await db.from('gyms').select('id'); if (res.error) throw res.error; use(res.data);`)).toEqual([]);
    expect(at(`const { data } = await load(db.from('gyms').select('id'));`)).toEqual([]);
    expect(at(`const [{ data }] = await loadAll([db.from('gyms').select('id')]);`)).toEqual([]);
    expect(at(`const [a] = await Promise.all([admin ? loadExtra('the gyms', admin.from('gyms').select('id')) : null]); use(a?.data);`)).toEqual([]);
    expect(at(`const { data } = await db.storage.from('logos').download(path);`)).toEqual([]);
    expect(at(`const { error } = await db.from('gyms').update({ name });`)).toEqual([]);
  });

  it('has none left', () => {
    expect(FILES.length).toBeGreaterThan(350);
    expect(FILES.flatMap((f) => ignoredReads(f))).toEqual([]);
  });
});

describe('writes nobody checks', () => {
  it('finds one, awaited or not', () => {
    const at = (source: string) => droppedWrites('sample.ts', source);
    expect(at(`await db.from('gyms').update({ name }).eq('id', id);`)).toEqual(['sample.ts:1 update']);
    expect(at(`void db.from('notices').insert({ body });`)).toEqual(['sample.ts:1 insert']);
    expect(at(`await admin.auth.admin.deleteUser(id);`)).toEqual(['sample.ts:1 deleteUser']);
    expect(at(`await db.storage.from('logos').remove([path]);`)).toEqual(['sample.ts:1 remove']);
    expect(at(`await db.rpc('settle', { id });`)).toEqual(['sample.ts:1 rpc']);
  });

  it('accepts one that is checked, or that goes through a helper', () => {
    const at = (source: string) => droppedWrites('sample.ts', source);
    expect(at(`await save(db.from('gyms').update({ name }).eq('id', id));`)).toEqual([]);
    expect(at(`const { error } = await db.from('gyms').update({ name }).eq('id', id);`)).toEqual([]);
    expect(at(`formData.delete('id'); jar.delete('session');`)).toEqual([]);
  });

  it('has none left', () => { expect(FILES.flatMap((f) => droppedWrites(f))).toEqual([]); });
});
