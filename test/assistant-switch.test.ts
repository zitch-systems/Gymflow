import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptSecret } from '@/lib/crypto/secret-box';
import { fakeDb, type Row } from './fake-supabase';

// Whether the WhatsApp assistant answers a gym's members. It used to take two
// switches: the one on the owner's page, and another that only GymFlow could
// see. An owner who switched theirs on got nothing, and no reason why.

const GYM = '11111111-1111-4111-8111-111111111111';
const memory = fakeDb();
const m = vi.hoisted(() => ({ chat: vi.fn(), gym: {} as Record<string, unknown> }));
vi.mock('@/lib/ai/chat', () => ({ chat: m.chat }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => memory.client }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => memory.client }));
vi.mock('@/lib/auth/dal', () => ({
  MANAGER_ROLES: ['gym_owner', 'owner', 'manager'],
  requireStaff: async () => ({ user: { id: 'owner' }, gym: m.gym, role: 'gym_owner' }),
  requirePlatformAdmin: async () => ({ id: 'operator' }),
}));
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const { handleInboundMessage } = await import('@/lib/whatsapp/router');
const { clearAiKey, saveAiSettings } = await import('@/lib/actions/whatsapp');
const { setGymChannelFlag } = await import('@/lib/actions/platform-whatsapp');
const OwnerPage = (await import('@/app/(admin)/admin/whatsapp/page')).default;
const { AiTab } = await import('@/app/(admin)/admin/whatsapp/whatsapp-client');
const GymFlowPage = (await import('@/app/(superadmin)/superadmin/whatsapp/page')).default;
const ProvidersPage = (await import('@/app/(superadmin)/superadmin/ai/page')).default;

const DONE = { ok: false, error: null };
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.set(name, value);
  return data;
};
const provider = (slug: string, more: Row = {}): Row => ({
  id: slug, slug, name: { openai: 'OpenAI', ollama: 'Ollama' }[slug] ?? 'Groq', base_url: `https://${slug}.example/v1`, default_model: 'small', models: ['small'],
  enabled: false, sort_order: slug === 'openai' ? 1 : 2, docs_url: null, api_key_encrypted: null, ...more,
});

/** Table rows are written before the test's encryption key exists, so a key in one is sealed when it runs. */
const encryptSecretLater = (key: string) => () => encryptSecret(key);
const sealed = (row: Record<string, unknown>): Row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'function' ? v() : v]));

/** The owner saves the AI assistant form as it stands, with the tick on or off. */
const ownerSaves = (tick: boolean, more: Record<string, string> = {}) => saveAiSettings(DONE, form({
  ...(tick ? { enabled: 'on' } : {}), provider_slug: 'openai', model: 'small', temperature: '0.3', max_tokens: '600', monthly_token_cap: '200000', ...more,
}));
/** GymFlow presses the "Assistant" button next to a gym. */
const gymflowSets = (on: boolean) => setGymChannelFlag(DONE, form({ gym_id: GYM, flag: 'assistant', value: String(on) }));

/** A member asks something the menu has no entry for. Who answered? */
async function whoAnswers(): Promise<unknown> {
  await handleInboundMessage(memory.client as never, {
    from: '2348031234567', phoneNumberId: '1', messageId: null, kind: 'text', text: 'Do you have parking?',
    actionId: null, flowResponse: null, contactName: 'Ada', timestamp: null,
  } as never);
  memory.tables.whatsapp_contact_gyms = []; // The stand-in can't join, and the pages list who wrote.
  return memory.tables.whatsapp_messages.filter((message) => message.direction === 'outbound').at(-1)?.authored_by;
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '’').replace(/\s+/g, ' ');
/** The AI assistant tab, as the owner's page fills it in. */
async function ownerReads(): Promise<{ ticked: boolean; says: string; provider: string | undefined }> {
  const { aiSettings, ...rest } = (await OwnerPage() as React.ReactElement<Parameters<typeof AiTab>[0] & { aiSettings: Parameters<typeof AiTab>[0]['initial'] }>).props;
  const html = renderToStaticMarkup(React.createElement(AiTab, { ...rest, initial: aiSettings }));
  return { ticked: aiSettings.enabled, says: text(html), provider: /name="provider_slug".*?<option value="(\w*)"[^>]*selected/.exec(html)?.[1] };
}
/** GymFlow's list of gyms: is this one's "Assistant" button on? */
const gymflowSees = async () => (await GymFlowPage() as React.ReactElement<{ gyms: { aiEnabled: boolean }[] }>).props.gyms[0].aiEnabled;

