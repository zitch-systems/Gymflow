import Link from 'next/link';
import { requirePlatformAdmin } from '@/lib/auth/dal';
import { getPlatformSettingsOrThrow } from '@/lib/platform-settings';
import { PLATFORM_PLANS, TRIAL_PLAN } from '@/lib/platform-plans';
import { sa } from '@/lib/superadmin-path';
import { createAdminClient } from '@/lib/supabase/admin';
import { OnboardForm } from './onboard-form';

export const metadata = { title: 'Onboard a gym' };

export default async function SuperOnboard() {
  await requirePlatformAdmin();
  const { defaultCommissionPct: pct, defaultTrialDays: days } = await getPlatformSettingsOrThrow(createAdminClient());

  // This panel used to be four step names with the first one always ticked,
  // whatever the form said.
  const next = [
    'The gym is live at its own address straight away.',
    'The owner gets an email with a temporary password. If they already have a GymFlow account, they keep their own password and you let them know.',
    <>It starts on {pct}% commission {days > 0 ? `and a ${days}-day trial with everything in ${PLATFORM_PLANS[TRIAL_PLAN].name}` : 'with no trial'}, from your <Link href={sa('/settings')}>platform settings</Link>.</>,
    'The owner adds plans, staff and a bank account from their own console.',
  ];

  return (
    <>
      <div className="hdr"><div><span className="pill-plat">Operations</span><h1>Onboard a gym</h1><p>Create a gym and its owner’s account</p></div></div>
      {/* grid2 g-side, not an inline gridTemplateColumns: the inline style had
          no mobile collapse at all — the form was crushed to one-character
          inputs under the side card at phone widths. */}
      <div className="grid2 g-side">
        <OnboardForm />
        <div className="panel">
          <div className="panel-title">What happens next</div>
          <ol style={{ display: 'flex', flexDirection: 'column', gap: 12, margin: '8px 0 0', padding: 0, listStyle: 'none' }}>
            {next.map((text, i) => (
              <li key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: 11, fontSize: '0.86rem', color: 'var(--gf-text-secondary)' }}>
                <span aria-hidden style={{ width: 26, height: 26, borderRadius: 9, display: 'grid', placeItems: 'center', flexShrink: 0, background: 'var(--gf-elevated)', color: 'var(--gf-text-muted)', fontFamily: 'var(--gf-font-display)', fontWeight: 800, fontSize: '0.78rem' }}>{i + 1}</span>
                <span style={{ paddingTop: 3 }}>{text}</span>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </>
  );
}
