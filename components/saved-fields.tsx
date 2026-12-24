'use client';

import type { ComponentProps } from 'react';

// Fields for a form that stays open once it has been saved.
//
// React then puts the form back to its first values. It keeps those up to date
// for text boxes, but not for a drop-down, nor for a tick-box or radio button
// whose choice the page holds. Those went back to the choice the page opened
// with, and the next save sent that one.

/** A drop-down that starts from what is saved, and afresh when that changes. */
export function SavedSelect({ saved, ...props }: { saved: string } & Omit<ComponentProps<'select'>, 'value' | 'defaultValue'>) {
  return <select key={saved} defaultValue={saved} {...props} />;
}

/** A drop-down whose choice the page holds. */
export function HeldSelect({ value, ...props }: { value: string } & Omit<ComponentProps<'select'>, 'value' | 'defaultValue' | 'ref'>) {
  return (
    <select {...props} value={value} ref={(select) => {
      for (const option of select?.options ?? []) option.defaultSelected = option.value === value;
    }} />
  );
}

/** A tick-box or radio button whose choice the page holds. */
export function HeldTick({ checked, ...props }: { checked: boolean } & Omit<ComponentProps<'input'>, 'checked' | 'defaultChecked' | 'ref'>) {
  return <input {...props} checked={checked} ref={(box) => { if (box) box.defaultChecked = checked; }} />;
}
