import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { MarketingFooter, MarketingNav } from '@/components/marketing/chrome';
import { getGuide, GUIDES } from '../guide-content';
import '../guides.css';

type Props = { params: Promise<{ slug: string }> };

export function generateStaticParams() {
  return GUIDES.map(({ slug }) => ({ slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const guide = getGuide(slug);
  if (!guide) return {};
  return {
    title: guide.title,
    description: guide.description,
    alternates: { canonical: `/guides/${guide.slug}` },
    openGraph: {
      type: 'article',
      title: `${guide.title} · GymFlow`,
      description: guide.description,
      url: `/guides/${guide.slug}`,
      images: [{ url: '/images/og.png', width: 1200, height: 630, alt: 'GymFlow' }],
    },
    twitter: {
      card: 'summary_large_image',
      title: `${guide.title} · GymFlow`,
      description: guide.description,
      images: ['/images/og.png'],
    },
  };
}

function BreadcrumbData({ title, slug }: { title: string; slug: string }) {
  const data = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://www.gymflow.ng/' },
      { '@type': 'ListItem', position: 2, name: 'Guides', item: 'https://www.gymflow.ng/guides' },
      { '@type': 'ListItem', position: 3, name: title, item: `https://www.gymflow.ng/guides/${slug}` },
    ],
  });
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: data }} />;
}

export default async function GuideArticlePage({ params }: Props) {
  const { slug } = await params;
  const guide = getGuide(slug);
  if (!guide) notFound();

  return (
    <>
      <BreadcrumbData title={guide.title} slug={guide.slug} />
      <MarketingNav cur="guides" />
      <main id="main-content" className="gf-guides-page">
        <header className="gf-guide-hero gf-guide-article-hero">
          <div className="wrap">
            <Link href="/guides" className="gf-guide-back">GymFlow guides</Link>
            <p className="gf-guide-kicker">Nigeria · Gym operations</p>
            <h1>{guide.title}</h1>
            <p className="gf-guide-intro">{guide.intro}</p>
          </div>
        </header>
        <div className="wrap gf-guide-article-layout">
          <article className="gf-guide-article">
            {guide.sections.map((section) => (
              <section key={section.heading}>
                <h2>{section.heading}</h2>
                {section.paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
                {section.bullets && (
                  <ul>
                    {section.bullets.map((bullet) => <li key={bullet}>{bullet}</li>)}
                  </ul>
                )}
              </section>
            ))}
          </article>
          <aside className="gf-guide-aside">
            <h2>Explore GymFlow</h2>
            <Link href="/features">Features for gyms</Link>
            <Link href="/pricing">Plans and pricing</Link>
            <Link href="/contact">Talk to the team</Link>
            <p>Want to try it with your team?</p>
            <Link href="/signup" className="gf-btn gf-btn-primary">Start free</Link>
          </aside>
        </div>
        <section className="wrap gf-guide-related" aria-labelledby="related-guides">
          <h2 id="related-guides">More guides for gym operators</h2>
          <div className="gf-guide-related-links">
            {GUIDES.filter((item) => item.slug !== guide.slug).map((item) => (
              <Link key={item.slug} href={`/guides/${item.slug}`}>{item.title} <span aria-hidden="true">→</span></Link>
            ))}
          </div>
        </section>
        <section className="wrap">
          <div className="cta gf-guide-cta">
            <h2>Put your gym’s daily work in one place.</h2>
            <p>See how GymFlow connects member records, payments, attendance and staff workflows.</p>
            <div className="hero-cta">
              <Link href="/signup" className="gf-btn gf-btn-primary gf-btn-lg">Start free</Link>
              <Link href="/features" className="gf-btn gf-btn-outline gf-btn-lg">Explore features</Link>
            </div>
          </div>
        </section>
      </main>
      <MarketingFooter />
    </>
  );
}
