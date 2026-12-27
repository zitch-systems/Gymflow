import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { decryptSecret } from '@/lib/crypto/secret-box';
import { gymCanUse } from '@/lib/entitlements';
import { load, loadExtra, saveExtra } from '@/lib/load';
import { captureServerEvent } from '@/lib/server-error';
import { providerUsable } from './dialects';
import type { GymAiSettings, ProviderRow } from './types';
import type { Database } from '@/lib/database.types';

type Admin = SupabaseClient<Database>;

export type ResolvedAi = {
  slug: string;
  providerName: string;
  model: string;
  baseUrl: string | null;
  apiKey: string | null;
  systemPrompt: string | null;
  temperature: number;
  maxTokens: number;
  /** Whose key is paying: the gym's own, or the platform's. */
  keyOwner: 'gym' | 'platform';
};

export type AiUnavailable = { reason: 'disabled' | 'plan' | 'no_provider' | 'no_key' | 'unconfigured' | 'capped' | 'unsupported'; detail: string };

/** Self-hosted, so it runs without a key. */
const needsKey = (slug: string) => slug !== 'ollama';

/**
 * Work out whether this gym has a usable assistant right now, and with what.
 *
 * gym_ai_settings.enabled is the assistant's only switch: the owner's tick and
 * the button in GymFlow's console both write it. There used to be a second one
 * in gym_whatsapp_settings that the owner's page never touched, so ticking the
 * box did nothing.
 *
 * Returns a discriminated result rather than null, because the caller needs to
 * distinguish "the owner switched it off" (say nothing, fall back to the menu)
 * from "the key is wrong" (worth telling whoever switched it on). The chat and
 * both pages ask this same question, so a page can't call an assistant ready
 * that members never hear from.
 * Throws only when the settings can't be read.
 */
export async function resolveAi(
  admin: Admin,
  gym: { id: string; subscription_plan?: string | null; legacy_full_access?: boolean | null },
): Promise<ResolvedAi | AiUnavailable> {
  // The assistant is a Growth feature, but its switch is the gym's and nothing
  // resets it on downgrade — so a gym that enabled AI on Growth and then dropped
  // to Starter kept an assistant answering on the platform's token budget
  // indefinitely. Entitlement is checked here, at the point of spend, rather
  // than at the settings form, because the stored switch outlives the plan that
  // justified it.
  if (!gymCanUse({ subscription_plan: gym.subscription_plan ?? null, legacy_full_access: gym.legacy_full_access }, 'ai_assistant')) {
    return { reason: 'plan', detail: 'The AI assistant is not part of this gym’s plan.' };
  }

  const { data: settingsRow } = await load(admin
    .from('gym_ai_settings')
    .select('gym_id, provider_slug, model, api_key_encrypted, system_prompt, temperature, max_tokens, enabled, monthly_token_cap, tokens_used_this_month, usage_period_start')
    .eq('gym_id', gym.id)
    .maybeSingle());

  const settings = settingsRow as GymAiSettings | null;
  if (!settings?.enabled) return { reason: 'disabled', detail: 'The assistant is switched off for this gym.' };
  // A gym that hasn't chosen a provider gets the first one GymFlow has switched
  // on, whichever that is on the day.
  const slug = settings.provider_slug ?? (await platformProviders(admin))[0];
  if (!slug) return { reason: 'no_provider', detail: 'GymFlow has no AI provider ready.' };
  if (!providerUsable(slug)) {
    return { reason: 'unsupported', detail: 'The chosen provider needs credentials GymFlow cannot hold for you yet.' };
  }

  const { data: providerRow } = await load(admin
    .from('ai_providers')
    .select('id, slug, name, base_url, default_model, models, api_key_encrypted, enabled, sort_order, docs_url')
    .eq('slug', slug)
    .maybeSingle());

  const provider = providerRow as (ProviderRow & { api_key_encrypted: string | null }) | null;
  if (!provider) return { reason: 'unconfigured', detail: 'The chosen AI provider is no longer available.' };

  // A gym's own key takes precedence. Falling back to the platform key is what
  // lets GymFlow offer the assistant as a bundled feature, but a gym that pays
  // its own vendor bill must never be silently billed to us instead. The key is
  // for the provider the gym chose (saveAiSettings drops it when that changes):
  // when GymFlow chooses, it isn't tried.
  const savedKey = settings.provider_slug ? settings.api_key_encrypted : null;
  const gymKey = decryptSecret(savedKey);
  if (savedKey && !gymKey) {
    await captureServerEvent('a gym’s saved AI key can’t be read', {
      gymId: gym.id, source: 'assistant', error: 'It was saved under an encryption key we no longer hold. The gym has to enter it again.',
    });
    return { reason: 'unconfigured', detail: 'Your saved API key can’t be read any more. Enter it again.' };
  }
  const platformKey = provider.enabled ? decryptSecret(provider.api_key_encrypted) : null;
  const apiKey = gymKey ?? platformKey;

  if (!apiKey && needsKey(provider.slug)) {
    return { reason: 'no_key', detail: `There is no key for ${provider.name}.` };
  }
  if (!apiKey && !provider.enabled) {
    return { reason: 'no_provider', detail: `GymFlow hasn’t switched ${provider.name} on.` };
  }
  const keyOwner: ResolvedAi['keyOwner'] = gymKey ? 'gym' : 'platform';

  // Spend guard. A gym paying its own vendor bill may run uncapped (cap 0).
  // On GymFlow's key it may not: the platform ceiling always applies, and the
  // gym's own cap can only lower it. The counter resets on first use in a new
  // calendar month, so no scheduled job has to.
  const periodStart = currentPeriodStart();
  const used = settings.usage_period_start === periodStart ? settings.tokens_used_this_month : 0;
  const cap = effectiveTokenCap(settings.monthly_token_cap, keyOwner);
  if (cap > 0 && used >= cap) {
    return { reason: 'capped', detail: 'This month’s AI usage cap has been reached.' };
  }

  // On the platform key, the model is limited to the provider's catalogue: a
  // free-text model id would let a gym pick the most expensive model on our bill.
  const requested = settings.model || provider.default_model || '';
  const model = keyOwner === 'platform' && !(provider.models ?? []).includes(requested)
    ? (provider.default_model || '')
    : requested;
  if (!model) return { reason: 'unconfigured', detail: 'No model is selected.' };

  return {
    slug: provider.slug,
    providerName: provider.name,
    model,
    baseUrl: provider.base_url,
    apiKey,
    systemPrompt: settings.system_prompt,
    temperature: Number(settings.temperature ?? 0.3),
    maxTokens: settings.max_tokens ?? 600,
    keyOwner,
  };
}

