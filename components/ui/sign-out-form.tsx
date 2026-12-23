import type { ComponentProps } from 'react';
import { signOut } from '@/lib/auth/actions';
import { ActionForm } from '@/components/ui/action-form';

/** Wraps any "Sign out" button. Says so if signing out could not be confirmed:
 *  on a shared front-desk computer that matters more than the error itself. */
export function SignOutForm(props: Omit<ComponentProps<typeof ActionForm>, 'action' | 'ifUnanswered'>) {
  return <ActionForm {...props} action={signOut} ifUnanswered="You may still be signed in." />;
}
