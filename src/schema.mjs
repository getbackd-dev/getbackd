// Backd's tables. Run on every cold start (each statement is "if not exists", so it is safe to repeat).
// Times are milliseconds since 1970 (bigint), money is micro-USDC (bigint, 1 USDC = 1,000,000):
// whole numbers, so amounts never pick up rounding errors.
export const TABLES = ['apps', 'pay_links', 'payments', 'supporters', 'rejected', 'codes', 'limit_hits',
  'x402_pending', 'x402_lost', 'security_events', 'tool_calls', 'data_changes', 'meta', 'kept_secrets', 'card_unsent', 'newsletter', 'renew_reminders'];

export const SCHEMA = `
select pg_advisory_xact_lock(727001);

create table if not exists meta (k text primary key, v text not null);
create table if not exists kept_secrets (name text primary key, value text not null);

-- A developer's app. The secret API key is kept only as a hash.
create table if not exists apps (
  app_id text primary key,
  name text not null,
  wallet text not null,
  min_micro bigint not null check (min_micro > 0),
  api_key_hash text not null unique,
  accent text,
  demo boolean not null default false,
  wallet_proven boolean not null default false,
  created_at bigint not null,
  key_rotated_at bigint,
  wallet_changed_at bigint
);
create index if not exists apps_wallet on apps (wallet);

-- A payment link (Solana Pay reference) made for one email. Kept 2 days.
create table if not exists pay_links (
  reference text primary key,
  email text not null,
  recipient text not null,
  mint text not null,
  app text,
  status text not null check (status in ('pending', 'paid', 'expired')),
  created_at bigint not null,
  expires_at bigint not null,
  amount_asked_micro bigint,
  min_micro bigint,
  claim_hash text,
  signature text
);
-- renew: started from an emailed renewal link (src/renewal.mjs): whoever holds that link is never told the full email
alter table pay_links add column if not exists renew boolean not null default false;
create index if not exists pay_links_status on pay_links (status, created_at);
create index if not exists pay_links_email on pay_links (email);
create index if not exists pay_links_app on pay_links (app, status);

-- The payment log: one row per Solana transaction that counted. Add-only: the database refuses any
-- edit, and any removal except the privacy and retention ones (see payments_guard below). seq is the
-- order rows were added in.
create table if not exists payments (
  seq bigserial unique,
  signature text primary key,
  reference text not null,
  email text,
  app text,
  via text,
  amount_micro bigint not null check (amount_micro > 0),
  payer text,
  paid_at bigint not null,
  recorded_at bigint not null
);
create index if not exists payments_app on payments (app, paid_at);
create index if not exists payments_email on payments (email);

-- Who has Supporter access where, and until when. scope = the app id (or, for the bare step-1
-- prototype, the developer's wallet).
create table if not exists supporters (
  scope text not null,
  email text not null,
  app text,
  developer text not null,
  active_until bigint not null,
  last_payment text,
  primary key (scope, email)
);
create index if not exists supporters_app on supporters (app, active_until);
create index if not exists supporters_email on supporters (email);

-- Transactions that did not count (wrong token, too small...). Kept 30 days.
create table if not exists rejected (
  signature text primary key,
  reference text,
  email text,
  why text,
  at bigint not null
);
create index if not exists rejected_email on rejected (email);

-- One-time email codes, per app and email ("<app id>:<email>"). The code itself only as a keyed hash.
create table if not exists codes (
  key text primary key,
  code_hash text,
  expires_at bigint,
  attempts int not null default 0,
  used boolean not null default false,
  sends jsonb not null default '[]',
  wrong jsonb not null default '[]'
);

-- Uses of exact rate limits (sign-ups, codes, pay links, the daily sweep). Kept 1 day.
create table if not exists limit_hits (key text not null, at bigint not null);
create index if not exists limit_hits_key on limit_hits (key, at);

-- Agent (x402) payments that were sent but not yet confirmed, and ones whose settle broke off.
create table if not exists x402_pending (signature text primary key, app text not null, email text not null, micro bigint not null, at bigint not null, bind jsonb);
create table if not exists x402_lost (key text primary key, app text not null, email text not null, micro bigint not null, at bigint not null);
-- Support-button payments whose network fee Coinbase paid (src/feecover.mjs) use the same two tables;
-- reference = the payment link they pay, so finishing one also marks that link paid.
alter table x402_pending add column if not exists reference text;
alter table x402_lost add column if not exists reference text;
-- Every such payment is written in x402_lost BEFORE it is handed over to be sent, and taken out once it is recorded: a
-- server that stops in between loses nothing. wallet = who was to be paid (the app may change its payout wallet meanwhile);
-- failed = the service said it wasn't sent (looked for a while anyway, and not counted as unfinished on /health).
alter table x402_pending add column if not exists wallet text;
alter table x402_lost add column if not exists wallet text;
alter table x402_lost add column if not exists failed boolean not null default false;

-- Pay by Card: a card payment whose USDC may not have been sent on to the app yet (src/cardunsent.mjs).
-- Made when Coinbase is asked for the order (paid_at empty until Coinbase says the order is done); dropped
-- once it is sent, once the wallet no longer holds the USDC, if Coinbase never finishes the order, and after
-- 30 days whatever happened. Holds the email only so one reminder can be sent. Not in the daily backups.
create table if not exists card_unsent (
  order_id text primary key,
  email text not null,
  wallet text not null,
  app text not null,
  reference text not null,
  amount_micro bigint not null check (amount_micro > 0),
  created_at bigint not null,
  paid_at bigint,
  reminded_at bigint,
  kept_at bigint
);
create index if not exists card_unsent_wallet on card_unsent (wallet);
create index if not exists card_unsent_email on card_unsent (email);
create index if not exists card_unsent_reference on card_unsent (reference);

-- Backd's free newsletter list (src/newsletter.mjs). Double opt-in: 'pending' until the person clicks the
-- emailed link (deleted after 2 days if they never do), then 'confirmed' with the time (proof of consent).
-- Unsubscribing deletes the row. Only the hash of the confirmation link is kept.
create table if not exists newsletter (
  email text primary key,
  status text not null check (status in ('pending', 'confirmed')),
  via text not null check (via in ('site', 'agent')),
  asked_at bigint not null,
  confirmed_at bigint,
  confirm_hash text unique,
  unsub_id text not null unique
);

-- "Email me when it's time to renew" (src/renewal.mjs): asked for on the thank-you screen or on /me. link_id is in the
-- emailed links in place of the email; sent_for = the end date the last reminder was about (one email per 30 days).
-- Deleted 60 days after access ends or after it is turned off.
create table if not exists renew_reminders (
  app text not null,
  email text not null,
  link_id text not null unique,
  is_on boolean not null,
  changed_at bigint not null,
  browser_hash text,
  sent_for bigint,
  sent_at bigint,
  primary key (app, email)
);
create index if not exists renew_reminders_email on renew_reminders (email);

-- Security events: wrong keys, rate-limit hits, bad sign-ins. No emails, codes, keys or raw IPs.
create table if not exists security_events (seq bigserial primary key, at bigint not null, kind text not null, source text, detail text);
create index if not exists security_events_at on security_events (at);

-- Plug-in usage log: one row per MCP tool call (tool, outcome, time taken, public app id when there is
-- one), to see which tools agents use and where setups fail. No emails, keys, wallets, IPs or arguments.
-- Kept 30 days (prune in matching.mjs). Not in the daily backups: nothing in it needs restoring.
create table if not exists tool_calls (seq bigserial primary key, at bigint not null, tool text not null, outcome text not null, ms int not null, app text);
create index if not exists tool_calls_at on tool_calls (at);

-- Removals of records (privacy requests, retention, deleted apps): counts only, never the email.
create table if not exists data_changes (seq bigserial primary key, at bigint not null, action text not null, tbl text not null, count int not null, reason text);

create or replace function backd_payments_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then raise exception 'payments are add-only: a payment can not be changed'; end if;
  if coalesce(current_setting('backd.erase', true), '') <> 'on' then
    raise exception 'payments are add-only: removing one needs a privacy or retention reason';
  end if;
  return old;
end $$;
create or replace trigger payments_guard before update or delete on payments for each row execute function backd_payments_guard();
create or replace function backd_payments_no_truncate() returns trigger language plpgsql as $$
begin
  if coalesce(current_setting('backd.erase', true), '') <> 'on' then raise exception 'payments are add-only'; end if;
  return null;
end $$;
create or replace trigger payments_no_truncate before truncate on payments for each statement execute function backd_payments_no_truncate();

`;
