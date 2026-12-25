import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HeldSelect, HeldTick, SavedSelect } from '@/components/saved-fields';

// React puts a form back to its first values once it has been saved, and never
// tells a drop-down, or a tick-box whose choice the page holds, about a new first
// value. They showed the old choice after every save, and sent it with the next.

const root = resolve(__dirname, '..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');

/** Hands a field to the `ref` React would call. */
const mount = (element: { props: object }, field: object) => (element.props as { ref: (field: object) => void }).ref(field);

describe('a form that stays open once it has been saved', () => {
  it('starts a drop-down afresh when what is saved changes', () => {
    const before = SavedSelect({ saved: 'active' });
    const after = SavedSelect({ saved: 'trial' });
    expect(before.key).not.toBe(after.key);
    expect(after.props).toMatchObject({ defaultValue: 'trial' });
  });

  it('goes back to the choice the page holds', () => {
    const options = [{ value: 'anthropic', defaultSelected: true }, { value: 'google', defaultSelected: false }];
    mount(HeldSelect({ value: 'google' }), { options });
    expect(options.map((option) => option.defaultSelected)).toEqual([false, true]);

    for (const checked of [true, false]) {
      const box = { defaultChecked: !checked };
      mount(HeldTick({ checked }), box);
      expect(box.defaultChecked).toBe(checked);
    }
  });

  /** Files that may use a plain drop-down or tick-box, and why. */
  const PLAIN: Record<string, string> = {
    'app/(superadmin)/superadmin/whatsapp/whatsapp-client.tsx': 'filters a list, saves nothing',
    'components/admin/add-staff-form.tsx': 'starts from a fixed choice',
    'components/admin/class-form.tsx': 'opens another page once saved',
    'components/admin/equipment-form.tsx': 'opens another page once saved',
    'components/admin/expense-form.tsx': 'starts from a fixed choice',
    'components/admin/member-actions.tsx': 'starts from a fixed choice',
    'components/admin/plan-form.tsx': 'opens another page once saved',
    'components/member/profile-form.tsx': 'opens another page once saved',
  };

  it('uses these fields everywhere', () => {
    // An opening tag up to one of its own attributes, past any {…} before it.
    const has = (tag: string, attribute: string) => new RegExp(`<${tag}\\b(?:[^>{]|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*?\\s(?:${attribute})=`);
    const plain = [has('select', 'value|defaultValue'), has('input', 'checked')];
    const files = ['app', 'components'].flatMap((folder) => (readdirSync(join(root, folder), { recursive: true }) as string[])
      .filter((name) => name.endsWith('.tsx')).map((name) => `${folder}/${name}`));
    expect(files.filter((file) => /useServerAction\(/.test(read(file)) && plain.some((tag) => tag.test(read(file)))).sort())
      .toEqual(Object.keys(PLAIN));
  });
});
