-- Mesure de la taille d'entreprise (lot « taille d'entreprise »).
--
-- Additive : aucune ligne existante n'est modifiée. Toutes les colonnes sont nullables ou
-- portent un défaut neutre.
--
-- 1. `accounts` : l'entreprise mesurée, dédoublonnée par l'identifiant de page entreprise LinkedIn
--    DANS l'organisation (règle 5). L'index est PARTIEL : un `on conflict (organization_id,
--    linkedin_company_id) where linkedin_company_id is not null` doit répéter ce prédicat à
--    l'identique, sinon l'insertion échoue au premier passage réel.
--    `headcount` n'est pas touché (effectif FullEnrich, autre nature que la tranche déclarée).
-- 2. `contacts` : statut et motif de taille portés par le contact lui-même, pour qu'un contact sans
--    entreprise connue (pas de poste courant, entreprise sans page, mesure abandonnée avant que
--    l'employeur soit connu) affiche « Taille inconnue » + motif : sans compte, rien ailleurs.
-- 3. `signals` : file de mesure. `taille_resolue_le` nul = pas encore traité ; `taille_tentatives`
--    borne les reprises.
-- 4. `linkedin_requetes` : AUCUNE contrainte sur `kind` (cf. 20261014140000). La contrainte
--    `linkedin_requetes_une_origine` (20261016100000) est REDÉFINIE : 'taille' rejoint 'messagerie'
--    et 'resolution_profil' (au plus une origine). Le passage de collecte trace toujours sous son
--    `source_run_id` ; une vérification manuelle (`jay-reach linkedin taille`) n'a aucun passage et
--    trace sans origine. Tout autre kind garde « exactement une origine ».
-- 5. `notifications.event` est du texte libre (pas d'enum ni de check) : l'événement
--    `linkedin_comptage_illisible` n'exige rien.

alter table public.accounts
  add column if not exists linkedin_company_id text,
  add column if not exists taille_tranche_min integer,
  add column if not exists taille_tranche_max integer,
  add column if not exists commerciaux_linkedin integer,
  add column if not exists taille_statut text,
  add column if not exists taille_motif text,
  add column if not exists taille_mesuree_le timestamptz;

alter table public.linkedin_requetes drop constraint if exists linkedin_requetes_une_origine;
alter table public.linkedin_requetes
  add constraint linkedin_requetes_une_origine
  check (
    case
      when kind in ('messagerie', 'resolution_profil', 'taille') then num_nonnulls(source_run_id, action_queue_id, post_id) <= 1
      else num_nonnulls(source_run_id, action_queue_id, post_id) = 1
    end
  );

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.accounts'::regclass and conname = 'accounts_commerciaux_linkedin_check') then
    alter table public.accounts add constraint accounts_commerciaux_linkedin_check check (commerciaux_linkedin >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.accounts'::regclass and conname = 'accounts_taille_statut_check') then
    alter table public.accounts add constraint accounts_taille_statut_check check (taille_statut in ('mesuree', 'inconnue'));
  end if;
end $$;

create unique index if not exists accounts_org_linkedin_company_uidx
  on public.accounts (organization_id, linkedin_company_id)
  where linkedin_company_id is not null;

alter table public.contacts
  add column if not exists taille_statut text,
  add column if not exists taille_motif text;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.contacts'::regclass and conname = 'contacts_taille_statut_check') then
    alter table public.contacts add constraint contacts_taille_statut_check check (taille_statut in ('mesuree', 'inconnue'));
  end if;
end $$;

alter table public.signals
  add column if not exists taille_tentatives smallint not null default 0,
  add column if not exists taille_resolue_le timestamptz;

create index if not exists signals_taille_a_traiter_idx
  on public.signals (organization_id)
  where status = 'qualified' and taille_resolue_le is null;

-- Auto-contrôle : une colonne ou un index absents ne se verraient qu'au premier passage réel.
do $$
declare
  c record;
begin
  for c in
    select * from (values
      ('accounts', 'linkedin_company_id', 'text'),
      ('accounts', 'taille_tranche_min', 'integer'),
      ('accounts', 'taille_tranche_max', 'integer'),
      ('accounts', 'commerciaux_linkedin', 'integer'),
      ('accounts', 'taille_statut', 'text'),
      ('accounts', 'taille_motif', 'text'),
      ('accounts', 'taille_mesuree_le', 'timestamp with time zone'),
      ('contacts', 'taille_statut', 'text'),
      ('contacts', 'taille_motif', 'text'),
      ('signals', 'taille_tentatives', 'smallint'),
      ('signals', 'taille_resolue_le', 'timestamp with time zone')
    ) as v(t, col, typ)
  loop
    if not exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = c.t and column_name = c.col and data_type = c.typ
    ) then
      raise exception 'colonne %.% absente ou de type inattendu (attendu %)', c.t, c.col, c.typ;
    end if;
  end loop;
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'signals' and column_name = 'taille_tentatives'
       and is_nullable = 'NO' and column_default like '0%'
  ) then
    raise exception 'signals.taille_tentatives doit etre not null default 0';
  end if;
  if not exists (
    select 1 from pg_indexes
     where schemaname = 'public' and tablename = 'accounts' and indexname = 'accounts_org_linkedin_company_uidx'
       and indexdef like 'CREATE UNIQUE INDEX%' and indexdef like '%(organization_id, linkedin_company_id)%'
       and indexdef like '%WHERE (linkedin_company_id IS NOT NULL)%'
  ) then
    raise exception 'index accounts_org_linkedin_company_uidx manquant ou de forme inattendue';
  end if;
  if not exists (
    select 1 from pg_indexes
     where schemaname = 'public' and tablename = 'signals' and indexname = 'signals_taille_a_traiter_idx'
       and indexdef like '%(organization_id)%' and indexdef like '%taille_resolue_le IS NULL%'
       and indexdef like '%status = ''qualified''%'
  ) then
    raise exception 'index signals_taille_a_traiter_idx manquant ou de forme inattendue';
  end if;
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.linkedin_requetes'::regclass and conname = 'linkedin_requetes_une_origine'
       and pg_get_constraintdef(oid) like '%''taille''%' and pg_get_constraintdef(oid) like '%''resolution_profil''%'
       and pg_get_constraintdef(oid) like '%<= 1%'
  ) then
    raise exception 'linkedin_requetes_une_origine absente ou sans l''exemption taille';
  end if;
  if (select count(*) from pg_constraint where conname in
        ('accounts_commerciaux_linkedin_check', 'accounts_taille_statut_check', 'contacts_taille_statut_check')) <> 3 then
    raise exception 'contraintes de taille manquantes';
  end if;
end $$;