beforeEach(() => {
  vi.stubGlobal('React', React);
  vi.stubEnv('SECRETS_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('WHATSAPP_ACCESS_TOKEN', '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  memory.reset();
  memory.functions.rate_limit_hit = () => true;
  m.chat.mockReset().mockResolvedValue({ ok: true, text: 'Yes, behind the gym.', toolCalls: [], inputTokens: 1, outputTokens: 1 });
  m.gym = { id: GYM, name: 'Iron Temple', slug: 'iron-temple', member_code: 'IRON', status: 'active', phone: '08031234567', subscription_plan: 'growth' };
  memory.tables.gyms = [m.gym];
  memory.tables.profiles = [{ id: 'ada', full_name: 'Ada Obi' }];
  memory.tables.whatsapp_contacts = [{
    id: 'contact', wa_id: '2348031234567', profile_id: 'ada', active_gym_id: GYM, display_name: 'Ada', state: {}, blocked: false, verified_at: '2026-12-01T09:00:00Z',
  }];
  memory.tables.ai_providers = [provider('openai', { enabled: true, api_key_encrypted: encryptSecret('from GymFlow') }), provider('groq')];
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('the owner’s “Assistant enabled” tick', () => {
  it('is all it takes', async () => {
    expect(await whoAnswers()).toBe('menu');
    expect(await ownerSaves(true)).toMatchObject({ ok: true });
    expect(await whoAnswers()).toBe('ai');
    expect(await ownerSaves(false)).toMatchObject({ ok: true });
    expect(await whoAnswers()).toBe('menu');
  });

  // The switch GymFlow used to have is still stored for a few gyms.
  it('is not overruled by the old hidden switch', async () => {
    memory.tables.gym_whatsapp_settings = [{ gym_id: GYM, enabled: true, ai_enabled: true, qr_checkin_enabled: true }];
    await ownerSaves(false);
    expect(await whoAnswers()).toBe('menu');
    expect(await gymflowSees()).toBe(false);
  });

  it('stops counting when the gym’s plan no longer includes the assistant', async () => {
    await ownerSaves(true);
    m.gym.subscription_plan = 'starter';
    expect(await whoAnswers()).toBe('menu');
    expect(m.chat).not.toHaveBeenCalled();
  });

  // Saving used to settle on whichever provider came first in the list, so an owner
  // who was early got nothing after GymFlow switched on a different one.
  it('is all it takes even before GymFlow has switched a provider on', async () => {
    memory.tables.ai_providers = [provider('openai'), provider('groq')];
    const untouched = (await ownerReads()).provider;
    await ownerSaves(true, { provider_slug: untouched!, model: '' });
    expect(await whoAnswers()).toBe('menu');
    Object.assign(memory.tables.ai_providers[1], { enabled: true, api_key_encrypted: encryptSecret('from GymFlow') });
    expect(await whoAnswers()).toBe('ai');
    expect(m.chat.mock.calls[0][0]).toMatchObject({ slug: 'groq', model: 'small' });
  });

  // GymFlow can switch a provider on before it has a key or a model, or keep a key for one that is off.
  it.each([
    ['is off', { api_key_encrypted: encryptSecretLater('kept') }],
    ['has no key', { enabled: true }],
    ['has a key that can’t be read', { enabled: true, api_key_encrypted: 'v1:garbage' }],
    ['has no model', { enabled: true, api_key_encrypted: encryptSecretLater('from GymFlow'), default_model: null }],
  ])('skips a provider that %s, when GymFlow chooses', async (_why, first) => {
    memory.tables.ai_providers = [provider('openai', sealed(first)), provider('groq', { enabled: true, api_key_encrypted: encryptSecret('from GymFlow') })];
    await ownerSaves(true, { provider_slug: '', model: '' });
    expect(await whoAnswers()).toBe('ai');
    expect(m.chat.mock.calls[0][0]).toMatchObject({ slug: 'groq', apiKey: 'from GymFlow' });
  });

  it('costs a gym without the assistant no extra look at who is writing', async () => {
    await whoAnswers();
    // Once, for the greeting on the menu.
    expect(memory.ran('profiles').length).toBe(1);
  });
});

describe('GymFlow’s “Assistant” button for a gym', () => {
  it('is the same switch', async () => {
    await ownerSaves(true);
    expect(await gymflowSees()).toBe(true);
    expect(await gymflowSets(false)).toEqual({ ok: true, error: null, message: 'Iron Temple: assistant off.' });
    expect(await whoAnswers()).toBe('menu');
    expect((await ownerReads()).ticked).toBe(false);
    expect(await gymflowSets(true)).toEqual({ ok: true, error: null, message: 'Iron Temple: assistant on.' });
    expect(await whoAnswers()).toBe('ai');
    expect((await ownerReads()).ticked).toBe(true);
  });

  it('takes the gym off the defaults, which have no assistant', async () => {
    const listed = async () => (await GymFlowPage() as React.ReactElement<{ gyms: { configured: boolean }[] }>).props.gyms[0].configured;
    expect(await listed()).toBe(false);
    await gymflowSets(true);
    expect(await listed()).toBe(true);
  });

  it('leaves everything else the owner chose alone', async () => {
    await ownerSaves(true, { system_prompt: 'We close at nine.' });
    await gymflowSets(false);
    expect(memory.tables.gym_ai_settings).toEqual([expect.objectContaining({ enabled: false, provider_slug: 'openai', system_prompt: 'We close at nine.' })]);
  });

  it('works for a gym that has never chosen a provider', async () => {
    memory.tables.ai_providers = [provider('openai'), provider('groq', { enabled: true, api_key_encrypted: encryptSecret('from GymFlow') })];
    expect(await gymflowSets(true)).toMatchObject({ message: 'Iron Temple: assistant on.' });
    expect(await whoAnswers()).toBe('ai');
    expect(m.chat.mock.calls[0][0]).toMatchObject({ slug: 'groq', model: 'small' });
  });

  it.each([
    ['no provider is ready', () => { memory.tables.ai_providers = [provider('openai')]; }, 'GymFlow has no AI provider ready. Switch one on, with a key, under AI providers.'],
    ['the plan leaves it out', () => { m.gym.subscription_plan = 'starter'; }, 'The AI assistant is not part of this gym’s plan.'],
    ['the provider the gym chose has no key', async () => { await ownerSaves(false); memory.tables.ai_providers = [provider('openai')]; }, 'There is no key for OpenAI. Switch it on, with a key, under AI providers.'],
    ['the provider the gym chose runs without a key, but is off', async () => {
      memory.tables.ai_providers = [provider('ollama')];
      await ownerSaves(false, { provider_slug: 'ollama' });
    }, 'GymFlow hasn’t switched Ollama on. Switch one on, with a key, under AI providers.'],
  ])('says so when it is on but can’t answer: %s', async (_why, change, reason) => {
    await change();
    expect(await gymflowSets(true)).toEqual({
      ok: true, error: null, message: 'Iron Temple: assistant on.', warning: `It can’t answer members right now. ${reason}`,
    });
    expect(await whoAnswers()).toBe('menu');
    expect(await gymflowSets(false)).toEqual({ ok: true, error: null, message: 'Iron Temple: assistant off.' });
  });

  it('is still saved when we can’t find out whether it can answer', async () => {
    memory.fail('ai_providers');
    expect(await gymflowSets(true)).toEqual({ ok: true, error: null, message: 'Iron Temple: assistant on.' });
    expect(memory.tables.gym_ai_settings).toEqual([expect.objectContaining({ gym_id: GYM, enabled: true })]);
  });

  it('still only moves the channel’s own switches in the channel’s settings', async () => {
    await setGymChannelFlag(DONE, form({ gym_id: GYM, flag: 'qr_checkin_enabled', value: 'false' }));
    expect(memory.tables.gym_whatsapp_settings).toEqual([expect.objectContaining({ gym_id: GYM, qr_checkin_enabled: false })]);
    expect(memory.tables.gym_ai_settings ?? []).toEqual([]);
  });

  it('reports a failure instead of a new state', async () => {
    memory.fail('gym_ai_settings', 'upsert');
    expect(await gymflowSets(true)).toMatchObject({ ok: false, error: expect.any(String) });
  });
});

describe('what the owner’s page says', () => {
  const waiting = /It’s on, but it can’t answer members right now\./;

  it('says nothing is wrong when nothing is', async () => {
    expect((await ownerReads()).says).not.toMatch(waiting);
    await ownerSaves(true);
    expect((await ownerReads()).says).not.toMatch(waiting);
  });

  it.each([
    ['nobody has a key for any provider', () => { memory.tables.ai_providers = [provider('openai')]; }, /There is no key for OpenAI\. Paste your own key below\. /],
    ['GymFlow has a key, but for another provider', () => {
      memory.tables.ai_providers = [provider('openai'), provider('groq', { enabled: true, api_key_encrypted: encryptSecret('from GymFlow') })];
    }, /There is no key for OpenAI\. Paste your own key below, or let GymFlow choose the provider\./],
    ['the month’s limit is used up', () => {
      const today = new Date();
      Object.assign(memory.tables.gym_ai_settings[0], {
        tokens_used_this_month: 200_000, usage_period_start: `${today.getUTCFullYear()}-${String(today.getUTCMonth() + 1).padStart(2, '0')}-01`,
      });
    }, /This month’s AI usage cap has been reached\. It answers again from the 1st\./],
  ])('says why the assistant is quiet when it is on: %s', async (_why, change, reason) => {
    await ownerSaves(true);
    change();
    const { says } = await ownerReads();
    expect(says).toMatch(waiting);
    expect(says).toMatch(reason);
  });

  it('says when GymFlow has nothing switched on yet', async () => {
    memory.tables.ai_providers = [provider('openai')];
    expect((await ownerReads()).says).toContain('GymFlow has no provider ready yet.');
    await ownerSaves(true, { provider_slug: '', model: '' });
    const { says } = await ownerReads();
    expect(says).toMatch(waiting);
    expect(says).toContain('GymFlow has no AI provider ready. Ask GymFlow to switch one on, or choose a provider below and paste your own key.');
  });

  // GymFlow's own key has a limit of its own, which a gym can lower but not raise.
  it('counts the month against the limit that really applies', async () => {
    await ownerSaves(true, { monthly_token_cap: '500000' });
    expect((await ownerReads()).says).toContain('0 of 200,000 tokens used this month (0%). That is the most a gym can use on GymFlow’s key.');
    await ownerSaves(true, { monthly_token_cap: '1000' });
    expect((await ownerReads()).says).toMatch(/0 of 1,000 tokens used this month \(0%\)\. (?!That is the most)/);
    Object.assign(memory.tables.gym_ai_settings[0], { tokens_used_this_month: 900, usage_period_start: '2026-01-01' }); // Another month's.
    expect((await ownerReads()).says).toContain('0 of 1,000 tokens');
    await ownerSaves(true, { monthly_token_cap: '0', api_key: 'the gym’s own' });
    expect((await ownerReads()).says).toContain('0 tokens used this month. There is no cap on your own key.');
  });

  it('does not nag an owner who has it off', async () => {
    memory.tables.ai_providers = [provider('openai')];
    await ownerSaves(false);
    expect((await ownerReads()).says).not.toMatch(waiting);
  });

  // It said "Using GymFlow's key" for every provider, whether we had one or not.
  it('leaves the provider to GymFlow until the owner chooses one, and says whose key is used', async () => {
    const fresh = await ownerReads();
    expect(fresh.provider).toBe('');
    expect(fresh.says).toContain('Uses GymFlow’s key.');

    await ownerSaves(true);
    expect(await ownerReads()).toMatchObject({ provider: 'openai', says: expect.stringContaining('Using GymFlow’s key.') });

    memory.tables.ai_providers = [provider('openai')];
    const without = await ownerReads();
    expect(without.says).not.toContain('Using GymFlow’s key');
    expect(without.says).toContain('GymFlow has no key for this provider');
  });

  it('never sends a key to the browser', async () => {
    await ownerSaves(true, { api_key: 'the gym’s own' });
    expect(JSON.stringify((await OwnerPage() as React.ReactElement).props)).not.toMatch(/encrypted|the gym’s own|from GymFlow/);
  });
});

// Leaving the choice to GymFlow makes GymFlow the one who has to know about it.
describe('GymFlow’s AI providers page', () => {
  const reads = async () => {
    const page = await ProvidersPage() as React.ReactElement<{ providers: { slug: string; gymsUsing: number; gymsLive: number }[] }>;
    return { says: text(renderToStaticMarkup(page)), openai: page.props.providers.find((p) => p.slug === 'openai') };
  };
  const leftToGymFlow = { provider_slug: '', model: '' };

  it('counts a gym that left the choice to GymFlow under the provider it gets', async () => {
    await ownerSaves(true, leftToGymFlow);
    const { openai, says } = await reads();
    expect(openai).toMatchObject({ gymsUsing: 1, gymsLive: 1 });
    expect(says).not.toContain('no provider is ready');
  });

  it('says when gyms are waiting for a provider', async () => {
    memory.tables.ai_providers = [provider('openai')];
    await ownerSaves(false, leftToGymFlow);
    expect((await reads()).says).not.toContain('no provider is ready');
    await ownerSaves(true, leftToGymFlow);
    expect((await reads()).says).toContain('1 gym has its assistant on, but no provider is ready');
  });

  // No provider would make these answer, so they aren't waiting for one.
  it('leaves out gyms whose plan has no assistant', async () => {
    await ownerSaves(true);
    m.gym.subscription_plan = 'starter';
    expect((await reads()).openai).toMatchObject({ gymsUsing: 1, gymsLive: 0 });
    memory.tables.ai_providers = [provider('openai')];
    Object.assign(memory.tables.gym_ai_settings[0], { provider_slug: null });
    expect((await reads()).says).not.toContain('no provider is ready');
  });
});

describe('a gym’s own key', () => {
  it('needs the provider it is for', async () => {
    expect(await ownerSaves(true, { provider_slug: '', model: '', api_key: 'the gym’s own' })).toEqual({ ok: false, error: 'Choose the provider your key is for.' });
    expect(memory.tables.gym_ai_settings ?? []).toEqual([]);
  });

  // It used to stay behind for the next provider, which turned every question away
  // while both pages said all was well.
  it.each([['another provider', 'groq'], ['GymFlow’s choice', '']])('goes when the owner moves to %s', async (_where, slug) => {
    await ownerSaves(true, { api_key: 'the gym’s own' });
    await whoAnswers();
    expect(m.chat.mock.calls[0][0]).toMatchObject({ slug: 'openai', apiKey: 'the gym’s own' });

    memory.tables.ai_providers = [provider('openai'), provider('groq', { enabled: true, api_key_encrypted: encryptSecret('from GymFlow') })];
    await ownerSaves(true, { provider_slug: slug });
    await whoAnswers();
    expect(m.chat.mock.calls[1][0]).toMatchObject({ slug: 'groq', apiKey: 'from GymFlow' });
    expect(JSON.stringify(memory.tables.gym_ai_settings[0].api_key_encrypted)).toBe('null');
  });

  it('stays through every other change, and moves when it comes with a new one', async () => {
    await ownerSaves(true, { api_key: 'the gym’s own' });
    await ownerSaves(true, { system_prompt: 'We close at nine.' });
    await whoAnswers();
    expect(m.chat.mock.calls[0][0]).toMatchObject({ slug: 'openai', apiKey: 'the gym’s own' });
    await ownerSaves(true, { provider_slug: 'groq', api_key: 'the gym’s other one' });
    await whoAnswers();
    expect(m.chat.mock.calls[1][0]).toMatchObject({ slug: 'groq', apiKey: 'the gym’s other one' });
  });

  // It always promised GymFlow's own key, which GymFlow often doesn't have.
  it('says what removing it leads to', async () => {
    await ownerSaves(true, { api_key: 'the gym’s own' });
    expect((await ownerReads()).says).toContain('GymFlow’s key for OpenAI is used instead.');
    memory.tables.ai_providers = [provider('openai')];
    expect((await ownerReads()).says).toContain('GymFlow has no key for OpenAI, so the assistant stops answering until you add another.');
    expect(await whoAnswers()).toBe('ai');
    expect(await clearAiKey(DONE, form({}))).toMatchObject({ ok: true });
    expect(await whoAnswers()).toBe('menu');
  });
});
