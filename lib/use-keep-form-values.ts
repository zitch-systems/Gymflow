'use client';

import { useCallback, useEffect, useRef } from 'react';

type Entries = [string, FormDataEntryValue][];

// React 19 resets every uncontrolled field once a form action finishes, even
// when the action *returns* a validation error. A member who mistyped one
// field then found every other edit wiped back to its saved value. This hook
// snapshots what was submitted and, if the action comes back with an error,
// puts it back. Spread the result on the <form>:
//
//   const keep = useKeepFormValues(state);
//   <form {...keep} action={action}>
//
// Hidden inputs (React's own action fields, ids) and file and password fields
// are never written back: hidden values belong to the render, a file can't be
// restored, and a rejected password is better retyped than echoed.
export function useKeepFormValues(state: { error?: string | null } | null | undefined) {
  const ref = useRef<HTMLFormElement>(null);
  const snapshot = useRef<Entries | null>(null);

  const onSubmitCapture = useCallback(() => {
    if (ref.current) snapshot.current = [...new FormData(ref.current).entries()];
  }, []);

  useEffect(() => {
    const form = ref.current;
    const entries = snapshot.current;
    if (!form || !entries || !state?.error) return;
    restoreFormValues(form, entries);
  }, [state]);

  return { ref, onSubmitCapture };
}

export function restoreFormValues(form: HTMLFormElement, entries: Entries) {
  const byName = new Map<string, string[]>();
  for (const [name, value] of entries) {
    if (typeof value !== 'string') continue;
    byName.set(name, [...(byName.get(name) ?? []), value]);
  }
  for (const el of Array.from(form.elements)) {
    // Disabled fields never reach FormData; leave them as rendered.
    if ((el as HTMLInputElement).disabled) continue;
    if (el instanceof HTMLInputElement) {
      if (!el.name || ['hidden', 'file', 'password', 'submit', 'button', 'reset', 'image'].includes(el.type)) continue;
      const values = byName.get(el.name) ?? [];
      if (el.type === 'checkbox' || el.type === 'radio') el.checked = values.includes(el.value);
      else el.value = values[0] ?? '';
    } else if (el instanceof HTMLTextAreaElement) {
      if (el.name) el.value = byName.get(el.name)?.[0] ?? '';
    } else if (el instanceof HTMLSelectElement) {
      if (!el.name) continue;
      const values = byName.get(el.name) ?? [];
      for (const opt of Array.from(el.options)) opt.selected = values.includes(opt.value);
    }
  }
}
