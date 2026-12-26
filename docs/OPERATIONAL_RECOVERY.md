# Operational recovery jobs

Payment correctness and tenant backups use database-backed work queues. A
function timeout, deploy, or transient provider outage leaves retryable state in
Postgres instead of relying on a log line or the next provider delivery.

## Payment webhook recovery

`/api/paystack/webhook` verifies Paystack's HMAC over the original request body
and writes a `payment_webhook_jobs` row **before** fulfillment. The row records
`verification_method=paystack_hmac` and `verified_at`; if the durable write or
encryption is unavailable, the endpoint returns 503. It does not acknowledge
mandatory work it cannot preserve.

Original provider payloads are needed to replay `subscription.create` because
it carries Paystack's cancellation token. They are encrypted with the existing
`SECRETS_ENCRYPTION_KEY` via AES-256-GCM (`v1.<iv>.<tag>.<ciphertext>`, random
12-byte IV per row). There is no password KDF or salt in this format because the
configuration value is already a uniformly random 32-byte key. The queue table
is service-role mutation-only; the operator page selects summaries and never
selects ciphertext.

Treat `SECRETS_ENCRYPTION_KEY` as a permanent recovery key. Before a planned
rotation, drain `payment_webhook_jobs` of `queued`, `retry`, and `processing`
rows. If pending work must survive rotation, pause webhook ingress and the
worker, decrypt/re-encrypt the rows under a versioned dual-key migration, verify
one replay in an isolated environment, then remove the old key. Replacing the
key without that migration makes existing queued payloads unreadable; those
jobs fail visibly rather than being guessed from partial data.

`/api/cron/webhook-recovery` claims at most 20 due rows with a ten-minute lease.
Transient failures use exponential backoff capped at six hours. Permanent
failures become `dead`, stay visible at the platform console's **Job health**
page, and create a durable deduplicated incident. A platform administrator with
a current exact-session proof can choose **Verify & retry**. The SQL requeue
function independently checks `private.is_platform_admin()`.

Reconciliation-discovered charges enter the same queue with
`verification_method=paystack_api`. Before any queued `charge.success` is
fulfilled, including an HMAC-ingested replay, the worker rebuilds its data from
Paystack transaction verification and requires provider status `success`. A
stored body or transaction-list response alone cannot grant access.

Platform subscription charges commit their ledger row, immutable original
coverage, current coverage allocation, gym paid-through state, and audit entry
through `settle_platform_charge()`. Reference and gym locks serialize webhook,
callback, and out-of-order charges. Older recovered charges append a full paid
period after later valid access rather than shortening it. Refund evidence that
arrived first is applied inside the same transaction; a fully refunded charge
does not send a receipt or leave future access and opens a mandate-review
incident. Superseded Paystack mandates are retired only after the database
commit. Their old code and retirement outcome remain on the restricted
allocation so a provider failure can be retried without losing the handle.

## Reconciliation checkpoints

`/api/cron/reconcile` is separate from reminder mail. It processes four
provider pages and five local pages per invocation. The pinned `[from,to]`
window, provider page, local table and local UUID cursor live in
`operational_job_state.cursor`. The watermark advances only after every provider
and local page completes. The first deployment begins before Paystack existed,
so no implicit 48-hour bootstrap gap exists; high volume takes more bounded
invocations instead of being cut off after five pages or 1,000 rows.

## Backup capacity

`enqueue_due_gym_backup_jobs()` materializes every due tenant into
`gym_backup_jobs`. `/api/cron/backups` claims the oldest 20 sequentially every
fifteen minutes. Complete archives leave the queue; failed and partial archives remain and
back off. A timed-out lease becomes claimable after ten minutes. The response
and operator page report queue depth and the oldest due timestamp; an oldest
item overdue by 48 hours opens a durable incident.

## Membership freezes

`/api/cron/freezes` runs every 15 minutes. It starts booked freezes on their
first day (`start_due_member_freezes()`), and ends each freeze on the day the
member is back, adding the frozen days to their end date
(`resume_member_freeze()`). A run that is missed costs nobody a day: the days
are counted from the freeze's own dates, not from when the job ran. Until it
does run, a member who is due back is still refused at the door, and staff can
let them in with **Resume membership** on the member's page.

## Free trials

A gym on a free trial has the Growth plan. `/api/cron/trials` runs every 15
minutes and keeps it that way (`sync_trial_plans()`):

- every gym on a running trial goes on Growth, whatever plan it was on;
- a gym whose trial is over, or that is past due or cancelled with no paid time
  left, goes on Starter, unless Growth is what it last paid for
  (`plan_after_trial()`). That closes the member app and the other Growth
  features;
- a gym marked active is left alone.

If a run is missed those features stay open a little longer; the gym's console
locks by date and doesn't wait for the job. Paying, or **Extend trial** on the
gym's page in the platform console, brings them back. An extended trial runs to
its date: Paystack retrying or closing the gym's old subscription doesn't end it.

## Problem alerts

`/api/cron/alerts` runs every ten minutes and emails `OPS_ALERT_EMAILS` (or, when
that is unset, `PLATFORM_ALERT_EMAILS`) about what is new (`lib/problem-alerts.ts`):

- payments Paystack declined in the last 24 hours, read from Paystack's own list
  (each is mailed once);
- pages and requests that crashed (`client_errors`);
- anything a gym's staff, a coach or a member was told had failed: an action, a
  save, part of a page, being locked out of signing in or up, an error only their browser saw
  (`lib/user-problem.ts`);
- open incidents (`operational_incidents`), which is where every handled failure
  goes that is reported with `captureServerEvent()`;
- scheduled jobs that keep failing or have stopped;
- Paystack events waiting for more than 30 minutes.

Each line names the gym and the kind of person, never who it was. The gym comes
from the site's address or from an unchecked sign-in, so use it to find the
problem and not as proof. A wrong password, a missing field, something typed
twice and a closed checkout aren't reported. Nor is a lost connection, or a
crash inside the phone app itself; the app's requests to GymFlow are covered.

One email lists everything that is new, money first. The same problem is mailed again only if
it is still happening six hours later. What was sent is remembered in
`operational_job_state.cursor`. One person's trouble closes by itself after a
quiet week; an incident about a payment stays open until someone resolves it.
If the database can't be reached at all, it says
so by email. The daily job (`/api/cron`) checks that the alerts themselves still
run. If the whole site or Vercel is down, nothing here runs: only a monitor
outside GymFlow notices that.

## Heartbeats and HTTP status

`operational_job_state` records start, heartbeat, success, watermark, last
error, and consecutive failure count for notifications, backups,
reconciliation, webhook recovery, membership freezes, free trials, and problem alerts. Missing
service credentials return 503.
Mandatory job failures return 500 so Vercel records a failed invocation. The
platform Job health page is guarded by `requirePlatformAdmin()`, which requires
the current session's privileged proof.
