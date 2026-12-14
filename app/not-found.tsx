import { NotFoundPanel } from '@/components/not-found-panel';

export const metadata = { title: 'Page not found' };

// Custom 404 for unmatched URLs and for notFound() outside the portals (the
// portals have their own, which render inside their shell). It is the page's
// only landmark here, so it carries the skip link's #main-content target.
export default function NotFound() {
  return (
    <main id="main-content">
      <NotFoundPanel />
    </main>
  );
}
