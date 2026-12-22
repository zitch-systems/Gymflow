import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { redirect } from 'next/navigation';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { actionError, UserError } from '@/lib/action-error';

const log = vi.spyOn(console, 'error').mockImplementation(() => {});
beforeEach(() => { log.mockClear(); });

describe('what a person reads when an action fails', () => {
  it('is the message, when it was written for them', () => {
    expect(actionError(new UserError('Member not found in this gym.'))).toBe('Member not found in this gym.');
    expect(log).not.toHaveBeenCalled();
  });

  it('is a request to try again for anything else, with the cause in the log', () => {
    expect(actionError(new Error('missing SUPABASE_SERVICE_ROLE_KEY'))).toBe('Something went wrong. Please try again.');
    expect(log).toHaveBeenCalledWith('[action-error]', expect.stringContaining('missing SUPABASE_SERVICE_ROLE_KEY'));
  });

  it('is what the caller could not do, when it says so', () => {
    expect(actionError(new Error('fetch failed'), 'Couldn’t save the plan. Please try again.')).toBe('Couldn’t save the plan. Please try again.');
  });

  it('keeps email addresses out of the log', () => {
    actionError(new Error('duplicate key: ada@example.com'));
    expect(String(log.mock.calls[0][1])).not.toContain('ada@example.com');
  });

  it('copes with something thrown that is not an error', () => {
    expect(actionError('boom')).toBe('Something went wrong. Please try again.');
    expect(actionError(null)).toBe('Something went wrong. Please try again.');
  });

  it('is nothing when they are being sent to sign in', () => {
    let thrown: unknown;
    try { redirect('/login'); } catch (e) { thrown = e; }
    expect(() => actionError(thrown)).toThrow('NEXT_REDIRECT');
    expect(log).not.toHaveBeenCalled();
  });
});

// The text of an error names our settings, tables and providers. Actions and API
// routes used to answer with it. These look for any that do so again.

const ROOT = path.resolve(__dirname, '..');
const PROVIDERS = /^@\/lib\/(?:paystack|email|sms|whatsapp\/cloud-api)$/;
const NOT_SHOWN = /^(?:console\.\w+|captureServer\w+|logAudit|redactOperationalText|reportProviderProblem|report|saveExtra|friendly\w+|actionError|dataUnavailable)$/;
// Answers in our own words.
const IN_OUR_WORDS = new Set(['resolveAccount']);
// GymFlow's own operators, who need Paystack's words to fix a gym's payouts.
const FOR_OPERATORS = new Set(['lib/actions/gym.ts sub.error', 'lib/actions/platform-gym.ts r.error']);

function files(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return files(rel);
    return /\.tsx?$/.test(entry.name) ? [rel] : [];
  });
}

/** Where a file answers with the text of an error, or with a provider's words. */
export function rawErrorText(file: string, source = fs.readFileSync(path.join(ROOT, file), 'utf8')): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const caught = new Set<string>();
  const fromProvider = new Set<string>();
  const answers = new Set<string>();

  const inner = (node: ts.Node): ts.Node =>
    ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)
      ? inner(node.expression) : node;

  const collect = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.variableDeclaration) caught.add(node.variableDeclaration.name.getText());
    if (ts.isImportDeclaration(node) && PROVIDERS.test((node.moduleSpecifier as ts.StringLiteral).text)
        && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
      for (const { name } of node.importClause.namedBindings.elements) if (!IN_OUR_WORDS.has(name.text)) fromProvider.add(name.text);
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      const made = inner(node.initializer);
      if (ts.isCallExpression(made) && ts.isIdentifier(made.expression) && fromProvider.has(made.expression.text)) answers.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(tree);

  const isShown = (node: ts.Node): boolean => {
    let child = node;
    for (let at = node.parent; at; child = at, at = at.parent) {
      if (ts.isCallExpression(at) && NOT_SHOWN.test(at.expression.getText())) return false;
      if (ts.isNewExpression(at) && at.expression.getText() === 'UserError') return true;
      if (ts.isConditionalExpression(at) && at.condition === child) return false;
      if (ts.isIfStatement(at)) return false;
      if (ts.isThrowStatement(at)) return false;
      if (ts.isStatement(at)) break;
    }
    // `if (error instanceof SomethingOfOurs) return error.message`
    for (let at = node.parent; at; at = at.parent) {
      if (ts.isIfStatement(at) && /instanceof/.test(at.expression.getText())) return false;
    }
    return true;
  };

  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node)) {
      const of = inner(node.expression);
      const name = ts.isIdentifier(of) ? of.text : '';
      const raw = node.name.text === 'message' ? caught.has(name) || /^(?:error|err|e)$|Error$/.test(name)
        : node.name.text === 'error' && answers.has(name);
      if (raw && isShown(node)) found.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

describe('answers that give away an error’s own text', () => {
  const at = (source: string) => rawErrorText('sample.ts', source).map((f) => f.replace('sample.ts:', ''));

  it('finds every shape of one', () => {
    expect(at(`try { go(); } catch (e) { return { ok: false, error: (e as Error).message }; }`)).toEqual(['1 (e as Error).message']);
    expect(at(`const { error } = await db.from('gyms').update({ name }); if (error) return { error: error.message };`)).toEqual(['1 error.message']);
    expect(at(`const { error: linkError } = await db.from('links').insert(row); return FAIL(linkError?.message ?? 'No.');`)).toHaveLength(1);
    expect(at(`try { go(); } catch (e) { throw new UserError((e as Error).message); }`)).toHaveLength(1);
    expect(at(`import { initTransaction } from '@/lib/paystack';\nconst res = await initTransaction(params); return { error: res.error };`)).toEqual(['2 res.error']);
  });

  it('accepts one that is logged, thrown on, or ours', () => {
    expect(at(`try { go(); } catch (e) { console.error('[x]', (e as Error).message); return { error: actionError(e) }; }`)).toEqual([]);
    expect(at(`if (error) throw new Error(error.message);`)).toEqual([]);
    expect(at(`if (error) return { error: friendlyDbError({ message: error.message }) };`)).toEqual([]);
    expect(at(`return error.message.includes('duplicate') ? 'Already there.' : 'Try again.';`)).toEqual([]);
    expect(at(`if (error instanceof WaiverChangedError) return { error: error.message };`)).toEqual([]);
    expect(at(`import { initTransaction } from '@/lib/paystack';\nconst res = await initTransaction(params); await reportProviderProblem('no checkout', res.error);`)).toEqual([]);
  });

  it('has none left', () => {
    const answering = [...files('lib/actions'), 'lib/auth/actions.ts', ...files('app').filter((f) => !/^app\/api\/(?!app\/)/.test(f)), ...files('components')];
    expect(answering.length).toBeGreaterThan(200);
    const found = answering.flatMap((f) => rawErrorText(f)).filter((f) => !FOR_OPERATORS.has(f.replace(/:\d+/, '')));
    expect(found).toEqual([]);
  });
});
