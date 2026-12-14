import { NotFoundPanel } from '@/components/not-found-panel';

export const metadata = { title: 'Page not found' };

// notFound() inside the coach portal (an unknown client) renders here, within
// the coach shell and its <main>, and leads back to the coach home.
export default function CoachNotFound() {
  return <NotFoundPanel href="/coach" cta="Back to coach home" inShell />;
}
