import Link from 'next/link';
import type { Metadata } from 'next';
import { MarketingFooter, MarketingNav } from '@/components/marketing/chrome';
import { BreadcrumbLd } from '@/components/marketing/breadcrumb-ld';
import { GUIDES } from './guide-content';
import './guides.css';

export const metadata: Metadata = {
  title: 'Gym Management Guides for Nigerian Gyms',
  description: 'Practical guides for running a gym in Nigeria: member renewals, QR attendance, online membership payments and the workflows behind them.',
  alternates: { canonical: '/guides' },
  openGraph: {
    title: 'Gym Management Guides for Nigerian Gyms · GymFlow',
    description: 'Practical guides for running a gym in Nigeria: member renewals, QR attendance and online membership payments.',
    url: '/guides',
    images: [{ url: '/images/og.png', width: 1200, height: 630, alt: 'GymFlow guides for gym owners' }],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Gym Management Guides for Nigerian Gyms · GymFlow',
    description: 'Practical guides for running a gym in Nigeria: member renewals, QR attendance and online membership payments.',
    images: ['/images/og.png'],
  },
};

export default function GuidesPage() {
  return (
    <>
      <BreadcrumbLd name="Guides" path="/guides" />
      <MarketingNav cur="guides" />
      <main id="main-content" className="gf-guides-page">
        <header className="gf-guide-hero">
          <div className="wrap">
            <p className="gf-guide-kicker">GymFlow field guides</p>
            <h1>Practical guides for running a gym in Nigeria.</h1>
            <p className="gf-guide-intro">Clear steps for the work behind a good member experience: renewals, attendance, payments and the front-desk process that connects them.</p>
          </div>
        </header>

        <section className="blk">
          <div className="wrap">
            <div className="sec-head gf-guide-list-head">
              <p className="gf-guide-kicker">Start with a current challenge</p>
              <h2>Make the day-to-day easier to manage.</h2>
              <p>Each guide includes a checklist you can adapt to your gym, whether you run one location or a growing team.</p>
            </div>
            <div className="gf-guide-grid">
              {GUIDES.map((guide, index) => (
                <article className="gf-guide-card" key={guide.slug}>
                  <span className="gf-guide-number">0{index + 1}</span>
                  <p className="gf-guide-card-tag">{index === 0 ? 'Members and renewals' : index === 1 ? 'Attendance and access' : 'Payments and records'}</p>
                  <h2><Link href={`/guides/${guide.slug}`}>{guide.title}</Link></h2>
                  <p>{guide.summary}</p>
                  <Link className="gf-guide-read" href={`/guides/${guide.slug}`}>Read the guide <span aria-hidden="true">→</span></Link>
                </article>
              ))}
            </div>
            <div className="gf-guide-hub-next">
              <div>
                <h2>See how the tools fit together.</h2>
                <p>Explore member management, payments, check-ins and staff workflows in GymFlow.</p>
              </div>
              <Link href="/features" className="gf-btn gf-btn-primary">Explore GymFlow features</Link>
            </div>
          </div>
        </section>
      </main>
      <MarketingFooter />
    </>
  );
}
