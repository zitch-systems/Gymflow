'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Re-renders the current server page on an interval. Used by the staff
 * check-in screen to keep the live WhatsApp door QR current: its token changes
 * every few minutes (lib/whatsapp/checkin.ts), so a screen left open at
 * reception has to pick up the new one on its own.
 *
 * Pauses while the tab is hidden, and refreshes once on return, so a laptop
 * that was asleep shows a valid code the moment it is looked at.
 */
export function AutoRefresh({ seconds }: { seconds: number }) {
  const router = useRouter();
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') router.refresh(); };
    const id = setInterval(tick, Math.max(15, seconds) * 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [router, seconds]);
  return null;
}
