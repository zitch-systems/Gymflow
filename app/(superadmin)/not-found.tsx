import { NotFoundPanel } from '@/components/not-found-panel';
import { sa } from '@/lib/superadmin-path';

export const metadata = { title: 'Page not found' };

// notFound() inside the platform console (an unknown gym) renders here, within
// the console shell and its <main>, and leads back to the console overview.
export default function SuperadminNotFound() {
  return <NotFoundPanel href={sa()} cta="Back to overview" inShell />;
}
