import { NotFoundPanel } from '@/components/not-found-panel';

export const metadata = { title: 'Page not found' };

// notFound() inside the gym portal (an unknown member, class or plan) renders
// here, within the admin shell and its <main>, and leads back to the portal.
export default function AdminNotFound() {
  return <NotFoundPanel href="/admin" cta="Back to dashboard" inShell />;
}
