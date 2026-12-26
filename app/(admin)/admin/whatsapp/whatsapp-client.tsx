'use client';

import { useEffect, useRef, useState } from 'react';
import {
  LayoutDashboard, Users, Settings as SettingsIcon, Bot, KeyRound, UserCheck2,
  MessagesSquare, Wallet, Send,
} from 'lucide-react';
import {
  saveWhatsAppSettings, saveAiSettings, clearAiKey, replyToContact, loadContactMessages,
  type WhatsAppSaveState, type WhatsAppMessageRow,
} from '@/lib/actions/whatsapp';
import { HeldSelect } from '@/components/saved-fields';
import { providerUsable, dialectFor } from '@/lib/ai/dialects';
import { formatWaId } from '@/lib/whatsapp/phone';
import { fmtDateTime } from '@/lib/format';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { callAction, useServerAction } from '@/lib/use-server-action';

const INIT: WhatsAppSaveState = { ok: false, error: null };

const NAV = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'members', label: 'Members', icon: Users },
  { id: 'settings', label: 'Settings', icon: SettingsIcon },
  { id: 'ai', label: 'AI assistant', icon: Bot },
] as const;

// Which server env vars this channel depends on. Booleans come from the server
// page (see app/(admin)/admin/whatsapp/page.tsx). Gym owners can't set server
// configuration, so the Overview groups these into the member-facing features
// they power (CHANNEL_FEATURES below) instead of listing variable names; the
// per-variable view lives on the superadmin WhatsApp page.
type EnvKey =
  | 'WHATSAPP_ACCESS_TOKEN' | 'WHATSAPP_PHONE_NUMBER_ID' | 'META_APP_SECRET'
  | 'WHATSAPP_FLOW_ID' | 'WHATSAPP_FLOW_PRIVATE_KEY' | 'SECRETS_ENCRYPTION_KEY';
export type EnvStatus = Record<EnvKey, boolean>;

const CHANNEL_FEATURES: { label: string; hint: string; icon: typeof KeyRound; needs: EnvKey[] }[] = [
  {
    label: 'Member messaging',
    hint: 'Members message your number and get replies, reminders and receipts.',
    icon: MessagesSquare,
    needs: ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'META_APP_SECRET'],
  },
  {
    label: 'Join and sign in from the chat',
    hint: 'New members sign up, and existing ones sign in, without leaving WhatsApp.',
    icon: UserCheck2,
    needs: ['WHATSAPP_FLOW_ID', 'WHATSAPP_FLOW_PRIVATE_KEY'],
  },
  {
    label: 'Your own AI key',
    hint: 'Lets you use your own AI provider key, stored encrypted.',
    icon: KeyRound,
    needs: ['SECRETS_ENCRYPTION_KEY'],
  },
];

export type ContactRow = {
  id: string;
  waId: string;
  displayName: string | null;
  profileName: string | null;
  profileEmail: string | null;
  linked: boolean;
  optedIn: boolean;
  blocked: boolean;
  lastMessageAt: string | null;
};

export type AiProviderRow = {
  slug: string;
  name: string;
  models: string[];
  defaultModel: string | null;
  docsUrl: string | null;
  /** GymFlow has a key for it, so a gym doesn't need one of its own. */
  gymflowKey: boolean;
};

export type WhatsAppSettingsData = {
  enabled: boolean;
  supportPhone: string | null;
  appHomeUrl: string | null;
  welcomeMessage: string | null;
  qrCheckinEnabled: boolean;
  qrRotating: boolean;
};

export type AiSettingsData = {
  providerSlug: string | null;
  model: string | null;
  systemPrompt: string | null;
  temperature: number;
  maxTokens: number;
  enabled: boolean;
  /** Why members get no answers although it is on. */
  problem: string | null;
  monthlyTokenCap: number;
  /** This month so far, and the cap that really applies to it (0 for none):
   *  `ceiling` is the most any gym can use on GymFlow's key, null on its own. */
  usage: { tokens: number; cap: number; ceiling: number | null };
};

export type WhatsAppKpis = { totalContacts: number; linkedContacts: number; messages7d: number; pendingIntents: number };