/**
 * The providers a gym can use without a key of its own, in the order they are
 * offered. GymFlow can switch one on before it has a key or a model, so being
 * switched on isn't enough: a gym on GymFlow's choice gets the first of these, and
 * one that can't answer would keep it from the next that can. Names only: the keys
 * themselves never leave the server.
 */
export async function platformProviders(admin: Admin): Promise<string[]> {
  const { data } = await load(admin
    .from('ai_providers').select('slug, default_model, api_key_encrypted').eq('enabled', true).order('sort_order', { ascending: true }));
  return ((data ?? []) as { slug: string; default_model: string | null; api_key_encrypted: string | null }[])
    .filter((p) => providerUsable(p.slug) && p.default_model && (decryptSecret(p.api_key_encrypted) || !needsKey(p.slug)))
    .map((p) => p.slug);
}

/** Monthly token ceiling on the platform's key when PLATFORM_AI_MONTHLY_TOKEN_CAP is unset. */
export const DEFAULT_PLATFORM_TOKEN_CAP = 200_000;

export function effectiveTokenCap(gymCap: number, keyOwner: ResolvedAi['keyOwner']): number {
  const own = Number.isFinite(gymCap) && gymCap > 0 ? gymCap : 0;
  if (keyOwner === 'gym') return own;
  const configured = Number(process.env.PLATFORM_AI_MONTHLY_TOKEN_CAP);
  const ceiling = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_PLATFORM_TOKEN_CAP;
  return own > 0 ? Math.min(own, ceiling) : ceiling;
}

export function isUnavailable(v: ResolvedAi | AiUnavailable): v is AiUnavailable {
  return 'reason' in v;
}

/** First day of the current month, as the usage counter stamps it. */
export function currentPeriodStart(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

/**
 * Add this call's tokens to the month's tally, rolling the period over when the
 * month has changed. Read-modify-write is acceptable here: the counter guards a
 * budget, not a ledger, and a lost update under concurrency costs at most one
 * conversation's worth of tokens.
 */
export async function recordUsage(admin: Admin, gymId: string, tokens: number): Promise<void> {
  if (tokens <= 0) return;
  const period = currentPeriodStart();
  const found = await loadExtra('a gym’s assistant usage', admin
    .from('gym_ai_settings')
    .select('tokens_used_this_month, usage_period_start')
    .eq('gym_id', gymId)
    .maybeSingle());
  const row = (found?.data ?? null) as { tokens_used_this_month: number; usage_period_start: string } | null;
  if (!row) return;

  const base = row.usage_period_start === period ? row.tokens_used_this_month : 0;
  await saveExtra('a gym’s assistant usage', admin
    .from('gym_ai_settings')
    .update({
      tokens_used_this_month: base + tokens,
      usage_period_start: period,
      updated_at: new Date().toISOString(),
    })
    .eq('gym_id', gymId));
}
