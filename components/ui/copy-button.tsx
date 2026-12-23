'use client';

import { useState } from 'react';
import { Check, Copy } from 'lucide-react';

// The async Clipboard API is missing outside https and can be refused, so
// there is an older way to fall back on.
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* try the older way */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.focus(); ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}

/** Copies `value`, and says whether that worked. */
export function CopyButton({ value, label }: { value: string; label: string }) {
  const [result, setResult] = useState<'Copied' | 'Couldn’t copy' | null>(null);
  return (
    <>
      <button
        type="button"
        className="gf-btn gf-btn-secondary gf-btn-sm"
        onClick={async () => {
          setResult(await copyText(value) ? 'Copied' : 'Couldn’t copy');
          setTimeout(() => setResult(null), 2000);
        }}
      >
        {result === 'Copied' ? <Check size={13} strokeWidth={2.4} aria-hidden /> : <Copy size={13} strokeWidth={2} aria-hidden />} {result ?? label}
      </button>
      <span className="sr-only" role="status">{result}</span>
    </>
  );
}