export function WhatsAppClient({
  gymName, gymPhone, kpis, env, contacts, whatsappSettings, aiSettings, providers, hasGymKey, secretsReady,
}: {
  gymName: string;
  gymPhone: string | null;
  kpis: WhatsAppKpis;
  env: EnvStatus;
  contacts: ContactRow[];
  whatsappSettings: WhatsAppSettingsData;
  aiSettings: AiSettingsData;
  providers: AiProviderRow[];
  hasGymKey: boolean;
  secretsReady: boolean;
}) {
  const [sec, setSec] = useState<(typeof NAV)[number]['id']>('overview');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  return (
    <>
      <div className="page-h"><div><h1>WhatsApp</h1><p>{gymName} · member chat, replies and the AI assistant behind them</p></div></div>

      <div className="set-wrap">
        <nav className="subnav" aria-label="WhatsApp sections">
          {NAV.map((n) => {
            const Icon = n.icon;
            return (
              <button type="button" key={n.id} className={sec === n.id ? 'on' : undefined} onClick={() => setSec(n.id)} aria-current={sec === n.id ? 'true' : undefined}>
                <Icon strokeWidth={1.75} /> {n.label}
              </button>
            );
          })}
        </nav>

        <div>
          {sec === 'overview' && <OverviewTab kpis={kpis} env={env} />}

          {sec === 'members' && (
            <MembersTab contacts={contacts} selectedId={selectedId} onSelect={setSelectedId} />
          )}

          {sec === 'settings' && <SettingsTab gymPhone={gymPhone} initial={whatsappSettings} />}

          {sec === 'ai' && (
            <AiTab initial={aiSettings} providers={providers} hasGymKey={hasGymKey} secretsReady={secretsReady} />
          )}
        </div>
      </div>
    </>
  );
}

