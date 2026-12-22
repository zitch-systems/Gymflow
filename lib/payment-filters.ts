import { consoleDate } from '@/lib/console-query';

/** What the wallet's list of payments can be narrowed by. The page and its CSV
 *  read the same address and apply it here, so the file always holds what the
 *  screen was showing. */
export type PaymentFilters = { status: string; method: string; from: string; to: string };

const STATUSES = new Set(['successful', 'refunded', 'pending', 'failed']);

type Params = { status?: string | null; method?: string | null; from?: string | null; to?: string | null };

/** Anything that isn't a real status or date is ignored rather than searched for. */
export function readPaymentFilters(params: Params): PaymentFilters {
  return {
    status: params.status && STATUSES.has(params.status) ? params.status : '',
    method: (params.method ?? '').trim(),
    from: consoleDate(params.from),
    to: consoleDate(params.to),
  };
}

type Filterable<Q> = {
  eq(column: 'payment_status' | 'payment_method', value: string): Q;
  gte(column: 'payment_date', value: string): Q;
  lt(column: 'payment_date', value: string): Q;
  or(filters: string): Q;
};

/** `from` and `to` are Lagos calendar days, both included. */
export function applyPaymentFilters<Q extends Filterable<Q>>(query: Q, { status, method, from, to }: PaymentFilters): Q {
  let q = query;
  // A part refund leaves the payment "successful", so asking for that status
  // alone would hide it from someone looking for the month's refunds.
  if (status === 'refunded') q = q.or('payment_status.eq.refunded,refunded_amount.gt.0');
  else if (status) q = q.eq('payment_status', status);
  if (method) q = q.eq('payment_method', method);
  if (from) q = q.gte('payment_date', `${from}T00:00:00+01:00`);
  if (to) q = q.lt('payment_date', new Date(Date.parse(`${to}T00:00:00+01:00`) + 86_400_000).toISOString());
  return q;
}
