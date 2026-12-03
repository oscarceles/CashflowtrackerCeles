-- Cashflow ← accounting actuals (QuickBooks Online, Siigo Nube and Board → Financials).
-- Written only by the Netlify functions cashflow-erp-sync / cashflow-erp-daily with the service role; members with
-- at least view access to Cashflow read them. Run after security-hardening.sql (needs public.module_access) and
-- board.sql. Idempotent.

-- Month figures per entity and source, in local currency (see src/erpActuals.js for the shape of bs/pl).
-- entity_id is a consolidation_entities id, or 'group' for the consolidated USD history of Financials.
create table if not exists public.cashflow_erp_months (
  entity_id text not null,
  period_id text not null check (period_id ~ '^\d{4}-\d{2}$'),
  source text not null check (source in ('qbo', 'siigo', 'financials')),
  status text not null check (status in ('erp', 'draft', 'closed')),
  currency text not null,
  bs jsonb,
  pl jsonb,
  detail jsonb not null default '{}'::jsonb,
  synced_at timestamptz not null default now(),
  synced_by text,
  primary key (entity_id, period_id, source)
);

-- FX rates of Financials (local currency per USD: month average and month-end close).
create table if not exists public.cashflow_erp_fx (
  period_id text not null check (period_id ~ '^\d{4}-\d{2}$'),
  currency text not null,
  avg numeric,
  close numeric,
  synced_at timestamptz not null default now(),
  primary key (period_id, currency)
);

-- Customer invoices of each ERP with their collections (payments / cash receipts) and the date they were settled.
create table if not exists public.cashflow_erp_invoices (
  entity_id text not null,
  erp_id text not null,
  source text not null check (source in ('qbo', 'siigo')),
  number text,
  number_key text,
  customer text,
  issue_date date,
  due_date date,
  currency text,
  total numeric,
  balance numeric,
  paid_date date,
  payments jsonb not null default '[]'::jsonb,
  synced_at timestamptz not null default now(),
  synced_by text,
  primary key (entity_id, erp_id)
);
create index if not exists cashflow_erp_invoices_number on public.cashflow_erp_invoices (entity_id, number_key);

-- Log of each sync (manual or daily).
create table if not exists public.cashflow_erp_runs (
  id bigint generated always as identity primary key,
  trigger text not null check (trigger in ('manual', 'daily')),
  started_by text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  ok boolean,
  planned int,
  log jsonb not null default '[]'::jsonb
);

alter table public.cashflow_erp_months enable row level security;
alter table public.cashflow_erp_fx enable row level security;
alter table public.cashflow_erp_invoices enable row level security;
alter table public.cashflow_erp_runs enable row level security;

drop policy if exists "Cashflow viewers read ERP months" on public.cashflow_erp_months;
drop policy if exists "Cashflow viewers read ERP fx" on public.cashflow_erp_fx;
drop policy if exists "Cashflow viewers read ERP invoices" on public.cashflow_erp_invoices;
drop policy if exists "Cashflow viewers read ERP runs" on public.cashflow_erp_runs;
create policy "Cashflow viewers read ERP months" on public.cashflow_erp_months for select to authenticated
  using (public.module_access('cashflow') is not null);
create policy "Cashflow viewers read ERP fx" on public.cashflow_erp_fx for select to authenticated
  using (public.module_access('cashflow') is not null);
create policy "Cashflow viewers read ERP invoices" on public.cashflow_erp_invoices for select to authenticated
  using (public.module_access('cashflow') is not null);
create policy "Cashflow viewers read ERP runs" on public.cashflow_erp_runs for select to authenticated
  using (public.module_access('cashflow') is not null);

-- No insert/update/delete for browser sessions: only the service role (Netlify functions) writes.
revoke all on table public.cashflow_erp_months, public.cashflow_erp_fx, public.cashflow_erp_invoices, public.cashflow_erp_runs from anon;
revoke insert, update, delete, truncate on table public.cashflow_erp_months, public.cashflow_erp_fx, public.cashflow_erp_invoices, public.cashflow_erp_runs from authenticated;
grant select on table public.cashflow_erp_months, public.cashflow_erp_fx, public.cashflow_erp_invoices, public.cashflow_erp_runs to authenticated;