// ── Overview ─────────────────────────────────────────────────────────────────
function OverviewTab({ kpis, env }: { kpis: WhatsAppKpis; env: EnvStatus }) {
  const KPIS = [
    { icon: Users, bg: '#4080ff1f', fg: '#4080ff', val: kpis.totalContacts, lbl: 'WhatsApp contacts' },
    { icon: UserCheck2, bg: '#11d18b1f', fg: '#11d18b', val: kpis.linkedContacts, lbl: 'Linked to a member account' },
    { icon: MessagesSquare, bg: '#c6f24e1f', fg: '#a8d92e', val: kpis.messages7d, lbl: 'Messages, last 7 days' },
    { icon: Wallet, bg: '#ffb0201f', fg: '#ffb020', val: kpis.pendingIntents, lbl: 'Pending payment intents' },
  ];
  return (
    <section className="sec on">
      <div className="kpis" style={{ marginBottom: 16 }}>
        {KPIS.map((k) => {
          const Icon = k.icon;
          return (
            <div className="kpi" key={k.lbl}>
              <div className="kpi-top"><div className="kpi-ic" style={{ background: k.bg, color: k.fg }}><Icon strokeWidth={1.9} /></div></div>
              <div className="kpi-val">{k.val}</div>
              <div className="kpi-lbl">{k.lbl}</div>
            </div>
          );
        })}
      </div>

      <div className="panel">
        <div className="panel-title">Channel status</div>
        <div className="panel-desc">GymFlow runs the WhatsApp connection for your gym. Anything not ready yet is being set up on our side — there’s nothing for you to configure here.</div>
        {CHANNEL_FEATURES.map((f) => {
          const ready = f.needs.every((k) => env[k]);
          const Icon = f.icon;
          return (
            <div className="integ" key={f.label}>
              <div className="ig" style={{ background: 'var(--gf-elevated)', color: 'var(--gf-text-secondary)' }}><Icon strokeWidth={1.75} /></div>
              <div className="m"><strong>{f.label}</strong><small>{f.hint}</small></div>
              <span className={`gf-badge ${ready ? 'gf-badge-success' : 'gf-badge-neutral'}`}><span className="gf-dot" />{ready ? 'Ready' : 'Setting up'}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// ── Members ──────────────────────────────────────────────────────────────────
function MembersTab({ contacts, selectedId, onSelect }: { contacts: ContactRow[]; selectedId: string | null; onSelect: (id: string | null) => void }) {
  const selected = contacts.find((c) => c.id === selectedId) ?? null;
  return (
    <section className="sec on">
      <div className="panel">
        <div className="panel-title">Conversations</div>
        <div className="panel-desc">Everyone who has messaged this gym on WhatsApp — {contacts.length} contact{contacts.length === 1 ? '' : 's'}.</div>
        {contacts.length === 0 ? (
          <div className="empty sm"><h2>No conversations yet</h2><p>Contacts appear here once a member messages your WhatsApp number.</p></div>
        ) : (
          <div className="gf-table-wrap">
            <table className="gf-table">
              <thead>
                <tr>
                  <th>Name</th><th>Phone</th><th>Linked account</th><th>Opted in</th><th>Last message</th><th><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {contacts.map((c) => {
                  const name = c.profileName || c.displayName || formatWaId(c.waId);
                  const isSelected = c.id === selectedId;
                  return (
                    <tr key={c.id} style={isSelected ? { background: 'var(--gf-elevated)' } : undefined}>
                      <td>{name}</td>
                      <td>{formatWaId(c.waId)}</td>
                      <td><span className={`gf-badge ${c.linked ? 'gf-badge-success' : 'gf-badge-neutral'}`}>{c.linked ? 'Yes' : 'No'}</span></td>
                      <td><span className={`gf-badge ${c.optedIn ? 'gf-badge-success' : 'gf-badge-neutral'}`}>{c.optedIn ? 'Yes' : 'No'}</span></td>
                      <td>{fmtDateTime(c.lastMessageAt)}</td>
                      <td>
                        <button
                          type="button"
                          className="gf-btn gf-btn-secondary gf-btn-sm"
                          onClick={() => onSelect(isSelected ? null : c.id)}
                        >
                          {isSelected ? 'Hide chat' : 'View chat'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selected && (
        <ContactChat
          key={selected.id}
          contactId={selected.id}
          label={selected.profileName || selected.displayName || formatWaId(selected.waId)}
        />
      )}
    </section>
  );
}

// Owns its own message list + reply form, keyed by contactId in the parent so
// switching contacts remounts it fresh — a stale transcript or a leftover
// "24-hour window closed" error from the PREVIOUS conversation never bleeds
// into the next one.
function ContactChat({ contactId, label }: { contactId: string; label: string }) {
  const [messages, setMessages] = useState<WhatsAppMessageRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [replyState, replyAction, replyPending] = useServerAction(replyToContact, INIT, { notTwice: true });
  const keep = useKeepFormValues(replyState);
  const wasPending = useRef(false);

  // contactId is only ever the one this instance was mounted with — the
  // parent remounts ContactChat (via `key={selected.id}`) on every switch —
  // so this fetch runs exactly once per conversation and messages/loadError
  // are already at their fresh initial values with nothing to reset first.
  useEffect(() => {
    let live = true;
    callAction(() => loadContactMessages(contactId)).then((res) => {
      if (!live) return;
      if (res.ok) setMessages(res.messages); else setLoadError(res.error);
    });
    return () => { live = false; };
  }, [contactId]);

  // A submit just finished successfully — pull the transcript again so the
  // staff reply that was just sent shows up. React empties the textarea itself.
  useEffect(() => {
    if (wasPending.current && !replyPending && replyState.ok) {
      callAction(() => loadContactMessages(contactId))
        .then((res) => { if (res.ok) setMessages(res.messages); else setLoadError(res.error); });
    }
    wasPending.current = replyPending;
  }, [replyPending, replyState, contactId]);

  return (
    <div className="panel" style={{ marginTop: 16 }}>
      <div className="panel-title">{label}</div>
      <div className="panel-desc">Last 50 messages.</div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 380, overflowY: 'auto', padding: '4px 2px', marginBottom: 14 }}>
        {messages === null && !loadError && <div style={{ color: 'var(--gf-text-muted)', fontSize: '0.85rem' }}>Loading…</div>}
        {loadError && <div style={{ color: 'var(--gf-danger)', fontSize: '0.85rem' }}>{loadError}</div>}
        {messages && messages.length === 0 && <div style={{ color: 'var(--gf-text-muted)', fontSize: '0.85rem' }}>No messages yet.</div>}
        {messages?.map((m) => {
          const inbound = m.direction === 'inbound';
          return (
            <div key={m.id} style={{ display: 'flex', justifyContent: inbound ? 'flex-start' : 'flex-end' }}>
              <div style={{
                maxWidth: '72%', padding: '8px 12px', borderRadius: 14,
                background: inbound ? 'var(--gf-elevated)' : 'var(--gf-brand-soft)',
                border: '1px solid var(--gf-border)',
              }}>
                <div style={{ fontSize: '0.92rem', whiteSpace: 'pre-wrap', color: 'var(--gf-text)' }}>
                  {m.body || <em style={{ color: 'var(--gf-text-muted)' }}>[{m.kind}]</em>}
                </div>
                <div style={{ fontSize: '0.68rem', color: 'var(--gf-text-muted)', marginTop: 4, textAlign: inbound ? 'left' : 'right' }}>
                  {fmtDateTime(m.created_at)}{m.authored_by ? ` · ${m.authored_by}` : ''}{m.status === 'failed' ? ' · failed' : ''}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <form {...keep} action={replyAction} aria-busy={replyPending}>
        <input type="hidden" name="contact_id" value={contactId} />
        <div className="gf-form-group">
          <textarea className="gf-input" name="body" rows={2} maxLength={4096} placeholder="Type a reply…" aria-label="Reply message" required style={{ resize: 'vertical' }} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <button className="gf-btn gf-btn-primary gf-btn-sm" type="submit" disabled={replyPending}>
            <Send size={14} strokeWidth={2} /> {replyPending ? 'Sending…' : 'Send'}
          </button>
          {replyState.ok && <span role="status" style={{ color: 'var(--gf-success)', fontSize: '0.82rem', fontWeight: 600 }}>Sent ✓</span>}
          {replyState.error && <span role="alert" style={{ color: 'var(--gf-danger)', fontSize: '0.82rem', fontWeight: 600 }}>{replyState.error}</span>}
        </div>
      </form>
    </div>
  );
}

// ── Settings ─────────────────────────────────────────────────────────────────
function SettingsTab({ gymPhone, initial }: { gymPhone: string | null; initial: WhatsAppSettingsData }) {
  const [state, action, pending] = useServerAction(saveWhatsAppSettings, INIT);
  const keep = useKeepFormValues(state);
  return (
    <section className="sec on">
      <form {...keep} className="panel" action={action}>
        <div className="panel-title">WhatsApp channel</div>
        <div className="panel-desc">Controls for the shared GymFlow WhatsApp number as it behaves for this gym.</div>

        <label className="set-row" style={{ cursor: 'pointer' }}>
          <div className="m"><strong>Channel enabled</strong><small>Turn off to stop this gym&apos;s members reaching you on WhatsApp entirely.</small></div>
          <input type="checkbox" name="enabled" defaultChecked={initial.enabled} style={{ width: 20, height: 20, accentColor: 'var(--gf-brand)', cursor: 'pointer', flexShrink: 0 }} />
        </label>

        <div className="gf-form-group" style={{ marginTop: 14 }}>
          <label className="gf-form-label" htmlFor="wa-support-phone">Customer service number</label>
          <input id="wa-support-phone" className="gf-input" name="support_phone" defaultValue={initial.supportPhone ?? ''} placeholder={gymPhone ?? '0803 123 4567'} />
          <small className="gf-form-hint" style={{ display: 'block', marginTop: 6, color: 'var(--gf-text-muted)' }}>
            Shown to your members when they ask for help. Defaults to your gym phone number.
          </small>
        </div>

        <div className="gf-form-group">
          <label className="gf-form-label" htmlFor="wa-app-home-url">App home link (optional)</label>
          <input id="wa-app-home-url" className="gf-input" name="app_home_url" type="url" defaultValue={initial.appHomeUrl ?? ''} placeholder="https://" />
          <small className="gf-form-hint" style={{ display: 'block', marginTop: 6, color: 'var(--gf-text-muted)' }}>
            Overrides the menu&apos;s default link to your gym&apos;s page — use a store listing or a branded deep link if you have one.
          </small>
        </div>

        <div className="gf-form-group">
          <label className="gf-form-label" htmlFor="wa-welcome-message">Welcome message (optional)</label>
          <textarea id="wa-welcome-message" className="gf-input" name="welcome_message" rows={3} defaultValue={initial.welcomeMessage ?? ''} placeholder="Sent the first time someone messages you about this gym." style={{ resize: 'vertical' }} />
        </div>

        <label className="set-row" style={{ cursor: 'pointer' }}>
          <div className="m"><strong>QR check-in over WhatsApp</strong><small>Members may check in by sending the code behind the door QR.</small></div>
          <input type="checkbox" name="qr_checkin_enabled" defaultChecked={initial.qrCheckinEnabled} style={{ width: 20, height: 20, accentColor: 'var(--gf-brand)', cursor: 'pointer', flexShrink: 0 }} />
        </label>

        <label className="set-row" style={{ cursor: 'pointer' }}>
          <div className="m"><strong>Live QR only</strong><small>Accept only the QR on your check-in screen, which changes every 5 minutes, so a photo of it stops working. Printed WhatsApp posters stop working when this is on.</small></div>
          <input type="checkbox" name="qr_rotating" defaultChecked={initial.qrRotating} style={{ width: 20, height: 20, accentColor: 'var(--gf-brand)', cursor: 'pointer', flexShrink: 0 }} />
        </label>

        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 16 }}>
          <button className="gf-btn gf-btn-primary" type="submit" disabled={pending}>{pending ? 'Saving…' : 'Save changes'}</button>
          {state.ok && <span role="status" style={{ color: 'var(--gf-success)', fontSize: '0.84rem', fontWeight: 600 }}>Saved ✓</span>}
          {state.error && <span role="alert" style={{ color: 'var(--gf-danger)', fontSize: '0.84rem', fontWeight: 600 }}>{state.error}</span>}
        </div>
      </form>
    </section>
  );
}

// ── AI assistant ─────────────────────────────────────────────────────────────
export function AiTab({ initial, providers, hasGymKey, secretsReady }: {
  initial: AiSettingsData; providers: AiProviderRow[]; hasGymKey: boolean; secretsReady: boolean;
}) {
  const [state, action, pending] = useServerAction(saveAiSettings, INIT);
  const keep = useKeepFormValues(state);
  const [clearState, clearAction, clearPending] = useServerAction(clearAiKey, INIT);

  // Empty until the gym chooses: GymFlow picks. Starting on a named provider would
  // tie the gym to it on the first save, whether or not it ever gets a key.
  const initialProviderSlug = initial.providerSlug ?? '';
  const initialProvider = providers.find((p) => p.slug === initialProviderSlug) ?? null;
  const initialModelInList = !!(initial.model && initialProvider?.models.includes(initial.model));

  const [providerSlug, setProviderSlug] = useState(initialProviderSlug);
  const [modelValue, setModelValue] = useState(
    initialModelInList ? (initial.model as string) : (initialProvider?.defaultModel ?? initialProvider?.models[0] ?? ''),
  );
  // Pre-fills when the stored model isn't one of the provider's known ids
  // (an older or newer model than our catalogue) — the override still wins.
  const [modelCustom, setModelCustom] = useState(!initialModelInList ? (initial.model ?? '') : '');

  const selectedProvider = providers.find((p) => p.slug === providerSlug) ?? null;

  function onProviderChange(slug: string) {
    setProviderSlug(slug);
    const p = providers.find((x) => x.slug === slug);
    const opts = p?.models ?? [];
    setModelValue(p?.defaultModel && opts.includes(p.defaultModel) ? p.defaultModel : (opts[0] ?? ''));
    setModelCustom('');
  }

  // The stored key is for the provider it was saved with, and goes when that changes.
  const keyStays = hasGymKey && providerSlug === initialProviderSlug;

  const { tokens, cap, ceiling } = initial.usage;
  const inWords = (n: number) => n.toLocaleString('en-NG');

  return (
    <section className="sec on">
      <form {...keep} className="panel" action={action}>
        <div className="panel-title">AI assistant</div>
        <div className="panel-desc">Lets the assistant answer free text on WhatsApp instead of only the numbered menu. Safety rules always apply on top of anything set here.</div>

        <label className="set-row" style={{ cursor: 'pointer' }}>
          <div className="m"><strong>Assistant enabled</strong><small>Off keeps the deterministic numbered menu only — the safe default.</small></div>
          <input type="checkbox" name="enabled" defaultChecked={initial.enabled} style={{ width: 20, height: 20, accentColor: 'var(--gf-brand)', cursor: 'pointer', flexShrink: 0 }} />
        </label>
        {initial.problem && (
          <p role="status" style={{ margin: '10px 0 0', fontSize: '0.84rem', fontWeight: 600, color: 'var(--gf-warning)' }}>
            It’s on, but it can’t answer members right now. {initial.problem}
          </p>
        )}

        <div className="frow" style={{ marginTop: 14 }}>
          <div className="gf-form-group">
            <label className="gf-form-label" htmlFor="wa-provider-slug">Provider</label>
            <HeldSelect id="wa-provider-slug" className="gf-select" name="provider_slug" value={providerSlug} onChange={(e) => onProviderChange(e.target.value)}>
              <option value="">GymFlow’s choice</option>
              {providers.map((p) => {
                const usable = providerUsable(p.slug);
                return <option key={p.slug} value={p.slug} disabled={!usable}>{p.name}{usable ? '' : ' (needs configuration)'}</option>;
              })}
            </HeldSelect>
            {selectedProvider && !providerUsable(selectedProvider.slug) && (
              <small className="gf-form-hint" style={{ display: 'block', marginTop: 6, color: 'var(--gf-warning, #ffb020)' }}>
                {dialectFor(selectedProvider.slug).unsupportedReason}
              </small>
            )}
            {!selectedProvider && (
              <small className="gf-form-hint" style={{ display: 'block', marginTop: 6, color: 'var(--gf-text-muted)' }}>
                {providers.some((p) => p.gymflowKey)
                  ? 'Uses GymFlow’s key. To use your own, choose a provider.'
                  : 'GymFlow has no provider ready yet. To start now, choose one and paste your own key.'}
              </small>
            )}
            {hasGymKey && !keyStays && (
              <small className="gf-form-hint" style={{ display: 'block', marginTop: 6, color: 'var(--gf-warning)' }}>
                Your saved key is for {initialProvider?.name ?? 'another provider'}, so it’s removed when you save.
              </small>
            )}
          </div>
          <div className="gf-form-group">
            <label className="gf-form-label" htmlFor="wa-model">Model</label>
            <HeldSelect id="wa-model" className="gf-select" name="model" value={modelValue} onChange={(e) => setModelValue(e.target.value)} disabled={!(selectedProvider?.models.length)}>
              {(selectedProvider?.models ?? []).length === 0 && <option value="">{selectedProvider ? 'No known models — use the override below' : 'GymFlow’s choice'}</option>}
              {(selectedProvider?.models ?? []).map((m) => <option key={m} value={m}>{m}</option>)}
            </HeldSelect>
          </div>
        </div>

        {selectedProvider && (
          <>
            <div className="gf-form-group">
              <label className="gf-form-label" htmlFor="wa-model-custom">Or use a specific model id</label>
              <input id="wa-model-custom" className="gf-input" name="model_custom" value={modelCustom} onChange={(e) => setModelCustom(e.target.value)} placeholder="Overrides the dropdown above when set" />
            </div>

            <div className="gf-form-group">
              <label className="gf-form-label" htmlFor="wa-api-key">Provider API key</label>
              <input id="wa-api-key"
                className="gf-input" type="password" name="api_key" autoComplete="new-password"
                disabled={!secretsReady}
                placeholder={!secretsReady ? 'Server not configured to store keys' : keyStays ? 'A key is installed — leave blank to keep it'
                  : selectedProvider.gymflowKey ? "Using GymFlow's key — paste one to use your own" : 'Paste your own vendor key'}
              />
              <small className="gf-form-hint" style={{ display: 'block', marginTop: 6, color: 'var(--gf-text-muted)' }}>
                {!secretsReady
                  ? 'Set SECRETS_ENCRYPTION_KEY on the server before storing provider keys.'
                  : keyStays
                    ? 'A key is installed. Never shown again once saved — paste a new one to replace it.'
                    : selectedProvider.gymflowKey
                      ? "Using GymFlow's key. Paste your own vendor key to use it instead."
                      : 'GymFlow has no key for this provider. Paste your own vendor key to use it.'}
              </small>
            </div>
          </>
        )}

        <div className="gf-form-group">
          <label className="gf-form-label" htmlFor="wa-system-prompt">Extra instructions for your gym (optional)</label>
          <textarea id="wa-system-prompt" className="gf-input" name="system_prompt" rows={4} defaultValue={initial.systemPrompt ?? ''} placeholder="Opening times, house rules, tone…" style={{ resize: 'vertical' }} />
          <small className="gf-form-hint" style={{ display: 'block', marginTop: 6, color: 'var(--gf-text-muted)' }}>
            Extra instructions about your gym — opening times, rules, tone. Safety rules always apply on top.
          </small>
        </div>

        <div className="frow">
          <div className="gf-form-group">
            <label className="gf-form-label" htmlFor="wa-temperature">Temperature</label>
            <input id="wa-temperature" className="gf-input" type="number" name="temperature" step="0.1" min="0" max="2" defaultValue={initial.temperature} />
          </div>
          <div className="gf-form-group">
            <label className="gf-form-label" htmlFor="wa-max-tokens">Max tokens per reply</label>
            <input id="wa-max-tokens" className="gf-input" type="number" name="max_tokens" step="1" min="100" max="4000" defaultValue={initial.maxTokens} />
          </div>
        </div>

        <div className="gf-form-group">
          <label className="gf-form-label" htmlFor="wa-monthly-token-cap">Monthly token cap</label>
          <input id="wa-monthly-token-cap" className="gf-input" type="number" name="monthly_token_cap" step="1" min="0" defaultValue={initial.monthlyTokenCap} />
          <small className="gf-form-hint" style={{ display: 'block', marginTop: 6, color: 'var(--gf-text-muted)' }}>
            {cap > 0
              ? <>{inWords(tokens)} of {inWords(cap)} tokens used this month ({Math.min(100, Math.round((tokens / cap) * 100))}%).{cap === ceiling && ' That is the most a gym can use on GymFlow’s key.'} The assistant falls back to the numbered menu once the cap is reached.</>
              : <>{inWords(tokens)} tokens used this month. There is no cap on your own key.</>}
          </small>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 6 }}>
          <button className="gf-btn gf-btn-primary" type="submit" disabled={pending}>{pending ? 'Saving…' : 'Save changes'}</button>
          {state.ok && <span role="status" style={{ color: 'var(--gf-success)', fontSize: '0.84rem', fontWeight: 600 }}>Saved ✓</span>}
          {state.error && <span role="alert" style={{ color: 'var(--gf-danger)', fontSize: '0.84rem', fontWeight: 600 }}>{state.error}</span>}
        </div>
      </form>

      {secretsReady && hasGymKey && (
        <form className="panel" action={clearAction} style={{ marginTop: 16 }}>
          <div className="panel-title">Remove gym key</div>
          <div className="panel-desc">
            {initialProvider?.gymflowKey
              ? `GymFlow’s key for ${initialProvider.name} is used instead.`
              : `GymFlow has no key for ${initialProvider?.name ?? 'this provider'}, so the assistant stops answering until you add another.`}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <button type="submit" className="gf-btn gf-btn-secondary" disabled={clearPending}>{clearPending ? 'Removing…' : 'Remove key'}</button>
            {clearState.ok && <span role="status" style={{ color: 'var(--gf-success)', fontSize: '0.84rem', fontWeight: 600 }}>Removed ✓</span>}
            {clearState.error && <span role="alert" style={{ color: 'var(--gf-danger)', fontSize: '0.84rem', fontWeight: 600 }}>{clearState.error}</span>}
          </div>
        </form>
      )}
    </section>
  );
}
