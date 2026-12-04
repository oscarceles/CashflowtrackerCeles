-- Board → Financials → «Documentos Xeles»: accounting documents uploaded for the entities without an ERP API (Xeles,
-- CONTPAQi): balanza and auxiliar (per month), estado de posición financiera (one file with every month, stored month
-- by month) and diario y pólizas (one file per month) (src/contpaqDocs.js).
-- Written only by the Netlify function cashflow-erp-documents with the service role (Board editors); members with at
-- least view access to Board read them. The month figures they give (cashflow_erp_months) stay readable in Cashflow.
-- Run after cashflow-erp.sql. Idempotent.

-- Month figures taken from an uploaded document (balanza › auxiliar › posición) are stored with source 'upload'.
alter table public.cashflow_erp_months drop constraint if exists cashflow_erp_months_source_check;
alter table public.cashflow_erp_months add constraint cashflow_erp_months_source_check
  check (source in ('qbo', 'siigo', 'financials', 'upload'));

-- One document per entity, month and kind (a new upload replaces it). summary: totals and checks shown in the list;
-- data: the stored import (accounts) and the movements or journal entries with their lines.
create table if not exists public.cashflow_erp_documents (
  entity_id text not null,
  period_id text not null check (period_id ~ '^\d{4}-\d{2}$'),
  kind text not null check (kind in ('balanza', 'auxiliar', 'posicion', 'polizas')),
  file text,
  summary jsonb not null default '{}'::jsonb,
  data jsonb not null default '{}'::jsonb,
  uploaded_by text,
  uploaded_at timestamptz not null default now(),
  primary key (entity_id, period_id, kind)
);

alter table public.cashflow_erp_documents enable row level security;
drop policy if exists "Cashflow viewers read ERP documents" on public.cashflow_erp_documents;
drop policy if exists "Board viewers read ERP documents" on public.cashflow_erp_documents;
create policy "Board viewers read ERP documents" on public.cashflow_erp_documents for select to authenticated
  using (public.module_access('board') is not null);

revoke all on table public.cashflow_erp_documents from anon;
revoke insert, update, delete, truncate on table public.cashflow_erp_documents from authenticated;
grant select on table public.cashflow_erp_documents to authenticated;
