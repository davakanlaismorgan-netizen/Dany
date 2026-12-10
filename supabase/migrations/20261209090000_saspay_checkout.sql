-- Pages de paiement SasPay : ce que le serveur a demandé, pour le contrôler au retour du client
-- et dans le webhook. Le montant et le plan viennent d'ici, jamais du navigateur.

create table if not exists public.checkout_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null,
  provider_session_id text not null,
  plan text not null check (plan in ('premium', 'enterprise')),
  amount integer not null check (amount > 0),
  currency text not null,
  status text not null default 'pending' check (status in ('pending', 'paid')),
  transaction_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider, provider_session_id)
);

-- Une transaction ne peut être rattachée qu'à une seule session.
create unique index if not exists checkout_sessions_transaction_unique
  on public.checkout_sessions(provider, transaction_id) where transaction_id is not null;
create index if not exists idx_checkout_sessions_user_created
  on public.checkout_sessions(user_id, created_at desc);
create index if not exists idx_checkout_sessions_pending
  on public.checkout_sessions(provider, created_at desc) where status = 'pending';

drop trigger if exists set_updated_at on public.checkout_sessions;
create trigger set_updated_at before update on public.checkout_sessions
  for each row execute function public.set_updated_at();

-- Réservée au serveur (clé service_role des fonctions) : RLS activée sans aucune politique,
-- et aucun droit pour les rôles anon et authenticated.
alter table public.checkout_sessions enable row level security;
revoke all on public.checkout_sessions from anon, authenticated;
grant select, insert, update on public.checkout_sessions to service_role;
