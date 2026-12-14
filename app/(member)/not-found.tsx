import { NotFoundPanel } from '@/components/not-found-panel';

export const metadata = { title: 'Page not found' };

// notFound() inside the member app (an unknown class or receipt) renders here,
// within the member shell and its <main>, and leads back to the dashboard.
export default function MemberNotFound() {
  return <NotFoundPanel href="/dashboard" cta="Back to dashboard" inShell />;
}
