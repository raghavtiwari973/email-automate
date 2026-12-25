-- ========================================
-- Supabase Migration: Communications Queue
-- Replaces: SQLite users.db leads table
-- ========================================

-- 1. Create leads table for email communications queue
create table if not exists public.leads (
  id uuid default gen_random_uuid() primary key,
  company_name text not null default '',
  contact_person text default '',
  email text not null,
  demand text default '',
  subject text default '',
  body text default '',
  status text not null default 'Waiting for Approval',
  sent_timestamp timestamptz,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- 2. Enable Row Level Security (optional but recommended for production)
alter table public.leads enable row level security;

-- 3. Create indexes for performance
create index if not exists idx_leads_status on public.leads(lower(status));
create index if not exists idx_leads_email on public.leads(email);
create index if not exists idx_leads_created on public.leads(created_at desc);
create index if not exists idx_leads_status_created on public.leads(lower(status), created_at desc);

-- 4. Policy: Allow authenticated operations (adjust as needed for your auth setup)
-- This allows the server to insert/select leads
create policy "Allow server insert leads" on public.leads for insert with check (true);
create policy "Allow server select leads" on public.leads for select using (true);
create policy "Allow server update leads" on public.leads for update using (true);

-- 5. View: Active queue (leads NOT in Sent/Discarded/Cancelled status)
create view public.vw_queue as
select *
from public.leads
where lower(status) not like 'sent%'
  and lower(status) not like 'discarded%'
  and lower(status) not like 'cancelled%'
order by created_at asc;

-- 6. View: Sent leads (for history)
create view public.vw_sent_leads as
select *
from public.leads
where lower(status) like 'sent%'
order by sent_timestamp desc;

-- ========================================
-- Migration complete.
-- Update your Node.js code to use Supabase REST API:
--   POST /rest/v1/leads        (insertLead)
--   GET /rest/v1/leads?status=...  (getQueueLeads, getLeadById)
--   PATCH /rest/v1/leads?id=... (updateLeadStatus, updateLeadContent)
-- ========================================