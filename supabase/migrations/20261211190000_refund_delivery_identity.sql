-- Id-less Paystack refunds keep one row per webhook delivery.
--
-- 20261211130000 keyed a refund.processed that carries neither refund_reference
-- nor id on 'refund-derived:<charge reference>:<kobo>'. Two genuine partial
-- refunds of the same amount on one charge then shared a key, and the second
-- was swallowed as a redelivery of the first: the payment under-reported what
-- had been returned.
--
-- The webhook now keys such an event on its own delivery identity,
-- 'refund-delivery:<body hash>'. Paystack retries resend the same signed body,
-- so a redelivery maps to the same key (and the job queue already short-
-- circuits it on the same hash); a second refund is a second delivery and a
-- second row. Rows written under the old derived key stay valid evidence.
--
-- One refund can still reach us twice in two shapes: charge.refund with a
-- provider id and an id-less refund.processed. 20261211130000 merged those by
-- (reference, amount) without recording the match, so any number of id-less
-- events could fold into one provider-keyed refund. The match is now one-to-one
-- and durable: the row that absorbs the other shape records its key in
-- alias_key. A provider-keyed row absorbs at most one id-less event and vice
-- versa, so two id-less refunds of the same amount alongside one provider-keyed
-- refund count as two refunds, not one. Redelivering either shape of a matched
-- pair finds its key in event_key or alias_key and is a replay.

alter table public.payment_refund_events add column alias_key text;
alter table public.payment_refund_events add constraint payment_refund_events_alias_key_check
  check (alias_key is null or (alias_key <> event_key and length(alias_key) between 1 and 240));
create unique index payment_refund_events_alias_key_idx
  on public.payment_refund_events (alias_key) where alias_key is not null;

create or replace function public.apply_paystack_refund(
 p_event_key text,p_reference text,p_event_name text,p_amount_kobo bigint,p_currency text,p_full_dispute boolean
) returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare
 twin public.payment_refund_events%rowtype;
 id_less boolean;
begin
 -- Disputes and amount-less evidence keep their existing identity rules.
 if p_reference is null or p_amount_kobo is null or p_full_dispute is distinct from false
    or p_event_key is null
    or (p_event_key not like 'refund:%' and p_event_key not like 'refund-derived:%'
        and p_event_key not like 'refund-delivery:%') then
  return public.apply_payment_refund(p_event_key,p_reference,p_event_name,p_amount_kobo,p_currency,p_full_dispute);
 end if;
 -- Same locks, in the same order, as apply_payment_refund and the settlers.
 perform pg_advisory_xact_lock(hashtextextended('member-charge:'||p_reference,0));
 perform pg_advisory_xact_lock(hashtextextended('platform-charge:'||p_reference,0));
 -- A recorded key replays through apply_payment_refund (it checks identity).
 if exists (select 1 from public.payment_refund_events where event_key=p_event_key) then
  return public.apply_payment_refund(p_event_key,p_reference,p_event_name,p_amount_kobo,p_currency,p_full_dispute);
 end if;
 -- A key another row already absorbed is a replay of that refund.
 select * into twin from public.payment_refund_events where alias_key=p_event_key;
 if found then
  if twin.reference is distinct from p_reference or twin.amount_kobo is distinct from p_amount_kobo
     or twin.currency is distinct from p_currency then
   raise exception 'Refund identity conflicts with previous evidence' using errcode='22023';
  end if;
 else
  -- First sight of this key: pair it with one unmatched row of the other shape.
  id_less := p_event_key not like 'refund:%';
  select * into twin from public.payment_refund_events e
   where e.reference=p_reference and e.amount_kobo=p_amount_kobo and not e.is_full_dispute
     and e.alias_key is null
     and case when id_less then e.event_key like 'refund:%'
              else e.event_key like 'refund-derived:%' or e.event_key like 'refund-delivery:%' end
   order by e.received_at, e.event_key
   limit 1 for update;
  if not found then
   return public.apply_payment_refund(p_event_key,p_reference,p_event_name,p_amount_kobo,p_currency,p_full_dispute);
  end if;
  update public.payment_refund_events set alias_key=p_event_key where event_key=twin.event_key;
 end if;
 if twin.applied_at is not null then
  return twin.result||jsonb_build_object('replayed',true,'equivalent_event_key',twin.event_key);
 end if;
 return jsonb_build_object('pending',true,'requires_review',false,'reference',p_reference,
   'replayed',true,'equivalent_event_key',twin.event_key);
end;
$$;
revoke all on function public.apply_paystack_refund(text,text,text,bigint,text,boolean) from public,anon,authenticated;
grant execute on function public.apply_paystack_refund(text,text,text,bigint,text,boolean) to service_role;
