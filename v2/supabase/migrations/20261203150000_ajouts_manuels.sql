-- Ajout manuel de leads, tache 1 : la source « Ajouts manuels » de chaque campagne et la table des demandes.
--
-- Une campagne a AU PLUS une source `manual` et une liste `manual`. L'unicite est portee par la base
-- (deux index uniques partiels), pas par un « chercher puis inserer » : deux appels simultanes
-- ne peuvent pas creer deux sources.

-- La liste d'ajouts manuels de la campagne (null pour toutes les autres listes).
alter table public.lists
  add column campaign_id uuid references public.campaigns(id) on delete cascade;

create unique index lists_manual_par_campagne_idx on public.lists (campaign_id) where origin = 'manual';

-- La source manuelle d'une campagne : sa campagne est dans la config (une source n'a pas de colonne campagne,
-- le lien vivant est `campaign_sources`).
create unique index sources_manual_par_campagne_idx on public.sources ((config ->> 'campaignId'))
  where provider_id = 'manual';

create table public.ajouts_manuels (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  campaign_id uuid not null references public.campaigns(id) on delete cascade,
  contact_id uuid references public.contacts(id) on delete set null,
  -- null = la liste manuelle de la campagne ; une ligne de CSV qui porte un post garde la liste de son fichier.
  list_id uuid references public.lists(id) on delete set null,
  linkedin_url text,
  post_url text,
  lire_profil boolean not null default false,
  status text not null default 'en_attente' check (status in ('en_attente', 'inscrit', 'echec', 'refuse')),
  motif text,
  -- Echecs imprevus du worker sur cette demande (panne de lecture, navigateur...) : a 3, la demande passe `echec`.
  tentatives integer not null default 0,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Une adresse de profil ne peut attendre qu'une fois par campagne.
create unique index ajouts_manuels_attente_idx on public.ajouts_manuels (campaign_id, linkedin_url)
  where status = 'en_attente';
create index ajouts_manuels_org_status_idx on public.ajouts_manuels (organization_id, status);

alter table public.ajouts_manuels enable row level security;
alter table public.ajouts_manuels force row level security;

create policy ajouts_manuels_read on public.ajouts_manuels for select to authenticated
  using (organization_id in (select app.user_orgs('viewer')));
create policy ajouts_manuels_write on public.ajouts_manuels for all to authenticated
  using (organization_id in (select app.user_orgs('operator')))
  with check (organization_id in (select app.user_orgs('operator')));

-- La migration se verifie elle-meme.
do $$
begin
  if to_regclass('public.ajouts_manuels') is null then
    raise exception 'ajouts_manuels absente';
  end if;
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'ajouts_manuels' and column_name = 'tentatives') then
    raise exception 'colonne ajouts_manuels.tentatives absente';
  end if;
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'ajouts_manuels' and column_name = 'list_id') then
    raise exception 'colonne ajouts_manuels.list_id absente';
  end if;
  if not exists (select 1 from pg_indexes
                  where schemaname = 'public' and indexname = 'lists_manual_par_campagne_idx'
                    and indexdef like 'CREATE UNIQUE INDEX%') then
    raise exception 'unicite de la liste manuelle par campagne manquante';
  end if;
  if not exists (select 1 from pg_indexes
                  where schemaname = 'public' and indexname = 'sources_manual_par_campagne_idx'
                    and indexdef like 'CREATE UNIQUE INDEX%') then
    raise exception 'unicite de la source manuelle par campagne manquante';
  end if;
  if not exists (select 1 from pg_indexes
                  where schemaname = 'public' and indexname = 'ajouts_manuels_attente_idx'
                    and indexdef like 'CREATE UNIQUE INDEX%' and indexdef like '%en_attente%') then
    raise exception 'unicite des demandes en attente manquante';
  end if;
  if not (select relrowsecurity and relforcerowsecurity from pg_class where oid = 'public.ajouts_manuels'::regclass) then
    raise exception 'RLS non activee sur ajouts_manuels';
  end if;
end $$;
